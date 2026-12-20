// Cookie Lift • render the original RGB painting without external dependencies.
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateSync, inflateSync } from 'node:zlib';

const edge = 1024;
const signature = Buffer.from('89504e470d0a1a0a', 'hex');

function readPainting(file: Buffer) {
  if (!file.subarray(0, 8).equals(signature)) throw Error('Expected a PNG');
  const width = file.readUInt32BE(16);
  if (file.readUInt32BE(20) !== width || file.toString('hex', 24, 29) !== '0802000000')
    throw Error('Expected a square noninterlaced 8-bit RGB painting');
  const blocks: Buffer[] = [];
  for (let pos = 8; pos < file.length;) {
    const end = pos + 8 + file.readUInt32BE(pos);
    if (file.toString('ascii', pos + 4, pos + 8) === 'IDAT')
      blocks.push(file.subarray(pos + 8, end));
    pos = end + 4;
  }
  const rows = inflateSync(Buffer.concat(blocks));
  const stride = 3 * width;
  const pixels = Buffer.alloc(width * stride);
  if (rows.length !== pixels.length + width) throw Error('Incomplete scanlines');
  let src = 0, dst = 0;
  for (let y = 0; y < width; y++) {
    const filter = rows[src++];
    if (filter > 4) throw Error('Invalid PNG filter');
    for (let x = 0; x < stride; x++) {
      const a = x >= 3 ? pixels[dst - 3] : 0;
      const b = y ? pixels[dst - stride] : 0;
      const c = y && x >= 3 ? pixels[dst - stride - 3] : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      if (filter === 2) pred = b;
      if (filter === 3) pred = (a + b) >> 1;
      if (filter === 4) {
        const da = Math.abs(b - c), db = Math.abs(a - c), dc = Math.abs(a + b - 2*c);
        pred = da <= db && da <= dc ? a : db <= dc ? b : c;
      }
      pixels[dst++] = rows[src++] + pred;
    }
  }
  return { width, pixels };
}

// Integrate the area covered by each output pixel, retaining fine brushwork.
function resize({ width, pixels }: ReturnType<typeof readPainting>) {
  const scale = width / edge;
  const rgb = Buffer.alloc(edge * edge * 3);
  let out = 0;
  for (let y = 0; y < edge; y++) {
    const top = y * scale, bottom = top + scale;
    for (let x = 0; x < edge; x++) {
      const left = x * scale, right = left + scale;
      let r = 0, g = 0, b = 0;
      for (let j = Math.floor(top); j < bottom; j++) {
        const h = Math.min(bottom, j + 1) - Math.max(top, j);
        for (let i = Math.floor(left); i < right; i++) {
          const weight = h * (Math.min(right, i + 1) - Math.max(left, i));
          const p = 3 * (j * width + i);
          r += pixels[p] * weight;
          g += pixels[p+1] * weight;
          b += pixels[p+2] * weight;
        }
      }
      rgb[out++] = Math.round(r / (scale * scale));
      rgb[out++] = Math.round(g / (scale * scale));
      rgb[out++] = Math.round(b / (scale * scale));
    }
  }
  return rgb;
}

function chunk(type: string, body: Buffer) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(body.length);
  header.write(type, 4);
  const check = Buffer.alloc(4);
  check.writeUInt32BE(crc32(body, crc32(header.subarray(4))));
  return Buffer.concat([header, body, check]);
}

// Learn a palette from the illustration. A 6-bit histogram keeps the number
// of distance calculations small while preserving gradients in the faces.
function indexed(rgb: Buffer) {
  const keys = new Uint32Array(edge * edge);
  const counts = new Uint32Array(1 << 18);
  const sums = new Uint32Array(3 * counts.length);
  const bins: number[] = [];
  for (let i = 0; i < keys.length; i++) {
    const p = i * 3;
    const k = (rgb[p] >> 2) * 4096 + (rgb[p+1] >> 2) * 64 + (rgb[p+2] >> 2);
    if (!counts[k]++) bins.push(k);
    keys[i] = k;
    for (let c = 0; c < 3; c++) sums[3*k+c] += rgb[p+c];
  }
  const colors = new Float64Array(sums.length);
  for (const k of bins)
    for (let c = 0; c < 3; c++) colors[3*k+c] = sums[3*k+c] / counts[k];

  const palette = Buffer.alloc(768);
  const labels = new Uint8Array(counts.length);
  const error = new Float64Array(counts.length).fill(Infinity);
  let seed = bins[0];
  for (let n = 0; n < 256; n++) {
    const offset = 3 * n;
    for (let c = 0; c < 3; c++) palette[offset+c] = Math.round(colors[3*seed+c]);
    let worst = -1;
    for (const k of bins) {
      const dr = colors[3*k] - palette[offset];
      const dg = colors[3*k+1] - palette[offset+1];
      const db = colors[3*k+2] - palette[offset+2];
      const distance = 3*dr*dr + 4*dg*dg + 2*db*db;
      error[k] = Math.min(error[k], distance);
      const priority = error[k] * Math.sqrt(counts[k]);
      if (priority > worst) { worst = priority; seed = k; }
    }
  }
  for (let pass = 0; pass < 7; pass++) {
    const weights = new Uint32Array(256);
    const total = new Uint32Array(768);
    for (const k of bins) {
      let best = Infinity, index = 0;
      const r = colors[3*k], g = colors[3*k+1], b = colors[3*k+2];
      for (let j = 0; j < palette.length; j += 3) {
        const dr = r - palette[j], dg = g - palette[j+1], db = b - palette[j+2];
        const distance = 3*dr*dr + 4*dg*dg + 2*db*db;
        if (distance < best) { best = distance; index = j / 3; }
      }
      labels[k] = index;
      weights[index] += counts[k];
      for (let c = 0; c < 3; c++) total[3*index+c] += sums[3*k+c];
    }
    for (let j = 0; j < palette.length; j++) {
      const weight = weights[Math.floor(j/3)];
      if (weight) palette[j] = Math.round(total[j] / weight);
    }
  }
  const rows = Buffer.alloc(edge * (edge + 1));
  for (let y = 0; y < edge; y++)
    for (let x = 0; x < edge; x++)
      rows[y*(edge+1)+1+x] = labels[keys[y*edge+x]];
  return { palette, rows };
}

const painting = readPainting(readFileSync(new URL('./painting.png', import.meta.url)));
const { palette, rows } = indexed(resize(painting));
const header = Buffer.alloc(13);
header.writeUInt32BE(edge, 0);
header.writeUInt32BE(edge, 4);
header[8] = 8;
header[9] = 3;
const png = Buffer.concat([
  signature, chunk('IHDR', header), chunk('PLTE', palette),
  chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
]);
if (png.length > 1048576) throw Error('Output exceeds the one MiB limit');
const directory = process.argv[2] ?? '/output';
mkdirSync(directory, { recursive: true });
writeFileSync(join(directory, 'entry.png'), png);
