// One-shot price alerts evaluated on the live 24h ticker.
// Delivered as Web Push to the owner's devices, plus Telegram when configured.
import * as db from './db.js';
import { tickerStream } from './binance.js';
import { HttpError, readJson, sendJson } from './http-util.js';

const MAX_ACTIVE_ALERTS = 200;

export function createAlerts({ stream, getSymbol, priceOf, owner, push, telegram }) {
  const active = new Map(); // symbol -> alert[]
  let activeCount = 0;

  function track(alert) {
    const list = active.get(alert.symbol) ?? [];
    if (!list.length) stream.acquire(tickerStream(alert.symbol));
    active.set(alert.symbol, [...list, alert]);
    activeCount++;
  }

  function untrack(alert) {
    const list = active.get(alert.symbol);
    if (!list?.some((a) => a.id === alert.id)) return false;
    const rest = list.filter((a) => a.id !== alert.id);
    activeCount--;
    if (rest.length) active.set(alert.symbol, rest);
    else {
      active.delete(alert.symbol);
      stream.release(tickerStream(alert.symbol));
    }
    return true;
  }

  async function sendTelegram(text) {
    if (!telegram.token || !telegram.chatId) return;
    try {
      const res = await fetch(`https://api.telegram.org/bot${telegram.token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: telegram.chatId, text }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) console.error('[alerts] Telegram HTTP', res.status, (await res.text()).slice(0, 200));
    } catch (err) {
      console.error('[alerts] Telegram send failed:', err.message);
    }
  }

  async function fire(alert, price) {
    if (!untrack(alert)) return; // synchronous removal: an alert fires at most once
    console.log(`[alerts] #${alert.id} ${alert.symbol} ${alert.op} ${alert.price} triggered at ${price}`);
    await db.markAlertTriggered(alert.id, price).catch((err) => console.error('[alerts] save failed:', err.message));
    const title = `${alert.symbol} ${alert.op === 'above' ? '≥' : '≤'} ${alert.price}`;
    const body = `Harga sekarang: ${price}${alert.note ? `\n${alert.note}` : ''}`;
    await notify({ title, body, url: `/?symbol=${alert.symbol}&tf=1h`, tag: `alert-${alert.id}` });
  }

  // Web Push to every registered device, plus Telegram when configured.
  async function notify({ title, body, url, tag }) {
    const [result] = await Promise.all([
      push.sendAll({ title, body, url, tag })
        .catch((err) => { console.error('[alerts] push failed:', err.message); return { sent: 0 }; }),
      sendTelegram(`🔔 ${title}\n${body}`),
    ]);
    if (!result.sent && !telegram.token) console.log('[alerts] no device received it:', title);
  }

  return {
    notify,
    async load() {
      for (const a of await db.activeAlerts()) track(a);
      if (activeCount) console.log(`[alerts] ${activeCount} active`);
    },

    onQuote(q) {
      const list = active.get(q.symbol);
      if (!list) return;
      for (const a of list) {
        if (a.op === 'above' ? q.price >= a.price : q.price <= a.price) fire(a, q.price);
      }
    },

    // GET /api/alerts, POST /api/alerts, DELETE /api/alerts/:id
    async handle(req, res, pathname) {
      owner.require(req);

      if (pathname === '/api/alerts' && req.method === 'GET') return sendJson(res, 200, await db.listAlerts());

      if (pathname === '/api/alerts' && req.method === 'POST') {
        const body = await readJson(req);
        const price = Number(body.price);
        const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) : '';
        if (!getSymbol(body.symbol)) throw new HttpError(400, 'unknown symbol');
        if (!Number.isFinite(price) || price <= 0) throw new HttpError(400, 'invalid price');
        let op = body.op;
        if (op == null) {
          // Direction from the current price: a target above it waits for a rise, below it for a fall.
          const now = priceOf(body.symbol);
          if (now == null) throw new HttpError(409, 'current price unknown, send op explicitly');
          op = price >= now ? 'above' : 'below';
        }
        if (op !== 'above' && op !== 'below') throw new HttpError(400, 'op must be above or below');
        if (activeCount >= MAX_ACTIVE_ALERTS) throw new HttpError(409, 'too many active alerts');
        const alert = await db.insertAlert({ symbol: body.symbol, op, price, note });
        track(alert);
        return sendJson(res, 201, alert);
      }

      const id = pathname.match(/^\/api\/alerts\/(\d+)$/)?.[1];
      if (id && req.method === 'DELETE') {
        const alert = await db.deleteAlert(id);
        if (!alert) throw new HttpError(404, 'not found');
        untrack(alert);
        return sendJson(res, 200, alert);
      }
      throw new HttpError(405, 'method not allowed');
    },
  };
}
