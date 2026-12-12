import { getSetting, setSetting } from "../db/index.js";
import { maskSecret, mergeSecretField } from "./runtime.js";

const INTEGRATIONS_DEFAULTS = {
  giphyApiKey: "",
  turnstileSiteKey: "",
  turnstileSecretKey: "",
};

export function ensureIntegrationsSettings() {
  const current = getSetting("integrations", null);
  if (current) return;
  setSetting("integrations", { giphyApiKey: "" });
}

export function getIntegrationsConfig(configFile = {}) {
  if (!getSetting("integrations", null)) {
    ensureIntegrationsSettings(configFile);
  }
  const stored = getSetting("integrations", {});
  return {
    giphyApiKey: stored.giphyApiKey || "",
    turnstileSiteKey: stored.turnstileSiteKey || "",
    turnstileSecretKey: stored.turnstileSecretKey || "",
  };
}

export function getGiphyApiKey(configFile = {}) {
  return getIntegrationsConfig(configFile).giphyApiKey || "";
}

export function integrationsAdminPayload(configFile = {}) {
  const cfg = getIntegrationsConfig(configFile);
  return {
    giphyApiKey: maskSecret(cfg.giphyApiKey),
    giphyConfigured: !!cfg.giphyApiKey,
    turnstileSiteKey: cfg.turnstileSiteKey || "",
    turnstileSecretKey: maskSecret(cfg.turnstileSecretKey),
    turnstileConfigured: !!(cfg.turnstileSiteKey && cfg.turnstileSecretKey),
  };
}

export function saveIntegrationsSettings(body = {}, configFile = {}) {
  const current = getIntegrationsConfig(configFile);
  const next = {
    giphyApiKey: mergeSecretField(body.giphyApiKey, current.giphyApiKey),
    turnstileSiteKey:
      body.turnstileSiteKey != null
        ? String(body.turnstileSiteKey).trim()
        : current.turnstileSiteKey,
    turnstileSecretKey: mergeSecretField(body.turnstileSecretKey, current.turnstileSecretKey),
  };
  setSetting("integrations", next);
  return integrationsAdminPayload(configFile);
}

export function isAllowedGifUrl(url) {
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === "media.giphy.com" ||
      host.endsWith(".giphy.com") ||
      host === "media.tenor.com" ||
      host.endsWith(".tenor.com")
    );
  } catch {
    return false;
  }
}
