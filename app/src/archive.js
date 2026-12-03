// Binance public trade archives (https://data.binance.vision): one zip per symbol per UTC day holding a single
// aggTrades CSV. Published the next day. Used to backfill and to reconcile footprint history.
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import { marketOf } from './binance.js';

const BASE_URL = process.env.BINANCE_ARCHIVE_URL || 'https://data.binance.vision';

export class ArchiveMissing extends Error {}

function archiveUrl(id, day) {
  const symbol = id.endsWith('.P') ? id.slice(0, -2) : id;
  const path = marketOf(id) === 'perp' ? 'futures/um' : 'spot';
  return `${BASE_URL}/data/${path}/daily/aggTrades/${symbol}/${symbol}-aggTrades-${day}.zip`;
}

async function download(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (res.status === 404) throw new ArchiveMissing(`not published yet: ${url}`);
  if (!res.ok) throw new Error(`archive HTTP ${res.status}: ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

// The compressed bytes and method of the zip's first entry, located through the central directory.
function firstEntry(zip) {
  let eocd = zip.length - 22;
  while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('zip: end of central directory not found');
  const cd = zip.readUInt32LE(eocd + 16);
  if (zip.readUInt32LE(cd) !== 0x02014b50) throw new Error('zip: bad central directory');
  const method = zip.readUInt16LE(cd + 10);
  const size = zip.readUInt32LE(cd + 20);
  const local = zip.readUInt32LE(cd + 42);
  if (zip.readUInt32LE(local) !== 0x04034b50) throw new Error('zip: bad local header');
  const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
  return { method, data: zip.subarray(start, start + size) };
}

// Spot archives give transact_time in microseconds, futures archives in milliseconds.
const toMs = (t) => (t > 1e14 ? Math.floor(t / 1000) : t);

// Calls onTrade({id, price, qty, time (ms), isSell}) for every aggregate trade of one UTC day ('YYYY-MM-DD'),
// in file order (by id). Throws ArchiveMissing while the day is not published.
export async function readArchiveDay(id, day, onTrade) {
  const url = archiveUrl(id, day);
  const zip = await download(url);
  const checksum = (await download(`${url}.CHECKSUM`)).toString().trim().split(/\s+/)[0];
  if (createHash('sha256').update(zip).digest('hex') !== checksum) throw new Error(`checksum mismatch: ${url}`);

  const { method, data } = firstEntry(zip);
  const stream = method === 8 ? zlib.createInflateRaw() : null;
  const chunks = stream ?? [data];
  if (stream) stream.end(data);

  let rest = '';
  let count = 0;
  const line = (text) => {
    const f = text.split(',');
    if (f.length < 7 || !/^\d/.test(f[0])) return; // header row
    count++;
    onTrade({ id: Number(f[0]), price: Number(f[1]), qty: Number(f[2]), time: toMs(Number(f[5])), isSell: f[6].trim().toLowerCase() === 'true' });
  };
  for await (const chunk of chunks) {
    const lines = (rest + chunk.toString('latin1')).split('\n');
    rest = lines.pop();
    for (const l of lines) line(l);
  }
  if (rest) line(rest);
  return count;
}
