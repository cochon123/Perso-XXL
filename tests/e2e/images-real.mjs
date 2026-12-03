#!/usr/bin/env node
// Real-model check that an attached image reaches the model and is used. The image is a solid PNG of a random colour;
// the model has to name it. Two paths, each one short run:
//
//   OPENROUTER_API_KEY=sk-or-... node tests/e2e/images-real.mjs byok [model]     # the extension's OpenAI-compatible loop
//   node tests/e2e/images-real.mjs claude                                         # `claude -p` through bridge/local-agents.js
//
// Exit code 0 when the answer contains the code.

import { deflateSync } from "node:zlib";
import { attachLocalAgents } from "../../bridge/local-agents.js";
import { MSG } from "../../shared/protocol.js";
import { runOpenAiAgent } from "../../extension/src/background/agent-openai.js";
import { resolveEndpoint } from "../../extension/src/common/providers.js";

function crc32(buffer) {
  let c;
  let crc = 0xffffffff;
  for (const byte of buffer) {
    c = (crc ^ byte) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** A solid-colour PNG (base64). */
export function solidImage([r, g, b], width = 96, height = 96) {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    rows[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) rows.set([r, g, b], y * (width * 3 + 1) + 1 + x * 3);
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
  return png.toString("base64");
}

const [mode = "byok", model = "openai/gpt-6-luna"] = process.argv.slice(2);
const COLORS = { red: [230, 20, 20], green: [20, 170, 40], blue: [20, 40, 230], yellow: [250, 220, 10] };
const code = Object.keys(COLORS)[Math.floor(Math.random() * 4)];
const image = { mimeType: "image/png", data: solidImage(COLORS[code]) };
const question = "The attached image is one solid colour. Reply with only the name of that colour: red, green, blue or yellow.";
const started = Date.now();
let answer;

if (mode === "byok") {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    console.error("Set OPENROUTER_API_KEY.");
    process.exit(2);
  }
  answer = await runOpenAiAgent({
    endpoint: resolveEndpoint({ provider: "openrouter", apiKey, model }),
    userText: question,
    userImages: [image],
    callTool: async () => ({ content: [{ type: "text", text: "no page tools in this test" }], isError: true }),
    emit: () => {},
  });
} else if (mode === "claude") {
  process.env.ANTHROPIC_MODEL = "claude-haiku-5-5"; // passed on by agentEnv (ANTHROPIC_*)
  const handlers = {};
  const events = [];
  attachLocalAgents({ on: (type, fn) => (handlers[type] = fn), sendTo: (_ext, message) => events.push(message.event), broadcastRescan() {} });
  handlers[MSG.AGENT_RUN]({ id: "real-1", agent: "claude", prompt: question, tabId: 1, images: [image] }, { installId: "0123456789abcdef", instanceId: "image-test" });
  const end = Date.now() + 240_000;
  while (!events.some((e) => e.kind === "done" || e.kind === "error") && Date.now() < end) await new Promise((r) => setTimeout(r, 500));
  const last = events.at(-1);
  if (last?.kind !== "done") {
    console.log(JSON.stringify({ mode, events }, null, 1));
    process.exit(1);
  }
  answer = last.text;
} else {
  console.error("usage: images-real.mjs byok [model] | claude");
  process.exit(2);
}

const ok = answer.toLowerCase().includes(code);
console.log(JSON.stringify({ mode, model: mode === "byok" ? model : "claude-haiku-5-5", code, answer: answer.slice(0, 200), seconds: (Date.now() - started) / 1000, ok }));
process.exit(ok ? 0 : 1);
