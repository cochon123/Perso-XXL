import { RPC } from "../common/messages.js";

const show = (id, text) => { document.getElementById(id).textContent = text; };
const buttons = [...document.querySelectorAll("[data-decision]")];

async function send(action, extra = {}) {
  const reply = await chrome.runtime.sendMessage({ type: RPC.SCRIPT_APPROVAL, action, ...extra });
  if (!reply || reply.error) throw new Error(reply?.error ?? "This request expired.");
  return reply.result;
}

async function load() {
  try {
    const script = await send("read");
    show("site", script.scope.origin);
    show("behavior", script.title);
    show("description", script.request);
    show("source", script.javascript);
    document.getElementById("decisions").hidden = false;
    buttons.find((button) => button.dataset.decision === "deny").focus();
    for (const button of buttons) {
      button.addEventListener("click", async (event) => {
        if (!event.isTrusted) return;
        for (const option of buttons) option.disabled = true;
        try {
          await send("decide", { decision: button.dataset.decision });
        } catch (error) {
          show("approval-status", error.message);
        }
      });
    }
    // Keep the Chrome worker alive while the user reads the code, including in API-key mode.
    const keepAlive = setInterval(() => send("read").catch(() => clearInterval(keepAlive)), 10_000);
  } catch (error) {
    show("approval-status", error.message);
  }
}

load();
