// Images the user attaches to a chat message. Pure JS, used by the panel (limits), the background and the bridge:
// each of them validates again, because the panel iframe and the WebSocket are not trusted by the next hop.

export const IMAGE_TYPES = Object.freeze({
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
});
export const IMAGE_MIME_TYPES = Object.freeze(Object.keys(IMAGE_TYPES));

export const MAX_IMAGES = 4;
/** Longest side the panel scales images down to; larger images only cost tokens. */
export const MAX_IMAGE_DIMENSION = 1568;
/** Per image, decoded. The panel normalizes to well under this. */
export const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024;
/** Decoded pixels per image. A small, highly compressed file can still need gigabytes once decoded. */
export const MAX_IMAGE_PIXELS = 40_000_000;
/** How much of a file is read to find its dimensions (a JPEG hides them behind its EXIF/ICC segments). */
export const HEADER_BYTES = 512 * 1024;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Decoded size of a base64 string. */
export const base64Bytes = (data) => Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);

const startsWith = (bytes, signature, offset = 0) => signature.every((value, i) => bytes[offset + i] === value);

/** The image type the first bytes of `base64` say it is, or null. */
export function sniffImageType(base64) {
  try {
    return sniffBytes(Uint8Array.from(atob(base64.slice(0, 24)), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** The image type a file's first bytes say it is, or null. */
export function sniffBytes(bytes) {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}

const u16be = (b, i) => (b[i] << 8) | b[i + 1];
const u24le = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);

/**
 * Width and height from the first bytes of an image (`bytes`: a Uint8Array holding at least the start of the file),
 * or null when they are not there. Only the header fields are read: PNG IHDR, GIF logical screen, WebP
 * VP8 / VP8L / VP8X, JPEG start-of-frame. This is not container validation.
 */
export function imageDimensionsOf(bytes) {
  const type = sniffBytes(bytes);
  const need = (n) => bytes.length >= n;
  if (type === "image/png") {
    if (!need(24) || String.fromCharCode(...bytes.subarray(12, 16)) !== "IHDR") return null;
    return { width: u16be(bytes, 16) * 65536 + u16be(bytes, 18), height: u16be(bytes, 20) * 65536 + u16be(bytes, 22) };
  }
  if (type === "image/gif") return need(10) ? { width: bytes[6] | (bytes[7] << 8), height: bytes[8] | (bytes[9] << 8) } : null;
  if (type === "image/webp") {
    if (!need(25)) return null;
    const chunk = String.fromCharCode(...bytes.subarray(12, 16));
    if (chunk === "VP8X") return !need(30) ? null : { width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
    if (chunk === "VP8L") {
      if (bytes[20] !== 0x2f) return null;
      return {
        width: 1 + (bytes[21] | ((bytes[22] & 0x3f) << 8)),
        height: 1 + ((bytes[22] >> 6) | (bytes[23] << 2) | ((bytes[24] & 0x0f) << 10)),
      };
    }
    if (chunk === "VP8 ") {
      if (!need(30) || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
      return { width: (bytes[26] | (bytes[27] << 8)) & 0x3fff, height: (bytes[28] | (bytes[29] << 8)) & 0x3fff };
    }
    return null;
  }
  if (type === "image/jpeg") {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) return null;
      const marker = bytes[i + 1];
      if (marker === 0xff) { i += 1; continue; } // fill byte
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; } // no length
      // Start of frame (all but DHT 0xc4, JPG 0xc8, DAC 0xcc).
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: u16be(bytes, i + 5), width: u16be(bytes, i + 7) };
      if (marker === 0xda || marker === 0xd9) return null; // image data before any frame header
      i += 2 + u16be(bytes, i + 2);
    }
    return null;
  }
  return null;
}

/** `imageDimensionsOf` for base64 data (only the first HEADER_BYTES are decoded). */
export function imageDimensions(base64) {
  try {
    const chars = Math.min(base64.length, Math.ceil(HEADER_BYTES / 3) * 4);
    return imageDimensionsOf(Uint8Array.from(atob(base64.slice(0, chars - (chars % 4))), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** Why an image of these dimensions is refused, or null. */
export function dimensionProblem(dims) {
  if (!dims || !(dims.width > 0) || !(dims.height > 0)) return "an image could not be read";
  if (dims.width * dims.height > MAX_IMAGE_PIXELS) return `an image has too many pixels (${dims.width}x${dims.height}; the limit is ${MAX_IMAGE_PIXELS / 1e6} megapixels)`;
  return null;
}

/**
 * Check what arrived as `images` and keep only `{mimeType, data}`.
 * Returns `{images}` (possibly empty) or `{error}`.
 */
export function sanitizeImages(input) {
  if (input == null) return { images: [] };
  if (!Array.isArray(input)) return { error: "Attached images were malformed." };
  if (input.length > MAX_IMAGES) return { error: `You can attach at most ${MAX_IMAGES} images.` };
  const images = [];
  let total = 0;
  for (const item of input) {
    const mimeType = item?.mimeType;
    const data = item?.data;
    if (!IMAGE_MIME_TYPES.includes(mimeType)) return { error: "Only PNG, JPEG, WebP and GIF images can be attached." };
    if (typeof data !== "string" || !data || !BASE64.test(data) || data.length % 4 !== 0) return { error: "An attached image could not be read." };
    if (sniffImageType(data) !== mimeType) return { error: "An attached image is not what it claims to be." };
    const problem = dimensionProblem(imageDimensions(data));
    if (problem) return { error: `${problem[0].toUpperCase()}${problem.slice(1)}.` };
    const size = base64Bytes(data);
    total += size;
    if (size > MAX_IMAGE_BYTES || total > MAX_TOTAL_IMAGE_BYTES) return { error: "The attached images are too large." };
    images.push({ mimeType, data });
  }
  return { images };
}

/** How the conversation history (text only) remembers images. */
export const imagesNote = (count) => (count ? `[${count} image${count === 1 ? "" : "s"}]` : "");
