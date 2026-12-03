// Turns files the user pasted or dropped into the composer into images that are safe and cheap to send:
// png / jpeg / webp / gif only, at most MAX_IMAGE_DIMENSION px on the long side, at most MAX_IMAGE_BYTES each.
// The background and the bridge check again; this is where the user gets a clear message about what was refused.

import {
  HEADER_BYTES,
  IMAGE_MIME_TYPES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_DIMENSION,
  MAX_IMAGES,
  MAX_TOTAL_IMAGE_BYTES,
  base64Bytes,
  dimensionProblem,
  imageDimensionsOf,
  sniffBytes,
  sniffImageType,
} from "../../../shared/images.js";

/** Files bigger than this are not even decoded. */
const MAX_INPUT_BYTES = 25 * 1024 * 1024;
const UNSUPPORTED = "Only PNG, JPEG, WebP and GIF images can be attached.";
/** Formats that keep their type when re-encoded; a GIF becomes a (still) PNG. */
const REENCODE_AS = { "image/png": "image/png", "image/jpeg": "image/jpeg", "image/webp": "image/webp", "image/gif": "image/png" };

export class ImageRefused extends Error {}

/** `width` x `height` scaled down (never up) so the long side is at most `max`. */
export function fitWithin(width, height, max = MAX_IMAGE_DIMENSION) {
  const scale = Math.min(1, max / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), scaled: scale < 1 };
}

export function toBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** The browser's own decoding and encoding; tests swap these. */
const browserCodec = {
  decode: (file) => createImageBitmap(file),
  encode(bitmap, { width, height }, type, quality) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (type === "image/jpeg") {
      context.fillStyle = "#fff"; // JPEG has no transparency
      context.fillRect(0, 0, width, height);
    }
    context.drawImage(bitmap, 0, 0, width, height);
    return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
  },
};

const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());

/**
 * One file to `{mimeType, data (base64), name}`. Throws ImageRefused with a message fit for the user.
 * An image that already fits is sent as it is (a GIF stays animated); otherwise it is scaled and re-encoded.
 */
export async function normalizeImage(file, codec = browserCodec) {
  const name = file.name || "image";
  if (!IMAGE_MIME_TYPES.includes(file.type)) throw new ImageRefused(`${name}: ${UNSUPPORTED}`);
  if (file.size > MAX_INPUT_BYTES) throw new ImageRefused(`${name} is too large (over ${MAX_INPUT_BYTES / 1024 / 1024} MB).`);

  // Look at the header before decoding anything: a small file can still be a gigantic image.
  const head = new Uint8Array(await file.slice(0, HEADER_BYTES).arrayBuffer());
  if (sniffBytes(head) !== file.type) throw new ImageRefused(`${name} could not be read as an image.`);
  const problem = dimensionProblem(imageDimensionsOf(head));
  if (problem) throw new ImageRefused(`${name}: ${problem}.`);

  let bitmap;
  try {
    bitmap = await codec.decode(file);
  } catch {
    throw new ImageRefused(`${name} could not be read as an image.`);
  }
  try {
    const size = fitWithin(bitmap.width, bitmap.height);
    let bytes = null;
    if (!size.scaled && file.size <= MAX_IMAGE_BYTES) {
      bytes = await bytesOf(file);
    } else {
      let blob = await codec.encode(bitmap, size, REENCODE_AS[file.type], 0.9);
      // Still too big (a large lossless picture): a JPEG is a lot smaller.
      if (!blob || blob.size > MAX_IMAGE_BYTES) blob = await codec.encode(bitmap, size, "image/jpeg", 0.82);
      if (!blob || blob.size > MAX_IMAGE_BYTES) throw new ImageRefused(`${name} is too large to attach.`);
      bytes = await bytesOf(blob);
    }
    const data = toBase64(bytes);
    const mimeType = sniffImageType(data);
    if (!mimeType) throw new ImageRefused(`${name} could not be read as an image.`);
    return { mimeType, data, name };
  } finally {
    bitmap.close?.();
  }
}

/**
 * Normalize `files` for a composer that already holds the images `have`. Both the per-image and the total limit
 * of shared/images.js apply (the background checks the same ones). Returns `{images, errors}`: what can be
 * attached, and one message per refusal.
 */
export async function takeImages(files, have = [], codec = browserCodec) {
  const images = [];
  const errors = [];
  let total = have.reduce((sum, image) => sum + base64Bytes(image.data), 0);
  for (const file of files) {
    if (have.length + images.length >= MAX_IMAGES) {
      errors.push(`You can attach at most ${MAX_IMAGES} images to one message.`);
      break;
    }
    try {
      const image = await normalizeImage(file, codec);
      total += base64Bytes(image.data);
      if (total > MAX_TOTAL_IMAGE_BYTES) {
        errors.push(`The images are too large together (the limit is ${MAX_TOTAL_IMAGE_BYTES / 1024 / 1024} MB). Remove one first.`);
        break;
      }
      images.push(image);
    } catch (error) {
      if (!(error instanceof ImageRefused)) throw error;
      errors.push(error.message);
    }
  }
  return { images, errors: [...new Set(errors)] };
}

export const dataUrl = ({ mimeType, data }) => `data:${mimeType};base64,${data}`;
