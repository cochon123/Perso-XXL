// Chooses the brain for one in-page chat message (own API key, or a local CLI through a bridge)
// and streams panel events. Panel event kinds: text, tool, tool_result, done, error.

import { AGENT_PROMPT, SETUP_COMMAND } from "../common/commands.js";
import { hasDataConsent } from "../common/data-consent.js";
import { API_PROVIDERS, LOCAL_PROVIDERS, isConfigured, isLocalProvider, resolveEndpoint } from "../common/providers.js";
import { toolLabel } from "../common/tool-labels.js";
import { AgentAbort, runOpenAiAgent } from "./agent-openai.js";

const asConversation = (history, text) =>
  history.length
    ? `Earlier in this chat:\n${history.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`).join("\n")}\n\nNew request: ${text}`
    : text;

export function createAgentRunner({ store, history, dispatcher, helper, fetchFn = fetch, dataConsent = hasDataConsent }) {
  /** Drive a local CLI via a bridge; resolves with its final text. */
  function runLocal({ agent, prompt, tabId, signal, emit }) {
    return new Promise((resolve, reject) => {
      let lastText = "";
      const run = helper.startAgentRun({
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

  const HELPER_WAIT_MS = 4000;

  /** The panel error for a local brain that cannot run, explaining the one thing to do about it. */
  function missingHelperEvent(agent) {
    const label = LOCAL_PROVIDERS[agent].label.replace(" on this computer", "");
    const { state, detail } = helper.status();
    if (state === "connected") {
      return {
        kind: "error",
        message: `The Perso XXL helper is running, but it could not find ${label} on your computer. Install ${label}, sign in to it once, then run the command below so the helper notices it.`,
        command: SETUP_COMMAND,
      };
    }
    if (state === "not-installed" || state === "forbidden") {
      return {
        kind: "error",
        message: `${label} runs through a small helper on your computer, which is not installed yet. Tell your AI agent: "${AGENT_PROMPT}", or run this in a terminal, then try again:`,
        command: SETUP_COMMAND,
      };
    }
    return {
      kind: "error",
      message: `The Perso XXL helper did not start${detail ? ` (${detail})` : ""}. Run the command below to repair it, then try again:`,
      command: SETUP_COMMAND,
    };
  }

  /**
   * Handle one chat message from the panel in `tab` ({id, url}).
   * Never rejects; the outcome is the last event emitted (`done` or `error`).
   */
  async function run({ tab, text, signal, emit }) {
    const settings = await store.getSettings();
    if (!isConfigured(settings)) {
      return emit({ kind: "error", code: "not_configured", message: "Choose how Perso XXL should think in the settings first." });
    }
    const past = await history.read(tab.id);
    try {
      let reply;
      if (isLocalProvider(settings.provider)) {
        const { agent } = LOCAL_PROVIDERS[settings.provider];
        // The browser starts the helper when we connect: give it a moment, and look for CLIs installed since.
        await helper.ensureConnected();
        if (!(await helper.connectedWithin(HELPER_WAIT_MS))) return emit(missingHelperEvent(agent));
        if (!helper.canRun(agent)) {
          helper.refreshAgents();
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        if (!helper.canRun(agent)) return emit(missingHelperEvent(agent));
        reply = await runLocal({ agent, prompt: asConversation(past, text), tabId: tab.id, signal, emit });
      } else {
        if (!(await dataConsent())) {
          return emit({
            kind: "error",
            code: "no_data_consent",
            message: `Perso XXL needs your permission to send page content to ${API_PROVIDERS[settings.provider].label}. Open the settings, pick your provider again and allow it.`,
          });
        }
        const host = new URL(tab.url).hostname;
        reply = await runOpenAiAgent({
          endpoint: resolveEndpoint(settings),
          history: past,
          userText: text,
          context: `The user is chatting from the Perso XXL panel on tab ${tab.id} (${host}). Page tools act on that tab by default.`,
          tabId: tab.id,
          // Page text can carry prompt injection: this chat may only ever touch the tab it was opened on.
          callTool: (name, args) => dispatcher.run(name, args, { lock: { tabId: tab.id } }),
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
