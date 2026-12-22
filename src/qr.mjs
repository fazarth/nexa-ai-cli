/**
 * Zero-dependency ISO/IEC 18004 QR Code encoder (Versions 1..20, Byte mode, EC Level L)
 * and Unicode half-block terminal renderer for QRIS payments.
 */

// [totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data]
const RS_TABLE_L = [
  null,
  [26, 7, 1, 19, 0, 0],
  [44, 10, 1, 34, 0, 0],
  [70, 15, 1, 55, 0, 0],
  [100, 20, 1, 80, 0, 0],
  [134, 26, 1, 108, 0, 0],
  [172, 18, 2, 68, 0, 0],
  [196, 20, 2, 78, 0, 0],
  [242, 24, 2, 97, 0, 0],
  [292, 30, 2, 116, 0, 0],
  [346, 18, 2, 68, 2, 69],
  [404, 20, 4, 81, 0, 0],
  [466, 24, 2, 92, 2, 93],
  [532, 26, 4, 107, 0, 0],
  [581, 30, 3, 115, 1, 116],
  [655, 22, 5, 87, 1, 88],
  [733, 24, 5, 98, 1, 99],
  [815, 28, 1, 107, 5, 108],
  [901, 30, 5, 120, 1, 121],
  [991, 28, 3, 113, 4, 114],
  [1085, 28, 3, 107, 5, 108],
];

const ALIGNMENT_POSITIONS = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90],
];

const REMAINDER_BITS = [0, 0, 7, 7, 7, 7, 7, 0, 0, 0, 0, 0, 0, 0, 3, 3, 3, 3, 3, 3, 3];

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(deg) {
  let poly = [1];
  for (let i = 0; i < deg; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(data.length + ecLen);
  res.set(data);
  for (let i = 0; i < data.length; i++) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return res.slice(data.length);
}

const ALNUM_CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

function isAlphanumeric(str) {
  for (let i = 0; i < str.length; i++) {
    if (!ALNUM_CHARSET.includes(str[i])) return false;
  }
  return true;
}

function chooseVersion(text, bytes, alnum) {
  for (let v = 1; v <= 20; v++) {
    const [, , g1b, g1d, g2b, g2d] = RS_TABLE_L[v];
    const dataCw = g1b * g1d + g2b * g2d;
    let neededBits;
    if (alnum) {
      const countBits = v <= 9 ? 9 : 11;
      neededBits = 4 + countBits + Math.floor(text.length / 2) * 11 + (text.length % 2) * 6;
    } else {
      const countBits = v <= 9 ? 8 : 16;
      neededBits = 4 + countBits + bytes.length * 8;
    }
    if (neededBits <= dataCw * 8) return v;
  }
  throw new Error(`QR payload terlalu panjang (${bytes.length} bytes)`);
}

function buildCodewords(text, bytes, version, alnum) {
  const [, ecLen, g1b, g1d, g2b, g2d] = RS_TABLE_L[version];
  const totalDataCw = g1b * g1d + g2b * g2d;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };

  if (alnum) {
    pushBits(0b0010, 4); // Alphanumeric mode
    pushBits(text.length, version <= 9 ? 9 : 11);
    for (let i = 0; i < text.length; i += 2) {
      if (i + 1 < text.length) {
        const a = ALNUM_CHARSET.indexOf(text[i]);
        const b = ALNUM_CHARSET.indexOf(text[i + 1]);
        pushBits(a * 45 + b, 11);
      } else {
        pushBits(ALNUM_CHARSET.indexOf(text[i]), 6);
      }
    }
  } else {
    pushBits(0b0100, 4); // Byte mode
    pushBits(bytes.length, version <= 9 ? 8 : 16);
    for (const b of bytes) pushBits(b, 8);
  }

  const capBits = totalDataCw * 8;
  const term = Math.min(4, capBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCw = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    dataCw.push(byte);
  }
  const padBytes = [0xec, 0x11];
  let pi = 0;
  while (dataCw.length < totalDataCw) {
    dataCw.push(padBytes[pi % 2]);
    pi++;
  }

  // Split into RS blocks & interleave
  const blocks = [];
  let offset = 0;
  for (let i = 0; i < g1b; i++) {
    const d = Uint8Array.from(dataCw.slice(offset, offset + g1d));
    offset += g1d;
    blocks.push({ d, e: rsEncode(d, ecLen) });
  }
  for (let i = 0; i < g2b; i++) {
    const d = Uint8Array.from(dataCw.slice(offset, offset + g2d));
    offset += g2d;
    blocks.push({ d, e: rsEncode(d, ecLen) });
  }

  const out = [];
  const maxDataLen = Math.max(g1d, g2d);
  for (let i = 0; i < maxDataLen; i++) {
    for (const b of blocks) if (i < b.d.length) out.push(b.d[i]);
  }
  for (let i = 0; i < ecLen; i++) {
    for (const b of blocks) out.push(b.e[i]);
  }

  const bitStream = [];
  for (const cw of out) {
    for (let i = 7; i >= 0; i--) bitStream.push((cw >> i) & 1);
  }
  for (let i = 0; i < REMAINDER_BITS[version]; i++) bitStream.push(0);
  return bitStream;
}

function createMatrix(version) {
  const size = version * 4 + 17;
  const mod = Array.from({ length: size }, () => new Int8Array(size).fill(-1)); // -1 unset, 0 light, 1 dark
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    mod[r][c] = dark ? 1 : 0;
    isFunc[r][c] = 1;
  };

  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inSep = dr === -1 || dr === 7 || dc === -1 || dc === 7;
        const dark = !inSep && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        );
        setFunc(r, c, dark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    setFunc(6, i, dark);
    setFunc(i, 6, dark);
  }

  // Alignment patterns (skip only the 3 corners overlapping finder patterns)
  const align = ALIGNMENT_POSITIONS[version] || [];
  for (const r of align) {
    for (const c of align) {
      if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 9) || (r >= size - 9 && c <= 8)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
          setFunc(r + dr, c + dc, dark);
        }
      }
    }
  }

  // Dark module
  setFunc(size - 8, 8, true);

  // Reserve format info cells
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
    if (i < 7) setFunc(size - 1 - i, 8, false);
  }

  // Version info (V >= 7)
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25);
    const vBits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, dark);
      setFunc(b, a, dark);
    }
  }

  return { size, mod, isFunc };
}

function drawFormatBits(mod, size, mask) {
  // EC Level L = 0b01
  const data = (0b01 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;

  for (let i = 0; i < 15; i++) {
    const dark = ((bits >> i) & 1) === 1 ? 1 : 0;

    // Horizontal strip (row 8): LSB (i=0) at right edge (size-1), MSB (i=14) at left edge (0)
    if (i < 8) mod[8][size - 1 - i] = dark;
    else if (i === 8) mod[8][7] = dark;
    else mod[8][14 - i] = dark;

    // Vertical strip (col 8): LSB (i=0) at top edge (0), MSB (i=14) at bottom edge (size-1)
    if (i < 6) mod[i][8] = dark;
    else if (i < 8) mod[i + 1][8] = dark;
    else mod[size - 15 + i][8] = dark;
  }
}

function maskCondition(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function penaltyScore(mod, size) {
  let score = 0;

  // Rule 1: 5+ consecutive same color in row/col
  for (let r = 0; r < size; r++) {
    let runC = 1;
    let runR = 1;
    for (let i = 1; i < size; i++) {
      if (mod[r][i] === mod[r][i - 1]) {
        runC++;
        if (runC === 5) score += 3;
        else if (runC > 5) score += 1;
      } else runC = 1;

      if (mod[i][r] === mod[i - 1][r]) {
        runR++;
        if (runR === 5) score += 3;
        else if (runR > 5) score += 1;
      } else runR = 1;
    }
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = mod[r][c];
      if (v === mod[r][c + 1] && v === mod[r + 1][c] && v === mod[r + 1][c + 1]) score += 3;
    }
  }

  // Rule 4: dark ratio
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) if (mod[r][c] === 1) darkCount++;
  }
  const pct = (darkCount * 100) / (size * size);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

export function encodeQrMatrix(text) {
  const str = String(text || '');
  const bytes = Buffer.from(str, 'utf8');
  const alnum = isAlphanumeric(str);
  const version = chooseVersion(str, bytes, alnum);
  const bits = buildCodewords(str, bytes, version, alnum);
  const { size, mod, isFunc } = createMatrix(version);

  // Place data bits in zig-zag columns
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let i = 0; i < size; i++) {
      const r = upward ? size - 1 - i : i;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc[r][c]) {
          mod[r][c] = bitIdx < bits.length ? bits[bitIdx++] : 0;
        }
      }
    }
  }

  // Pick lowest-penalty mask
  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid = null;

  for (let mask = 0; mask < 8; mask++) {
    const grid = mod.map((row) => Int8Array.from(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r][c] && maskCondition(mask, r, c)) {
          grid[r][c] ^= 1;
        }
      }
    }
    drawFormatBits(grid, size, mask);
    const sc = penaltyScore(grid, size);
    if (sc < bestScore) {
      bestScore = sc;
      bestMask = mask;
      bestGrid = grid;
    }
  }

  return { version, size, mask: bestMask, grid: bestGrid };
}

/**
 * Render QR matrix into ANSI lines using Unicode half-blocks with a bright white quiet zone
 * so dark-mode terminals remain reliably scannable by mobile cameras.
 */
export function renderQrTerminalLines(text, quiet = 2) {
  const { size, grid } = encodeQrMatrix(text);
  const total = size + quiet * 2;
  const get = (r, c) => {
    const mr = r - quiet;
    const mc = c - quiet;
    if (mr < 0 || mc < 0 || mr >= size || mc >= size) return 0; // white quiet zone
    return grid[mr][mc];
  };

  // Bright white background + pure black foreground for maximum camera contrast
  const W_FG = '\x1b[38;2;255;255;255m';
  const B_FG = '\x1b[38;2;0;0;0m';
  const W_BG = '\x1b[48;2;255;255;255m';
  const B_BG = '\x1b[48;2;0;0;0m';
  const RST = '\x1b[0m';

  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let line = '';
    for (let c = 0; c < total; c++) {
      const topDark = get(r, c) === 1;
      const botDark = r + 1 < total ? get(r + 1, c) === 1 : false;
      if (topDark && botDark) {
        line += `${B_BG} ${RST}`;
      } else if (!topDark && !botDark) {
        line += `${W_BG} ${RST}`;
      } else if (topDark && !botDark) {
        line += `${B_FG}${W_BG}▀${RST}`;
      } else {
        line += `${B_FG}${W_BG}▄${RST}`;
      }
    }
    lines.push(line);
  }
  return lines;
}
