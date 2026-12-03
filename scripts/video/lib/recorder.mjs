// Records a tab with CDP Page.startScreencast. Frames only arrive when the page changes, so each frame is stored
// with the wall-clock time it was produced (ms since epoch); render.mjs turns that into a constant-frame-rate clip.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function startRecording(cdp, dir, { width, height, quality = 90 }) {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const frames = [];
  let n = 0;
  const writes = [];
  const off = cdp.on("Page.screencastFrame", (p) => {
    const name = `f${String(n++).padStart(6, "0")}.jpg`;
    // Metadata timestamp is when the compositor produced the frame (seconds since epoch).
    frames.push({ file: name, t: p.metadata.timestamp * 1000 });
    writes.push(writeFile(join(dir, name), Buffer.from(p.data, "base64")));
    cdp.send("Page.screencastFrameAck", { sessionId: p.sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality, maxWidth: width, maxHeight: height, everyNthFrame: 1 });
  const startedAt = Date.now();
  return {
    startedAt,
    async stop() {
      const stoppedAt = Date.now();
      await cdp.send("Page.stopScreencast").catch(() => {});
      off();
      await Promise.all(writes);
      const index = { startedAt, stoppedAt, width, height, frames };
      await writeFile(join(dir, "index.json"), JSON.stringify(index));
      return index;
    },
  };
}
