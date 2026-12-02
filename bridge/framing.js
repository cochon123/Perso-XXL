// Native messaging framing: a 4-byte little-endian length (native byte order, which is little-endian on every
// platform browsers run on) followed by that many bytes of UTF-8 JSON.

export class FrameTooLargeError extends Error {
  constructor(size, max) {
    super(`message of ${size} bytes exceeds the ${max} byte limit`);
    this.name = "FrameTooLargeError";
    this.size = size;
    this.max = max;
  }
}

/** One frame for `message`. Throws FrameTooLargeError when the JSON is longer than `maxBytes`. */
export function encodeFrame(message, maxBytes = Infinity) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  if (body.length > maxBytes) throw new FrameTooLargeError(body.length, maxBytes);
  const frame = Buffer.allocUnsafe(4 + body.length);
  frame.writeUInt32LE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

/**
 * Incremental decoder: `push(chunk)` returns the messages completed by that chunk (zero, one or several).
 * A frame longer than `maxBytes`, or one that is not JSON, throws; the stream cannot be resynchronised after that.
 */
export class FrameDecoder {
  constructor({ maxBytes = Infinity } = {}) {
    this.maxBytes = maxBytes;
    this.chunks = [];
    this.buffered = 0;
    this.need = 0; // total size (header + body) of the frame being read, once its header is complete
  }

  push(chunk) {
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    const messages = [];
    for (;;) {
      if (this.need === 0) {
        if (this.buffered < 4) break;
        const length = this.#flatten().readUInt32LE(0);
        if (length > this.maxBytes) throw new FrameTooLargeError(length, this.maxBytes);
        this.need = 4 + length;
      }
      if (this.buffered < this.need) break;
      const buffer = this.#flatten();
      messages.push(JSON.parse(buffer.toString("utf8", 4, this.need)));
      this.chunks = buffer.length > this.need ? [buffer.subarray(this.need)] : [];
      this.buffered = buffer.length - this.need;
      this.need = 0;
    }
    return messages;
  }

  #flatten() {
    if (this.chunks.length > 1) this.chunks = [Buffer.concat(this.chunks)];
    return this.chunks[0];
  }
}
