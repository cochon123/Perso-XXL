import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INVOCATIONS, attachLocalAgents, buildPrompt, writeImages } from "../bridge/local-agents.js";
import {
  MAX_IMAGES,
  MAX_IMAGE_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
  imageDimensions,
  imageDimensionsOf,
  imagesNote,
  sanitizeImages,
  sniffImageType,
} from "../shared/images.js";
import { MSG } from "../shared/protocol.js";
import { runOpenAiAgent, userMessage } from "../extension/src/background/agent-openai.js";
import { createAgentRunner } from "../extension/src/background/agent-runner.js";
import { createHistory } from "../extension/src/background/history.js";
import { createStore } from "../extension/src/common/storage.js";
import { ImageRefused, fitWithin, normalizeImage, takeImages, toBase64 } from "../extension/src/panel/images.js";

// These build multi-megabyte images; under heavy machine load they can exceed the 5 s default.
const SLOW_MS = 30_000;

// ---- sample images (real file signatures, tiny) ----------------------------------------------

const b64 = (bytes) => Buffer.from(bytes).toString("base64");
// Headers of real files (just the part that holds the dimensions, not whole images).
const be32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const be16 = (n) => [(n >> 8) & 255, n & 255];
const le16 = (n) => [n & 255, (n >> 8) & 255];
const le24 = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255];
const ascii = (text) => [...text].map((c) => c.charCodeAt(0));
const pngBytes = (w, h) => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...be32(13), ...ascii("IHDR"), ...be32(w), ...be32(h), 8, 6, 0, 0, 0, 0, 0, 0, 0];
const gifBytes = (w, h) => [...ascii("GIF89a"), ...le16(w), ...le16(h), 0, 0, 0];
const jpegBytes = (w, h, { appBytes = 0 } = {}) => [
  0xff, 0xd8, 0xff, 0xe0, ...be16(16), ...ascii("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0,
  ...(appBytes ? [0xff, 0xe1, ...be16(appBytes + 2), ...new Array(appBytes).fill(0)] : []),
  0xff, 0xc0, ...be16(17), 8, ...be16(h), ...be16(w), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
];
const riff = (...chunk) => [...ascii("RIFF"), ...le16(0), 0, 0, ...ascii("WEBP"), ...chunk];
const webpX = (w, h) => riff(...ascii("VP8X"), 10, 0, 0, 0, 0, 0, 0, 0, ...le24(w - 1), ...le24(h - 1));
const webpL = (w, h) => riff(...ascii("VP8L"), 5, 0, 0, 0, 0x2f, (w - 1) & 255, (((w - 1) >> 8) & 0x3f) | (((h - 1) & 3) << 6), ((h - 1) >> 2) & 255, ((h - 1) >> 10) & 0x0f);
const webpLossy = (w, h) => riff(...ascii("VP8 "), 10, 0, 0, 0, 0x50, 0x01, 0, 0x9d, 0x01, 0x2a, ...le16(w), ...le16(h));
const PNG = b64(pngBytes(64, 48));
const JPEG = b64(jpegBytes(64, 48));
const GIF = b64(gifBytes(64, 48));
const WEBP = b64(webpX(64, 48));
const png = { mimeType: "image/png", data: PNG };

describe("sanitizeImages (shared)", () => {
  it("accepts png, jpeg, gif and webp and keeps only mimeType and data", () => {
    const input = [
      { mimeType: "image/png", data: PNG, extra: "x" },
      { mimeType: "image/jpeg", data: JPEG },
      { mimeType: "image/gif", data: GIF },
      { mimeType: "image/webp", data: WEBP },
    ];
    expect(sanitizeImages(input).images).toEqual(input.map(({ mimeType, data }) => ({ mimeType, data })));
    expect(sanitizeImages(undefined)).toEqual({ images: [] });
    expect(sanitizeImages([])).toEqual({ images: [] });
  });

  it("refuses everything else, with a reason", () => {
    expect(sanitizeImages("png").error).toMatch(/malformed/);
    expect(sanitizeImages(Array(MAX_IMAGES + 1).fill(png)).error).toMatch(/at most 4/);
    expect(sanitizeImages([{ mimeType: "image/svg+xml", data: PNG }]).error).toMatch(/PNG, JPEG, WebP and GIF/);
    expect(sanitizeImages([{ mimeType: "application/pdf", data: PNG }]).error).toMatch(/Only/);
    expect(sanitizeImages([{ mimeType: "image/png", data: "not base64!" }]).error).toMatch(/could not be read/);
    expect(sanitizeImages([{ mimeType: "image/png", data: "" }]).error).toMatch(/could not be read/);
    expect(sanitizeImages([{ mimeType: "image/png", data: 12 }]).error).toMatch(/could not be read/);
    expect(sanitizeImages([{ mimeType: "image/png", data: JPEG }]).error).toMatch(/not what it claims/);
    expect(sanitizeImages([null]).error).toMatch(/Only/);
  });

  it("caps the size of one image and of all of them", () => {
    const big = Buffer.concat([Buffer.from(PNG, "base64"), Buffer.alloc(MAX_IMAGE_BYTES)]).toString("base64");
    expect(sanitizeImages([{ mimeType: "image/png", data: big }]).error).toMatch(/too large/);
    const almost = Buffer.concat([Buffer.from(PNG, "base64"), Buffer.alloc(MAX_IMAGE_BYTES - 64)]).toString("base64");
    expect(sanitizeImages([{ mimeType: "image/png", data: almost }]).images).toHaveLength(1);
    expect(sanitizeImages(Array(4).fill({ mimeType: "image/png", data: almost })).error).toMatch(/too large/);
  }, SLOW_MS);

  it("reads the dimensions from real PNG, GIF, WebP (VP8X, VP8L, VP8) and JPEG headers", () => {
    const dims = (bytes) => imageDimensionsOf(Uint8Array.from(bytes));
    expect(dims(pngBytes(1568, 784))).toEqual({ width: 1568, height: 784 });
    expect(dims(pngBytes(70000, 3))).toEqual({ width: 70000, height: 3 });
    expect(dims(gifBytes(300, 200))).toEqual({ width: 300, height: 200 });
    expect(dims(webpX(4000, 3000))).toEqual({ width: 4000, height: 3000 });
    expect(dims(webpL(1234, 5678))).toEqual({ width: 1234, height: 5678 });
    expect(dims(webpL(16384, 16384))).toEqual({ width: 16384, height: 16384 });
    expect(dims(webpLossy(640, 480))).toEqual({ width: 640, height: 480 });
    expect(dims(jpegBytes(4032, 3024))).toEqual({ width: 4032, height: 3024 });
    expect(dims(jpegBytes(800, 600, { appBytes: 40_000 }))).toEqual({ width: 800, height: 600 }); // after a big EXIF block
    expect(imageDimensions(b64(pngBytes(10, 20)))).toEqual({ width: 10, height: 20 });
  });

  it("returns null rather than guessing when the header is not there", () => {
    expect(imageDimensionsOf(Uint8Array.from(pngBytes(1, 1)).subarray(0, 20))).toBeNull();
    expect(imageDimensionsOf(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0]))).toBeNull();
    expect(imageDimensionsOf(Uint8Array.from(jpegBytes(5, 5).slice(0, 25)))).toBeNull();
    expect(imageDimensionsOf(Uint8Array.from(ascii("hello world, this is text")))).toBeNull();
    expect(imageDimensions("%%%")).toBeNull();
  });

  it("refuses images with too many pixels, whatever their file size", () => {
    expect(sanitizeImages([{ mimeType: "image/png", data: b64(pngBytes(6000, 6000)) }]).images).toHaveLength(1); // 36 MP
    expect(sanitizeImages([{ mimeType: "image/png", data: b64(pngBytes(7000, 6000)) }]).error).toMatch(/too many pixels \(7000x6000/);
    expect(sanitizeImages([{ mimeType: "image/webp", data: b64(webpL(16384, 16384)) }]).error).toMatch(/too many pixels/);
    expect(sanitizeImages([{ mimeType: "image/gif", data: b64(gifBytes(65535, 65535)) }]).error).toMatch(/too many pixels/);
    expect(sanitizeImages([{ mimeType: "image/png", data: b64(pngBytes(0, 10)) }]).error).toMatch(/could not be read/);
  });

  it("recognizes the real type from the first bytes", () => {
    expect([PNG, JPEG, GIF, WEBP].map(sniffImageType)).toEqual(["image/png", "image/jpeg", "image/gif", "image/webp"]);
    expect(sniffImageType(b64([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]))).toBeNull();
    expect(sniffImageType("%%%")).toBeNull();
  });

  it("describes images for the text-only history", () => {
    expect([imagesNote(0), imagesNote(1), imagesNote(2)]).toEqual(["", "[1 image]", "[2 images]"]);
  });
});

// ---- panel: normalization ---------------------------------------------------------------------

describe("image normalization (panel)", () => {
  const file = (bytes, type, name = "pic") => Object.assign(new Blob([Buffer.from(bytes)], { type }), { name });
  /** A stand-in for the browser's decoder and canvas encoder. */
  const codec = ({ width = 100, height = 50, encoded = [0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8] } = {}) => {
    const calls = [];
    return {
      calls,
      decode: vi.fn(async () => ({ width, height, close: vi.fn() })),
      encode: vi.fn(async (_bitmap, size, type, quality) => {
        calls.push({ size, type, quality });
        const bytes = type === "image/jpeg" ? [0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46] : encoded;
        return new Blob([Buffer.from(bytes)]);
      }),
    };
  };

  it("scales down only, never past the cap, keeping the aspect ratio", () => {
    expect(fitWithin(4000, 2000)).toEqual({ width: 1568, height: 784, scaled: true });
    expect(fitWithin(1000, 3136)).toEqual({ width: 500, height: 1568, scaled: true });
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600, scaled: false });
    expect(fitWithin(1568, 1568).scaled).toBe(false);
    expect(fitWithin(1, 5000, 1568).width).toBe(1);
  });

  it("encodes bytes to base64 in chunks", () => {
    const bytes = Uint8Array.from({ length: 100_000 }, (_, i) => i % 251);
    expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
  });

  it("sends an image that already fits untouched (a GIF stays a GIF)", async () => {
    const c = codec();
    const out = await normalizeImage(file(Buffer.from(GIF, "base64"), "image/gif", "a.gif"), c);
    expect(out).toEqual({ mimeType: "image/gif", data: GIF, name: "a.gif" });
    expect(c.encode).not.toHaveBeenCalled();
  });

  it("scales a large image down through the canvas and keeps its type", async () => {
    const c = codec({ width: 4000, height: 2000 });
    const out = await normalizeImage(file(Buffer.from(PNG, "base64"), "image/png"), c);
    expect(c.calls[0]).toMatchObject({ size: { width: 1568, height: 784 }, type: "image/png" });
    expect(out.mimeType).toBe("image/png");
  });

  it("turns a large GIF into a png and falls back to jpeg when the result is still too big", async () => {
    const big = codec({ width: 3000, height: 3000, encoded: Array(MAX_IMAGE_BYTES + 10).fill(0x89) });
    const out = await normalizeImage(file(Buffer.from(GIF, "base64"), "image/gif"), big);
    expect(big.calls.map((x) => x.type)).toEqual(["image/png", "image/jpeg"]);
    expect(out.mimeType).toBe("image/jpeg");
  });

  it("refuses with a clear message", async () => {
    await expect(normalizeImage(file([1], "image/svg+xml", "x.svg"), codec())).rejects.toThrow(/x\.svg: Only PNG, JPEG, WebP and GIF/);
    await expect(normalizeImage(file([1], "application/pdf", "x.pdf"), codec())).rejects.toBeInstanceOf(ImageRefused);
    const broken = { ...codec(), decode: async () => { throw new Error("bad"); } };
    await expect(normalizeImage(file(Buffer.from(PNG, "base64"), "image/png", "p.png"), broken)).rejects.toThrow(/p\.png could not be read/);
    const huge = codec({ width: 4000, height: 4000, encoded: Array(MAX_IMAGE_BYTES + 10).fill(0x89) });
    huge.encode = vi.fn(async () => new Blob([Buffer.alloc(MAX_IMAGE_BYTES + 10)]));
    await expect(normalizeImage(file(Buffer.from(PNG, "base64"), "image/png", "h.png"), huge)).rejects.toThrow(/too large/);
  });

  it("looks at the header before decoding and never decodes a huge image", async () => {
    const c = codec();
    await expect(normalizeImage(file(pngBytes(9000, 9000), "image/png", "big.png"), c)).rejects.toThrow(/big\.png: an image has too many pixels \(9000x9000/);
    await expect(normalizeImage(file(webpL(16384, 16384), "image/webp", "w.webp"), c)).rejects.toThrow(/too many pixels/);
    expect(c.decode).not.toHaveBeenCalled();
    await expect(normalizeImage(file(pngBytes(0, 0), "image/png", "z.png"), c)).rejects.toThrow(/could not be read/);
  });

  it("applies the total quota of all attached images, not only the per-image one", async () => {
    const almost = Buffer.concat([Buffer.from(pngBytes(100, 100)), Buffer.alloc(2.8 * 1024 * 1024)]);
    const three = [file(almost, "image/png", "a.png"), file(almost, "image/png", "b.png"), file(almost, "image/png", "c.png")];
    const result = await takeImages(three, [], codec());
    expect(result.images).toHaveLength(2); // 5.6 MiB fit, the third would pass 8 MiB
    expect(result.errors[0]).toMatch(/too large together \(the limit is 8 MB\)/);
    const have = result.images;
    expect((await takeImages([file(almost, "image/png", "d.png")], have, codec())).images).toHaveLength(0);
    expect(have.reduce((s, i) => s + Buffer.from(i.data, "base64").length, 0)).toBeLessThanOrEqual(MAX_TOTAL_IMAGE_BYTES);
  }, SLOW_MS);

  it("refuses a file whose bytes are not the image it says", async () => {
    await expect(normalizeImage(file([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], "image/png", "f.png"), codec())).rejects.toThrow(/could not be read/);
  });

  it("takes what it can, stops at the cap and reports each kind of refusal once", async () => {
    const good = () => file(Buffer.from(PNG, "base64"), "image/png");
    const result = await takeImages([good(), file([1], "text/plain", "a.txt"), file([1], "text/plain", "b.txt"), good(), good(), good()], [png], codec());
    expect(result.images).toHaveLength(3);
    expect(result.errors).toHaveLength(3); // two different file names, then the cap
    expect(result.errors.at(-1)).toMatch(/at most 4/);
    expect((await takeImages([good()], Array(MAX_IMAGES).fill(png), codec())).images).toEqual([]);
  });
});

// ---- BYOK path --------------------------------------------------------------------------------

describe("images in the BYOK loop", () => {
  const endpoint = { baseUrl: "https://api.example.com/v1", apiKey: "k", model: "m" };
  const reply = (message) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message }] }) });
  const toolCall = (id, name) => ({ id, type: "function", function: { name, arguments: "{}" } });

  it("puts images in the user message as image_url data URLs, labelled as the user's", () => {
    expect(userMessage("hi")).toEqual({ role: "user", content: "hi" });
    const message = userMessage("make it like this", [png, { mimeType: "image/jpeg", data: JPEG }]);
    expect(message.content[0].text).toContain("make it like this");
    expect(message.content[0].text).toContain("The user attached 2 images");
    expect(message.content[0].text).not.toMatch(/untrusted|not from the user/i);
    expect(message.content.slice(1)).toEqual([
      { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } },
      { type: "image_url", image_url: { url: `data:image/jpeg;base64,${JPEG}` } },
    ]);
  });

  it("keeps the user's images when a later screenshot replaces the earlier one", async () => {
    const shot = { content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] };
    const callTool = vi.fn(async () => shot);
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(reply({ role: "assistant", content: "", tool_calls: [toolCall("a", "screenshot")] }))
      .mockResolvedValueOnce(reply({ role: "assistant", content: "", tool_calls: [toolCall("b", "screenshot")] }))
      .mockResolvedValueOnce(reply({ role: "assistant", content: "ok" }));
    await runOpenAiAgent({ endpoint, userText: "match this", userImages: [png], callTool, emit() {}, fetchFn });
    const users = JSON.parse(fetchFn.mock.calls[2][1].body).messages.filter((m) => m.role === "user");
    expect(users[0].content[1].image_url.url).toBe(`data:image/png;base64,${PNG}`);
    expect(users.filter((m) => Array.isArray(m.content))).toHaveLength(2); // the user's, and only the newest screenshot
    expect(users[1].content).toMatch(/removed to save space/);
  });

  it("says plainly when the model cannot read images", async () => {
    const rejected = (status, message) => vi.fn(async () => ({ ok: false, status, text: async () => message, clone() { return this; }, json: async () => ({ error: { message } }) }));
    const run = (fetchFn, userImages) => runOpenAiAgent({ endpoint, userText: "x", userImages, callTool: vi.fn(), emit() {}, fetchFn });
    await expect(run(rejected(404, '{"error":{"message":"No endpoints found that support image input"}}'), [png])).rejects.toThrow(/can't read images/);
    await expect(run(rejected(400, '{"error":{"message":"Invalid content type. image_url is only supported by certain models"}}'), [png])).rejects.toThrow(/can't read images/);
    // Without images, or for unrelated failures, the usual explanations apply.
    await expect(run(rejected(404, '{"error":{"message":"No endpoints found that support image input"}}'), [])).rejects.toThrow(/model or address was not found/);
    await expect(run(rejected(401, "bad image key"), [png])).rejects.toThrow(/key was rejected/);
    await expect(run(rejected(400, '{"error":{"message":"max tokens"}}'), [png])).rejects.toThrow(/error \(400\)/);
  });
});

// ---- runner -----------------------------------------------------------------------------------

describe("agent runner with images", () => {
  const memoryArea = () => {
    const data = {};
    return {
      get: async (key) => (key in data ? { [key]: structuredClone(data[key]) } : {}),
      set: async (items) => Object.assign(data, structuredClone(items)),
      remove: async (key) => delete data[key],
    };
  };
  const setup = async (settings, helper, fetchFn) => {
    const store = createStore({ area: memoryArea(), onChanged: { addListener() {}, removeListener() {} }, now: () => 1 });
    await store.saveSettings(settings);
    const history = createHistory({ area: memoryArea() });
    const events = [];
    const runner = createAgentRunner({ store, history, dispatcher: { run: vi.fn() }, helper, fetchFn });
    const send = (text, images) => runner.run({ tab: { id: 5, url: "https://site.test/" }, text, images, signal: new AbortController().signal, emit: (e) => events.push(e) });
    return { send, events, history };
  };

  it("sends images to the model and remembers only a note in the history", async () => {
    const fetchFn = vi.fn(async () => reply("looks like a logo"));
    const { send, events, history } = await setup({ provider: "openai", apiKey: "k" }, undefined, fetchFn);
    await send("what is this?", [png]);
    const user = JSON.parse(fetchFn.mock.calls[0][1].body).messages.at(-1);
    expect(user.content.at(-1).image_url.url).toContain(PNG);
    expect(events.at(-1)).toMatchObject({ kind: "done", text: "looks like a logo" });
    expect(await history.read(5)).toEqual([
      { role: "user", content: "what is this? [1 image]" },
      { role: "assistant", content: "looks like a logo" },
    ]);
    await send("and now?");
    const second = JSON.parse(fetchFn.mock.calls[1][1].body).messages;
    expect(JSON.stringify(second)).not.toContain(PNG);
  });

  it("passes images to the helper for a local agent", async () => {
    const helper = {
      ensureConnected: async () => {},
      connectedWithin: async () => true,
      canRun: () => true,
      startAgentRun: vi.fn(({ onEvent }) => {
        queueMicrotask(() => onEvent({ kind: "done", text: "ok" }));
        return { cancel() {} };
      }),
    };
    const { send } = await setup({ provider: "claude" }, helper);
    await send("look", [png]);
    expect(helper.startAgentRun).toHaveBeenCalledWith(expect.objectContaining({ agent: "claude", images: [png] }));
  });

  const reply = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { role: "assistant", content } }] }) });
});

// ---- local agents -----------------------------------------------------------------------------

describe("local agent invocations", () => {
  const mcp = { command: "node", args: ["cli.js"], env: { A: "b" } };

  it("claude without images keeps the plain text prompt and no input format", () => {
    const { args, input } = INVOCATIONS.claude(mcp, { images: [] });
    expect(args).not.toContain("--input-format");
    expect(input("hello")).toBe("hello");
  });

  it("claude with images reads one stream-json user message with image blocks", () => {
    const { args, input } = INVOCATIONS.claude(mcp, { images: [png, { mimeType: "image/jpeg", data: JPEG }] });
    expect(args.slice(args.indexOf("--input-format"), args.indexOf("--input-format") + 2)).toEqual(["--input-format", "stream-json"]);
    expect(args).toContain("--output-format");
    expect(args).toContain("--tools"); // still no built-in tools
    const lines = input("look at this").split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("");
    const message = JSON.parse(lines[0]);
    expect(message).toMatchObject({ type: "user", message: { role: "user" } });
    expect(message.message.content).toEqual([
      { type: "text", text: "look at this" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPEG } },
    ]);
  });

  it("codex gets one --image per file, each followed by another option so the stdin marker is not read as a file", () => {
    const { args, input } = INVOCATIONS.codex(mcp, { cwd: "/tmp/x", imageFiles: ["/tmp/x/attachment-1.png", "/tmp/x/attachment-2.jpg"] });
    const first = args.indexOf("--image");
    expect(args.slice(first, first + 3)).toEqual(["--image", "/tmp/x/attachment-1.png", "--image"]);
    expect(args[args.lastIndexOf("--image") + 2].startsWith("-")).toBe(true);
    expect(args.at(-1)).toBe("-");
    expect(args.at(-2)).not.toBe("--image");
    expect(input("p")).toBe("p");
    expect(INVOCATIONS.codex(mcp, { cwd: "/tmp/x" }).args).not.toContain("--image");
  });

  it("writes attachments into a directory with fixed names and private permissions", () => {
    const dir = mkdtempSync(join(tmpdir(), "pxxl-img-"));
    try {
      const files = writeImages(dir, [png, { mimeType: "image/webp", data: WEBP }]);
      expect(files.map((f) => f.slice(dir.length + 1))).toEqual(["attachment-1.png", "attachment-2.webp"]);
      expect(readFileSync(files[0]).toString("base64")).toBe(PNG);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the instructions and tab in the prompt", () => {
    expect(buildPrompt("hi", 7)).toContain("browser tab 7");
  });
});

describe("agent_run with images, against fake CLIs", () => {
  const dirs = [];
  const originalPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = originalPath;
    dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
  });

  function fakeCli(name, script) {
    const dir = mkdtempSync(join(tmpdir(), "pxxl-fake-"));
    dirs.push(dir);
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${script}\n`);
    chmodSync(file, 0o755);
    process.env.PATH = `${dir}:${originalPath}`;
    return dir;
  }

  async function run(msg) {
    const handlers = {};
    const events = [];
    const hub = {
      on: (type, fn) => (handlers[type] = fn),
      sendTo: (_ext, message) => events.push(message.event),
      broadcastRescan() {},
    };
    attachLocalAgents(hub);
    handlers[MSG.AGENT_RUN]({ id: "r1", tabId: 3, ...msg }, { keyId: "abc" });
    await vi.waitFor(() => expect(events.some((e) => e.kind === "done" || e.kind === "error")).toBe(true), { timeout: 5000 });
    return events;
  }

  it.skipIf(process.platform === "win32")("claude: sends the images as stream-json content blocks on stdin", async () => {
    const out = join(mkdtempSync(join(tmpdir(), "pxxl-out-")), "capture");
    dirs.push(join(out, ".."));
    fakeCli("claude", `printf '%s\\n' "$@" > ${out}.args\ncat > ${out}.stdin\necho '{"type":"result","result":"seen"}'`);
    const events = await run({ agent: "claude", prompt: "what is this", images: [png] });
    expect(events.at(-1)).toEqual({ kind: "done", text: "seen" });
    expect(readFileSync(`${out}.args`, "utf8")).toContain("--input-format\nstream-json");
    const message = JSON.parse(readFileSync(`${out}.stdin`, "utf8"));
    expect(message.message.content.at(-1)).toEqual({ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } });
    expect(message.message.content[0].text).toContain("what is this");
  });

  it.skipIf(process.platform === "win32")("codex: writes the images into the run's temp dir for --image and removes them afterwards", async () => {
    const out = join(mkdtempSync(join(tmpdir(), "pxxl-out-")), "capture");
    dirs.push(join(out, ".."));
    fakeCli("codex", `printf '%s\\n' "$@" > ${out}.args\nls > ${out}.ls\npwd > ${out}.cwd\ncat > /dev/null\necho '{"type":"turn.completed"}'`);
    const events = await run({ agent: "codex", prompt: "what is this", images: [png, { mimeType: "image/jpeg", data: JPEG }] });
    expect(events.at(-1).kind).toBe("done");
    const args = readFileSync(`${out}.args`, "utf8").split("\n");
    expect(args.filter((a) => a === "--image")).toHaveLength(2);
    const cwd = readFileSync(`${out}.cwd`, "utf8").trim();
    expect(args).toContain(join(cwd, "attachment-1.png"));
    expect(readFileSync(`${out}.ls`, "utf8").split("\n").filter(Boolean)).toEqual(["attachment-1.png", "attachment-2.jpg"]);
    expect(existsSync(cwd)).toBe(false);
  });

  it("refuses invalid images before starting anything", async () => {
    fakeCli("claude", "exit 99");
    const bad = await run({ agent: "claude", prompt: "x", images: [{ mimeType: "image/png", data: JPEG }] });
    expect(bad).toEqual([{ kind: "error", message: expect.stringMatching(/not what it claims/) }]);
    const svg = await run({ agent: "claude", prompt: "x", images: [{ mimeType: "image/svg+xml", data: PNG }] });
    expect(svg[0].message).toMatch(/Only PNG/);
  });
});
