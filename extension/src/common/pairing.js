// The extension's pairing secret (see docs/ARCHITECTURE.md "Pairing"). Only the background
// page uses this; the settings page asks it over runtime messages, so the secret is created in one place.

import { keyIdOf, newSecret } from "../../../shared/pairing.js";

const PAIRING = "pairing";

/** `{ secret, keyId }` stored under `chrome.storage.local.pairing`. */
export function createPairingStore({ area = globalThis.chrome?.storage?.local } = {}) {
  let loading = null;

  async function create() {
    const secret = newSecret();
    const pairing = { secret, keyId: await keyIdOf(secret) };
    await area.set({ [PAIRING]: pairing });
    return pairing;
  }

  const load = async () => (await area.get(PAIRING))[PAIRING] ?? create();

  return {
    /** The current pairing, created on first use. Concurrent callers share one creation. */
    get: () => (loading ??= load().finally(() => (loading = null))),
    /** Replaces the secret: every bridge paired with the old one stops being trusted. */
    rotate() {
      loading = create().finally(() => (loading = null));
      return loading;
    },
  };
}
