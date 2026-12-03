// Chooses the brain for one in-page chat message (own API key, or a local CLI through a bridge)
// and streams panel events. Panel event kinds: text, tool, tool_result, done, error.

import { imagesNote } from "../../../shared/images.js";
import { PAIRING_WHERE, SERVE_COMMAND } from "../common/commands.js";
import { hasDataConsent } from "../common/data-consent.js";
import { API_PROVIDERS, LOCAL_PROVIDERS, isConfigured, isLocalProvider, resolveEndpoint } from "../common/providers.js";
import { FEATURES } from "../../../shared/protocol.js";
import { toolLabel } from "../common/tool-labels.js";
import { AgentAbort, runOpenAiAgent } from "./agent-openai.js";

const asConversation = (history, text) =>
  history.length
    ? `Earlier in this chat:\n${history.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`).join("\n")}\n\nNew request: ${text}`
    : text;

export function createAgentRunner({ store, history, dispatcher, bridges, fetchFn = fetch, dataConsent = hasDataConsent }) {
  /** Drive a local CLI via a bridge; resolves with its final text. */
  function runLocal({ agent, prompt, tabId, images, signal, emit }) {
    return new Promise((resolve, reject) => {
      // Stop or navigation may have come while we were looking for a bridge.
      if (signal.aborted) return reject(new AgentAbort());
      let lastText = "";
      const run = bridges.startAgentRun({
        agent,
        prompt,
        tabId,
        images,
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
    if (bridges.status().length > 0) {
      return {
        kind: "error",
        message: `The Perso XXL helper is running, but it could not find ${label} on your computer. Install ${label}, sign in to it once, then try again.`,
      };
    }
    if (bridges.isUnpaired()) {
      return {
        kind: "error",
        message: `A Perso XXL helper is running but it isn't paired with this browser yet. ${PAIRING_WHERE} Run it once in a terminal, then try again.`,
      };
    }
    return {
      kind: "error",
      message: `${label} runs through a small helper on your computer. First pair it with this browser: ${PAIRING_WHERE} Run it once in a terminal. Then run this command, leave it open, and try again:`,
      command: SERVE_COMMAND,
    };
  }

  /**
   * Handle one chat message from the panel in `tab` ({id, url}), with `images` ([{mimeType, data}], already validated).
   * Never rejects; the outcome is the last event emitted (`done` or `error`).
   */
  async function run({ tab, text, images = [], signal, emit }) {
    const settings = await store.getSettings();
    if (!isConfigured(settings)) {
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
        if (signal.aborted) return emit({ kind: "done", text: "", cancelled: true });
        if (images.length && !bridges.findAgent(agent, { feature: FEATURES.IMAGES })) {
          return emit({
            kind: "error",
            message: `The Perso XXL helper running on your computer is out of date and cannot pass images on. Update it (stop it and start it again with ${SERVE_COMMAND}), or send your message without the image.`,
          });
        }
        emit({ kind: "accepted" }); // from here on the message is the conversation's, not the draft's
        reply = await runLocal({ agent, prompt: asConversation(past, text), tabId: tab.id, images, signal, emit });
      } else {
        if (!(await dataConsent())) {
          return emit({
            kind: "error",
            code: "no_data_consent",
            message: `Perso XXL needs your permission to send page content to ${API_PROVIDERS[settings.provider].label}. Open the settings, pick your provider again and allow it.`,
          });
        }
        const host = new URL(tab.url).hostname;
        emit({ kind: "accepted" });
        reply = await runOpenAiAgent({
          endpoint: resolveEndpoint(settings),
          history: past,
          userText: text,
          userImages: images,
          context: `The user is chatting from the Perso XXL panel on tab ${tab.id} (${host}). Page tools act on that tab by default.`,
          tabId: tab.id,
          // Page text can carry prompt injection: this chat may only ever touch the tab it was opened on.
          callTool: (name, args) => dispatcher.run(name, args, { lock: { tabId: tab.id } }),
          emit,
          fetchFn,
          signal,
        });
      }
      // History is text only; images are remembered as a note.
      await history.append(tab.id, [text, imagesNote(images.length)].filter(Boolean).join(" "), reply);
      emit({ kind: "done", text: reply });
    } catch (error) {
      if (error instanceof AgentAbort) emit({ kind: "done", text: "", cancelled: true });
      else emit({ kind: "error", message: error?.message ?? String(error) });
    }
  }

  return { run };
}
