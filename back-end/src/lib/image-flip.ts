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

const PNG_HEADER_END = 33;
const PNG_COLOR_CHUNKS = new Set(['cHRM', 'gAMA', 'iCCP', 'sRGB', 'cICP']);

function readPngChunksBeforeImageData(input: Uint8Array) {
  const chunks: Array<{ type: string; offset: number; bytes: Uint8Array }> = [];
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  for (let offset = PNG_HEADER_END; offset <= input.length - 12;) {
    const size = view.getUint32(offset);
    if (size > input.length - offset - 12) break;
    const type = String.fromCharCode(...input.subarray(offset + 4, offset + 8));
    if (type === 'IDAT' || type === 'IEND') break;
    const end = offset + size + 12;
    chunks.push({ type, offset, bytes: input.subarray(offset, end) });
    offset = end;
  }
  return chunks;
}

function decodeWithColorKey(input: Uint8Array) {
  const colorType = input[25];
  const keySize = colorType === 0 ? 2 : colorType === 2 ? 6 : 0;
  const colorKey = keySize ? readPngChunksBeforeImageData(input)
    .find(chunk => chunk.type === 'tRNS' && chunk.bytes.length === 12 + keySize) : undefined;
  if (!colorKey) return { decoded: decode(input), colorKey: undefined };

  // Treat tRNS as a channel key, including in images with fewer than three pixels.
  const end = colorKey.offset + colorKey.bytes.length;
  const withoutKey = Buffer.concat([input.subarray(0, colorKey.offset), input.subarray(end)]);
  return { decoded: decode(withoutKey), colorKey: colorKey.bytes };
}

export function preservePngColorMetadata(input: Uint8Array, encoded: Uint8Array, colorKey?: Uint8Array): Buffer {
  const metadata = readPngChunksBeforeImageData(input).filter(chunk => PNG_COLOR_CHUNKS.has(chunk.type));
  const prefix = metadata.map(chunk => chunk.bytes);
  if (colorKey) prefix.push(colorKey);
  return Buffer.concat([encoded.subarray(0, PNG_HEADER_END), ...prefix, encoded.subarray(PNG_HEADER_END)]);
}

/** Convert sample values before algorithms that use 8-bit color and alpha thresholds. */
export function decodePngFor8BitProcessing(input: Uint8Array) {
  const { decoded, colorKey } = decodeWithColorKey(input);
  const { data, channels } = decoded;
  const toByte = data instanceof Uint16Array
    ? (value: number) => Math.round(value / 257)
    : (value: number) => value;
  if (colorKey && decoded.depth >= 8) {
    const key = new DataView(colorKey.buffer, colorKey.byteOffset + 8, 2 * channels);
    const outputChannels = channels + 1;
    const output = new Uint8Array(decoded.width * decoded.height * outputChannels);
    for (let src = 0, dst = 0; src < data.length; src += channels, dst += outputChannels) {
      let transparent = true;
      for (let channel = 0; channel < channels; channel++) {
        const value = data[src + channel];
        output[dst + channel] = toByte(value);
        if (value !== key.getUint16(channel * 2)) transparent = false;
      }
      output[dst + channels] = transparent ? 0 : 255;
    }
    return { ...decoded, data: output, channels: outputChannels, depth: 8 as const };
  }

  if (!(data instanceof Uint16Array)) return decoded;
  return { ...decoded, data: Uint8Array.from(data, toByte), depth: 8 as const };
}

// Flip PNG bytes horizontally in a runtime-safe way.
export function flipPngHorizontally(imageBuffer: Buffer): Buffer {
  const { decoded, colorKey } = decodeWithColorKey(imageBuffer);
  const { width, height, data, channels, depth } = decoded;
  const rowLength = width * channels;
  const flippedData = data.slice();

  for (let y = 0; y < height; y++) {
    const rowStart = y * rowLength;
    for (let x = 0; x < width; x++) {
      const srcOff = rowStart + x * channels;
      const tgtOff = rowStart + (width - 1 - x) * channels;
      for (let c = 0; c < channels; c++) {
        flippedData[tgtOff + c] = data[srcOff + c];
      }
    }
  }

  return preservePngColorMetadata(imageBuffer, encode({ width, height, data: flippedData, depth, channels }), colorKey);
}
