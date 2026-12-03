// Three-way merge for syncing drawings between devices (pure, shared with the unit tests). `base` is the
// server's list at this device's last sync; what changed locally since then is applied on top of the server's
// current list, so edits from both devices survive and a drawing deleted on one device disappears on the other.
// The same drawing edited on both: the later sync wins.

// Key-order independent JSON (PostgreSQL jsonb returns keys in its own order).
export const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  : x));

// Local changes since base: drawings added or changed, ids removed.
export function diff(base, local) {
  const was = new Map(base.map((d) => [d.id, canon(d)]));
  const now = new Set(local.map((d) => d.id));
  return {
    upsert: local.filter((d) => was.get(d.id) !== canon(d)),
    remove: base.filter((d) => !now.has(d.id)).map((d) => d.id),
  };
}

export const isEmpty = (changes) => !changes.upsert.length && !changes.remove.length;

// The server's list with local changes applied; new local drawings go last (painted on top).
export function merge(server, { upsert, remove }) {
  const gone = new Set(remove);
  const changed = new Map(upsert.map((d) => [d.id, d]));
  const out = server.filter((d) => !gone.has(d.id)).map((d) => changed.get(d.id) ?? d);
  const have = new Set(out.map((d) => d.id));
  return [...out, ...upsert.filter((d) => !have.has(d.id))];
}
