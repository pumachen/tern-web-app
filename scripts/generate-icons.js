const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const BUILD_DIR = path.join(__dirname, "..", "build");

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function sdRoundedBox(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function renderIconRgba(size) {
  const buf = Buffer.alloc(size * size * 4);
  const aa = 1.6 / size;

  for (let y = 0; y < size; y++) {
    const ny = ((y + 0.5) / size) * 2 - 1;
    for (let x = 0; x < size; x++) {
      const nx = ((x + 0.5) / size) * 2 - 1;
      const idx = (y * size + x) * 4;

      // Outer rounded squircle container
      const dBox = sdRoundedBox(nx, ny, 0.84, 0.84, 0.24);
      const boxAlpha = 1 - smoothstep(-aa, aa, dBox);
      if (boxAlpha <= 0) {
        buf[idx] = 0;
        buf[idx + 1] = 0;
        buf[idx + 2] = 0;
        buf[idx + 3] = 0;
        continue;
      }

      // Subtle vertical gradient background
      const gradT = clamp((ny + 0.84) / 1.68, 0, 1);
      let r = 24 + (15 - 24) * gradT;
      let g = 27 + (17 - 27) * gradT;
      let b = 40 + (24 - 40) * gradT;

      // Accent border glow inside rounded box
      const borderMask = smoothstep(-0.045 - aa, -0.045 + aa, dBox) * boxAlpha;
      const diag = clamp((nx + ny + 1.6) / 3.2, 0, 1);
      const br = 75 + (124 - 75) * diag;
      const bg = 139 + (92 - 139) * diag;
      const bb = 255;
      r = r * (1 - borderMask * 0.65) + br * (borderMask * 0.65);
      g = g * (1 - borderMask * 0.65) + bg * (borderMask * 0.65);
      b = b * (1 - borderMask * 0.65) + bb * (borderMask * 0.65);

      // Prompt chevron ">"
      const stroke = 0.085;
      const d1 = sdSegment(nx, ny, -0.44, -0.26, -0.08, 0.0) - stroke;
      const d2 = sdSegment(nx, ny, -0.08, 0.0, -0.44, 0.26) - stroke;
      const dChevron = Math.min(d1, d2);
      const chevronMask = 1 - smoothstep(-aa, aa, dChevron);

      // Prompt underscore "_"
      const dUnderscore = sdSegment(nx, ny, 0.08, 0.24, 0.46, 0.24) - stroke;
      const underscoreMask = 1 - smoothstep(-aa, aa, dUnderscore);

      if (chevronMask > 0) {
        r = r * (1 - chevronMask) + 238 * chevronMask;
        g = g * (1 - chevronMask) + 242 * chevronMask;
        b = b * (1 - chevronMask) + 255 * chevronMask;
      }
      if (underscoreMask > 0) {
        r = r * (1 - underscoreMask) + 94 * underscoreMask;
        g = g * (1 - underscoreMask) + 156 * underscoreMask;
        b = b * (1 - underscoreMask) + 255 * underscoreMask;
      }

      buf[idx] = Math.round(clamp(r, 0, 255));
      buf[idx + 1] = Math.round(clamp(g, 0, 255));
      buf[idx + 2] = Math.round(clamp(b, 0, 255));
      buf[idx + 3] = Math.round(clamp(boxAlpha * 255, 0, 255));
    }
  }
  return buf;
}

function buildIcns(pngByType) {
  const chunks = [];
  for (const [type, png] of pngByType) {
    const header = Buffer.alloc(8);
    header.write(type, 0, 4, "ascii");
    header.writeUInt32BE(png.length + 8, 4);
    chunks.push(header, png);
  }
  const body = Buffer.concat(chunks);
  const fileHeader = Buffer.alloc(8);
  fileHeader.write("icns", 0, 4, "ascii");
  fileHeader.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([fileHeader, body]);
}

function buildIco(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // icon type
  header.writeUInt16LE(count, 4);

  const dir = Buffer.alloc(16 * count);
  let offset = 6 + 16 * count;
  const payloads = [];

  for (let i = 0; i < count; i++) {
    const { size, png } = entries[i];
    const base = i * 16;
    dir[base] = size >= 256 ? 0 : size;
    dir[base + 1] = size >= 256 ? 0 : size;
    dir[base + 2] = 0;
    dir[base + 3] = 0;
    dir.writeUInt16LE(1, base + 4);
    dir.writeUInt16LE(32, base + 6);
    dir.writeUInt32LE(png.length, base + 8);
    dir.writeUInt32LE(offset, base + 12);
    offset += png.length;
    payloads.push(png);
  }

  return Buffer.concat([header, dir, ...payloads]);
}

fs.mkdirSync(BUILD_DIR, { recursive: true });

const sizes = [16, 32, 48, 64, 128, 256, 512, 1024];
const pngs = new Map();
for (const size of sizes) {
  pngs.set(size, encodePng(size, size, renderIconRgba(size)));
}

fs.writeFileSync(path.join(BUILD_DIR, "icon.png"), pngs.get(512));
fs.writeFileSync(
  path.join(BUILD_DIR, "icon.icns"),
  buildIcns([
    ["ic07", pngs.get(128)],
    ["ic08", pngs.get(256)],
    ["ic09", pngs.get(512)],
    ["ic10", pngs.get(1024)],
  ])
);
fs.writeFileSync(
  path.join(BUILD_DIR, "icon.ico"),
  buildIco([16, 32, 48, 64, 128, 256].map((size) => ({ size, png: pngs.get(size) })))
);

console.log("Generated build/icon.png, build/icon.icns, build/icon.ico");
