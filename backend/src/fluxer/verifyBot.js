import fetch from "node-fetch";

/** Hosted Fluxer API base (from https://fluxer.com/.well-known/fluxer → endpoints.api_public). */
const HOSTED_API_BASE = "https://fluxer.com/api";

/** Clean a user-entered Fluxer instance URL. Empty means hosted fluxer.com. */
export function normalizeFluxerInstanceUrl(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (!/^https?:\/\//i.test(trimmed)) return `https://${trimmed}`;
  return trimmed;
}

/**
 * Resolve the public API base for an instance.
 * Hosted Fluxer uses the known default; self-hosted instances are asked at /.well-known/fluxer.
 */
export async function resolveFluxerApiBase(instanceUrl = "") {
  const origin = normalizeFluxerInstanceUrl(instanceUrl);
  if (!origin) return HOSTED_API_BASE;

  try {
    const res = await fetch(`${origin}/.well-known/fluxer`, {
      headers: { Accept: "application/json" },
    });
    if (res.ok) {
      const doc = await res.json();
      const apiPublic = doc?.endpoints?.api_public;
      if (apiPublic) return String(apiPublic).replace(/\/+$/, "");
    }
  } catch {}

  return `${origin}/api`;
}

/**
 * Verify a Fluxer bot token with GET /v1/users/@me.
 * A bot is identified by Application ID on Discord; Fluxer bots only need the token.
 */
export async function verifyFluxerBotCredentials({ botToken, instanceUrl = "" } = {}) {
  const token = String(botToken || "").trim();
  if (!token) {
    return { ok: false, error: "Bot token is required" };
  }

  try {
    const apiBase = await resolveFluxerApiBase(instanceUrl);
    const res = await fetch(`${apiBase}/v1/users/@me`, {
      headers: { Authorization: `Bot ${token}`, Accept: "application/json" },
    });

    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: "Invalid bot token — Fluxer rejected authentication" };
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.error("[FluxerBot] users/@me failed:", res.status, text.slice(0, 200));
      return { ok: false, error: `Fluxer API error (HTTP ${res.status})` };
    }

    const botUser = await res.json();
    if (!botUser?.id) {
      return { ok: false, error: "Fluxer API returned an unexpected user record" };
    }
    if (botUser.bot === false) {
      return { ok: false, error: "Token is valid but does not belong to a bot account" };
    }

    return {
      ok: true,
      botId: String(botUser.id),
      botUsername: botUser.username || "Fluxer bot",
      botDiscriminator: botUser.discriminator ?? null,
      apiBase,
      instanceUrl: normalizeFluxerInstanceUrl(instanceUrl),
    };
  } catch (err) {
    console.error("[FluxerBot] verify credentials failed:", err?.message || err);
    return { ok: false, error: "Could not reach Fluxer" };
  }
}
