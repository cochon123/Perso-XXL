// @vitest-environment node
import { describe, expect, it } from "vitest";
import { FrameDecoder, FrameTooLargeError, encodeFrame } from "../bridge/framing.js";

describe("native messaging framing", () => {
  it("writes a 4-byte little-endian length then UTF-8 JSON", () => {
    const frame = encodeFrame({ a: "é" });
    const body = Buffer.from('{"a":"é"}', "utf8");
    expect(frame.readUInt32LE(0)).toBe(body.length);
    expect(frame.subarray(4).equals(body)).toBe(true);
  });

  it("decodes one frame", () => {
    expect(new FrameDecoder().push(encodeFrame({ hello: 1 }))).toEqual([{ hello: 1 }]);
  });

  it("decodes several frames in one chunk", () => {
    const chunk = Buffer.concat([encodeFrame({ n: 1 }), encodeFrame({ n: 2 }), encodeFrame({ n: 3 })]);
    expect(new FrameDecoder().push(chunk)).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
  });

  it("reassembles frames split at every possible byte boundary", () => {
    const chunk = Buffer.concat([encodeFrame({ text: "héllo wörld" }), encodeFrame({ second: true })]);
    for (let cut = 1; cut < chunk.length; cut++) {
      const decoder = new FrameDecoder();
      expect([...decoder.push(chunk.subarray(0, cut)), ...decoder.push(chunk.subarray(cut))]).toEqual([{ text: "héllo wörld" }, { second: true }]);
    }
  });

  it("handles byte-by-byte delivery and a partial header", () => {
    const decoder = new FrameDecoder();
    const out = [];
    for (const byte of encodeFrame({ ok: [1, 2, 3] })) out.push(...decoder.push(Buffer.from([byte])));
    expect(out).toEqual([{ ok: [1, 2, 3] }]);
  });

  it("decodes an empty-string-sized and a large (5 MB) message", () => {
    const big = { data: "x".repeat(5_000_000) };
    const frame = encodeFrame(big);
    const decoder = new FrameDecoder();
    const out = [];
    for (let i = 0; i < frame.length; i += 65536) out.push(...decoder.push(frame.subarray(i, i + 65536)));
    expect(out).toHaveLength(1);
    expect(out[0].data.length).toBe(5_000_000);
  });

  it("refuses to encode a message over the limit", () => {
    expect(() => encodeFrame({ data: "x".repeat(100) }, 50)).toThrow(FrameTooLargeError);
    expect(() => encodeFrame({ data: "x" }, 50)).not.toThrow();
  });

  it("measures the limit in bytes, not characters", () => {
    const text = "é".repeat(30); // 60 bytes of UTF-8
    expect(() => encodeFrame(text, 40)).toThrow(FrameTooLargeError);
  });

  it("rejects an incoming frame over the limit before buffering it", () => {
    const decoder = new FrameDecoder({ maxBytes: 100 });
    const header = Buffer.alloc(4);
    header.writeUInt32LE(101, 0);
    expect(() => decoder.push(header)).toThrow(FrameTooLargeError);
  });

  it("throws on a frame that is not JSON", () => {
    const body = Buffer.from("not json");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length, 0);
    expect(() => new FrameDecoder().push(Buffer.concat([header, body]))).toThrow();
  });
});
