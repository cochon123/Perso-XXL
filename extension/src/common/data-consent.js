// Firefox's built-in consent for data collection (Firefox 140+). In API-key mode the chosen provider
// receives page text, screenshots and tab addresses, which the manifest declares as optional data.
// Other browsers have no such permission: these helpers then do nothing and report "allowed".

export const DATA_TYPES = Object.freeze(["websiteContent", "browsingActivity"]);

const isFirefox = () => Boolean(globalThis.browser?.runtime?.getBrowserInfo);

/** Ask the user to allow sending data to their provider. Call it straight from a click handler. */
export async function requestDataConsent() {
  if (!isFirefox()) return true;
  try {
    return await chrome.permissions.request({ data_collection: [...DATA_TYPES] });
  } catch {
    return false;
  }
}

export async function hasDataConsent() {
  if (!isFirefox()) return true;
  try {
    const { data_collection: granted } = await chrome.permissions.getAll();
    return DATA_TYPES.every((type) => granted?.includes(type));
  } catch {
    return false;
  }
}
