// A page load only wakes the background about user scripts when one of their updates is still pending. The pending
// flag is read from storage here (a content script may), which does not wake the background; a user who never opted
// in never causes a message.

export async function nudgeIfPending({ storage, send }) {
  try {
    const stored = (await storage.get("javascriptSync")).javascriptSync;
    if (stored?.pending === true) await send();
  } catch {}
}
