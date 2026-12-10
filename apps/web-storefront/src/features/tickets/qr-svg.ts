/**
 * F1-007 — Generador QR SVG determinista conforme a ISO/IEC 18004 (Modo Byte, ECC-L, Versiones 1–10).
 * 0 dependencias externas, ~2.5 kB gzip, alto contraste puro #000000 sobre #FFFFFF con quiet zone de 4 módulos.
 * Soporta payloads compactos Ed25519 (`v1.<ticketId>.<eventShort>.<keyVer>.<nonce>.<sig>`, ~138–142 bytes -> Versión 7).
 */

interface QrVersionSpec {
  readonly version: number;
  readonly totalDataCodewords: number;
  readonly ecPerBlock: number;
  readonly g1Blocks: number;
  readonly g1DataCw: number;
  readonly g2Blocks: number;
  readonly g2DataCw: number;
  readonly alignmentCoords: readonly number[];
}

// Tabla oficial ISO/IEC 18004 Nivel L (Versiones 1..10, capacidad hasta 271 bytes)
const QR_VERSIONS_L: readonly QrVersionSpec[] = [
  { version: 1, totalDataCodewords: 19, ecPerBlock: 7, g1Blocks: 1, g1DataCw: 19, g2Blocks: 0, g2DataCw: 0, alignmentCoords: [] },
  { version: 2, totalDataCodewords: 34, ecPerBlock: 10, g1Blocks: 1, g1DataCw: 34, g2Blocks: 0, g2DataCw: 0, alignmentCoords: [6, 18] },
  { version: 3, totalDataCodewords: 55, ecPerBlock: 15, g1Blocks: 1, g1DataCw: 55, g2Blocks: 0, g2DataCw: 0, alignmentCoords: [6, 22] },
  { version: 4, totalDataCodewords: 80, ecPerBlock: 20, g1Blocks: 1, g1DataCw: 80, g2Blocks: 0, g2DataCw: 0, alignmentCoords: [6, 26] },
  { version: 5, totalDataCodewords: 108, ecPerBlock: 26, g1Blocks: 1, g1DataCw: 108, g2Blocks: 0, g2DataCw: 0, alignmentCoords: [6, 30] },
  { version: 6, totalDataCodewords: 136, ecPerBlock: 18, g1Blocks: 2, g1DataCw: 68, g2Blocks: 0, g2DataCw: 0, alignmentCoords: [6, 34] },
  { version: 7, totalDataCodewords: 156, ecPerBlock: 20, g1Blocks: 2, g1DataCw: 78, g2Blocks: 0, g2DataCw: 0, alignmentCoords: [6, 22, 38] },
  { version: 8, totalDataCodewords: 194, ecPerBlock: 24, g1Blocks: 2, g1DataCw: 97, g2Blocks: 0, g2DataCw: 0, alignmentCoords: [6, 24, 42] },
  { version: 9, totalDataCodewords: 232, ecPerBlock: 30, g1Blocks: 2, g1DataCw: 116, g2Blocks: 0, g2DataCw: 0, alignmentCoords: [6, 26, 46] },
  { version: 10, totalDataCodewords: 274, ecPerBlock: 18, g1Blocks: 2, g1DataCw: 68, g2Blocks: 2, g2DataCw: 69, alignmentCoords: [6, 28, 50] },
];

const TEXT_ENCODER = new TextEncoder();

export interface QrMatrix {
  readonly version: number;
  readonly size: number;
  readonly mask: number;
  /** Arreglo plano row-major (`size * size`): 1 = módulo oscuro, 0 = claro */
  readonly modules: Uint8Array;
}

export interface QrSvgData {
  readonly version: number;
  readonly moduleCount: number;
  readonly quietZone: number;
  readonly viewBoxSize: number;
  readonly pathD: string;
}

function gfMul(a: number, b: number): number {
  let x = a;
  let y = b;
  let result = 0;
  for (let i = 0; i < 8; i += 1) {
    if ((y & 1) !== 0) result ^= x;
    const hi = x & 0x80;
    x = (x << 1) & 0xff;
    if (hi !== 0) x ^= 0x1d;
    y >>>= 1;
  }
  return result;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = (next[j]! ^ poly[j]!) & 0xff;
      next[j + 1] = (next[j + 1]! ^ gfMul(poly[j]!, root)) & 0xff;
    }
    poly = next;
    root = gfMul(root, 2);
  }
  return poly;
}

function rsComputeRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i]! ^ rem[0]!;
    for (let j = 0; j < ecCount - 1; j += 1) {
      rem[j] = rem[j + 1]!;
    }
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] = rem[j]! ^ gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

function selectVersionForByteLength(byteLength: number): QrVersionSpec {
  for (const spec of QR_VERSIONS_L) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const capacityBytes = Math.floor((spec.totalDataCodewords * 8 - 4 - countBits) / 8);
    if (byteLength <= capacityBytes) {
      return spec;
    }
  }
  throw new RangeError(
    `Payload QR excede capacidad máxima soportada (271 bytes, recibidos: ${byteLength}).`,
  );
}

function encodeDataCodewords(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const bitBuffer: number[] = [];
  const pushBits = (value: number, bitCount: number) => {
    for (let i = bitCount - 1; i >= 0; i -= 1) {
      bitBuffer.push((value >>> i) & 1);
    }
  };

  // Modo Byte (0100) + longitud de caracteres
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i]!, 8);
  }

  const totalBits = spec.totalDataCodewords * 8;
  const terminatorLen = Math.min(4, totalBits - bitBuffer.length);
  pushBits(0, terminatorLen);

  while (bitBuffer.length % 8 !== 0) {
    bitBuffer.push(0);
  }

  const codewords = new Uint8Array(spec.totalDataCodewords);
  const byteCount = bitBuffer.length / 8;
  for (let i = 0; i < byteCount; i += 1) {
    let val = 0;
    for (let b = 0; b < 8; b += 1) {
      val = (val << 1) | bitBuffer[i * 8 + b]!;
    }
    codewords[i] = val;
  }

  // Bytes de relleno alternos 0xEC / 0x11 (ISO/IEC 18004 §7.4.9)
  let padToggle = true;
  for (let i = byteCount; i < spec.totalDataCodewords; i += 1) {
    codewords[i] = padToggle ? 0xec : 0x11;
    padToggle = !padToggle;
  }

  return codewords;
}

function interleaveBlocks(dataCodewords: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let b = 0; b < spec.g1Blocks; b += 1) {
    const block = dataCodewords.subarray(offset, offset + spec.g1DataCw);
    dataBlocks.push(block);
    ecBlocks.push(rsComputeRemainder(block, spec.ecPerBlock));
    offset += spec.g1DataCw;
  }
  for (let b = 0; b < spec.g2Blocks; b += 1) {
    const block = dataCodewords.subarray(offset, offset + spec.g2DataCw);
    dataBlocks.push(block);
    ecBlocks.push(rsComputeRemainder(block, spec.ecPerBlock));
    offset += spec.g2DataCw;
  }

  const totalBlocks = spec.g1Blocks + spec.g2Blocks;
  const totalBytes = spec.totalDataCodewords + totalBlocks * spec.ecPerBlock;
  const out = new Uint8Array(totalBytes);
  let outIdx = 0;

  const maxDataLen = Math.max(spec.g1DataCw, spec.g2DataCw);
  for (let col = 0; col < maxDataLen; col += 1) {
    for (const block of dataBlocks) {
      if (col < block.length) {
        out[outIdx++] = block[col]!;
      }
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col += 1) {
    for (const ec of ecBlocks) {
      out[outIdx++] = ec[col]!;
    }
  }

  return out;
}

function computeFormatInfoBits(mask: number): number {
  const data = (0b01 << 3) | (mask & 0x07); // ECC-L = 01
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem & (1 << i)) !== 0) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionInfoBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem & (1 << i)) !== 0) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function matchesMask(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function evaluatePenalty(modules: Uint8Array, size: number): number {
  let penalty = 0;
  let darkCount = 0;

  // N1: corridas consecutivas >= 5 en filas y columnas
  for (let r = 0; r < size; r += 1) {
    let runColor = -1;
    let runLen = 0;
    for (let c = 0; c < size; c += 1) {
      const bit = modules[r * size + c]!;
      darkCount += bit;
      if (bit === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = bit;
        runLen = 1;
      }
    }
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = -1;
    let runLen = 0;
    for (let r = 0; r < size; r += 1) {
      const bit = modules[r * size + c]!;
      if (bit === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = bit;
        runLen = 1;
      }
    }
  }

  // N2: bloques 2x2 del mismo color
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const bit = modules[r * size + c]!;
      if (
        bit === modules[r * size + c + 1] &&
        bit === modules[(r + 1) * size + c] &&
        bit === modules[(r + 1) * size + c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // N4: balance de proporción de módulos oscuros respecto a 50%
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

function drawFormatInfo(modules: Uint8Array, isFunction: Uint8Array, size: number, mask: number): void {
  const bits = computeFormatInfoBits(mask);
  const setFmt = (r: number, c: number, bitIndex: number) => {
    const idx = r * size + c;
    modules[idx] = (bits >>> bitIndex) & 1;
    isFunction[idx] = 1;
  };

  // Copia superior izquierda (bits 14..0)
  const topLeftCols = [0, 1, 2, 3, 4, 5, 7, 8];
  for (let i = 0; i < topLeftCols.length; i += 1) {
    setFmt(8, topLeftCols[i]!, 14 - i);
  }
  const topLeftRows = [7, 5, 4, 3, 2, 1, 0];
  for (let i = 0; i < topLeftRows.length; i += 1) {
    setFmt(topLeftRows[i]!, 8, 6 - i);
  }

  // Copia dividida inferior izquierda + superior derecha
  for (let i = 0; i < 7; i += 1) {
    setFmt(size - 1 - i, 8, 14 - i);
  }
  for (let i = 0; i < 8; i += 1) {
    setFmt(8, size - 8 + i, 7 - i);
  }

  // Módulo oscuro fijo (ISO/IEC 18004)
  const darkIdx = (size - 8) * size + 8;
  modules[darkIdx] = 1;
  isFunction[darkIdx] = 1;
}

/**
 * Codifica cualquier cadena UTF-8 (`<= 271` bytes) en una matriz QR determinista ISO/IEC 18004.
 */
export function encodeQrMatrix(payload: string): QrMatrix {
  if (payload.length === 0) {
    throw new RangeError("El payload QR no puede estar vacío.");
  }
  const bytes = TEXT_ENCODER.encode(payload);
  const spec = selectVersionForByteLength(bytes.length);
  const size = 17 + 4 * spec.version;

  const baseModules = new Uint8Array(size * size);
  const isFunction = new Uint8Array(size * size);

  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    const idx = r * size + c;
    baseModules[idx] = dark ? 1 : 0;
    isFunction[idx] = 1;
  };

  // 1. Tres patrones finder 7x7 + separadores blancos de 1 módulo
  const drawFinder = (topR: number, leftC: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = topR + dr;
        const c = leftC + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        setFn(r, c, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // 2. Patrones de alineamiento 5x5 (Versiones >= 2)
  const coords = spec.alignmentCoords;
  for (let i = 0; i < coords.length; i += 1) {
    for (let j = 0; j < coords.length; j += 1) {
      const isCorner =
        (i === 0 && j === 0) ||
        (i === 0 && j === coords.length - 1) ||
        (i === coords.length - 1 && j === 0);
      if (isCorner) continue;
      const cr = coords[i]!;
      const cc = coords[j]!;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFn(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // 3. Líneas de timing en fila 6 y columna 6
  for (let i = 8; i < size - 8; i += 1) {
    if (isFunction[6 * size + i] === 0) setFn(6, i, i % 2 === 0);
    if (isFunction[i * size + 6] === 0) setFn(i, 6, i % 2 === 0);
  }

  // 4. Reservar zonas de información de formato (se llenan por máscara)
  drawFormatInfo(baseModules, isFunction, size, 0);

  // 5. Información de versión Golay(18, 6) para Versiones >= 7
  if (spec.version >= 7) {
    const versionBits = computeVersionInfoBits(spec.version);
    for (let i = 0; i < 18; i += 1) {
      const dark = ((versionBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFn(b, a, dark);
      setFn(a, b, dark);
    }
  }

  // 6. Intercalar bloques de datos + Reed-Solomon y colocar en zigzag
  const dataCw = encodeDataCodewords(bytes, spec);
  const fullCodewords = interleaveBlocks(dataCw, spec);
  const totalBits = fullCodewords.length * 8;
  let bitIdx = 0;
  let upward = true;

  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = rightCol - dx;
        const idx = r * size + c;
        if (isFunction[idx] === 1) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (fullCodewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        baseModules[idx] = bit;
      }
    }
    upward = !upward;
  }

  // 7. Evaluar las 8 máscaras oficiales y elegir la de menor penalización
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules = new Uint8Array(size * size);

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = new Uint8Array(baseModules);
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        const idx = r * size + c;
        if (isFunction[idx] === 0 && matchesMask(mask, r, c)) {
          candidate[idx] = candidate[idx]! ^ 1;
        }
      }
    }
    drawFormatInfo(candidate, isFunction, size, mask);
    const penalty = evaluatePenalty(candidate, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return {
    version: spec.version,
    size,
    mask: bestMask,
    modules: bestModules,
  };
}

/**
 * Convierte el payload QR en datos geométricos compactos (`pathD` con runs horizontales coalescidos)
 * para renderizar un `<svg>` declarativo sin `dangerouslySetInnerHTML`.
 */
export function encodeQrSvgData(payload: string, quietZone = 4): QrSvgData {
  const safeQuiet = Number.isSafeInteger(quietZone) && quietZone >= 0 && quietZone <= 8 ? quietZone : 4;
  const matrix = encodeQrMatrix(payload);
  const { size, modules } = matrix;
  const segments: string[] = [];

  for (let r = 0; r < size; r += 1) {
    let c = 0;
    while (c < size) {
      if (modules[r * size + c] === 1) {
        const start = c;
        while (c < size && modules[r * size + c] === 1) {
          c += 1;
        }
        const width = c - start;
        segments.push(`M${start + safeQuiet} ${r + safeQuiet}h${width}v1h-${width}z`);
      } else {
        c += 1;
      }
    }
  }

  return {
    version: matrix.version,
    moduleCount: size,
    quietZone: safeQuiet,
    viewBoxSize: size + safeQuiet * 2,
    pathD: segments.join(""),
  };
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Genera markup SVG puro `#000000` sobre `#FFFFFF` (0 deps) con atributos escapados.
 */
export function renderQrSvgMarkup(
  payload: string,
  options?: { readonly label?: string | undefined; readonly quietZone?: number | undefined },
): string {
  const data = encodeQrSvgData(payload, options?.quietZone ?? 4);
  const label = escapeXmlAttr(options?.label ?? "Código QR verificado Ed25519");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${label}" ` +
    `viewBox="0 0 ${data.viewBoxSize} ${data.viewBoxSize}" shape-rendering="crispEdges">` +
    `<rect width="${data.viewBoxSize}" height="${data.viewBoxSize}" fill="#FFFFFF"/>` +
    `<path d="${data.pathD}" fill="#000000"/>` +
    `</svg>`
  );
}
