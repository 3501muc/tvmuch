// Terminal controller: function-key views, command line, WebSocket, watchlist, screener, alerts, push.
import { $, el, getJson, store, fmtPrice, fmtCompact, fmtPct, pairName, cleanSymbol } from './lib.js';
import { INDICATORS, inputValues } from './indicators.js';
import { createChartView } from './chart.js';
import { ROW_SIZES } from './footprint.js';
import { createDrawingUi } from './drawings/ui.js';

const config = await getJson('/api/config');
const TFS = config.tfs;
const VIEWS = ['chart', 'screen', 'alert', 'watch'];
const MAX_WATCHLIST = 100;

const known = new Map(); // symbol -> { symbol, base, quote, tickSize }
const remember = (...infos) => infos.forEach((i) => known.set(i.symbol, i));
remember(...config.symbols);
const isInfo = (i) => i && typeof i.symbol === 'string' && typeof i.tickSize === 'string';
let watchlist = (store.get('watchlist', null) ?? config.symbols).filter(isInfo);
remember(...watchlist);

const quotes = new Map(); // symbol -> latest 24h ticker
let token = store.get('adminToken', '');
let alerts = [];
let imbAlerts = []; // Imbalance Levels touch alerts (server-side, one per symbol + timeframe)
let absAlerts = []; // Absorption alerts (server-side, one per symbol + timeframe)
let view = 'chart';

// ---------------------------------------------------------------- output

const out = $('#out');
function print(text, cls) {
  for (const line of String(text).split('\n')) out.append(el('div', cls, line));
  while (out.childElementCount > 80) out.firstChild.remove();
  out.scrollTop = out.scrollHeight;
}
const ok = (text) => print(text, 'ok');
const fail = (text) => print(text, 'err');

// ---------------------------------------------------------------- websocket

let ws;
let wsAttempt = 0;
let wasOpen = false;
const send = (msg) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); };
const sendQuotes = () => send({ op: 'quotes', symbols: watchlist.map((s) => s.symbol) });

const chart = createChartView({
  container: $('#chart'),
  legend: $('#legend'),
  head: $('#chart-head'),
  subscribe: (symbol, tf, kind) => send({ op: 'sub', symbol, tf, kind }),
  unsubscribe: (symbol, tf, kind) => send({ op: 'unsub', symbol, tf, kind }),
  onDrawingsChange: () => drawUi.render(),
  // Logged in: drawings sync through the server so every device shows the same.
  drawingRemote: () => (config.owner && token ? {
    get: (symbol) => authApi(`/api/drawings?symbol=${encodeURIComponent(symbol)}`),
    post: (symbol, changes) => authApi(`/api/drawings?symbol=${encodeURIComponent(symbol)}`, { method: 'POST', body: JSON.stringify(changes) }),
  } : null),
  footprintSymbols: config.footprint ?? [],
  depthSymbols: config.depth ?? [],
});
let indicatorSettings = store.get('indicatorSettings', {}); // id -> { input key: value }, per device
chart.setSettings(indicatorSettings);
chart.setIndicators(store.get('indicators', ['sma20']));
chart.setMode(store.get('chartMode', 'candle'));
chart.setRowSize(store.get('rowSize', 'auto'));
const drawUi = createDrawingUi({ rail: $('#rail'), bar: $('#draw-bar'), dialog: $('#draw-dlg'), drawings: chart.drawings, print });
let railShown = store.get('drawRail', matchMedia('(min-width: 761px)').matches); // phones: open with ✎ GAMBAR
$('#rail').hidden = !railShown;

function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => {
    wsAttempt = 0;
    setStatus(true);
    sendQuotes();
    if (chart.state.symbol) {
      if (wasOpen) chart.reload().catch(() => {}); // cover bars missed while offline
      else chart.resubscribe();
    }
    wasOpen = true;
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === 'bar') chart.onBar(m.symbol, m.tf, m.bar);
    else if (m.type === 'footprint') chart.onFootprint(m.symbol, m.tf, m.bar);
    else if (m.type === 'depth') chart.onDepth(m.data);
    else if (m.type === 'quote') onQuote(m.data);
    else if (m.type === 'quotes') m.data.forEach(onQuote);
  };
  ws.onclose = () => {
    setStatus(false);
    setTimeout(connect, Math.min(15_000, 500 * 2 ** wsAttempt++));
  };
}

function setStatus(live) {
  $('#status').textContent = live ? 'LIVE' : 'OFFLINE';
  $('#status').classList.toggle('live', live);
}

// ---------------------------------------------------------------- symbols + chart

async function resolveSymbol(text) {
  const q = cleanSymbol(text);
  if (!q) throw new Error('SIMBOL KOSONG');
  if (known.has(q)) return known.get(q);
  const list = await getJson(`/api/search?q=${encodeURIComponent(q)}`);
  remember(...list);
  const hit = list.find((s) => s.symbol === q) ?? list[0];
  if (!hit) throw new Error(`SIMBOL ${q} TIDAK DITEMUKAN`);
  return hit;
}

async function openChart(symbol, tf = chart.state.tf) {
  const info = await resolveSymbol(symbol);
  setView('chart');
  store.set('last', { symbol: info.symbol, tf });
  history.replaceState(null, '', `?symbol=${info.symbol}&tf=${tf}`);
  document.title = `${info.symbol} ${tf.toUpperCase()} · Terminal`;
  chart.setAlerts(alerts);
  const pending = chart.select(info, tf);
  renderWatch();
  renderToolbar();
  drawUi.render();
  await pending;
  return info;
}

// ---------------------------------------------------------------- chart toolbar (click instead of typing)

const toolbar = $('#toolbar');
const pop = $('#pop');
let popName = null; // which popover is open: 'symbol' | 'ind' | 'alert' | 'row'

function tbButton(label, onclick, active = false) {
  const b = el('button', active ? 'on' : '', label);
  b.type = 'button';
  b.onclick = () => Promise.resolve(onclick()).catch((e) => fail(e.message));
  return b;
}

function renderToolbar() {
  const { symbol, tf, info } = chart.state;
  const watched = watchlist.some((w) => w.symbol === symbol);
  toolbar.replaceChildren(
    tbButton(`${info ? pairName(info) : 'SIMBOL'} ▾`, () => togglePop('symbol', symbolPop), popName === 'symbol'),
    el('span', 'sep'),
    ...TFS.map((t) => tbButton(t.toUpperCase(), () => openChart(symbol, t), t === tf)),
    el('span', 'sep'),
    tbButton('▦ FOOTPRINT', toggleFootprint, chart.mode() === 'footprint'),
    ...(chart.mode() === 'footprint' ? [tbButton(`ROW ${rowLabel(chart.rowSize())} ▾`, () => togglePop('row', rowPop), popName === 'row')] : []),
    el('span', 'sep'),
    tbButton('INDIKATOR ▾', () => togglePop('ind', indicatorPop), popName === 'ind'),
    tbButton(`${watched ? '★' : '☆'} WATCHLIST`, toggleWatch, watched),
    tbButton('+ ALERT', () => togglePop('alert', alertPop), popName === 'alert'),
    el('span', 'sep'),
    tbButton('✎ GAMBAR', toggleRail, railShown),
  );
}

function toggleFootprint() {
  const next = chart.mode() === 'footprint' ? 'candle' : 'footprint';
  chart.setMode(next);
  store.set('chartMode', next);
  renderToolbar();
  const list = config.footprint ?? [];
  if (next === 'footprint' && !list.includes(chart.state.symbol)) {
    print(list.length ? `FOOTPRINT DIREKAM UNTUK: ${list.join(', ')}` : 'FOOTPRINT MATI DI SERVER (FOOTPRINT_SYMBOLS KOSONG)');
  }
}

const rowLabel = (row) => (row === 'auto' ? 'AUTO' : `×${row}`);

// Footprint row height: AUTO follows the zoom, otherwise a fixed multiple of the server's price step.
function rowPop() {
  const step = chart.footprintStep();
  return [
    el('div', 'pop-title', 'TINGGI BARIS FOOTPRINT'),
    ...ROW_SIZES.map((row) => popRow(
      `${row === chart.rowSize() ? '● ' : ''}${rowLabel(row)}`,
      row === 'auto' ? 'IKUT ZOOM' : step ? `${Number((step * row).toPrecision(12))} PER BARIS` : '',
      () => { chart.setRowSize(row); store.set('rowSize', row); closePop(); },
    )),
  ];
}

// Drawing tool rail (left of the chart); shown by default on wide screens.
function toggleRail() {
  railShown = !railShown;
  store.set('drawRail', railShown);
  $('#rail').hidden = !railShown;
  renderToolbar();
}

function togglePop(name, build) {
  if (popName === name) { closePop(); return; }
  popName = name;
  pop.replaceChildren(...build());
  pop.hidden = false;
  renderToolbar();
  // Focus inside the click handler itself: iOS only opens the keyboard for a focus during the tap.
  const field = pop.querySelector('input');
  field?.focus();
  field?.select();
}

function closePop() {
  if (!popName) return;
  popName = null;
  pop.hidden = true;
  pop.replaceChildren();
  renderToolbar();
}
document.addEventListener('pointerdown', (e) => {
  if (popName && !pop.contains(e.target) && !toolbar.contains(e.target)) closePop();
});

function popRow(main, side, onclick) {
  const b = el('button', 'pop-row');
  b.type = 'button';
  b.append(el('span', '', main), el('span', 'dim', side));
  b.onclick = () => Promise.resolve(onclick()).catch((e) => fail(e.message));
  return b;
}

// Search box + results; empty box lists the watchlist.
function symbolPop() {
  const box = el('input');
  box.placeholder = 'CARI: BTC, PEPE, SOL/IDR';
  box.setAttribute('aria-label', 'Cari simbol');
  box.setAttribute('autocapitalize', 'characters');
  box.autocomplete = 'off';
  box.spellcheck = false;
  const list = el('div');
  const show = (items) => list.replaceChildren(...items.map((s) => popRow(s.symbol, s.symbol.endsWith('.P') ? 'PERPETUAL' : 'SPOT', () => {
    closePop();
    return openChart(s.symbol);
  })));
  let timer;
  let my = 0;
  box.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const q = cleanSymbol(box.value);
      const n = ++my;
      const items = q ? await getJson(`/api/search?q=${encodeURIComponent(q)}`).catch(() => []) : watchlist;
      if (n !== my) return;
      remember(...items);
      show(items);
    }, 150);
  };
  box.onkeydown = (e) => { if (e.key === 'Enter') list.querySelector('button')?.click(); };
  show(watchlist);
  return [box, list];
}

function indicatorPop() {
  const on = new Set(chart.enabledIds());
  const rows = [];
  for (const ind of INDICATORS) {
    if (ind === INDICATORS.find((i) => i.draw)) rows.push(el('div', 'pop-title', 'ORDER FLOW'));
    const row = popRow(`${on.has(ind.id) ? '■' : '□'} ${ind.label}`, ind.cmd, () => {
      setIndicator(ind, !on.has(ind.id));
      pop.replaceChildren(...indicatorPop());
    });
    row.setAttribute('aria-pressed', String(on.has(ind.id)));
    const line = el('div', 'pop-line');
    line.append(row);
    if (ind.inputs) {
      const set = el('button', 'pop-set', 'SET');
      set.type = 'button';
      set.title = `Setting ${ind.label}`;
      set.onclick = () => pop.replaceChildren(...settingsPop(ind));
      line.append(set);
    }
    rows.push(line);
  }
  return [el('div', 'pop-title', 'INDIKATOR'), ...rows];
}

// One field per script input; TERAPKAN saves (per device) and redraws, DEFAULT restores the script values.
function settingsPop(ind) {
  const current = inputValues(ind, indicatorSettings[ind.id]);
  const form = el('form', 'pop-form');
  const fields = ind.inputs.map((inp) => {
    let field;
    if (inp.options) {
      field = el('select');
      for (const o of inp.options) field.append(new Option(o, o));
      field.value = current[inp.key];
    } else if (inp.bool) {
      field = el('input');
      field.type = 'checkbox';
      field.checked = current[inp.key];
    } else {
      field = el('input');
      field.inputMode = 'decimal';
      field.value = String(current[inp.key]);
    }
    field.setAttribute('aria-label', inp.label);
    form.append(el('span', 'dim', inp.label), field);
    return [inp, field];
  });
  const reset = el('button', '', 'DEFAULT');
  reset.type = 'button';
  form.append(el('button', '', 'TERAPKAN'), reset);
  form.onsubmit = (e) => {
    e.preventDefault();
    try {
      saveSettings(ind, Object.fromEntries(fields.map(([inp, field]) => [inp.key, readInput(inp, field)])));
      ok(`${ind.label}: SETTING DITERAPKAN`);
    } catch (err) {
      fail(err.message);
    }
  };
  reset.onclick = () => {
    saveSettings(ind, null);
    pop.replaceChildren(...settingsPop(ind));
    ok(`${ind.label}: SETTING DEFAULT`);
  };
  const back = popRow('← INDIKATOR', '', () => pop.replaceChildren(...indicatorPop()));
  return [
    back, el('div', 'pop-title', `SETTING ${ind.label}`), form,
    ...(ind.footprint ? [imbAlertRow(ind)] : []), ...(ind.id === 'absorb' ? absAlertPop(ind) : []),
  ];
}

const settingsOf = (id) => { const ind = INDICATORS.find((i) => i.id === id); return inputValues(ind, indicatorSettings[id]); };
const absModes = (s) => [s.heavy && 'HEAVY', s.zone && `ZONA ${s.zoneTf.toUpperCase()}`].filter(Boolean).join(' + ');

// Push alert on heavy absorption (HA) of this chart's symbol, evaluated on the server with the Absorption, Imbalance
// and HVN settings saved at the moment it is stored. HEAVY: every HA; ZONA: an HA at an imbalance zone or HVN of
// the zone timeframe (imbalance only on recorded symbols). Both on: every HA, the ones at a zone say so.
function absAlertPop(ind) {
  const { symbol, tf, info } = chart.state;
  const form = el('form', 'pop-form');
  const select = (label, value) => {
    const field = el('select');
    for (const t of TFS) field.append(new Option(t.toUpperCase(), t));
    field.value = value;
    field.setAttribute('aria-label', label);
    form.append(el('span', 'dim', label), field);
    return field;
  };
  const check = (label, checked) => {
    const field = el('input');
    field.type = 'checkbox';
    field.checked = checked;
    field.setAttribute('aria-label', label);
    form.append(el('span', 'dim', label), field);
    return field;
  };
  const tfField = select('TIMEFRAME ABSORPTION', tf);
  const on = () => absAlerts.find((a) => a.symbol === symbol && a.tf === tfField.value);
  const heavy = check('MODE HEAVY: SEMUA HA', on()?.settings.heavy ?? true);
  const zone = check('MODE ZONA: HA DI IMBALANCE / HVN', on()?.settings.zone ?? false);
  const zoneTf = select('TIMEFRAME ZONA', on()?.settings.zoneTf ?? tf);
  tfField.onchange = () => {
    const s = on()?.settings;
    if (s) [heavy.checked, zone.checked, zoneTf.value] = [s.heavy, s.zone, s.zoneTf ?? tfField.value];
  };
  form.append(el('button', '', 'SIMPAN ALERT (SETTING SAAT INI)'));
  form.onsubmit = (e) => {
    e.preventDefault();
    (async () => {
      if (!config.owner) throw new Error('ADMIN_TOKEN BELUM DISET DI SERVER');
      if (!token) throw new Error('LOGIN DULU');
      if (!heavy.checked && !zone.checked) throw new Error('PILIH MODE: HEAVY, ZONA, ATAU KEDUANYA');
      const body = {
        symbol, tf: tfField.value, heavy: heavy.checked, zone: zone.checked, zoneTf: zoneTf.value,
        absorption: settingsOf(ind.id), imbalance: settingsOf('imbalance'), hvn: settingsOf('hvn'),
      };
      const a = await authApi('/api/absorption-alerts', { method: 'POST', body: JSON.stringify(body) });
      ok(`ALERT ABSORPTION ${pairName(info)} ${a.tf.toUpperCase()}: ${absModes(a.settings)}`);
      await refreshAlerts();
      if (popName) pop.replaceChildren(...settingsPop(ind));
    })().catch((err) => fail(err.message));
  };
  const rows = absAlerts.filter((a) => a.symbol === symbol).map((a) => popRow(
    `ALERT ABS ${a.tf.toUpperCase()}: ${absModes(a.settings)}`, 'KLIK = HAPUS', async () => {
      await removeAbsAlert(a);
      if (popName) pop.replaceChildren(...settingsPop(ind));
    },
  ));
  return [el('div', 'pop-title', `ALERT ABSORPTION ${pairName(info)}`), form, ...rows];
}

async function removeAbsAlert(a) {
  await authApi(`/api/absorption-alerts/${a.id}`, { method: 'DELETE' });
  ok(`ALERT ABSORPTION ${a.symbol} ${a.tf.toUpperCase()} DIHAPUS`);
  await refreshAlerts();
}

// Push alert when the price touches an open zone of this chart's symbol and timeframe, evaluated on the server
// with the settings saved at the moment it is turned on.
function imbAlertRow(ind) {
  const { symbol, tf, info } = chart.state;
  if (!(config.footprint ?? []).includes(symbol)) return el('div', 'pop-title', 'ALERT: SIMBOL INI TIDAK DIREKAM');
  const name = `${pairName(info)} ${tf.toUpperCase()}`;
  const on = imbAlerts.find((a) => a.symbol === symbol && a.tf === tf);
  return popRow(`ALERT SENTUH ZONA ${name}: ${on ? 'AKTIF' : 'MATI'}`, on ? 'KLIK = MATIKAN' : 'KLIK = AKTIFKAN', async () => {
    if (!config.owner) throw new Error('ADMIN_TOKEN BELUM DISET DI SERVER');
    if (!token) throw new Error('LOGIN DULU');
    if (on) await authApi(`/api/imbalance-alerts/${on.id}`, { method: 'DELETE' });
    else {
      const settings = inputValues(ind, indicatorSettings[ind.id]);
      await authApi('/api/imbalance-alerts', { method: 'POST', body: JSON.stringify({ symbol, tf, settings }) });
    }
    ok(`ALERT IMBALANCE ${name} ${on ? 'DIMATIKAN' : 'AKTIF (SETTING SAAT INI)'}`);
    await refreshAlerts();
    if (popName) pop.replaceChildren(...settingsPop(ind));
  });
}

async function removeImbAlert(a) {
  await authApi(`/api/imbalance-alerts/${a.id}`, { method: 'DELETE' });
  ok(`ALERT IMBALANCE ${a.symbol} ${a.tf.toUpperCase()} DIHAPUS`);
  await refreshAlerts();
}

// Numbers accept 1.5M / 100K like the command line; out-of-range values are refused, not clamped.
function readInput(inp, field) {
  if (inp.options) return field.value;
  if (inp.bool) return field.checked;
  const v = parseNumber(field.value);
  const lo = inp.min ?? 0;
  const hi = inp.max ?? Infinity;
  if (v == null || v < lo || v > hi || (inp.int && !Number.isInteger(v))) {
    throw new Error(`${inp.label}: ${inp.int ? 'BILANGAN BULAT' : 'ANGKA'} ${hi === Infinity ? `≥ ${lo}` : `${lo}–${hi}`}`);
  }
  return v;
}

function saveSettings(ind, next) {
  indicatorSettings = { ...indicatorSettings };
  if (next) indicatorSettings[ind.id] = next; else delete indicatorSettings[ind.id];
  store.set('indicatorSettings', indicatorSettings);
  chart.setSettings(indicatorSettings);
}

function setIndicator(ind, turnOn) {
  const ids = new Set(chart.enabledIds());
  if (turnOn) ids.add(ind.id); else ids.delete(ind.id);
  chart.setIndicators([...ids]);
  store.set('indicators', [...ids]);
}

function toggleWatch() {
  const { info } = chart.state;
  if (!info) return;
  if (watchlist.some((w) => w.symbol === info.symbol)) setWatchlist(watchlist.filter((w) => w.symbol !== info.symbol));
  else if (watchlist.length >= MAX_WATCHLIST) throw new Error(`WATCHLIST MAKS ${MAX_WATCHLIST}`);
  else setWatchlist([...watchlist, info]);
}

// Price prefilled with the last price; the server picks the direction.
function alertPop() {
  if (!config.owner) return [el('div', 'pop-title', 'ALERT MATI: ISI ADMIN_TOKEN DI .env SERVER')];
  if (!token) {
    return [el('div', 'pop-title', 'ALERT BUTUH ADMIN TOKEN'), actionButton('LOGIN', () => { closePop(); login(); })];
  }
  const { info } = chart.state;
  if (!info) return [el('div', 'pop-title', 'BUKA SIMBOL DULU')];
  const form = el('form', 'pop-form');
  const price = el('input');
  price.inputMode = 'decimal';
  price.setAttribute('aria-label', 'Harga');
  price.value = chart.lastPrice() == null ? '' : fmtPrice(info.tickSize, chart.lastPrice());
  const note = el('input');
  note.maxLength = 200;
  note.placeholder = 'OPSIONAL';
  note.setAttribute('aria-label', 'Catatan');
  const submit = el('button', '', `BUAT ALERT ${info.symbol}`);
  form.append(el('span', 'dim', 'HARGA'), price, el('span', 'dim', 'CATATAN'), note, submit);
  form.onsubmit = (e) => {
    e.preventDefault();
    createAlert(info.symbol, parseNumber(price.value), note.value.trim()).then(closePop).catch((err) => fail(err.message));
  };
  return [form];
}

// ---------------------------------------------------------------- views

const tabs = [...document.querySelectorAll('.tabs button')];
tabs.forEach((b) => { b.onclick = () => setView(b.dataset.view); });

function setView(name) {
  view = name;
  for (const v of VIEWS) $(`#view-${v}`).hidden = v !== name;
  for (const b of tabs) {
    if (b.dataset.view === name) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  if (name === 'screen') loadScreen();
  if (name === 'alert') renderAlertView();
  if (name === 'watch') renderWatch();
}

function cell(content, cls) {
  const td = el('td', cls);
  td.append(content ?? '');
  return td;
}

function headRow(table, labels) {
  const thead = el('thead');
  const tr = el('tr');
  for (const [label, cls] of labels) tr.append(el('th', cls, label));
  thead.append(tr);
  table.replaceChildren(thead, el('tbody'));
  return table.tBodies[0];
}

// ---------------------------------------------------------------- watchlist (side panel + F4)

const quoteCells = new Map(); // symbol -> [{ last, chg, high, low, vol }]

function renderWatch() {
  quoteCells.clear();
  const track = (symbol, cells) => quoteCells.set(symbol, [...(quoteCells.get(symbol) ?? []), cells]);

  const side = headRow($('#side-watch'), [['SYM'], ['LAST'], ['CHG%']]);
  const full = headRow($('#watch-table'), [['SYM'], ['LAST'], ['CHG%'], ['HIGH', 'opt'], ['LOW', 'opt'], ['VOL 24J'], ['']]);
  for (const s of watchlist) {
    const selected = s.symbol === chart.state.symbol;
    const a = { last: el('td'), chg: el('td') };
    const sideRow = el('tr', selected ? 'sel' : '');
    sideRow.append(cell(s.symbol), a.last, a.chg);
    sideRow.onclick = () => openChart(s.symbol).catch((e) => fail(e.message));
    side.append(sideRow);
    track(s.symbol, a);

    const b = { last: el('td'), chg: el('td'), high: el('td', 'opt'), low: el('td', 'opt'), vol: el('td') };
    const del = el('button', 'x', '×');
    del.title = `Hapus ${s.symbol}`;
    del.setAttribute('aria-label', del.title);
    del.onclick = (e) => { e.stopPropagation(); setWatchlist(watchlist.filter((w) => w.symbol !== s.symbol)); };
    const fullRow = el('tr', selected ? 'sel' : '');
    fullRow.append(cell(s.symbol), b.last, b.chg, b.high, b.low, b.vol, cell(del));
    fullRow.onclick = () => openChart(s.symbol).catch((e) => fail(e.message));
    full.append(fullRow);
    track(s.symbol, b);
  }
  for (const q of quotes.values()) onQuote(q);
}

function onQuote(q) {
  quotes.set(q.symbol, q);
  const info = known.get(q.symbol);
  if (!info) return;
  const change = ((q.price - q.open) / q.open) * 100;
  for (const c of quoteCells.get(q.symbol) ?? []) {
    c.last.textContent = fmtPrice(info.tickSize, q.price);
    c.chg.textContent = fmtPct(change);
    c.chg.className = change >= 0 ? 'up' : 'down';
    if (c.high) c.high.textContent = fmtPrice(info.tickSize, q.high);
    if (c.low) c.low.textContent = fmtPrice(info.tickSize, q.low);
    if (c.vol) c.vol.textContent = fmtCompact(q.quoteVolume);
  }
}

function setWatchlist(list) {
  watchlist = list.slice(0, MAX_WATCHLIST);
  store.set('watchlist', watchlist);
  renderWatch();
  renderToolbar();
  sendQuotes();
}

// ---------------------------------------------------------------- screener (F2)

const SORT_KEYS = { SYM: 'symbol', LAST: 'price', CHG: 'changePct', HIGH: 'high', LOW: 'low', VOL: 'quoteVolume', TRADES: 'trades' };
const screen = {
  quote: store.get('screen.quote', 'USDT'), sort: 'quoteVolume', dir: -1, filter: '', minVol: 0, data: null,
};

// Controls bar: the two button groups re-render, the filter input stays put so typing keeps focus.
const MINVOLS = [[0, 'SEMUA'], [1e5, '100K'], [1e6, '1M'], [1e7, '10M'], [1e8, '100M']];
const screenQuotes = el('span', 'group');
const screenMinVol = el('span', 'group');
const filterInput = el('input');
filterInput.placeholder = 'FILTER';
filterInput.setAttribute('aria-label', 'Filter simbol');
filterInput.setAttribute('autocapitalize', 'characters');
filterInput.autocomplete = 'off';
filterInput.spellcheck = false;
filterInput.oninput = () => { screen.filter = filterInput.value; renderScreen(); };
$('#screen-bar').append(
  el('span', 'dim', 'QUOTE'), screenQuotes, el('span', 'sep'), filterInput, el('span', 'sep'), el('span', 'dim', 'MIN VOL'), screenMinVol,
);

async function loadScreen() {
  try {
    screen.data = await getJson(`/api/screener?quote=${encodeURIComponent(screen.quote)}`);
    renderScreen();
  } catch (e) {
    fail(`SCREENER GAGAL: ${e.message}`);
  }
}
setInterval(() => { if (view === 'screen') loadScreen(); }, 60_000);

function setSort(key) {
  screen.dir = screen.sort === key ? -screen.dir : key === 'symbol' ? 1 : -1;
  screen.sort = key;
  renderScreen();
}

function renderScreen() {
  const data = screen.data;
  if (!data) return;
  const f = cleanSymbol(screen.filter);
  const k = screen.sort;
  const rows = data.rows
    .filter((r) => r.quoteVolume >= screen.minVol && (!f || r.symbol.includes(f)))
    .sort((a, b) => (k === 'symbol' ? a.symbol.localeCompare(b.symbol) : a[k] - b[k]) * screen.dir);
  const time = data.updatedAt ? new Date(data.updatedAt).toLocaleTimeString('en-GB') : '—';
  $('#screen-head').textContent = `${screen.quote} · ${rows.length}/${data.rows.length} PAIR · ${time} · KLIK JUDUL KOLOM UNTUK URUT`;
  const shown = [...new Set([...(data.quotes ?? []).slice(0, 8), screen.quote])];
  screenQuotes.replaceChildren(...shown.map((q) => tbButton(q, () => {
    screen.quote = q;
    store.set('screen.quote', q);
    return loadScreen();
  }, q === screen.quote)));
  screenMinVol.replaceChildren(...MINVOLS.map(([v, label]) => tbButton(label, () => {
    screen.minVol = v;
    renderScreen();
  }, v === screen.minVol)));
  if (document.activeElement !== filterInput) filterInput.value = screen.filter;

  const table = $('#screen-table');
  const thead = el('thead');
  const tr = el('tr');
  for (const [label, key, cls] of [['SYM', 'symbol'], ['LAST', 'price'], ['CHG%', 'changePct'], ['HIGH', 'high', 'opt'],
    ['LOW', 'low', 'opt'], ['VOL 24J', 'quoteVolume'], ['TRADES', 'trades', 'opt']]) {
    const th = el('th', cls);
    const b = el('button', '', label);
    b.onclick = () => setSort(key);
    th.append(b);
    if (key === k) th.setAttribute('aria-sort', screen.dir < 0 ? 'descending' : 'ascending');
    tr.append(th);
  }
  thead.append(tr);
  const tbody = el('tbody');
  for (const r of rows) {
    const row = el('tr');
    row.append(
      cell(r.symbol),
      cell(fmtPrice(r.tickSize, r.price)),
      cell(fmtPct(r.changePct), r.changePct >= 0 ? 'up' : 'down'),
      cell(fmtPrice(r.tickSize, r.high), 'opt'),
      cell(fmtPrice(r.tickSize, r.low), 'opt'),
      cell(fmtCompact(r.quoteVolume)),
      cell(fmtCompact(r.trades), 'opt'),
    );
    row.onclick = () => { remember(r); openChart(r.symbol).catch((e) => fail(e.message)); };
    tbody.append(row);
  }
  table.replaceChildren(thead, tbody);
}

// ---------------------------------------------------------------- alerts (F3 + side panel)

async function authApi(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) {
    token = '';
    store.set('adminToken', '');
    throw new Error('TOKEN DITOLAK, JALANKAN LOGIN');
  }
  if (!res.ok) throw new Error(String(body.error ?? `HTTP ${res.status}`).toUpperCase());
  return body;
}

async function refreshAlerts() {
  if (!config.owner || !token) [alerts, imbAlerts, absAlerts] = [[], [], []];
  else {
    try {
      [alerts, imbAlerts, absAlerts] = await Promise.all(
        [authApi('/api/alerts'), authApi('/api/imbalance-alerts'), authApi('/api/absorption-alerts')],
      );
    } catch (e) { fail(e.message); }
  }
  chart.setAlerts(alerts);
  renderSideAlerts();
  if (view === 'alert') renderAlertView();
}
setInterval(refreshAlerts, 30_000);

const arrow = (a) => (a.op === 'above' ? '≥' : '≤');

function renderSideAlerts() {
  const lines = [
    ...alerts.filter((a) => !a.triggered_at).map((a) => `#${a.id} ${a.symbol} ${arrow(a)} ${a.price}`),
    ...imbAlerts.map((a) => `IMB ${a.symbol} ${a.tf.toUpperCase()}`),
    ...absAlerts.map((a) => `ABS ${a.symbol} ${a.tf.toUpperCase()} ${absModes(a.settings)}`),
  ];
  $('#side-alerts').textContent = !config.owner ? 'MATI (ADMIN_TOKEN)'
    : !token ? 'LOGIN UNTUK MELIHAT'
      : lines.length ? lines.join('\n') : 'TIDAK ADA';
}

function actionButton(label, fn) {
  const b = el('button', '', label);
  b.onclick = () => Promise.resolve(fn()).catch((e) => fail(e.message));
  return b;
}

async function renderAlertView() {
  if (!config.owner) {
    $('#notif-line').textContent = 'ALERT DAN NOTIFIKASI MATI: ISI ADMIN_TOKEN DI .env SERVER';
    $('#notif-actions').replaceChildren();
    $('#alert-table').replaceChildren();
    return;
  }
  let devices = '';
  if (token) {
    try { devices = ` · PERANGKAT TERDAFTAR ${(await authApi('/api/push/devices')).length}`; } catch { /* shown elsewhere */ }
  }
  $('#notif-line').textContent = `TOKEN ${token ? 'OK' : 'BELUM ADA'} · NOTIFIKASI ${await notifStatus()}${devices}`;
  $('#notif-actions').replaceChildren(
    token ? actionButton('LOGOUT', logout) : actionButton('LOGIN', login),
    actionButton('AKTIFKAN NOTIFIKASI', notifOn),
    actionButton('TES NOTIFIKASI', notifTest),
    actionButton('MATIKAN DI PERANGKAT INI', notifOff),
  );

  const tbody = headRow($('#alert-table'), [['ID'], ['SYM'], ['ARAH'], ['HARGA'], ['CATATAN', 'opt'], ['STATUS'], ['']]);
  for (const a of alerts) {
    const del = el('button', 'x', '×');
    del.title = `Hapus alert #${a.id}`;
    del.setAttribute('aria-label', del.title);
    del.onclick = (e) => { e.stopPropagation(); removeAlert(a.id).catch((err) => fail(err.message)); };
    const status = a.triggered_at
      ? `KENA ${new Date(a.triggered_at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })} @ ${a.triggered_price}`
      : 'AKTIF';
    const row = el('tr', a.triggered_at ? 'done' : '');
    row.append(cell(`#${a.id}`), cell(a.symbol), cell(arrow(a)), cell(String(a.price)), cell(a.note, 'left opt'), cell(status), cell(del));
    row.onclick = () => openChart(a.symbol).catch((e) => fail(e.message));
    tbody.append(row);
  }
  for (const a of imbAlerts) {
    const del = el('button', 'x', '×');
    del.title = `Hapus alert Imbalance ${a.symbol} ${a.tf}`;
    del.setAttribute('aria-label', del.title);
    del.onclick = (e) => { e.stopPropagation(); removeImbAlert(a).catch((err) => fail(err.message)); };
    const s = a.settings;
    const row = el('tr');
    row.append(
      cell(`IMB #${a.id}`), cell(a.symbol), cell('SENTUH'), cell(a.tf.toUpperCase()),
      cell(`RATIO ${s.ratio}% · RANGE ${s.range} · TICK ${s.ticks || 'AUTO'}`, 'left opt'), cell(`AKTIF · ${a.open} ZONA`), cell(del),
    );
    row.onclick = () => openChart(a.symbol, a.tf).catch((e) => fail(e.message));
    tbody.append(row);
  }
  for (const a of absAlerts) {
    const del = el('button', 'x', '×');
    del.title = `Hapus alert Absorption ${a.symbol} ${a.tf}`;
    del.setAttribute('aria-label', del.title);
    del.onclick = (e) => { e.stopPropagation(); removeAbsAlert(a).catch((err) => fail(err.message)); };
    const s = a.settings.absorption;
    const row = el('tr');
    row.append(
      cell(`ABS #${a.id}`), cell(a.symbol), cell(absModes(a.settings)), cell(a.tf.toUpperCase()),
      cell(`HEAVY ≥ ${s.heavyMult}× · RANGE ≤ ${s.rangeMax}× ATR · |DELTA| ≥ ${s.deltaMin}`, 'left opt'), cell('AKTIF'), cell(del),
    );
    row.onclick = () => openChart(a.symbol, a.tf).catch((e) => fail(e.message));
    tbody.append(row);
  }
}

async function createAlert(symbol, price, note) {
  if (!config.owner) throw new Error('ADMIN_TOKEN BELUM DISET DI SERVER');
  if (!token) throw new Error('LOGIN DULU');
  if (price == null) throw new Error('HARGA TIDAK VALID');
  const a = await authApi('/api/alerts', { method: 'POST', body: JSON.stringify({ symbol, price, note }) });
  ok(`ALERT #${a.id} ${a.symbol} ${arrow(a)} ${a.price} DIBUAT`);
  await refreshAlerts();
}

async function removeAlert(id) {
  await authApi(`/api/alerts/${id}`, { method: 'DELETE' });
  ok(`ALERT #${id} DIHAPUS`);
  await refreshAlerts();
}

// ---------------------------------------------------------------- push notifications

const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch((e) => console.error('service worker:', e));
}

function deviceLabel() {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || isIos ? 'iPad'
    : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Linux';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : 'Safari';
  return `${os} ${browser}${standalone ? ' app' : ''}`;
}

const b64urlToBytes = (s) => {
  const b = atob((s + '='.repeat((4 - (s.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};
const sameKey = (buf, bytes) => buf && new Uint8Array(buf).every((v, i) => v === bytes[i]) && buf.byteLength === bytes.length;

async function notifStatus() {
  if (!pushSupported) return isIos && !standalone ? 'BUTUH HOME SCREEN (SHARE → ADD TO HOME SCREEN)' : 'TIDAK DIDUKUNG BROWSER INI';
  if (Notification.permission === 'denied') return 'DITOLAK (UBAH DI PENGATURAN)';
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) ? 'AKTIF DI PERANGKAT INI' : 'MATI';
}

async function notifOn() {
  if (!pushSupported) throw new Error(await notifStatus());
  if (!token) throw new Error('LOGIN DULU');
  // Permission must be requested first, while the tap still counts as a user gesture (iOS).
  if (await Notification.requestPermission() !== 'granted') throw new Error('IZIN NOTIFIKASI DITOLAK');
  const reg = await navigator.serviceWorker.ready;
  const key = b64urlToBytes((await getJson('/api/push/key')).publicKey);
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub.options.applicationServerKey, key)) { await sub.unsubscribe(); sub = null; }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await authApi('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: sub.toJSON(), label: deviceLabel() }) });
  ok(`NOTIFIKASI AKTIF: ${deviceLabel()}`);
  renderAlertView();
}

async function notifOff() {
  const reg = await navigator.serviceWorker?.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) { ok('NOTIFIKASI SUDAH MATI DI PERANGKAT INI'); return; }
  if (token) await authApi('/api/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint: sub.endpoint }) });
  await sub.unsubscribe();
  ok('NOTIFIKASI DIMATIKAN DI PERANGKAT INI');
  renderAlertView();
}

async function notifTest() {
  const r = await authApi('/api/push/test', { method: 'POST' });
  if (!r.devices) throw new Error('BELUM ADA PERANGKAT TERDAFTAR, JALANKAN NOTIF ON');
  ok(`TES DIKIRIM KE ${r.sent}/${r.devices} PERANGKAT`);
}

// ---------------------------------------------------------------- login (password-style prompt)

const input = $('#cmd');
let promptMode = null; // 'token' while asking for the admin token

function login() {
  if (!config.owner) throw new Error('ADMIN_TOKEN BELUM DISET DI SERVER');
  promptMode = 'token';
  input.type = 'password';
  input.setAttribute('autocapitalize', 'off');
  input.placeholder = 'ADMIN TOKEN (ENTER SIMPAN · ESC BATAL)';
  input.value = '';
  input.focus();
}

function endPrompt() {
  promptMode = null;
  input.type = 'text';
  input.setAttribute('autocapitalize', 'characters');
  input.placeholder = 'HELP untuk daftar perintah';
  input.value = '';
}

async function submitToken(value) {
  endPrompt();
  token = value.trim();
  store.set('adminToken', token);
  await authApi('/api/alerts'); // verify
  ok('LOGIN OK · GAMBAR TERSINKRON DENGAN SERVER');
  chart.drawings.syncAll();
  await refreshAlerts();
}

function logout() {
  token = '';
  store.set('adminToken', '');
  ok('LOGOUT');
  refreshAlerts();
}

// ---------------------------------------------------------------- commands

const HELP = `SEMUA BISA LEWAT KLIK: TOOLBAR DI ATAS CHART, TOMBOL DI F2/F3/F4. PERINTAH INI OPSIONAL.
PERINTAH
  <SIMBOL> [TF]            BUKA CHART: BTC · SOL/IDR · PEPE 15M
  1M 5M 15M 1H 4H 1D       GANTI TIMEFRAME (ATAU TF 4H)
  IND [${INDICATORS.map((i) => i.cmd).join('|')}]
                           NYALAKAN/MATIKAN INDIKATOR
  ADD <SIMBOL> · DEL <SIMBOL>  WATCHLIST
  ALERT [SIMBOL] <HARGA> [CATATAN]  ALERT (ARAH OTOMATIS)
  RM <ID>                  HAPUS ALERT
  SCREEN [QUOTE]           SCREENER: USDT, IDR, BTC, ...
  SORT SYM|LAST|CHG|HIGH|LOW|VOL|TRADES · FILTER <TEKS> · MINVOL <N>
  LOGIN · LOGOUT           ADMIN TOKEN UNTUK ALERT/NOTIFIKASI
  NOTIF ON|OFF|TEST        NOTIFIKASI PERANGKAT INI
  CHART · WATCH · ALERTS   PINDAH TAMPILAN · CLEAR
TOMBOL  F1-F4 TAMPILAN · / KE BARIS PERINTAH · ↑↓ RIWAYAT · ESC BATAL
GAMBAR  ✎ GAMBAR = RAIL ALAT · DEL HAPUS GAMBAR · CTRL+Z UNDO · CTRL+Y REDO · SHIFT = 45°`;

// "65000", "65,000.5", "1.5M", "100K"
function parseNumber(text) {
  const m = String(text ?? '').replace(/,/g, '').toUpperCase().match(/^(\d*\.?\d+)([KMB])?$/);
  if (!m) return null;
  return Number(m[1]) * ({ K: 1e3, M: 1e6, B: 1e9 }[m[2]] ?? 1);
}

async function setTf(text) {
  const tf = String(text ?? '').toLowerCase();
  if (!TFS.includes(tf)) throw new Error(`TIMEFRAME: ${TFS.join(' ').toUpperCase()}`);
  if (!chart.state.symbol) throw new Error('BUKA SIMBOL DULU');
  await openChart(chart.state.symbol, tf);
  ok(`${chart.state.symbol} ${tf.toUpperCase()}`);
}

const COMMANDS = {
  HELP: () => { out.classList.add('expanded'); print(HELP); },
  '?': () => COMMANDS.HELP(),
  CLEAR: () => out.replaceChildren(),
  CHART: () => setView('chart'),
  WATCH: () => setView('watch'),
  ALERTS: () => setView('alert'),
  TF: ([tf]) => setTf(tf),
  IND: ([name, state]) => {
    if (!name) {
      const on = new Set(chart.enabledIds());
      print(INDICATORS.map((i) => `${i.cmd.padEnd(5)} ${i.label.padEnd(14)} ${on.has(i.id) ? 'ON' : 'off'}`).join('\n'));
      return;
    }
    const ind = INDICATORS.find((i) => i.cmd === name.toUpperCase());
    if (!ind) throw new Error(`INDIKATOR: ${INDICATORS.map((i) => i.cmd).join(' ')}`);
    const turnOn = state ? state.toUpperCase() === 'ON' : !chart.enabledIds().includes(ind.id);
    setIndicator(ind, turnOn);
    ok(`${ind.label} ${turnOn ? 'ON' : 'OFF'}`);
  },
  ADD: async ([sym]) => {
    const info = await resolveSymbol(sym);
    if (watchlist.some((w) => w.symbol === info.symbol)) { ok(`${info.symbol} SUDAH ADA`); return; }
    if (watchlist.length >= MAX_WATCHLIST) throw new Error(`WATCHLIST MAKS ${MAX_WATCHLIST}`);
    setWatchlist([...watchlist, info]);
    ok(`${info.symbol} DITAMBAHKAN`);
  },
  DEL: async ([sym]) => {
    const info = await resolveSymbol(sym);
    if (!watchlist.some((w) => w.symbol === info.symbol)) throw new Error(`${info.symbol} TIDAK ADA DI WATCHLIST`);
    setWatchlist(watchlist.filter((w) => w.symbol !== info.symbol));
    ok(`${info.symbol} DIHAPUS`);
  },
  ALERT: async (args) => {
    if (!config.owner) throw new Error('ADMIN_TOKEN BELUM DISET DI SERVER');
    if (!token) throw new Error('LOGIN DULU');
    let symbol = chart.state.symbol;
    let rest = args;
    if (parseNumber(args[0]) == null) {
      symbol = (await resolveSymbol(args[0])).symbol;
      rest = args.slice(1);
    }
    const price = parseNumber(rest[0]);
    if (!symbol || price == null) throw new Error('FORMAT: ALERT [SIMBOL] <HARGA> [CATATAN]');
    await createAlert(symbol, price, rest.slice(1).join(' '));
  },
  RM: ([id]) => {
    if (!/^#?\d+$/.test(id ?? '')) throw new Error('FORMAT: RM <ID>');
    return removeAlert(id.replace('#', ''));
  },
  SCREEN: async ([quote]) => {
    if (quote) { screen.quote = quote.toUpperCase(); store.set('screen.quote', screen.quote); }
    setView('screen');
  },
  SORT: ([col]) => {
    const key = SORT_KEYS[(col ?? '').toUpperCase()];
    if (!key) throw new Error(`SORT: ${Object.keys(SORT_KEYS).join(' ')}`);
    if (view !== 'screen') setView('screen');
    setSort(key);
  },
  FILTER: (args) => {
    screen.filter = args[0] && args[0] !== '-' ? args.join('') : '';
    if (view !== 'screen') setView('screen'); else renderScreen();
  },
  MINVOL: ([n]) => {
    const v = parseNumber(n);
    if (v == null) throw new Error('FORMAT: MINVOL 1M');
    screen.minVol = v;
    if (view !== 'screen') setView('screen'); else renderScreen();
  },
  LOGIN: () => login(),
  LOGOUT: () => logout(),
  NOTIF: ([what]) => {
    const w = (what ?? '').toUpperCase();
    if (w === 'ON') return notifOn();
    if (w === 'OFF') return notifOff();
    if (w === 'TEST') return notifTest();
    return notifStatus().then((s) => print(`NOTIFIKASI ${s}`));
  },
};

async function run(line) {
  const parts = line.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return;
  out.classList.remove('expanded');
  print(`> ${line.trim()}`, 'echo');
  const head = parts[0].toUpperCase();
  const args = parts.slice(1);
  try {
    if (Object.hasOwn(COMMANDS, head)) await COMMANDS[head](args);
    else if (TFS.includes(head.toLowerCase())) await setTf(head);
    else {
      const tf = TFS.includes(args[0]?.toLowerCase()) ? args[0].toLowerCase() : chart.state.tf;
      const info = await openChart(head, tf);
      ok(`${info.symbol} ${tf.toUpperCase()}`);
    }
  } catch (e) {
    fail(e.message);
  }
}

const historyList = store.get('cmdHistory', []);
let historyPos = historyList.length;

$('#cmd-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const value = input.value;
  if (promptMode === 'token') { submitToken(value).catch((err) => fail(err.message)); return; }
  input.value = '';
  if (value.trim()) {
    historyList.push(value.trim());
    historyList.splice(0, historyList.length - 50);
    store.set('cmdHistory', historyList);
  }
  historyPos = historyList.length;
  run(value);
});

input.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (promptMode) endPrompt(); else input.value = '';
    out.classList.remove('expanded');
  } else if (!promptMode && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    historyPos = Math.max(0, Math.min(historyList.length, historyPos + (e.key === 'ArrowUp' ? -1 : 1)));
    input.value = historyList[historyPos] ?? '';
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && popName) { closePop(); return; }
  if (e.key === 'Escape' && chart.drawings.cancel()) return;
  const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement;
  if ((e.key === 'Delete' || e.key === 'Backspace') && !typing && chart.drawings.removeSelected()) {
    e.preventDefault();
    return;
  }
  // Arrows move the selected drawing: one bar left/right, one tick up/down (TradingView).
  const nudge = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key];
  if (nudge && !typing && chart.drawings.nudge(...nudge)) {
    e.preventDefault();
    return;
  }
  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && !typing && (key === 'z' || key === 'y')) {
    e.preventDefault();
    if (key === 'y' || e.shiftKey) chart.drawings.redo(); else chart.drawings.undo();
    return;
  }
  const target = { F1: 'chart', F2: 'screen', F3: 'alert', F4: 'watch' }[e.key];
  if (target) { e.preventDefault(); setView(target); return; }
  // "/" jumps to the command line, except while typing in any input (symbol search "SOL/IDR").
  if (e.key === '/' && !(e.target instanceof HTMLInputElement)) { e.preventDefault(); input.focus(); }
});

// ---------------------------------------------------------------- clock + start

const offset = -new Date().getTimezoneOffset() / 60;
const zone = `UTC${offset >= 0 ? '+' : ''}${offset}`;
const tick = () => { $('#clock').textContent = `${zone} ${new Date().toLocaleTimeString('en-GB')}`; };
tick();
setInterval(tick, 1000);

const params = new URLSearchParams(location.search);
const last = store.get('last', {});
const startTf = [params.get('tf'), last.tf].find((tf) => TFS.includes(tf)) ?? '1h';
const startSymbol = params.get('symbol') || last.symbol || watchlist[0]?.symbol || config.symbols[0].symbol;

setView('chart');
renderWatch();
renderToolbar();
connect();
refreshAlerts();
chart.drawings.syncAll(); // changes made here while offline or logged out
openChart(startSymbol, startTf)
  .catch(() => openChart(config.symbols[0].symbol, startTf))
  .catch((e) => fail(e.message));
if (matchMedia('(pointer: fine)').matches) input.focus();
print('TERMINAL SIAP · KLIK TOOLBAR DI ATAS CHART · PERINTAH KETIK OPSIONAL (HELP)');
