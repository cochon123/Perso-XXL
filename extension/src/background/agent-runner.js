// Chooses the brain for one in-page chat message (own API key, or a local CLI through a bridge)
// and streams panel events. Panel event kinds: text, tool, tool_result, done, error.

import { SERVE_COMMAND } from "../common/commands.js";
import { LOCAL_PROVIDERS, isConfigured, isLocalProvider, resolveEndpoint } from "../common/providers.js";
import { toolLabel } from "../common/tool-labels.js";
import { AgentAbort, runOpenAiAgent } from "./agent-openai.js";

const asConversation = (history, text) =>
  history.length
    ? `Earlier in this chat:\n${history.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`).join("\n")}\n\nNew request: ${text}`
    : text;

export function createAgentRunner({ store, history, dispatcher, bridges, fetchFn = fetch }) {
  /** Drive a local CLI via a bridge; resolves with its final text. */
  function runLocal({ agent, prompt, tabId, signal, emit }) {
    return new Promise((resolve, reject) => {
      let lastText = "";
      const run = bridges.startAgentRun({
        agent,
        prompt,
        tabId,
        onEvent(event) {
          if (event.kind === "text") {
            lastText = event.text;
            emit({ kind: "text", text: event.text });
          } else if (event.kind === "tool") {
            emit({ kind: "tool", name: event.name, label: toolLabel(event.name) });
          } else if (event.kind === "done") {
            resolve(event.text ?? lastText);
          } else if (event.kind === "error") {
            reject(new Error(event.message));
          }
        },
      });
      signal.addEventListener("abort", () => {
        run.cancel();
        reject(new AgentAbort());
      }, { once: true });
    });
  }

  function missingBridgeEvent(agent) {
    const label = LOCAL_PROVIDERS[agent].label.replace(" on this computer", "");
    const connected = bridges.status().length > 0;
    return {
      kind: "error",
      message: connected
        ? `The Perso XXL helper is running, but it could not find ${label} on your computer. Install ${label}, sign in to it once, then try again.`
        : `${label} runs through a small helper on your computer. Open a terminal, run this command, leave it open, and try again:`,
      command: connected ? undefined : SERVE_COMMAND,
    };
  }

  /**
   * Handle one chat message from the panel in `tab` ({id, url}).
   * Never rejects; the outcome is the last event emitted (`done` or `error`).
   */
  async function run({ tab, text, signal, emit }) {
    const settings = await store.getSettings();
    if (!isConfigured(settings) || !settings.provider) {
      return emit({ kind: "error", code: "not_configured", message: "Choose how Perso XXL should think in the settings first." });
    }
    const past = await history.read(tab.id);
    try {
      let reply;
      if (isLocalProvider(settings.provider)) {
        const { agent } = LOCAL_PROVIDERS[settings.provider];
        // A bridge that started a moment ago may not be connected yet.
        if (!bridges.findAgent(agent)) await bridges.scan();
        if (!bridges.findAgent(agent)) return emit(missingBridgeEvent(agent));
        reply = await runLocal({ agent, prompt: asConversation(past, text), tabId: tab.id, signal, emit });
      } else {
        const host = new URL(tab.url).hostname;
        reply = await runOpenAiAgent({
          endpoint: resolveEndpoint(settings),
          history: past,
          userText: text,
          context: `The user is chatting from the Perso XXL panel on tab ${tab.id} (${host}). Page tools act on that tab by default.`,
          callTool: (name, args) => dispatcher.run(name, { tabId: tab.id, ...args }),
          emit,
          fetchFn,
          signal,
        });
      }
      await history.append(tab.id, text, reply);
      emit({ kind: "done", text: reply });
    } catch (error) {
      if (error instanceof AgentAbort) emit({ kind: "done", text: "", cancelled: true });
      else emit({ kind: "error", message: error?.message ?? String(error) });
    }
  }

  return { run };
}
