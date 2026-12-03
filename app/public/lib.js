// Small helpers shared by the chart and screener pages.
export const $ = (sel) => document.querySelector(sel);
export const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export async function getJson(url, options) {
  const res = await fetch(url, options);
  if (!res.ok) throw new Error(`${url} HTTP ${res.status}`);
  return res.json();
}

// Per-browser preferences; the page still works when storage is unavailable.
export const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
  },
};

// "BTC/USDT", or "BTC/USDT.P" for a perpetual (symbol BTCUSDT.P).
export const pairName = (info) => `${info.base}/${info.quote}${info.symbol.endsWith('.P') ? '.P' : ''}`;
// Symbol text as typed: letters, digits and the ".P" dot ("sol/idr" -> "SOLIDR", "btcusdt.p" -> "BTCUSDT.P").
export const cleanSymbol = (text) => String(text ?? '').toUpperCase().replace(/[^A-Z0-9.]/g, '');

// Exchange tick size -> price precision (TradingView equivalent: pricescale/minmov).
export function priceFormat(tickSize) {
  const minMove = Number(tickSize);
  return { type: 'price', precision: Math.max(0, Math.round(-Math.log10(minMove))), minMove };
}
export const fmtPrice = (tickSize, v) => v.toFixed(priceFormat(tickSize).precision);
export const fmtCompact = (v) => new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 }).format(v);
export const fmtPct = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
