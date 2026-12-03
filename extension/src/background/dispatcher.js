// Runs any tool from shared/tools.js. `run` always resolves with an MCP-shaped result.
//
// `run(name, args, { lock: { tabId } })` confines a caller that may be fed hostile page text (the in-page
// chat, or a bridge connection tied to one tab) to that tab, so a prompt injection cannot reach other
// tabs or other sites' saved modifications:
//   - page tools always act on the locked tab; an explicit other `tabId` is an error;
//   - list_tabs and screenshot only ever see that tab;
//   - save_modification needs a scope host that covers the tab's hostname (and, when updating by id,
//     an existing modification that does too);
//   - list / set_enabled / delete only see modifications whose scope covers the tab's hostname.

import { TOOLS_BY_NAME, TOOL_NAMES, errorResult, textResult, untrusted } from "../../../shared/tools.js";
import { hostMatches, scopeMatches } from "../../../shared/modification.js";
import { RPC } from "../common/messages.js";
import { formatErrors } from "../common/storage.js";
import { TabError, createTabMessenger, isWebUrl } from "./tab-messaging.js";

const ACTIVATE_DELAY_MS = 250;

export function createDispatcher({ browser, store, scripts, delay = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const { tabs, windows } = browser;
  const messenger = createTabMessenger(browser);

  async function activeTab() {
    const [focused] = await tabs.query({ active: true, lastFocusedWindow: true, windowType: "normal" });
    if (focused) return focused;
    const [any] = await tabs.query({ active: true, windowType: "normal" });
    return any;
  }

  /** The tab a tool should act on: `tabId` if given, otherwise what the user is looking at. */
  async function resolveTab(tabId) {
    let tab;
    if (tabId == null) {
      tab = await activeTab();
    } else {
      if (!Number.isInteger(tabId)) throw new TabError("tabId must be an integer from list_tabs.");
      tab = await tabs.get(tabId).catch(() => null);
      if (!tab) throw new TabError(`There is no tab with id ${tabId}. Call list_tabs to see the open tabs.`);
    }
    if (!tab) throw new TabError("No browser window is open.");
    if (!isWebUrl(tab.url)) {
      throw new TabError(
        "That tab is a browser page or a blank tab, not a website, so Perso XXL cannot change it. " +
          "Open a website in the tab (or pass another tabId from list_tabs).",
      );
    }
    return tab;
  }

  /** Hostname of the locked tab right now (its page may have navigated since the lock was made). */
  async function lockedHost(lock) {
    return new URL((await resolveTab(lock.tabId)).url).hostname;
  }

  /** The saved modification `id`, or null when it does not exist or (when locked) is for another site. */
  async function visibleModification(id, lock) {
    const mod = await store.get(id);
    if (!mod || !lock) return mod;
    const url = new URL((await resolveTab(lock.tabId)).url);
    return hostMatches(mod.scope.host, url.hostname) && (!mod.scope.origin || mod.scope.origin === url.origin) ? mod : null;
  }

  /**
   * For a JavaScript change, "saved" and "applied in the browser" can differ: say which one this is. While the
   * browser has not removed the script yet it may still start on the next load.
   */
  function withApplied(text, applied) {
    // "Stopped" is only said when the reconcile that ran with the change verified, from the registrations the browser
    // reported afterwards, that nothing wrong is left. The stored status is never used as proof.
    if (applied?.ok === true) return `${text} The browser has stopped it from starting on the next load.`;
    return `${text} Saved, but the browser has not applied it yet, so the script may still run on the next load. Perso XXL will retry; reload the page after.`;
  }

  const handlers = {
    async list_tabs(_args, lock) {
      const active = await activeTab();
      const open = (await tabs.query({})).filter((t) => isWebUrl(t.url) && (!lock || t.id === lock.tabId));
      const list = open.map((t) => ({ id: t.id, title: t.title ?? "", url: t.url, active: t.id === active?.id }));
      return textResult(untrusted(JSON.stringify(list, null, 2)));
    },

    async screenshot({ tabId, activate }) {
      const tab = await resolveTab(tabId);
      if (!tab.active && !activate) {
        throw new TabError(
          "That tab is in the background, so there is nothing visible to capture. " +
            "Call screenshot again with activate: true, or ask the user to switch to it.",
        );
      }
      let switched = false;
      const onActivated = ({ windowId, tabId: activatedId }) => {
        if (windowId === tab.windowId && activatedId !== tab.id) switched = true;
      };
      tabs.onActivated?.addListener(onActivated);
      let dataUrl;
      try {
        if (!tab.active) {
          await tabs.update(tab.id, { active: true });
          await windows.update(tab.windowId, { focused: true });
          await delay(ACTIVATE_DELAY_MS);
        }
        if (typeof tabs.captureTab === "function") {
          dataUrl = await tabs.captureTab(tab.id, { format: "png" });
        } else {
          const isVisible = async () => {
            const current = await tabs.get(tab.id);
            return current.active && current.windowId === tab.windowId && !switched;
          };
          if (!(await isVisible())) throw new TabError("The active tab changed before capture. Try again.");
          dataUrl = await tabs.captureVisibleTab(tab.windowId, { format: "png" });
          if (!(await isVisible())) throw new TabError("The active tab changed during capture. Try again.");
        }
      } catch (error) {
        if (error instanceof TabError) throw error;
        throw new TabError(`Could not capture the tab (${error?.message ?? error}). Is its window minimized?`);
      } finally {
        tabs.onActivated?.removeListener(onActivated);
      }
      return { content: [{ type: "image", data: dataUrl.replace(/^data:image\/png;base64,/, ""), mimeType: "image/png" }] };
    },

    async save_modification({ tabId, id, modification }, lock) {
      if (lock) {
        const host = await lockedHost(lock);
        const scopeHost = modification?.scope?.host;
        if (typeof scopeHost === "string" && !hostMatches(scopeHost, host)) {
          return errorResult(`Not saved: this chat can only save changes for ${host} (scope.host "${scopeHost}" does not cover it).`);
        }
        if (id && !(await visibleModification(id, lock))) return errorResult(`No saved modification has id "${id}".`);
      }
      const result = await store.save(modification ?? {}, id);
      if (!result.ok) return errorResult(`Not saved: ${formatErrors(result.errors)}`);
      const { value, warnings } = result;
      // Other tabs pick the change up through storage.onChanged; the preview on this one is now redundant.
      await clearPreview(tabId);
      const open = (await tabs.query({})).filter((t) => isWebUrl(t.url) && scopeMatches(value.scope, t.url));
      const lines = [
        `Saved "${value.title}" (id ${value.id}). It now applies in ${open.length} open tab(s) and on every future visit to ${value.scope.host}.`,
        ...warnings.map((w) => `Warning: ${w}`),
      ];
      return textResult(lines.join("\n"));
    },

    async save_javascript({ tabId, id, title, description, javascript }, _lock, signal) {
      if (!scripts) return errorResult("JavaScript is unavailable.");
      try {
        const tab = await resolveTab(tabId);
        const mod = await scripts.save({ tab, id, title, description, javascript, signal });
        const warning = mod.applied?.ok === true
          ? ""
          : " The browser did not accept the update yet; Perso XXL will retry, so it may not run until then.";
        return textResult(`Saved "${mod.title}" (id ${mod.id}) for ${mod.scope.origin}. Reload the page to run it.${warning}`);
      } catch (error) {
        return errorResult(error.message);
      }
    },

    async list_modifications({ host }, lock) {
      const wanted = lock ? await lockedHost(lock) : typeof host === "string" && host ? host : undefined;
      const site = lock ? new URL((await resolveTab(lock.tabId)).url).origin : null;
      const mods = (await store.list({ host: wanted })).filter((mod) => !site || !mod.scope.origin || mod.scope.origin === site);
      return textResult(mods.length ? JSON.stringify(mods, null, 2) : "No saved modifications.");
    },

    async set_modification_enabled({ id, enabled }, lock) {
      const existing = await visibleModification(id, lock);
      if (!existing) return errorResult(`No saved modification has id "${id}".`);
      if (enabled && existing.javascript) return errorResult("Turn on JavaScript changes from the Perso XXL panel or settings.");
      const mod = await store.setEnabled(id, enabled);
      if (!mod) return errorResult(`No saved modification has id "${id}".`);
      const state = `"${mod.title}" is now ${mod.enabled ? "on" : "off"}.`;
      return textResult(mod.javascript ? withApplied(state, mod.applied) : state);
    },

    async delete_modification({ id }, lock) {
      if (!(await visibleModification(id, lock))) return errorResult(`No saved modification has id "${id}".`);
      const mod = await store.remove(id);
      if (!mod) return errorResult(`No saved modification has id "${id}".`);
      return textResult(mod.javascript ? withApplied(`Deleted "${mod.title}".`, mod.applied) : `Deleted "${mod.title}".`);
    },
  };

  /** Best effort: the tab may be gone or off limits, which does not matter here. */
  async function clearPreview(tabId) {
    try {
      const tab = await resolveTab(tabId);
      await messenger.send(tab.id, { type: RPC.CONTENT_TOOL, name: "clear_preview", args: {} });
    } catch {
      // ignored on purpose
    }
  }

  async function callContent(name, args) {
    const tab = await resolveTab(args.tabId);
    const result = await messenger.send(tab.id, { type: RPC.CONTENT_TOOL, name, args });
    if (!result?.content) throw new TabError("The page did not answer. Reload the tab and try again.");
    return result;
  }

  async function run(name, args, { lock, signal } = {}) {
    const tool = TOOLS_BY_NAME[name];
    if (!tool) return errorResult(`Unknown tool "${name}". Available tools: ${TOOL_NAMES.join(", ")}.`);
    let input = args && typeof args === "object" ? args : {};
    try {
      if (lock) {
        if (input.tabId != null && input.tabId !== lock.tabId) {
          throw new TabError(`This session is limited to tab ${lock.tabId}; it cannot use tab ${input.tabId}.`);
        }
        input = { ...input, tabId: lock.tabId };
      }
      return tool.runsIn === "content" ? await callContent(name, input) : await handlers[name](input, lock, signal);
    } catch (error) {
      return errorResult(error instanceof TabError ? error.message : `Perso XXL hit an unexpected error: ${error?.message ?? error}`);
    }
  }

  return { run, resolveTab };
}
