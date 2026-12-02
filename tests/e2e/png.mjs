// Just enough PNG decoding to look at pixels of a browser screenshot (8-bit, non-interlaced RGB/RGBA).

import { inflateSync } from "node:zlib";

export function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let offset = 8;
  let header = null;
  const data = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const body = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") header = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8], color: body[9], interlace: body[12] };
    else if (type === "IDAT") data.push(body);
    offset += 12 + length;
  }
  if (!header || header.depth !== 8 || header.interlace !== 0 || ![2, 6].includes(header.color)) throw new Error(`unsupported PNG ${JSON.stringify(header)}`);
  const channels = header.color === 6 ? 4 : 3;
  const stride = header.width * channels;
  const raw = inflateSync(Buffer.concat(data));
  const pixels = Buffer.alloc(stride * header.height);
  for (let y = 0; y < header.height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? pixels[y * stride + x - channels] : 0;
      const up = y ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = y && x >= channels ? pixels[(y - 1) * stride + x - channels] : 0;
      let value = line[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const [pa, pb, pc] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)];
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      pixels[y * stride + x] = value & 0xff;
    }
  }
  return {
    width: header.width,
    height: header.height,
    at: (x, y) => {
      const i = (Math.round(y) * header.width + Math.round(x)) * channels;
      return [pixels[i], pixels[i + 1], pixels[i + 2]];
    },
  };
}

/** True when the pixel is close to Perso XXL's pink (#ff2d7a). */
export const isPink = ([r, g, b], tolerance = 70) => Math.abs(r - 0xff) < tolerance && Math.abs(g - 0x2d) < tolerance && Math.abs(b - 0x7a) < tolerance;

/** The first pink pixel scanning `count` pixels from (x, y) in direction (dx, dy), or null. */
export function findPink(png, x, y, dx, dy, count) {
  for (let i = 0; i < count; i++) {
    const px = x + dx * i;
    const py = y + dy * i;
    if (px < 0 || py < 0 || px >= png.width || py >= png.height) break;
    if (isPink(png.at(px, py))) return { x: px, y: py };
  }
  return null;
}
