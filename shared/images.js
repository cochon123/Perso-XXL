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

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Decoded size of a base64 string. */
export const base64Bytes = (data) => Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);

const startsWith = (bytes, signature, offset = 0) => signature.every((value, i) => bytes[offset + i] === value);

/** The image type the first bytes of `base64` say it is, or null. */
export function sniffImageType(base64) {
  let bytes;
  try {
    bytes = Uint8Array.from(atob(base64.slice(0, 24)), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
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
    const size = base64Bytes(data);
    total += size;
    if (size > MAX_IMAGE_BYTES || total > MAX_TOTAL_IMAGE_BYTES) return { error: "The attached images are too large." };
    images.push({ mimeType, data });
  }
  return { images };
}

/** How the conversation history (text only) remembers images. */
export const imagesNote = (count) => (count ? `[${count} image${count === 1 ? "" : "s"}]` : "");
