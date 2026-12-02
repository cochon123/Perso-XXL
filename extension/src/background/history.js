// Short per-tab chat memory so follow-ups ("a bit darker") have context.
// Lives in storage.session so it survives the background being suspended.

const MAX_MESSAGES = 12;
const key = (tabId) => `chat:${tabId}`;

export function createHistory({ area = globalThis.chrome?.storage?.session, maxMessages = MAX_MESSAGES } = {}) {
  const read = async (tabId) => (await area.get(key(tabId)))[key(tabId)] ?? [];
  return {
    /** Plain `{role, content}` messages, oldest first. */
    read,
    async append(tabId, userText, assistantText) {
      const messages = [...(await read(tabId)), { role: "user", content: userText }, { role: "assistant", content: assistantText }];
      await area.set({ [key(tabId)]: messages.slice(-maxMessages) });
    },
    clear: (tabId) => area.remove(key(tabId)),
  };
}
