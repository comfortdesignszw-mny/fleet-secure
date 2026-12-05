/**
 * Minimal, zero-dependency, Cloudflare-Workers-compatible PDF 1.4 generator
 * producing multi-page Landscape A4 reports and Portrait A4 inspection checklists
 * with embedded tenant company logos (PNG/JPEG XObjects), monogram crest fallback,
 * corporate letterhead headers, summary strips, and clean aligned tables.
 */

function toPdfAscii(value: string): string {
  return value
    .replace(/[\u2014\u2013]/g, '-')
    .replace(/\u00b7/g, '|')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[^\x20-\x7E]/g, ' ');
}

function pdfEscape(value: string): string {
  return toPdfAscii(value)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function truncateText(text: string, maxChars: number): string {
  const clean = toPdfAscii(text).trim();
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 3) return clean.slice(0, maxChars);
  return `${clean.slice(0, maxChars - 2)}..`;
}

function wrapPdfLine(text: string, maxChars: number): string[] {
  const clean = toPdfAscii(text).replace(/\s+/g, ' ').trim();
  if (!clean) return [''];
  const words = clean.split(' ');
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    if (!cur) {
      cur = w.slice(0, maxChars);
    } else if (cur.length + 1 + w.length <= maxChars) {
      cur = `${cur} ${w}`;
    } else {
      lines.push(cur);
      cur = w.slice(0, maxChars);
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

function extractCompanyInitials(name: string): string {
  const words = toPdfAscii(name)
    .trim()
    .split(/\s+/)
    .filter((w) => /[A-Za-z0-9]/.test(w));
  if (words.length === 0) return 'FS';
  if (words.length === 1) return words[0].replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || 'FS';
  const a = words[0].replace(/[^A-Za-z0-9]/g, '')[0] ?? 'F';
  const b = words[1].replace(/[^A-Za-z0-9]/g, '')[0] ?? 'S';
  return `${a}${b}`.toUpperCase();
}

// ==================== PURE-TS PNG / JPEG IMAGE DECODER FOR PDF XOBJECTS ====================

type PdfRasterImage =
  | {
      kind: 'dct';
      width: number;
      height: number;
      colorSpace: 'DeviceRGB' | 'DeviceGray' | 'DeviceCMYK';
      data: Uint8Array;
    }
  | {
      kind: 'flate_passthrough';
      width: number;
      height: number;
      colorSpace: 'DeviceRGB' | 'DeviceGray';
      data: Uint8Array;
    }
  | {
      kind: 'raw_rgb';
      width: number;
      height: number;
      rgbData: Uint8Array;
      alphaData: Uint8Array | null;
    };

function parseLogoDataUrl(dataUrl?: string | null): { mime: string; bytes: Uint8Array } | null {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const trimmed = dataUrl.trim();
  if (trimmed.length === 0 || trimmed.length > 1_500_000) return null;
  const match = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  if (!match) return null;
  const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  const b64 = match[2].replace(/\s+/g, '');
  if (!b64) return null;
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return { mime, bytes };
  } catch {
    return null;
  }
}

function parseJpegImage(bytes: Uint8Array): PdfRasterImage | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 1 < bytes.length) {
    while (offset < bytes.length && bytes[offset] !== 0xff) offset++;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    if (marker === 0x00 || marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > bytes.length) break;
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2 || offset + segLen > bytes.length) break;
    if (marker >= 0xc0 && marker <= 0xc3) {
      if (offset + 8 > bytes.length) break;
      const bits = bytes[offset + 2];
      const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
      const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
      const components = bytes[offset + 7];
      if (bits !== 8 || width <= 0 || height <= 0 || width > 4096 || height > 4096) return null;
      const colorSpace: 'DeviceRGB' | 'DeviceGray' | 'DeviceCMYK' =
        components === 1 ? 'DeviceGray' : components === 4 ? 'DeviceCMYK' : 'DeviceRGB';
      return { kind: 'dct', width, height, colorSpace, data: bytes };
    }
    offset += segLen;
  }
  return null;
}

// Synchronous RFC-1950/1951 zlib inflater for PNG IDAT streams
const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface HuffmanTable {
  maxBits: number;
  codesByLen: Map<number, Map<number, number>>;
}

function buildHuffmanTable(lengths: number[]): HuffmanTable {
  const maxBits = lengths.reduce((m, l) => (l > m ? l : m), 0);
  const blCount = new Int32Array(maxBits + 1);
  for (const len of lengths) {
    if (len > 0) blCount[len]++;
  }
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codesByLen = new Map<number, Map<number, number>>();
  for (let sym = 0; sym < lengths.length; sym++) {
    const len = lengths[sym];
    if (len === 0) continue;
    let bucket = codesByLen.get(len);
    if (!bucket) {
      bucket = new Map<number, number>();
      codesByLen.set(len, bucket);
    }
    bucket.set(nextCode[len]++, sym);
  }
  return { maxBits, codesByLen };
}

function inflateZlib(zlibBytes: Uint8Array, expectedSizeHint: number): Uint8Array | null {
  if (zlibBytes.length < 6) return null;
  const cmf = zlibBytes[0];
  const flg = zlibBytes[1];
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) | flg) % 31 !== 0) return null;

  let bytePos = (flg & 0x20) !== 0 ? 6 : 2;
  if (bytePos >= zlibBytes.length) return null;
  let bitBuf = 0;
  let bitCount = 0;

  const ensureBits = (n: number): boolean => {
    while (bitCount < n) {
      if (bytePos >= zlibBytes.length) return false;
      bitBuf |= zlibBytes[bytePos++] << bitCount;
      bitCount += 8;
    }
    return true;
  };

  const readBits = (n: number): number => {
    if (n === 0) return 0;
    if (!ensureBits(n)) throw new Error('EOF');
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCount -= n;
    return val;
  };

  const decodeSymbol = (table: HuffmanTable): number => {
    let code = 0;
    for (let len = 1; len <= table.maxBits; len++) {
      code = (code << 1) | readBits(1);
      const sym = table.codesByLen.get(len)?.get(code);
      if (sym !== undefined) return sym;
    }
    throw new Error('Bad huffman code');
  };

  const fixedLitLengths = new Array<number>(288);
  for (let i = 0; i <= 143; i++) fixedLitLengths[i] = 8;
  for (let i = 144; i <= 255; i++) fixedLitLengths[i] = 9;
  for (let i = 256; i <= 279; i++) fixedLitLengths[i] = 7;
  for (let i = 280; i <= 287; i++) fixedLitLengths[i] = 8;
  const fixedLitTable = buildHuffmanTable(fixedLitLengths);
  const fixedDistTable = buildHuffmanTable(new Array<number>(32).fill(5));

  const maxOut = Math.min(4 * 1024 * 1024, Math.max(expectedSizeHint * 2, 65536));
  let out = new Uint8Array(Math.max(1024, Math.min(maxOut, expectedSizeHint + 64)));
  let outLen = 0;

  const pushByte = (b: number) => {
    if (outLen >= maxOut) throw new Error('Inflate cap exceeded');
    if (outLen >= out.length) {
      const next = new Uint8Array(Math.min(maxOut, out.length * 2));
      next.set(out);
      out = next;
    }
    out[outLen++] = b & 0xff;
  };

  try {
    let isFinal = 0;
    while (!isFinal) {
      isFinal = readBits(1);
      const btype = readBits(2);
      if (btype === 0) {
        bitBuf = 0;
        bitCount = 0;
        if (bytePos + 4 > zlibBytes.length) return null;
        const len = zlibBytes[bytePos] | (zlibBytes[bytePos + 1] << 8);
        const nlen = zlibBytes[bytePos + 2] | (zlibBytes[bytePos + 3] << 8);
        bytePos += 4;
        if ((len ^ 0xffff) !== nlen || bytePos + len > zlibBytes.length) return null;
        for (let i = 0; i < len; i++) {
          pushByte(zlibBytes[bytePos++]);
        }
      } else if (btype === 1 || btype === 2) {
        let litTable = fixedLitTable;
        let distTable = fixedDistTable;
        if (btype === 2) {
          const hlit = readBits(5) + 257;
          const hdist = readBits(5) + 1;
          const hclen = readBits(4) + 4;
          const clLengths = new Array<number>(19).fill(0);
          for (let i = 0; i < hclen; i++) {
            clLengths[CL_ORDER[i]] = readBits(3);
          }
          const clTable = buildHuffmanTable(clLengths);
          const allLengths = new Array<number>(hlit + hdist).fill(0);
          let idx = 0;
          while (idx < hlit + hdist) {
            const sym = decodeSymbol(clTable);
            if (sym < 16) {
              allLengths[idx++] = sym;
            } else if (sym === 16) {
              const rep = readBits(2) + 3;
              const prev = idx > 0 ? allLengths[idx - 1] : 0;
              for (let r = 0; r < rep && idx < hlit + hdist; r++) allLengths[idx++] = prev;
            } else if (sym === 17) {
              const rep = readBits(3) + 3;
              for (let r = 0; r < rep && idx < hlit + hdist; r++) allLengths[idx++] = 0;
            } else if (sym === 18) {
              const rep = readBits(7) + 11;
              for (let r = 0; r < rep && idx < hlit + hdist; r++) allLengths[idx++] = 0;
            } else {
              return null;
            }
          }
          litTable = buildHuffmanTable(allLengths.slice(0, hlit));
          distTable = buildHuffmanTable(allLengths.slice(hlit));
        }

        while (true) {
          const sym = decodeSymbol(litTable);
          if (sym < 256) {
            pushByte(sym);
          } else if (sym === 256) {
            break;
          } else {
            const lenIdx = sym - 257;
            if (lenIdx < 0 || lenIdx >= LENGTH_BASE.length) return null;
            const length = LENGTH_BASE[lenIdx] + readBits(LENGTH_EXTRA[lenIdx]);
            const distSym = decodeSymbol(distTable);
            if (distSym < 0 || distSym >= DIST_BASE.length) return null;
            const distance = DIST_BASE[distSym] + readBits(DIST_EXTRA[distSym]);
            if (distance <= 0 || distance > outLen) return null;
            for (let i = 0; i < length; i++) {
              pushByte(out[outLen - distance]);
            }
          }
        }
      } else {
        return null;
      }
    }
    return out.subarray(0, outLen);
  } catch {
    return null;
  }
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function parsePngImage(bytes: Uint8Array): PdfRasterImage | null {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 33) return null;
  for (let i = 0; i < sig.length; i++) {
    if (bytes[i] !== sig[i]) return null;
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let compression = 0;
  let filter = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let tRNS: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];

  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const len =
      ((bytes[offset] << 24) |
        (bytes[offset + 1] << 16) |
        (bytes[offset + 2] << 8) |
        bytes[offset + 3]) >>>
      0;
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7]
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) break;

    if (type === 'IHDR' && len >= 13) {
      width =
        ((bytes[dataStart] << 24) |
          (bytes[dataStart + 1] << 16) |
          (bytes[dataStart + 2] << 8) |
          bytes[dataStart + 3]) >>>
        0;
      height =
        ((bytes[dataStart + 4] << 24) |
          (bytes[dataStart + 5] << 16) |
          (bytes[dataStart + 6] << 8) |
          bytes[dataStart + 7]) >>>
        0;
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      compression = bytes[dataStart + 10];
      filter = bytes[dataStart + 11];
      interlace = bytes[dataStart + 12];
    } else if (type === 'PLTE') {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      tRNS = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatParts.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (
    width <= 0 ||
    height <= 0 ||
    width > 4096 ||
    height > 4096 ||
    compression !== 0 ||
    filter !== 0 ||
    interlace !== 0 ||
    idatParts.length === 0
  ) {
    return null;
  }

  const totalIdat = idatParts.reduce((s, p) => s + p.length, 0);
  const idat = new Uint8Array(totalIdat);
  let pos = 0;
  for (const part of idatParts) {
    idat.set(part, pos);
    pos += part.length;
  }

  // Direct PDF FlateDecode passthrough for opaque 8-bit RGB (2) or Grayscale (0) without tRNS
  if (!tRNS && bitDepth === 8 && (colorType === 2 || colorType === 0)) {
    return {
      kind: 'flate_passthrough',
      width,
      height,
      colorSpace: colorType === 2 ? 'DeviceRGB' : 'DeviceGray',
      data: idat,
    };
  }

  // Otherwise inflate IDAT, unfilter scanlines, and emit DeviceRGB + optional Soft-Mask Alpha
  const channels =
    colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 || colorType === 3 ? 1 : 0;
  if (channels === 0) return null;
  if (colorType === 3 && !palette) return null;
  if (colorType !== 3 && bitDepth !== 8) return null;
  if (colorType === 3 && ![1, 2, 4, 8].includes(bitDepth)) return null;

  const bitsPerRow = width * channels * bitDepth;
  const rowBytes = Math.ceil(bitsPerRow / 8);
  const raw = inflateZlib(idat, height * (1 + rowBytes));
  if (!raw || raw.length < height * (1 + rowBytes)) return null;

  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  const unfiltered = new Uint8Array(height * rowBytes);

  for (let y = 0; y < height; y++) {
    const srcRowStart = y * (1 + rowBytes);
    const dstRowStart = y * rowBytes;
    const fType = raw[srcRowStart];
    for (let x = 0; x < rowBytes; x++) {
      const xByte = raw[srcRowStart + 1 + x];
      const a = x >= bpp ? unfiltered[dstRowStart + x - bpp] : 0;
      const b = y > 0 ? unfiltered[dstRowStart - rowBytes + x] : 0;
      const c = x >= bpp && y > 0 ? unfiltered[dstRowStart - rowBytes + x - bpp] : 0;
      let val = xByte;
      if (fType === 1) val = (xByte + a) & 0xff;
      else if (fType === 2) val = (xByte + b) & 0xff;
      else if (fType === 3) val = (xByte + ((a + b) >> 1)) & 0xff;
      else if (fType === 4) val = (xByte + paethPredictor(a, b, c)) & 0xff;
      else if (fType !== 0) return null;
      unfiltered[dstRowStart + x] = val;
    }
  }

  const pixelCount = width * height;
  const rgbData = new Uint8Array(pixelCount * 3);
  const alphaData = new Uint8Array(pixelCount);
  let hasAlpha = false;

  for (let y = 0; y < height; y++) {
    const rowOff = y * rowBytes;
    for (let x = 0; x < width; x++) {
      const pIdx = y * width + x;
      let r = 255;
      let g = 255;
      let b = 255;
      let a = 255;

      if (colorType === 6) {
        const i = rowOff + x * 4;
        r = unfiltered[i];
        g = unfiltered[i + 1];
        b = unfiltered[i + 2];
        a = unfiltered[i + 3];
      } else if (colorType === 2) {
        const i = rowOff + x * 3;
        r = unfiltered[i];
        g = unfiltered[i + 1];
        b = unfiltered[i + 2];
        if (tRNS && tRNS.length >= 6) {
          const tr = (tRNS[0] << 8) | tRNS[1];
          const tg = (tRNS[2] << 8) | tRNS[3];
          const tb = (tRNS[4] << 8) | tRNS[5];
          if (r === tr && g === tg && b === tb) a = 0;
        }
      } else if (colorType === 4) {
        const i = rowOff + x * 2;
        r = g = b = unfiltered[i];
        a = unfiltered[i + 1];
      } else if (colorType === 0) {
        r = g = b = unfiltered[rowOff + x];
        if (tRNS && tRNS.length >= 2) {
          const tg = (tRNS[0] << 8) | tRNS[1];
          if (r === tg) a = 0;
        }
      } else if (colorType === 3 && palette) {
        let palIdx = 0;
        if (bitDepth === 8) {
          palIdx = unfiltered[rowOff + x];
        } else {
          const pixelsPerByte = 8 / bitDepth;
          const byteVal = unfiltered[rowOff + Math.floor(x / pixelsPerByte)];
          const shift = 8 - bitDepth * ((x % pixelsPerByte) + 1);
          palIdx = (byteVal >> shift) & ((1 << bitDepth) - 1);
        }
        const pi = palIdx * 3;
        if (pi + 2 < palette.length) {
          r = palette[pi];
          g = palette[pi + 1];
          b = palette[pi + 2];
        }
        if (tRNS && palIdx < tRNS.length) {
          a = tRNS[palIdx];
        }
      }

      if (a < 255) hasAlpha = true;
      rgbData[pIdx * 3] = r;
      rgbData[pIdx * 3 + 1] = g;
      rgbData[pIdx * 3 + 2] = b;
      alphaData[pIdx] = a;
    }
  }

  return {
    kind: 'raw_rgb',
    width,
    height,
    rgbData,
    alphaData: hasAlpha ? alphaData : null,
  };
}

function decodeLogoForPdf(dataUrl?: string | null): PdfRasterImage | null {
  const parsed = parseLogoDataUrl(dataUrl);
  if (!parsed) return null;
  if (parsed.mime === 'image/jpeg') return parseJpegImage(parsed.bytes);
  if (parsed.mime === 'image/png') return parsePngImage(parsed.bytes);
  return null;
}

// ==================== PDF BINARY OBJECT ASSEMBLER ====================

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

interface PdfObjectEntry {
  objNum: number;
  bytes: Uint8Array;
}

function makeTextPdfObject(encoder: TextEncoder, objNum: number, body: string): PdfObjectEntry {
  return {
    objNum,
    bytes: encoder.encode(`${objNum} 0 obj\n${body}\nendobj\n`),
  };
}

function makeStreamPdfObject(
  encoder: TextEncoder,
  objNum: number,
  dictEntries: string,
  streamBytes: Uint8Array
): PdfObjectEntry {
  const head = encoder.encode(`${objNum} 0 obj\n<< ${dictEntries} /Length ${streamBytes.length} >>\nstream\n`);
  const tail = encoder.encode('\nendstream\nendobj\n');
  return {
    objNum,
    bytes: concatBytes([head, streamBytes, tail]),
  };
}

function buildLogoXObjects(
  encoder: TextEncoder,
  img: PdfRasterImage | null,
  nextObjId: number
): {
  imageObjNum: number | null;
  objects: PdfObjectEntry[];
  nextObjId: number;
} {
  if (!img) {
    return { imageObjNum: null, objects: [], nextObjId };
  }
  const objects: PdfObjectEntry[] = [];
  if (img.kind === 'dct') {
    const imObjId = nextObjId++;
    objects.push(
      makeStreamPdfObject(
        encoder,
        imObjId,
        `/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /${img.colorSpace} /BitsPerComponent 8 /Filter /DCTDecode`,
        img.data
      )
    );
    return { imageObjNum: imObjId, objects, nextObjId };
  }
  if (img.kind === 'flate_passthrough') {
    const imObjId = nextObjId++;
    const colors = img.colorSpace === 'DeviceRGB' ? 3 : 1;
    objects.push(
      makeStreamPdfObject(
        encoder,
        imObjId,
        `/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /${img.colorSpace} /BitsPerComponent 8 /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors ${colors} /BitsPerComponent 8 /Columns ${img.width} >>`,
        img.data
      )
    );
    return { imageObjNum: imObjId, objects, nextObjId };
  }

  let smaskClause = '';
  if (img.alphaData) {
    const smaskId = nextObjId++;
    objects.push(
      makeStreamPdfObject(
        encoder,
        smaskId,
        `/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceGray /BitsPerComponent 8`,
        img.alphaData
      )
    );
    smaskClause = ` /SMask ${smaskId} 0 R`;
  }
  const imObjId = nextObjId++;
  objects.push(
    makeStreamPdfObject(
      encoder,
      imObjId,
      `/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8${smaskClause}`,
      img.rgbData
    )
  );
  return { imageObjNum: imObjId, objects, nextObjId };
}

function renderLogoOrMonogram(
  cmds: string[],
  x: number,
  yBottom: number,
  boxSize: number,
  companyName: string,
  rasterImg: PdfRasterImage | null,
  hasImageXObject: boolean
): void {
  // Subtle crisp framed container for the company logo
  cmds.push('0.98 0.99 1.00 rg');
  cmds.push(`${x.toFixed(1)} ${yBottom.toFixed(1)} ${boxSize.toFixed(1)} ${boxSize.toFixed(1)} re f`);
  cmds.push('0.80 0.86 0.94 RG 0.65 w');
  cmds.push(`${x.toFixed(1)} ${yBottom.toFixed(1)} ${boxSize.toFixed(1)} ${boxSize.toFixed(1)} re S`);

  if (rasterImg && hasImageXObject) {
    const pad = Math.max(2, boxSize * 0.08);
    const inner = boxSize - pad * 2;
    const scale = Math.min(inner / rasterImg.width, inner / rasterImg.height);
    const drawW = Math.max(1, rasterImg.width * scale);
    const drawH = Math.max(1, rasterImg.height * scale);
    const drawX = x + (boxSize - drawW) / 2;
    const drawY = yBottom + (boxSize - drawH) / 2;
    cmds.push('q');
    cmds.push(
      `${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${drawX.toFixed(2)} ${drawY.toFixed(2)} cm`
    );
    cmds.push('/Im1 Do');
    cmds.push('Q');
    return;
  }

  // Fallback geometric monogram badge when no raster logo is configured
  const pad = Math.max(2, boxSize * 0.08);
  const inner = boxSize - pad * 2;
  cmds.push('0.07 0.24 0.54 rg');
  cmds.push(
    `${(x + pad).toFixed(1)} ${(yBottom + pad).toFixed(1)} ${inner.toFixed(1)} ${inner.toFixed(1)} re f`
  );
  // Crisp cyan accent bar along the top edge of the monogram crest
  cmds.push('0.02 0.71 0.83 rg');
  cmds.push(
    `${(x + pad).toFixed(1)} ${(yBottom + pad + inner - Math.max(2.5, inner * 0.12)).toFixed(1)} ${inner.toFixed(1)} ${Math.max(2.5, inner * 0.12).toFixed(1)} re f`
  );
  const initials = extractCompanyInitials(companyName);
  const fontSize = Math.max(8, Math.round(boxSize * 0.36));
  const textOffsetX = initials.length >= 2 ? fontSize * 0.68 : fontSize * 0.36;
  const textX = x + boxSize / 2 - textOffsetX;
  const textY = yBottom + boxSize / 2 - fontSize * 0.36;
  cmds.push('1 1 1 rg');
  cmds.push(`BT /F2 ${fontSize} Tf ${textX.toFixed(1)} ${textY.toFixed(1)} Td (${pdfEscape(initials)}) Tj ET`);
}

function finalizePdfDocument(
  encoder: TextEncoder,
  totalPages: number,
  pageStreams: string[],
  pageWidth: number,
  pageHeight: number,
  rasterLogo: PdfRasterImage | null
): Uint8Array {
  // Objects:
  // 1: Catalog, 2: Pages, 3: Helvetica (/F1), 4: Helvetica-Bold (/F2),
  // optional image XObjects starting at 5, then per page [PageObj, StreamObj]
  const objects: PdfObjectEntry[] = [];
  let nextObjId = 5;

  const builtImages = buildLogoXObjects(encoder, rasterLogo, nextObjId);
  nextObjId = builtImages.nextObjId;

  const xObjectDict =
    builtImages.imageObjNum !== null ? ` /XObject << /Im1 ${builtImages.imageObjNum} 0 R >>` : '';

  const pageObjNums: number[] = [];
  const pageObjects: PdfObjectEntry[] = [];

  for (let i = 0; i < pageStreams.length; i++) {
    const pageObjId = nextObjId++;
    const streamObjId = nextObjId++;
    pageObjNums.push(pageObjId);

    pageObjects.push(
      makeTextPdfObject(
        encoder,
        pageObjId,
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xObjectDict} >> /Contents ${streamObjId} 0 R >>`
      )
    );
    pageObjects.push(
      makeStreamPdfObject(encoder, streamObjId, '', encoder.encode(pageStreams[i]))
    );
  }

  objects.push(makeTextPdfObject(encoder, 1, '<< /Type /Catalog /Pages 2 0 R >>'));
  objects.push(
    makeTextPdfObject(
      encoder,
      2,
      `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${totalPages} >>`
    )
  );
  objects.push(
    makeTextPdfObject(encoder, 3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  );
  objects.push(
    makeTextPdfObject(encoder, 4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>')
  );
  objects.push(...builtImages.objects);
  objects.push(...pageObjects);

  // Order objects sequentially by objNum so xref entries line up cleanly
  objects.sort((a, b) => a.objNum - b.objNum);

  const chunks: Uint8Array[] = [];
  const offsets: number[] = [0];
  let currentOffset = 0;

  const pushRaw = (bytes: Uint8Array) => {
    chunks.push(bytes);
    currentOffset += bytes.length;
  };
  const pushStr = (s: string) => {
    pushRaw(encoder.encode(s));
  };

  pushRaw(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  for (const obj of objects) {
    offsets.push(currentOffset);
    pushRaw(obj.bytes);
  }

  const xrefStart = currentOffset;
  pushStr(`xref\n0 ${objects.length + 1}\n`);
  pushStr('0000000000 65535 f \n');
  for (let i = 1; i < offsets.length; i++) {
    pushStr(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  pushStr(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);

  return concatBytes(chunks);
}

// ==================== LANDSCAPE REPORT PDF GENERATOR ====================

export interface PdfReportInput {
  companyName: string;
  companyContact: string;
  companyAddress: string;
  companyLogo?: string | null;
  reportTitle: string;
  generatedAt: string;
  dateRangeLabel: string;
  summaryItems: Array<{ label: string; value: string }>;
  columns: Array<{ key: string; label: string; width: number }>;
  rows: Array<Record<string, string | number | null>>;
}

export function buildReportPdf(input: PdfReportInput): Uint8Array {
  const encoder = new TextEncoder();
  const rasterLogo = decodeLogoForPdf(input.companyLogo);
  const hasLogoXObject = rasterLogo !== null;

  // Landscape A4: 842 x 595 points
  const pageWidth = 842;
  const pageHeight = 595;
  const marginX = 36;
  const topY = pageHeight - 30;
  const bottomY = 34;
  const printableWidth = pageWidth - marginX * 2;

  const totalWeight = input.columns.reduce((acc, col) => acc + col.width, 0) || 1;
  const cols = input.columns.map((col) => ({
    ...col,
    ptWidth: (col.width / totalWeight) * printableWidth,
  }));

  const rowsPerPageFirst = 20;
  const rowsPerPageNext = 26;

  const pagesRows: Array<Array<Record<string, string | number | null>>> = [];
  if (input.rows.length === 0) {
    pagesRows.push([]);
  } else {
    pagesRows.push(input.rows.slice(0, rowsPerPageFirst));
    let cursor = rowsPerPageFirst;
    while (cursor < input.rows.length) {
      pagesRows.push(input.rows.slice(cursor, cursor + rowsPerPageNext));
      cursor += rowsPerPageNext;
    }
  }

  const totalPages = pagesRows.length;
  const pageStreams: string[] = [];

  for (let p = 0; p < totalPages; p++) {
    const cmds: string[] = [];
    let y = topY;

    if (p === 0) {
      // Top two-tone corporate letterhead accent rule (Navy + Cyan lead bar)
      cmds.push('0.07 0.24 0.54 rg');
      cmds.push(`${marginX} ${y + 6} ${printableWidth} 3 re f`);
      cmds.push('0.02 0.71 0.83 rg');
      cmds.push(`${marginX} ${y + 6} 118 3 re f`);

      // Left Zone: Logo Box (44x44) + Company Identity
      const logoSize = 44;
      const logoBottomY = y - logoSize + 1;
      renderLogoOrMonogram(
        cmds,
        marginX,
        logoBottomY,
        logoSize,
        input.companyName,
        rasterLogo,
        hasLogoXObject
      );

      const textX = marginX + logoSize + 12;
      cmds.push('0.05 0.09 0.19 rg');
      cmds.push(
        `BT /F2 15 Tf ${textX} ${y - 12} Td (${pdfEscape(truncateText(input.companyName, 44))}) Tj ET`
      );

      const addressText = input.companyAddress.trim();
      const contactText = input.companyContact.trim();
      cmds.push('0.28 0.34 0.44 rg');
      if (addressText) {
        cmds.push(
          `BT /F1 8.5 Tf ${textX} ${y - 26} Td (${pdfEscape(
            truncateText(`Address: ${addressText}`, 68)
          )}) Tj ET`
        );
      }
      if (contactText) {
        cmds.push(
          `BT /F1 8.5 Tf ${textX} ${y - (addressText ? 38 : 26)} Td (${pdfEscape(
            truncateText(`Contact: ${contactText}`, 68)
          )}) Tj ET`
        );
      }

      // Right Zone: Official Document Block
      const metaBoxX = pageWidth - marginX - 270;
      cmds.push('0.96 0.98 1.00 rg');
      cmds.push(`${metaBoxX} ${logoBottomY} 270 ${logoSize} re f`);
      cmds.push('0.84 0.89 0.96 RG 0.6 w');
      cmds.push(`${metaBoxX} ${logoBottomY} 270 ${logoSize} re S`);

      cmds.push('0.04 0.45 0.56 rg');
      cmds.push(
        `BT /F2 7.5 Tf ${metaBoxX + 10} ${y - 10} Td (OFFICIAL FLEET OPERATIONS REPORT) Tj ET`
      );
      cmds.push('0.05 0.09 0.19 rg');
      cmds.push(
        `BT /F2 11 Tf ${metaBoxX + 10} ${y - 22} Td (${pdfEscape(truncateText(input.reportTitle, 38))}) Tj ET`
      );
      cmds.push('0.28 0.34 0.44 rg');
      cmds.push(
        `BT /F1 8 Tf ${metaBoxX + 10} ${y - 33} Td (${pdfEscape(
          truncateText(`Period: ${input.dateRangeLabel}`, 44)
        )}) Tj ET`
      );
      cmds.push(
        `BT /F1 7.5 Tf ${metaBoxX + 10} ${y - 42} Td (${pdfEscape(
          truncateText(`Generated (Harare): ${input.generatedAt}`, 38)
        )}) Tj ET`
      );
      cmds.push('0.07 0.24 0.54 rg');
      cmds.push(
        `BT /F2 8 Tf ${pageWidth - marginX - 58} ${y - 42} Td (${pdfEscape(
          `Page ${p + 1} of ${totalPages}`
        )}) Tj ET`
      );

      y = logoBottomY - 8;
      cmds.push('0.78 0.84 0.92 RG 0.7 w');
      cmds.push(`${marginX} ${y + 3} m ${pageWidth - marginX} ${y + 3} l S`);
      y -= 10;

      // Summary block on first page
      if (input.summaryItems.length > 0) {
        const summaryText = input.summaryItems.map((s) => `${s.label}: ${s.value}`).join('   |   ');
        cmds.push('0.94 0.97 1.00 rg');
        cmds.push(`${marginX} ${y - 6} ${printableWidth} 19 re f`);
        cmds.push('0.84 0.89 0.96 RG 0.5 w');
        cmds.push(`${marginX} ${y - 6} ${printableWidth} 19 re S`);
        cmds.push('0.06 0.09 0.16 rg');
        cmds.push(
          `BT /F2 8.5 Tf ${marginX + 8} ${y} Td (${pdfEscape(truncateText(summaryText, 130))}) Tj ET`
        );
        y -= 26;
      } else {
        y -= 4;
      }
    } else {
      // Compact branded continuation header
      const miniLogo = 22;
      renderLogoOrMonogram(
        cmds,
        marginX,
        y - miniLogo + 6,
        miniLogo,
        input.companyName,
        rasterLogo,
        hasLogoXObject
      );
      cmds.push('0.05 0.09 0.19 rg');
      cmds.push(
        `BT /F2 11 Tf ${marginX + 28} ${y - 3} Td (${pdfEscape(
          truncateText(`${input.companyName}  |  ${input.reportTitle}`, 72)
        )}) Tj ET`
      );
      const subLine = [input.companyAddress, input.companyContact, `Period: ${input.dateRangeLabel}`]
        .filter(Boolean)
        .join('  |  ');
      cmds.push('0.36 0.42 0.52 rg');
      cmds.push(
        `BT /F1 8 Tf ${marginX + 28} ${y - 14} Td (${pdfEscape(truncateText(subLine, 98))}) Tj ET`
      );
      cmds.push('0.07 0.24 0.54 rg');
      cmds.push(
        `BT /F2 8.5 Tf ${pageWidth - marginX - 60} ${y - 4} Td (${pdfEscape(
          `Page ${p + 1} of ${totalPages}`
        )}) Tj ET`
      );
      y -= 23;
      cmds.push('0.80 0.84 0.88 RG 0.6 w');
      cmds.push(`${marginX} ${y + 3} m ${pageWidth - marginX} ${y + 3} l S`);
      y -= 14;
    }

    // Table header bar
    cmds.push('0.07 0.24 0.54 rg');
    cmds.push(`${marginX} ${y - 6} ${printableWidth} 18 re f`);
    cmds.push('1 1 1 rg');

    let colX = marginX + 4;
    for (const col of cols) {
      const maxChars = Math.max(4, Math.floor((col.ptWidth - 6) / 4.8));
      cmds.push(
        `BT /F2 8 Tf ${colX.toFixed(1)} ${y} Td (${pdfEscape(truncateText(col.label, maxChars))}) Tj ET`
      );
      colX += col.ptWidth;
    }
    y -= 20;

    // Table rows
    const pageData = pagesRows[p];
    if (pageData.length === 0) {
      cmds.push('0.39 0.45 0.55 rg');
      cmds.push(
        `BT /F1 10 Tf ${marginX + 6} ${y - 10} Td (No records match the selected filters.) Tj ET`
      );
    } else {
      for (let r = 0; r < pageData.length; r++) {
        const row = pageData[r];
        if (r % 2 === 1) {
          cmds.push('0.97 0.98 1.00 rg');
          cmds.push(`${marginX} ${y - 5} ${printableWidth} 17 re f`);
        }

        cmds.push('0.12 0.16 0.23 rg');
        let cellX = marginX + 4;
        for (const col of cols) {
          const raw = row[col.key];
          const text = raw === null || raw === undefined || raw === '' ? '-' : String(raw);
          const maxChars = Math.max(4, Math.floor((col.ptWidth - 6) / 4.4));
          cmds.push(
            `BT /F1 8 Tf ${cellX.toFixed(1)} ${y} Td (${pdfEscape(truncateText(text, maxChars))}) Tj ET`
          );
          cellX += col.ptWidth;
        }

        cmds.push('0.90 0.92 0.95 RG 0.4 w');
        cmds.push(`${marginX} ${y - 5} m ${pageWidth - marginX} ${y - 5} l S`);
        y -= 17;
      }
    }

    // Authentic company footer on every page
    cmds.push('0.82 0.87 0.93 RG 0.5 w');
    cmds.push(`${marginX} ${bottomY - 2} m ${pageWidth - marginX} ${bottomY - 2} l S`);
    cmds.push('0.40 0.46 0.55 rg');
    const footerLeft = [input.companyName, input.companyAddress, input.companyContact]
      .filter(Boolean)
      .join('  |  ');
    cmds.push(
      `BT /F1 7.5 Tf ${marginX} ${bottomY - 13} Td (${pdfEscape(truncateText(footerLeft, 108))}) Tj ET`
    );
    cmds.push(
      `BT /F1 7.5 Tf ${pageWidth - marginX - 185} ${bottomY - 13} Td (${pdfEscape(
        `Fleet Secure Official Record  |  Page ${p + 1} of ${totalPages}`
      )}) Tj ET`
    );

    pageStreams.push(cmds.join('\n'));
  }

  return finalizePdfDocument(
    encoder,
    totalPages,
    pageStreams,
    pageWidth,
    pageHeight,
    rasterLogo
  );
}

// ==================== PORTRAIT A4 DIGITAL CHECKLIST PDF GENERATOR ====================

export interface PdfChecklistInput {
  companyName: string;
  companyContact: string;
  companyAddress: string;
  companyLogo?: string | null;
  checklistId: number;
  statusLabel: string;
  hirerLabel: string;
  hirerName: string;
  representative: string;
  cell: string;
  carModel: string;
  vehicleType: string;
  colour: string;
  regNumber: string;
  hireDate: string;
  days: number | null;
  returnDate: string | null;
  mileageOut: number;
  mileageIn: number | null;
  nextServiceMileage: number | null;
  datetimeIn: string;
  fuelType: string;
  fuelOut: string;
  fuelIn: string;
  items: Array<{
    idx: number;
    label: string;
    outText: string;
    inText: string;
    note: string;
  }>;
  differences: Array<{ label: string; outText: string; inText: string }>;
  sketchSummary: string[];
  declarationText: string;
  signatureGroupHeaders?: [string, string];
  signaturesSummary: Array<{ roleLabel: string; name: string; idNumber: string; signedAt: string }>;
  generatedAt: string;
}

export function buildChecklistPdf(input: PdfChecklistInput): Uint8Array {
  const encoder = new TextEncoder();
  const rasterLogo = decodeLogoForPdf(input.companyLogo);
  const hasLogoXObject = rasterLogo !== null;

  // Portrait A4: 595 x 842 pt
  const pageWidth = 595;
  const pageHeight = 842;
  const marginX = 36;
  const topY = pageHeight - 30;
  const bottomY = 40;
  const printableWidth = pageWidth - marginX * 2;

  const pageStreams: string[] = [];
  let cmds: string[] = [];
  let y = topY;

  const startNewPage = () => {
    if (cmds.length > 0) {
      pageStreams.push(cmds.join('\n'));
    }
    cmds = [];
    y = topY;
    const miniLogo = 20;
    renderLogoOrMonogram(
      cmds,
      marginX,
      y - miniLogo + 5,
      miniLogo,
      input.companyName,
      rasterLogo,
      hasLogoXObject
    );
    cmds.push('0.05 0.09 0.19 rg');
    cmds.push(
      `BT /F2 10.5 Tf ${marginX + 26} ${y - 2} Td (${pdfEscape(
        truncateText(`${input.companyName} - Digital Vehicle Checklist #${input.checklistId}`, 66)
      )}) Tj ET`
    );
    const sub = [input.companyAddress, input.companyContact].filter(Boolean).join('  |  ');
    if (sub) {
      cmds.push('0.36 0.42 0.52 rg');
      cmds.push(
        `BT /F1 7.5 Tf ${marginX + 26} ${y - 12} Td (${pdfEscape(truncateText(sub, 76))}) Tj ET`
      );
    }
    y -= 20;
    cmds.push('0.80 0.84 0.88 RG 0.6 w');
    cmds.push(`${marginX} ${y + 3} m ${pageWidth - marginX} ${y + 3} l S`);
    y -= 14;
  };

  const ensureSpace = (needed: number) => {
    if (y - needed < bottomY) {
      startNewPage();
    }
  };

  // Page 1 Official Company Letterhead
  cmds.push('0.07 0.24 0.54 rg');
  cmds.push(`${marginX} ${y + 6} ${printableWidth} 2.8 re f`);
  cmds.push('0.02 0.71 0.83 rg');
  cmds.push(`${marginX} ${y + 6} 92 2.8 re f`);

  const logoSize = 42;
  const logoBottomY = y - logoSize + 1;
  renderLogoOrMonogram(
    cmds,
    marginX,
    logoBottomY,
    logoSize,
    input.companyName,
    rasterLogo,
    hasLogoXObject
  );

  const leftTextX = marginX + logoSize + 10;
  cmds.push('0.05 0.09 0.19 rg');
  cmds.push(
    `BT /F2 13.5 Tf ${leftTextX} ${y - 11} Td (${pdfEscape(truncateText(input.companyName, 30))}) Tj ET`
  );
  cmds.push('0.28 0.34 0.44 rg');
  const addrTrim = input.companyAddress.trim();
  const contactTrim = input.companyContact.trim();
  if (addrTrim) {
    cmds.push(
      `BT /F1 8 Tf ${leftTextX} ${y - 24} Td (${pdfEscape(truncateText(addrTrim, 46))}) Tj ET`
    );
  }
  if (contactTrim) {
    cmds.push(
      `BT /F1 8 Tf ${leftTextX} ${y - (addrTrim ? 35 : 24)} Td (${pdfEscape(
        truncateText(`Tel: ${contactTrim}`, 46)
      )}) Tj ET`
    );
  }

  // Right Zone: Checklist Slip Identification Box
  const docBoxW = 198;
  const docBoxX = pageWidth - marginX - docBoxW;
  cmds.push('0.96 0.98 1.00 rg');
  cmds.push(`${docBoxX} ${logoBottomY} ${docBoxW} ${logoSize} re f`);
  cmds.push('0.84 0.89 0.96 RG 0.6 w');
  cmds.push(`${docBoxX} ${logoBottomY} ${docBoxW} ${logoSize} re S`);

  cmds.push('0.04 0.45 0.56 rg');
  cmds.push(`BT /F2 7 Tf ${docBoxX + 8} ${y - 9} Td (VEHICLE INSPECTION SLIP) Tj ET`);
  cmds.push('0.05 0.09 0.19 rg');
  cmds.push(
    `BT /F2 10.5 Tf ${docBoxX + 8} ${y - 20} Td (${pdfEscape(`Checklist #${input.checklistId} (${input.regNumber})`)}) Tj ET`
  );
  cmds.push(input.statusLabel.includes('COMPLETED') ? '0.06 0.48 0.30 rg' : '0.06 0.46 0.58 rg');
  cmds.push(
    `BT /F2 8 Tf ${docBoxX + 8} ${y - 31} Td (${pdfEscape(truncateText(`Status: ${input.statusLabel}`, 32))}) Tj ET`
  );
  cmds.push('0.40 0.46 0.55 rg');
  cmds.push(
    `BT /F1 7 Tf ${docBoxX + 8} ${y - 40} Td (${pdfEscape(truncateText(`Generated: ${input.generatedAt}`, 34))}) Tj ET`
  );

  y = logoBottomY - 7;
  cmds.push('0.78 0.84 0.92 RG 0.7 w');
  cmds.push(`${marginX} ${y + 3} m ${pageWidth - marginX} ${y + 3} l S`);
  y -= 13;

  // Sections A-E Metadata Grid
  const metaRows: [string, string][] = [
    [`${input.hirerLabel}: ${input.hirerName}`, `Representative: ${input.representative || '-'}   |   Cell: ${input.cell || '-'}`],
    [`Vehicle: ${input.carModel} (${input.vehicleType})`, `Reg: ${input.regNumber}   |   Colour: ${input.colour || '-'}`],
    [`Hire Date: ${input.hireDate}${input.days !== null ? ` (${input.days} day${input.days === 1 ? '' : 's'})` : ' (Open-ended)'}`, `Expected Return: ${input.returnDate || 'Optional / Not set'}`],
    [`Mileage OUT: ${input.mileageOut.toLocaleString()} km`, `Mileage IN: ${input.mileageIn !== null ? `${input.mileageIn.toLocaleString()} km` : 'Open'}`],
    [
      `Fuel (${input.fuelType.toUpperCase()}): OUT ${input.fuelOut || 'N/A'} | IN ${input.fuelIn || '-'}`,
      `Next Service: ${input.nextServiceMileage !== null ? `${input.nextServiceMileage.toLocaleString()} km` : '-'} | Date IN: ${input.datetimeIn || 'Open'}`,
    ],
  ];

  for (const [left, right] of metaRows) {
    ensureSpace(16);
    cmds.push('0.96 0.98 1.00 rg');
    cmds.push(`${marginX} ${y - 4} ${printableWidth} 15 re f`);
    cmds.push('0.09 0.13 0.22 rg');
    cmds.push(`BT /F1 8.5 Tf ${marginX + 4} ${y} Td (${pdfEscape(truncateText(left, 56))}) Tj ET`);
    cmds.push(`BT /F1 8.5 Tf ${marginX + 265} ${y} Td (${pdfEscape(truncateText(right, 58))}) Tj ET`);
    y -= 17;
  }
  y -= 6;

  // Section F Inspection Table
  ensureSpace(30);
  cmds.push('0.07 0.24 0.54 rg');
  cmds.push(`${marginX} ${y - 4} ${printableWidth} 16 re f`);
  cmds.push('1 1 1 rg');
  cmds.push(`BT /F2 8 Tf ${marginX + 4} ${y} Td (#) Tj ET`);
  cmds.push(`BT /F2 8 Tf ${marginX + 24} ${y} Td (Checklist Item) Tj ET`);
  cmds.push(`BT /F2 8 Tf ${marginX + 215} ${y} Td (OUT) Tj ET`);
  cmds.push(`BT /F2 8 Tf ${marginX + 355} ${y} Td (IN) Tj ET`);
  cmds.push(`BT /F2 8 Tf ${marginX + 455} ${y} Td (Note) Tj ET`);
  y -= 16;

  for (let i = 0; i < input.items.length; i++) {
    const it = input.items[i];
    ensureSpace(16);
    if (i % 2 === 1) {
      cmds.push('0.97 0.98 1.00 rg');
      cmds.push(`${marginX} ${y - 4} ${printableWidth} 14 re f`);
    }
    cmds.push('0.12 0.16 0.23 rg');
    cmds.push(`BT /F1 7.5 Tf ${marginX + 4} ${y} Td (${it.idx}) Tj ET`);
    cmds.push(`BT /F1 7.5 Tf ${marginX + 24} ${y} Td (${pdfEscape(truncateText(it.label, 38))}) Tj ET`);
    cmds.push(`BT /F1 7.5 Tf ${marginX + 215} ${y} Td (${pdfEscape(truncateText(it.outText || '-', 28))}) Tj ET`);
    cmds.push(`BT /F1 7.5 Tf ${marginX + 355} ${y} Td (${pdfEscape(truncateText(it.inText || '-', 20))}) Tj ET`);
    cmds.push(`BT /F1 7.5 Tf ${marginX + 455} ${y} Td (${pdfEscape(truncateText(it.note || '-', 14))}) Tj ET`);
    cmds.push('0.90 0.92 0.95 RG 0.35 w');
    cmds.push(`${marginX} ${y - 4} m ${pageWidth - marginX} ${y - 4} l S`);
    y -= 14;
  }

  // Differences summary (on return)
  if (input.differences.length > 0) {
    y -= 8;
    ensureSpace(32);
    cmds.push('0.75 0.15 0.15 rg');
    cmds.push(`BT /F2 10 Tf ${marginX} ${y} Td (Return Inspection Differences (${input.differences.length})) Tj ET`);
    y -= 14;
    for (const diff of input.differences) {
      ensureSpace(14);
      cmds.push('0.12 0.16 0.23 rg');
      const line = `- ${diff.label}: OUT "${diff.outText}" -> IN "${diff.inText}"`;
      cmds.push(`BT /F1 8 Tf ${marginX + 6} ${y} Td (${pdfEscape(truncateText(line, 110))}) Tj ET`);
      y -= 12;
    }
  }

  // Sketch Summary
  y -= 8;
  ensureSpace(32);
  cmds.push('0.06 0.09 0.16 rg');
  cmds.push(`BT /F2 10 Tf ${marginX} ${y} Td (Vehicle Condition Sketch Notes) Tj ET`);
  y -= 13;
  for (const sLine of input.sketchSummary) {
    for (const wrapped of wrapPdfLine(sLine, 105)) {
      ensureSpace(12);
      cmds.push('0.18 0.23 0.32 rg');
      cmds.push(`BT /F1 8 Tf ${marginX + 6} ${y} Td (${pdfEscape(wrapped)}) Tj ET`);
      y -= 11;
    }
  }

  // Section G Declaration & Signatures
  y -= 8;
  ensureSpace(40);
  cmds.push('0.06 0.09 0.16 rg');
  cmds.push(`BT /F2 10 Tf ${marginX} ${y} Td (Section G: Declaration & Sign-Off) Tj ET`);
  y -= 13;
  for (const line of wrapPdfLine(input.declarationText, 105)) {
    ensureSpace(12);
    cmds.push('0.20 0.25 0.34 rg');
    cmds.push(`BT /F1 8 Tf ${marginX} ${y} Td (${pdfEscape(line)}) Tj ET`);
    y -= 11;
  }

  y -= 6;
  const groupHeaders = input.signatureGroupHeaders ?? [
    'CHECK-OUT SIGNATURES',
    'CHECK-IN / RETURN SIGNATURES',
  ];
  const sigPairs: Array<[string, number, number]> = [
    [groupHeaders[0], 0, 1],
    [groupHeaders[1], 2, 3],
  ];
  const halfW = (printableWidth - 10) / 2;
  for (const [groupTitle, leftIdx, rightIdx] of sigPairs) {
    ensureSpace(46);
    cmds.push('0.94 0.97 1.00 rg');
    cmds.push(`${marginX} ${y - 36} ${printableWidth} 40 re f`);
    cmds.push('0.80 0.87 0.95 RG 0.5 w');
    cmds.push(`${marginX} ${y - 36} ${printableWidth} 40 re S`);
    cmds.push('0.07 0.25 0.52 rg');
    cmds.push(`BT /F2 7.5 Tf ${marginX + 6} ${y - 6} Td (${pdfEscape(groupTitle)}) Tj ET`);

    const sigCols: Array<[number, number]> = [
      [leftIdx, marginX + 6],
      [rightIdx, marginX + halfW + 14],
    ];
    for (const [sigIdx, colX] of sigCols) {
      const sig = input.signaturesSummary[sigIdx];
      if (!sig) continue;
      cmds.push('0.09 0.13 0.22 rg');
      cmds.push(
        `BT /F2 8 Tf ${colX.toFixed(1)} ${y - 17} Td (${pdfEscape(truncateText(sig.roleLabel, 40))}) Tj ET`
      );
      const detailLine = `${sig.name || 'Pending'} | ID: ${sig.idNumber || '-'}`;
      cmds.push('0.20 0.25 0.34 rg');
      cmds.push(
        `BT /F1 7.5 Tf ${colX.toFixed(1)} ${y - 27} Td (${pdfEscape(truncateText(detailLine, 46))}) Tj ET`
      );
      cmds.push('0.40 0.46 0.55 rg');
      cmds.push(
        `BT /F1 7 Tf ${colX.toFixed(1)} ${y - 34} Td (${pdfEscape(
          truncateText(`Signed: ${sig.signedAt || 'Pending'}`, 46)
        )}) Tj ET`
      );
    }
    y -= 44;
  }

  if (cmds.length > 0) {
    pageStreams.push(cmds.join('\n'));
  }

  // Branded Footer on every page
  const totalPages = pageStreams.length;
  const footerLeft = [input.companyName, input.companyAddress, input.companyContact]
    .filter(Boolean)
    .join('  |  ');
  for (let p = 0; p < totalPages; p++) {
    pageStreams[p] +=
      `\n0.82 0.87 0.93 RG 0.5 w\n${marginX} 30 m ${pageWidth - marginX} 30 l S` +
      `\n0.40 0.46 0.55 rg\nBT /F1 7.5 Tf ${marginX} 19 Td (${pdfEscape(
        truncateText(footerLeft, 72)
      )}) Tj ET` +
      `\nBT /F1 7.5 Tf ${pageWidth - marginX - 135} 19 Td (${pdfEscape(
        `Checklist #${input.checklistId}  |  Page ${p + 1} of ${totalPages}`
      )}) Tj ET`;
  }

  return finalizePdfDocument(
    encoder,
    totalPages,
    pageStreams,
    pageWidth,
    pageHeight,
    rasterLogo
  );
}
