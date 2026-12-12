import { decode, encode } from 'fast-png';

export type ImageFormat = 'png' | 'webp' | 'jpeg' | 'unknown';

// Detect image format from the first bytes so we can fail clearly on unsupported inputs.
export function detectImageFormat(buf: Buffer): ImageFormat {
  if (!buf || buf.length < 12) return 'unknown';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  return 'unknown';
}

// Keep the backend flip path deterministic by only accepting PNG inputs.
export function ensurePngBuffer(buf: Buffer, label: string): Buffer {
  const fmt = detectImageFormat(buf);
  if (fmt === 'png') return buf;
  throw new Error(`UNSUPPORTED_IMAGE_FORMAT:${label}:${fmt}`);
}

/** Convert sample values before algorithms that use 8-bit color and alpha thresholds. */
export function decodePngFor8BitProcessing(input: Uint8Array) {
  const decoded = decode(input);
  if (!(decoded.data instanceof Uint16Array)) return decoded;

  const { data, channels, transparency } = decoded;
  if (transparency?.length && (channels === 1 || channels === 3)) {
    const output = new Uint8Array(decoded.width * decoded.height * 4);
    for (let src = 0, dst = 0; src < data.length; src += channels, dst += 4) {
      const red = data[src];
      const green = channels === 3 ? data[src + 1] : red;
      const blue = channels === 3 ? data[src + 2] : red;
      const transparent = red === transparency[0] &&
        (channels === 1 || (green === transparency[1] && blue === transparency[2]));
      output[dst] = Math.round(red / 257);
      output[dst + 1] = Math.round(green / 257);
      output[dst + 2] = Math.round(blue / 257);
      output[dst + 3] = transparent ? 0 : 255;
    }
    return { ...decoded, data: output, channels: 4, depth: 8 as const, transparency: undefined };
  }

  return { ...decoded, data: Uint8Array.from(data, sample => Math.round(sample / 257)), depth: 8 as const };
}

export function normalizeHighBitDepthPng(input: Buffer): Buffer {
  // The standard PNG header stores its bit depth immediately after width and height.
  if (detectImageFormat(input) !== 'png' || input[24] !== 16) return input;
  const { width, height, channels, depth, data } = decodePngFor8BitProcessing(input);
  return Buffer.from(encode({ width, height, channels, depth, data }));
}

// Flip PNG bytes horizontally in a runtime-safe way.
export function flipPngHorizontally(imageBuffer: Buffer): Buffer {
  const decoded = decode(imageBuffer);
  const { width, height, data, channels } = decoded;
  const bytesPerPixel = channels;
  const rowLength = width * bytesPerPixel;
  const flippedData = data.slice();

  for (let y = 0; y < height; y++) {
    const rowStart = y * rowLength;
    for (let x = 0; x < width; x++) {
      const srcOff = rowStart + x * bytesPerPixel;
      const tgtOff = rowStart + (width - 1 - x) * bytesPerPixel;
      for (let c = 0; c < bytesPerPixel; c++) {
        flippedData[tgtOff + c] = data[srcOff + c];
      }
    }
  }

  return Buffer.from(
    encode({
      width,
      height,
      data: flippedData,
      depth: decoded.depth,
      channels,
    }),
  );
}
