// Brain providers for the in-page chat, and a connection test for API-key providers.

// Default models were checked against OpenRouter's public model catalogue (tool calling + image
// input, low price). OpenAI and Gemini ids are the same names without the vendor prefix; the
// settings page "Test" button verifies them against the provider's own model list.
export const API_PROVIDERS = {
  openrouter: {
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "openai/gpt-6-luna",
    keyUrl: "https://openrouter.ai/keys",
  },
  openai: {
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-6-luna",
    keyUrl: "https://platform.openai.com/api-keys",
  },
  gemini: {
    label: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-3.5-flash-lite",
    keyUrl: "https://aistudio.google.com/apikey",
  },
  custom: { label: "Custom (OpenAI-compatible)", baseUrl: "", model: "", keyUrl: "" },
};

export const LOCAL_PROVIDERS = {
  claude: { label: "Claude Code on this computer", agent: "claude" },
  codex: { label: "Codex on this computer", agent: "codex" },
};

export const isLocalProvider = (provider) => provider in LOCAL_PROVIDERS;

/** The endpoint, key and model an API-key provider will use, or null if not an API provider. */
export function resolveEndpoint(settings) {
  const preset = API_PROVIDERS[settings.provider];
  if (!preset) return null;
  const baseUrl = (settings.provider === "custom" ? settings.baseUrl : preset.baseUrl).trim().replace(/\/+$/, "");
  return { baseUrl, apiKey: settings.apiKey.trim(), model: (settings.model.trim() || preset.model) };
}

export function isConfigured(settings) {
  if (isLocalProvider(settings.provider)) return true;
  const endpoint = resolveEndpoint(settings);
  if (!endpoint || !endpoint.baseUrl || !endpoint.model) return false;
  // Custom endpoints (a local Ollama, say) may not need a key.
  return settings.provider === "custom" || Boolean(endpoint.apiKey);
}

export function authHeaders(apiKey) {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

/** Turn a failed provider response into a sentence a non-technical person can act on. */
export async function describeHttpError(response) {
  let detail = "";
  try {
    const body = await response.json();
    detail = body?.error?.message ?? body?.[0]?.error?.message ?? body?.message ?? "";
  } catch {
    // Not JSON; the status line is enough.
  }
  const hint =
    response.status === 401 || response.status === 403
      ? "The API key was rejected. Check that it is correct and still active."
      : response.status === 404
        ? "The model or address was not found. Check the model name and the base URL."
        : response.status === 429
          ? "The provider says you are out of quota or sending too fast."
          : `The provider answered with an error (${response.status}).`;
  return detail ? `${hint} (${String(detail).slice(0, 200)})` : hint;
}

/** Check an API-key setup. Returns `{ok, message, models}`; never throws. */
export async function testProvider(settings, fetchFn = fetch) {
  const endpoint = resolveEndpoint(settings);
  if (!endpoint?.baseUrl) return { ok: false, message: "Enter the base URL first.", models: [] };
  if (!endpoint.apiKey && settings.provider !== "custom") return { ok: false, message: "Paste your API key first.", models: [] };
  try {
    const response = await fetchFn(`${endpoint.baseUrl}/models`, { headers: authHeaders(endpoint.apiKey) });
    if (response.status === 404 && settings.provider === "custom") return await pingChat(endpoint, fetchFn);
    if (!response.ok) return { ok: false, message: await describeHttpError(response), models: [] };
    const body = await response.json();
    const models = (body?.data ?? body?.models ?? []).map((m) => String(m.id ?? m.name).replace(/^models\//, ""));
    if (models.length && !models.includes(endpoint.model)) {
      return { ok: false, message: `Connected, but the model "${endpoint.model}" is not in this account's list. Pick another model.`, models };
    }
    return { ok: true, message: `Works. Using ${endpoint.model}.`, models };
  } catch (error) {
    return { ok: false, message: `Could not reach ${endpoint.baseUrl} (${error?.message ?? error}).`, models: [] };
  }
}

// Some custom servers have no /models route; ask for a one-word reply instead.
async function pingChat(endpoint, fetchFn) {
  const response = await fetchFn(`${endpoint.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(endpoint.apiKey) },
    body: JSON.stringify({ model: endpoint.model, messages: [{ role: "user", content: "Reply with: ok" }] }),
  });
  if (!response.ok) return { ok: false, message: await describeHttpError(response), models: [] };
  return { ok: true, message: `Works. Using ${endpoint.model}.`, models: [] };
}
