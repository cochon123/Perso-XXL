// Deliver messages to a tab's content script, injecting it first when it is not there yet
// (tabs that were open before the extension was installed or updated).

const MISSING_RECEIVER = /receiving end does not exist/i;
const OFF_LIMITS = /cannot access|extensions gallery|cannot be scripted|missing host permission|not allowed/i;

export class TabError extends Error {}

export const isWebUrl = (url) => /^https?:\/\//i.test(url ?? "");

export function createTabMessenger({ tabs, scripting, contentFile = "content.js" }) {
  const sendToFrame = (tabId, message) => tabs.sendMessage(tabId, message, { frameId: 0 });

  return {
    async send(tabId, message) {
      try {
        try {
          return await sendToFrame(tabId, message);
        } catch (error) {
          if (!MISSING_RECEIVER.test(error?.message ?? "")) throw error;
        }
        await scripting.executeScript({ target: { tabId }, files: [contentFile] });
        return await sendToFrame(tabId, message);
      } catch (error) {
        if (OFF_LIMITS.test(error?.message ?? "")) {
          throw new TabError(
            "Perso XXL is not allowed to run on this page. Browser pages and some store pages are off limits; " +
              "on Firefox, also check that “Allow Perso XXL on all websites” is on in the Perso XXL settings.",
          );
        }
        throw error;
      }
    },
  };
}
