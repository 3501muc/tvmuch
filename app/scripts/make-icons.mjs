// Generates the app icons (PNG) without image libraries: three rising amber candles and a cursor
// on near-black. Run: node scripts/make-icons.mjs   (needs Node >= 22.2 for zlib.crc32)
import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';

const BG = [0x06, 0x06, 0x06];
const AMBER = [0xe8, 0xa9, 0x3a];
const DIM = [0x8a, 0x6a, 0x1f];

// Shapes in 0..1 coordinates, kept inside the central 80% (maskable safe zone).
const RECTS = [
  // [x0, y0, x1, y1, color]
  [0.285, 0.40, 0.305, 0.70, DIM], [0.245, 0.46, 0.345, 0.64, DIM],       // candle 1 wick + body
  [0.490, 0.30, 0.510, 0.60, AMBER], [0.450, 0.35, 0.550, 0.54, AMBER],   // candle 2
  [0.695, 0.20, 0.715, 0.50, AMBER], [0.655, 0.24, 0.755, 0.44, AMBER],   // candle 3
  [0.245, 0.76, 0.755, 0.80, AMBER],                                       // cursor underline
];

function png(size) {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) {
    const row = y * (size * 3 + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const v = (y + 0.5) / size;
      const hit = RECTS.find(([x0, y0, x1, y1]) => u >= x0 && u < x1 && v >= y0 && v < y1);
      const [r, g, b] = hit ? hit[4] : BG;
      raw.set([r, g, b], row + 1 + x * 3);
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 2;  // color type: RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const out = new URL('../public/icons/', import.meta.url);
mkdirSync(out, { recursive: true });
for (const [name, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]]) {
  writeFileSync(new URL(name, out), png(size));
  console.log('wrote', name);
}
