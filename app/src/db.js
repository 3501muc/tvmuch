// Candle storage. Connection comes from standard PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE env vars.
import pg from 'pg';

const pool = new pg.Pool({ max: 5 });
pool.on('error', (err) => console.error('[db] idle client error:', err.message));

// One row per bar per timeframe; Binance native bars for every tf, no server-side resampling.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS candles (
  symbol text             NOT NULL,
  tf     text             NOT NULL,
  ts     timestamptz      NOT NULL,
  open   double precision NOT NULL,
  high   double precision NOT NULL,
  low    double precision NOT NULL,
  close  double precision NOT NULL,
  volume double precision NOT NULL,
  PRIMARY KEY (symbol, tf, ts)
);
-- Taker buy base volume (Binance kline field 9). NULL on rows stored before it was kept; history() refetches those.
ALTER TABLE candles ADD COLUMN IF NOT EXISTS taker_buy double precision;
CREATE TABLE IF NOT EXISTS alerts (
  id              bigserial PRIMARY KEY,
  symbol          text             NOT NULL,
  op              text             NOT NULL CHECK (op IN ('above', 'below')),
  price           double precision NOT NULL,
  note            text             NOT NULL DEFAULT '',
  created_at      timestamptz      NOT NULL DEFAULT now(),
  triggered_at    timestamptz,
  triggered_price double precision
);
CREATE TABLE IF NOT EXISTS settings (
  key   text PRIMARY KEY,
  value jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint   text PRIMARY KEY,
  p256dh     text        NOT NULL,
  auth       text        NOT NULL,
  label      text        NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Footprint (see footprint.js). tick: exchange tick size; step: price row of fp_bars (fixed per symbol).
CREATE TABLE IF NOT EXISTS fp_symbols (
  symbol text PRIMARY KEY,
  tick   double precision NOT NULL,
  step   double precision NOT NULL
);
-- One minute at tick resolution, with the aggTrade id range it covers.
CREATE TABLE IF NOT EXISTS fp_minutes (
  symbol   text        NOT NULL,
  ts       timestamptz NOT NULL,
  first_id bigint      NOT NULL,
  last_id  bigint      NOT NULL,
  data     bytea       NOT NULL,
  PRIMARY KEY (symbol, ts)
);
-- Closed bars of each chart timeframe at the symbol's step.
CREATE TABLE IF NOT EXISTS fp_bars (
  symbol text        NOT NULL,
  tf     text        NOT NULL,
  ts     timestamptz NOT NULL,
  data   bytea       NOT NULL,
  PRIMARY KEY (symbol, tf, ts)
);
-- UTC days rebuilt from the Binance archive.
CREATE TABLE IF NOT EXISTS fp_days (
  symbol text NOT NULL,
  day    date NOT NULL,
  PRIMARY KEY (symbol, day)
);
-- Imbalance Levels touch alerts: one per symbol and timeframe, with the indicator settings it was made with.
CREATE TABLE IF NOT EXISTS imbalance_alerts (
  id         serial PRIMARY KEY,
  symbol     text        NOT NULL,
  tf         text        NOT NULL,
  settings   jsonb       NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (symbol, tf)
);
-- Absorption alerts: one per symbol and timeframe; settings hold the modes, the zone timeframe and the indicator
-- settings (Absorption, Imbalance, HVN) it was made with.
CREATE TABLE IF NOT EXISTS absorption_alerts (
  id         serial PRIMARY KEY,
  symbol     text        NOT NULL,
  tf         text        NOT NULL,
  settings   jsonb       NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (symbol, tf)
);
-- Chart drawings shared by the owner's devices (public/drawings), one row per drawing.
CREATE TABLE IF NOT EXISTS drawings (
  symbol     text        NOT NULL,
  id         text        NOT NULL,
  data       jsonb       NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (symbol, id)
);
-- Full order book of a DEPTH_SYMBOLS symbol (src/depth.js), so a restart does not learn it again.
CREATE TABLE IF NOT EXISTS depth_state (
  symbol   text        PRIMARY KEY,
  saved_at timestamptz NOT NULL,
  data     bytea       NOT NULL
);
-- Heatmap history: the bucketed book of a DEPTH_SYMBOLS symbol at each minute boundary t (epoch ms).
CREATE TABLE IF NOT EXISTS depth_columns (
  symbol text   NOT NULL,
  t      bigint NOT NULL,
  data   bytea  NOT NULL,
  PRIMARY KEY (symbol, t)
)`;

export async function migrate() {
  await pool.query(SCHEMA);
}

// Idempotent: re-sending a bar (live update or re-fetched page) overwrites it.
export async function upsertBars(symbol, tf, bars) {
  if (!bars.length) return;
  const col = (k) => bars.map((b) => b[k]);
  await pool.query(
    `INSERT INTO candles (symbol, tf, ts, open, high, low, close, volume, taker_buy)
     SELECT $1, $2, to_timestamp(t::float8 / 1000), o, h, l, c, v, tb
     FROM unnest($3::bigint[], $4::float8[], $5::float8[], $6::float8[], $7::float8[], $8::float8[], $9::float8[])
          AS x(t, o, h, l, c, v, tb)
     ON CONFLICT (symbol, tf, ts) DO UPDATE
     SET open = EXCLUDED.open, high = EXCLUDED.high, low = EXCLUDED.low,
         close = EXCLUDED.close, volume = EXCLUDED.volume, taker_buy = EXCLUDED.taker_buy`,
    [symbol, tf, col('time'), col('open'), col('high'), col('low'), col('close'), col('volume'), col('takerBuy')],
  );
}

// Newest stored bar strictly older than `before` (ms), or null.
export async function latestTimeBefore(symbol, tf, before) {
  const { rows } = await pool.query(
    `SELECT (extract(epoch FROM max(ts)) * 1000)::bigint AS t
     FROM candles WHERE symbol = $1 AND tf = $2 AND ts < to_timestamp($3::float8 / 1000)`,
    [symbol, tf, before],
  );
  return rows[0].t == null ? null : Number(rows[0].t);
}

// Up to `limit` bars strictly older than `before` (ms), returned oldest-first.
export async function barsBefore(symbol, tf, before, limit) {
  const { rows } = await pool.query(
    `SELECT (extract(epoch FROM ts) * 1000)::bigint AS time, open, high, low, close, volume, taker_buy AS "takerBuy"
     FROM candles
     WHERE symbol = $1 AND tf = $2 AND ts < to_timestamp($3::float8 / 1000)
     ORDER BY ts DESC
     LIMIT $4`,
    [symbol, tf, before, limit],
  );
  return rows.reverse().map((r) => ({ ...r, time: Number(r.time) }));
}

// ---------------------------------------------------------------- alerts

const ALERT_COLUMNS = `id::text AS id, symbol, op, price, note, created_at, triggered_at, triggered_price`;

export async function activeAlerts() {
  const { rows } = await pool.query(`SELECT ${ALERT_COLUMNS} FROM alerts WHERE triggered_at IS NULL`);
  return rows;
}

// Active alerts first, then the most recently triggered ones.
export async function listAlerts(limit = 100) {
  const { rows } = await pool.query(
    `SELECT ${ALERT_COLUMNS} FROM alerts
     ORDER BY triggered_at IS NOT NULL, coalesce(triggered_at, created_at) DESC
     LIMIT $1`,
    [limit],
  );
  return rows;
}

export async function insertAlert({ symbol, op, price, note }) {
  const { rows } = await pool.query(
    `INSERT INTO alerts (symbol, op, price, note) VALUES ($1, $2, $3, $4) RETURNING ${ALERT_COLUMNS}`,
    [symbol, op, price, note],
  );
  return rows[0];
}

export async function deleteAlert(id) {
  const { rows } = await pool.query(`DELETE FROM alerts WHERE id = $1 RETURNING ${ALERT_COLUMNS}`, [id]);
  return rows[0] ?? null;
}

export async function listImbalanceAlerts() {
  const { rows } = await pool.query(`SELECT id, symbol, tf, settings, created_at FROM imbalance_alerts ORDER BY id`);
  return rows;
}

// Same symbol and timeframe again: the new settings replace the old ones.
export async function upsertImbalanceAlert(symbol, tf, settings) {
  const { rows } = await pool.query(
    `INSERT INTO imbalance_alerts (symbol, tf, settings) VALUES ($1, $2, $3)
     ON CONFLICT (symbol, tf) DO UPDATE SET settings = EXCLUDED.settings
     RETURNING id, symbol, tf, settings, created_at`,
    [symbol, tf, settings],
  );
  return rows[0];
}

export async function deleteImbalanceAlert(id) {
  const { rows } = await pool.query(
    `DELETE FROM imbalance_alerts WHERE id = $1 RETURNING id, symbol, tf, settings, created_at`, [id],
  );
  return rows[0] ?? null;
}

export async function listAbsorptionAlerts() {
  const { rows } = await pool.query(`SELECT id, symbol, tf, settings, created_at FROM absorption_alerts ORDER BY id`);
  return rows;
}

// Same symbol and timeframe again: the new settings replace the old ones.
export async function upsertAbsorptionAlert(symbol, tf, settings) {
  const { rows } = await pool.query(
    `INSERT INTO absorption_alerts (symbol, tf, settings) VALUES ($1, $2, $3)
     ON CONFLICT (symbol, tf) DO UPDATE SET settings = EXCLUDED.settings
     RETURNING id, symbol, tf, settings, created_at`,
    [symbol, tf, settings],
  );
  return rows[0];
}

export async function deleteAbsorptionAlert(id) {
  const { rows } = await pool.query(
    `DELETE FROM absorption_alerts WHERE id = $1 RETURNING id, symbol, tf, settings, created_at`, [id],
  );
  return rows[0] ?? null;
}

// ---------------------------------------------------------------- drawings

// A symbol's drawings in creation order (paint order).
export async function listDrawings(symbol) {
  const { rows } = await pool.query(`SELECT data FROM drawings WHERE symbol = $1 ORDER BY created_at, id`, [symbol]);
  return rows.map((r) => r.data);
}

// One transaction: remove ids, then insert or replace drawings ({id, ...}).
export async function syncDrawings(symbol, upsert, remove) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (remove.length) await client.query(`DELETE FROM drawings WHERE symbol = $1 AND id = ANY($2::text[])`, [symbol, remove]);
    if (upsert.length) {
      await client.query(
        `INSERT INTO drawings (symbol, id, data)
         SELECT $1, d->>'id', d FROM jsonb_array_elements($2::jsonb) AS d
         ON CONFLICT (symbol, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
        [symbol, JSON.stringify(upsert)],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function markAlertTriggered(id, price) {
  await pool.query(`UPDATE alerts SET triggered_at = now(), triggered_price = $2 WHERE id = $1`, [id, price]);
}

// ---------------------------------------------------------------- settings + push

export async function getSetting(key) {
  const { rows } = await pool.query(`SELECT value FROM settings WHERE key = $1`, [key]);
  return rows[0]?.value ?? null;
}

export async function setSetting(key, value) {
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, JSON.stringify(value)],
  );
}

export async function listPushSubscriptions() {
  const { rows } = await pool.query(
    `SELECT endpoint, p256dh, auth, label, created_at FROM push_subscriptions ORDER BY created_at`,
  );
  return rows;
}

export async function upsertPushSubscription({ endpoint, p256dh, auth, label }) {
  await pool.query(
    `INSERT INTO push_subscriptions (endpoint, p256dh, auth, label) VALUES ($1, $2, $3, $4)
     ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, label = EXCLUDED.label`,
    [endpoint, p256dh, auth, label],
  );
}

export async function deletePushSubscription(endpoint) {
  const { rowCount } = await pool.query(`DELETE FROM push_subscriptions WHERE endpoint = $1`, [endpoint]);
  return rowCount > 0;
}

// ---------------------------------------------------------------- depth

export async function getDepthState(symbol) {
  const { rows } = await pool.query(`SELECT saved_at, data FROM depth_state WHERE symbol = $1`, [symbol]);
  return rows[0] ? { savedAt: rows[0].saved_at.getTime(), data: rows[0].data } : null;
}

export async function saveDepthState(symbol, savedAt, data) {
  await pool.query(
    `INSERT INTO depth_state (symbol, saved_at, data) VALUES ($1, to_timestamp($2::float8 / 1000), $3)
     ON CONFLICT (symbol) DO UPDATE SET saved_at = EXCLUDED.saved_at, data = EXCLUDED.data`,
    [symbol, savedAt, data],
  );
}

// rows: [{ symbol, data }] of one minute boundary t.
export async function insertDepthColumns(t, rows) {
  await pool.query(
    `INSERT INTO depth_columns (symbol, t, data)
     SELECT symbol, $1, data FROM unnest($2::text[], $3::bytea[]) AS x(symbol, data)
     ON CONFLICT DO NOTHING`,
    [t, rows.map((r) => r.symbol), rows.map((r) => r.data)],
  );
}

// The newest `limit` columns at a multiple of tfMs (candle closes), oldest first.
export async function depthColumns(symbol, tfMs, limit) {
  const { rows } = await pool.query(
    `SELECT t, data FROM depth_columns WHERE symbol = $1 AND t % $2 = 0 ORDER BY t DESC LIMIT $3`,
    [symbol, tfMs, limit],
  );
  return rows.reverse().map((r) => ({ t: Number(r.t), data: r.data }));
}

export async function deleteOldDepthColumns(before) {
  await pool.query(`DELETE FROM depth_columns WHERE t < $1`, [before]);
}

// ---------------------------------------------------------------- footprint

export async function getFpSymbol(symbol) {
  const { rows } = await pool.query(`SELECT tick, step FROM fp_symbols WHERE symbol = $1`, [symbol]);
  return rows[0] ?? null;
}

export async function insertFpSymbol(symbol, tick, step) {
  await pool.query(`INSERT INTO fp_symbols (symbol, tick, step) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [symbol, tick, step]);
  return getFpSymbol(symbol);
}

// One transaction: minutes [{ts, firstId, lastId, data}] and bars [{tf, ts, data}] of one symbol.
export async function writeFootprint(symbol, minutes, bars) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (minutes.length) {
      await client.query(
        `INSERT INTO fp_minutes (symbol, ts, first_id, last_id, data)
         SELECT $1, to_timestamp(t::float8 / 1000), f, l, d FROM unnest($2::bigint[], $3::bigint[], $4::bigint[], $5::bytea[]) AS x(t, f, l, d)
         ON CONFLICT (symbol, ts) DO UPDATE SET first_id = EXCLUDED.first_id, last_id = EXCLUDED.last_id, data = EXCLUDED.data`,
        [symbol, minutes.map((m) => m.ts), minutes.map((m) => m.firstId), minutes.map((m) => m.lastId), minutes.map((m) => m.data)],
      );
    }
    if (bars.length) {
      await client.query(
        `INSERT INTO fp_bars (symbol, tf, ts, data)
         SELECT $1, tf, to_timestamp(t::float8 / 1000), d FROM unnest($2::text[], $3::bigint[], $4::bytea[]) AS x(tf, t, d)
         ON CONFLICT (symbol, tf, ts) DO UPDATE SET data = EXCLUDED.data`,
        [symbol, bars.map((b) => b.tf), bars.map((b) => b.ts), bars.map((b) => b.data)],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Newest aggTrade id already stored (resume point for gap repair), or null.
// Trade id range of every stored minute from `from` (ms), oldest first: [{ts, first, last}]. With `to`: the
// minutes in [from, to) and the nearest stored one on each side (a hole can start or end outside the range).
export async function fpMinuteIds(symbol, from, to = null) {
  const range = to == null
    ? 'ts >= to_timestamp($2::float8 / 1000)'
    : `ts >= coalesce((SELECT max(ts) FROM fp_minutes WHERE symbol = $1 AND ts < to_timestamp($2::float8 / 1000)), to_timestamp($2::float8 / 1000))
       AND ts <= coalesce((SELECT min(ts) FROM fp_minutes WHERE symbol = $1 AND ts >= to_timestamp($3::float8 / 1000)), to_timestamp($3::float8 / 1000))`;
  const { rows } = await pool.query(
    `SELECT (extract(epoch FROM ts) * 1000)::bigint AS ts, first_id, last_id FROM fp_minutes
     WHERE symbol = $1 AND ${range} ORDER BY ts`,
    to == null ? [symbol, from] : [symbol, from, to],
  );
  return rows.map((r) => ({ ts: Number(r.ts), first: Number(r.first_id), last: Number(r.last_id) }));
}

export async function fpLastId(symbol) {
  const { rows } = await pool.query(`SELECT max(last_id) AS id FROM fp_minutes WHERE symbol = $1`, [symbol]);
  return rows[0].id == null ? null : Number(rows[0].id);
}

// Up to `limit` bars older than `before` (ms), oldest first: [{ts, data}].
export async function fpBarsBefore(symbol, tf, before, limit) {
  const { rows } = await pool.query(
    `SELECT (extract(epoch FROM ts) * 1000)::bigint AS ts, data FROM fp_bars
     WHERE symbol = $1 AND tf = $2 AND ts < to_timestamp($3::float8 / 1000) ORDER BY ts DESC LIMIT $4`,
    [symbol, tf, before, limit],
  );
  return rows.reverse().map((r) => ({ ts: Number(r.ts), data: r.data }));
}

// Bars of one timeframe from `from` (ms) on, oldest first.
// Tick-resolution minutes in [from, to), oldest first.
export async function fpMinutes(symbol, from, to) {
  const { rows } = await pool.query(
    `SELECT (extract(epoch FROM ts) * 1000)::bigint AS ts, data FROM fp_minutes
     WHERE symbol = $1 AND ts >= to_timestamp($2::float8 / 1000) AND ts < to_timestamp($3::float8 / 1000) ORDER BY ts`,
    [symbol, from, to],
  );
  return rows.map((r) => ({ ts: Number(r.ts), data: r.data }));
}

export async function fpBarsSince(symbol, tf, from) {
  const { rows } = await pool.query(
    `SELECT (extract(epoch FROM ts) * 1000)::bigint AS ts, data FROM fp_bars
     WHERE symbol = $1 AND tf = $2 AND ts >= to_timestamp($3::float8 / 1000) ORDER BY ts`,
    [symbol, tf, from],
  );
  return rows.map((r) => ({ ts: Number(r.ts), data: r.data }));
}

export async function fpLatestBar(symbol, tf) {
  const { rows } = await pool.query(
    `SELECT (extract(epoch FROM max(ts)) * 1000)::bigint AS ts FROM fp_bars WHERE symbol = $1 AND tf = $2`,
    [symbol, tf],
  );
  return rows[0].ts == null ? null : Number(rows[0].ts);
}

export async function fpCoverageFrom(symbol, tf) {
  const { rows } = await pool.query(
    `SELECT (extract(epoch FROM min(ts)) * 1000)::bigint AS ts FROM fp_bars WHERE symbol = $1 AND tf = $2`,
    [symbol, tf],
  );
  return rows[0].ts == null ? null : Number(rows[0].ts);
}

export async function fpDayImported(symbol, day) {
  const { rows } = await pool.query(`SELECT 1 FROM fp_days WHERE symbol = $1 AND day = $2`, [symbol, day]);
  return rows.length > 0;
}

export async function markFpDay(symbol, day) {
  await pool.query(`INSERT INTO fp_days (symbol, day) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [symbol, day]);
}

export async function deleteOldFootprint(minutesBefore, barsBefore) {
  await pool.query(`DELETE FROM fp_minutes WHERE ts < to_timestamp($1::float8 / 1000)`, [minutesBefore]);
  await pool.query(`DELETE FROM fp_bars WHERE ts < to_timestamp($1::float8 / 1000)`, [barsBefore]);
}

export const closeDb = () => pool.end();
