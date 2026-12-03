// Chart drawings shared by the owner's devices (public/drawings). One row per drawing; a device sends what it
// changed since its last sync (drawings to insert or replace, ids to remove) and gets the symbol's full list back.
//   GET  /api/drawings?symbol=BTCUSDT
//   POST /api/drawings?symbol=BTCUSDT  {upsert: [drawing], remove: [id]}
import * as db from './db.js';
import { HttpError, readJson, sendJson } from './http-util.js';

const MAX_BODY = 512 * 1024;
const MAX_DRAWING = 4096; // bytes of JSON per drawing
const ID = /^[A-Za-z0-9_-]{1,40}$/;

// Shape check only (the owner is the only writer): id, tool name, 1-10 numeric anchors, bounded size.
export function checkDrawing(d) {
  const ok = d && typeof d === 'object' && !Array.isArray(d)
    && typeof d.id === 'string' && ID.test(d.id)
    && typeof d.tool === 'string' && d.tool.length <= 30
    && Array.isArray(d.pts) && d.pts.length >= 1 && d.pts.length <= 10
    && d.pts.every((p) => Number.isFinite(p?.t) && Number.isFinite(p?.p))
    && JSON.stringify(d).length <= MAX_DRAWING;
  if (!ok) throw new HttpError(400, 'invalid drawing');
  return d;
}

export function createDrawingSync({ owner, isSymbol }) {
  return {
    async handle(req, res, url) {
      owner.require(req);
      const symbol = url.searchParams.get('symbol');
      if (!isSymbol(symbol)) throw new HttpError(400, 'unknown symbol');
      if (req.method === 'POST') {
        const body = await readJson(req, MAX_BODY);
        const upsert = (Array.isArray(body.upsert) ? body.upsert : []).map(checkDrawing);
        const remove = Array.isArray(body.remove) ? body.remove : [];
        if (!remove.every((id) => typeof id === 'string' && ID.test(id))) throw new HttpError(400, 'invalid id');
        await db.syncDrawings(symbol, upsert, remove);
      } else if (req.method !== 'GET') {
        throw new HttpError(405, 'method not allowed');
      }
      return sendJson(res, 200, await db.listDrawings(symbol));
    },
  };
}
