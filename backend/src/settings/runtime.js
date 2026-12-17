import { getSetting, setSetting } from "../db/index.js";
import { normalizeVoiceMessageCleanupSettings } from "../voice/voiceMessageCleanupSettings.js";

const VOICE_BOT_DEFAULTS = {
  clientId: "",
  botToken: "",
  enabled: true,
  messageCleanup: normalizeVoiceMessageCleanupSettings(),
};

const FLUXER_BOT_DEFAULTS = {
  botToken: "",
  enabled: true,
  prefix: "!",
  instanceUrl: "",
};

/** Command prefix: 1–3 visible characters, no spaces. Falls back to "!". */
export function normalizeFluxerPrefix(value) {
  const raw = String(value ?? "").trim();
  if (!raw || raw.length > 3 || /\s/.test(raw)) return FLUXER_BOT_DEFAULTS.prefix;
  return raw;
}

export function ensureDefaultSettings(configFile = {}) {
  if (getSetting("leveling.guestActionsGrantXp") === null) {
    setSetting("leveling.guestActionsGrantXp", true);
  }
  if (getSetting("leveling.blockGuestXpMatchingStageIp") === null) {
    setSetting("leveling.blockGuestXpMatchingStageIp", true);
  }
  if (getSetting("updates.notifyOnBuildAvailable") === null) {
    setSetting("updates.notifyOnBuildAvailable", false);
  }
  if (!getSetting("voiceBot")) {
    const legacy = configFile.relayBot || configFile.discord || {};
    setSetting("voiceBot", {
      clientId: legacy.clientId || "",
      botToken: legacy.botToken || "",
      enabled: true,
    });
  }
  if (!getSetting("fluxerBot")) {
    setSetting("fluxerBot", { ...FLUXER_BOT_DEFAULTS });
  }
}

export function getVoiceBotConfig(configFile = {}) {
  const stored = getSetting("voiceBot", {});
  const legacy = configFile.relayBot || configFile.discord || {};
  return {
    ...VOICE_BOT_DEFAULTS,
    ...stored,
    clientId: stored.clientId || legacy.clientId || "",
    botToken: stored.botToken || legacy.botToken || "",
    enabled: stored.enabled !== false,
    messageCleanup: normalizeVoiceMessageCleanupSettings(stored.messageCleanup),
  };
}

export function getFluxerBotConfig() {
  const stored = getSetting("fluxerBot", {}) || {};
  return {
    ...FLUXER_BOT_DEFAULTS,
    ...stored,
    botToken: stored.botToken || "",
    enabled: stored.enabled !== false,
    prefix: normalizeFluxerPrefix(stored.prefix),
    instanceUrl: String(stored.instanceUrl || "").trim().replace(/\/+$/, ""),
  };
}

export { normalizeVoiceMessageCleanupSettings };

export function maskSecret(value) {
  if (!value) return "";
  return "********";
}

export function mergeSecretField(incoming, current) {
  if (!incoming || incoming === "********") return current;
  return incoming;
}
