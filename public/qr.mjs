// Minimal ISO/IEC 18004 QR Code (Byte mode, ECC Level L, Versions 1-6, up to 134 UTF-8 bytes)
const VERSIONS = [
  { v: 1, size: 21, blocks: 1, data: 19, ec: 7, align: [] },
  { v: 2, size: 25, blocks: 1, data: 34, ec: 10, align: [18] },
  { v: 3, size: 29, blocks: 1, data: 55, ec: 15, align: [22] },
  { v: 4, size: 33, blocks: 1, data: 80, ec: 20, align: [26] },
  { v: 5, size: 37, blocks: 1, data: 108, ec: 26, align: [30] },
  { v: 6, size: 41, blocks: 2, data: 68, ec: 18, align: [34] }
];

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = EXP[i + 255] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function rsEncode(data, ecLen) {
  let gen = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j];
      next[j + 1] ^= mul(gen[j], EXP[i]);
    }
    gen = next;
  }
  const rem = new Uint8Array(ecLen);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    for (let j = 0; j < ecLen; j++) rem[j] ^= mul(gen[j + 1], factor);
  }
  return rem;
}

function formatBits(mask) {
  const data = (0b01 << 3) | mask; // ECC Level L = 01
  let bits = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((bits >> i) & 1) bits ^= 0x537 << (i - 10);
  }
  return ((data << 10) | bits) ^ 0x5412;
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => ((r >> 1) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
];

function penalty(grid, size) {
  let score = 0, dark = 0;
  for (let r = 0; r < size; r++) {
    let runR = 1, runC = 1;
    for (let c = 0; c < size; c++) {
      if (grid[r][c]) dark++;
      if (c > 0) {
        if (grid[r][c] === grid[r][c - 1]) runR++;
        else { if (runR >= 5) score += runR - 2; runR = 1; }
        if (grid[c][r] === grid[c - 1][r]) runC++;
        else { if (runC >= 5) score += runC - 2; runC = 1; }
      }
      if (r < size - 1 && c < size - 1) {
        const v = grid[r][c];
        if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) score += 3;
      }
    }
    if (runR >= 5) score += runR - 2;
    if (runC >= 5) score += runC - 2;
  }
  const ratio = Math.abs((dark * 100) / (size * size) - 50);
  score += Math.floor(ratio / 5) * 10;
  return score;
}

export function qrMatrix(text) {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSIONS.find(v => bytes.length <= v.blocks * v.data - 2);
  if (!spec) return null;
  const { size, blocks, data: blockData, ec: ecLen, align } = spec;
  const totalData = blocks * blockData;

  const bits = [];
  const push = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
  push(0b0100, 4);
  push(bytes.length, 8);
  for (const b of bytes) push(b, 8);
  push(0, Math.min(4, totalData * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    codewords.push(b);
  }
  for (let i = 0; codewords.length < totalData; i++) codewords.push(i % 2 ? 0x11 : 0xec);

  const dataBlocks = [], ecBlocks = [];
  for (let b = 0; b < blocks; b++) {
    const slice = codewords.slice(b * blockData, (b + 1) * blockData);
    dataBlocks.push(slice);
    ecBlocks.push(rsEncode(slice, ecLen));
  }
  const stream = [];
  for (let i = 0; i < blockData; i++) for (let b = 0; b < blocks; b++) stream.push(dataBlocks[b][i]);
  for (let i = 0; i < ecLen; i++) for (let b = 0; b < blocks; b++) stream.push(ecBlocks[b][i]);

  const base = Array.from({ length: size }, () => new Uint8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));
  const set = (r, c, dark) => {
    if (r >= 0 && r < size && c >= 0 && c < size) { base[r][c] = dark ? 1 : 0; reserved[r][c] = 1; }
  };
  const finder = (row, col) => {
    for (let dr = -1; dr <= 7; dr++) for (let dc = -1; dc <= 7; dc++) {
      const dark = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
      set(row + dr, col + dc, dark);
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);
  for (let i = 8; i < size - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const c of align) {
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
      set(c + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
    }
  }
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) { set(8, i, false); set(i, 8, false); }
    if (i < 8) set(8, size - 1 - i, false);
    if (i < 7) set(size - 1 - i, 8, false);
  }
  set(size - 8, 8, true);

  let bitIndex = 0;
  for (let col = size - 1, up = true; col > 0; col -= 2, up = !up) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const row = up ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (reserved[row][c]) continue;
        const byte = stream[bitIndex >> 3] ?? 0;
        base[row][c] = (byte >> (7 - (bitIndex & 7))) & 1;
        bitIndex++;
      }
    }
  }

  let best, bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const grid = base.map((row, r) => row.map((v, c) => (reserved[r][c] ? v : v ^ (MASKS[m](r, c) ? 1 : 0))));
    const fmt = formatBits(m);
    for (let i = 0; i < 6; i++) grid[8][i] = (fmt >> (14 - i)) & 1;
    grid[8][7] = (fmt >> 8) & 1;
    grid[8][8] = (fmt >> 7) & 1;
    grid[7][8] = (fmt >> 6) & 1;
    for (let i = 0; i < 6; i++) grid[5 - i][8] = (fmt >> (5 - i)) & 1;
    for (let i = 0; i < 7; i++) grid[size - 1 - i][8] = (fmt >> (14 - i)) & 1;
    for (let i = 0; i < 8; i++) grid[8][size - 8 + i] = (fmt >> (7 - i)) & 1;
    const score = penalty(grid, size);
    if (score < bestScore) { bestScore = score; best = grid; }
  }
  return best;
}

export function qrSvg(text) {
  const grid = qrMatrix(text);
  if (!grid) return '';
  const size = grid.length;
  const pad = 4;
  let path = '';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (grid[r][c]) path += `M${c + pad},${r + pad}h1v1h-1z`;
    }
  }
  const view = size + pad * 2;
  return `<svg class="qr" viewBox="0 0 ${view} ${view}" role="img" aria-label="加入這桌的 QR Code"><rect width="${view}" height="${view}" fill="#fff"/><path d="${path}" fill="#17352e"/></svg>`;
}
