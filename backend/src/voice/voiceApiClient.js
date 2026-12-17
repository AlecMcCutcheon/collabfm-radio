import fetch from "node-fetch";
import { readInternalSongMirror } from "./internalSongMirror.js";
import { resolvePublicAlbumArtUrl } from "../http/publicBaseUrl.js";

/**
 * HTTP client for the main server's /internal/* voice endpoints.
 * Shared by the Discord relay bot and the Fluxer voice bot.
 */
export function createVoiceApiClient({
  webPort,
  host,
  managed = false,
  logPrefix = "Relay bot",
  warn = console.warn,
} = {}) {
  let lastSongInfoFetchErrorAt = 0;

  function logSongInfoFetchError(err) {
    const now = Date.now();
    if (now - lastSongInfoFetchErrorAt < 60_000) return;
    lastSongInfoFetchErrorAt = now;
    console.error(`⚠️ ${logPrefix}: Failed to fetch internal song info:`, err?.message || err);
  }

  async function fetchStationMetadata(railIds, { logSource = null } = {}) {
    if (!railIds.length || !webPort) return [];

    const params = new URLSearchParams();
    params.set("rails", railIds.join(","));
    if (logSource) params.set("logSource", logSource);

    const url = `http://${host}:${webPort}/internal/station-metadata?${params.toString()}`;
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 12_000);
      try {
        const res = await fetch(url, {
          signal: controller.signal,
          headers: { Accept: "application/json", Connection: "close" },
        });
        const text = await res.text();
        if (!res.ok) {
          if (logSource) {
            warn(
              `📡 [${logSource}] /internal/station-metadata HTTP ${res.status} rails=[${railIds.join(",")}] body=${text}`,
            );
          }
          return [];
        }
        let data = {};
        try {
          data = JSON.parse(text);
        } catch (parseErr) {
          throw new Error(`Invalid JSON (${text.slice(0, 120)}): ${parseErr?.message || parseErr}`);
        }
        const stations = Array.isArray(data?.stations) ? data.stations : [];
        if (logSource) {
          console.log(
            `📡 [${logSource}] ${logPrefix} received station-metadata rails=[${railIds.join(",")}]: ${JSON.stringify({ stations })}`,
          );
        }
        return stations;
      } catch (err) {
        const retryable = /premature close|ECONNRESET|socket hang up|aborted/i.test(
          String(err?.message || err),
        );
        if (logSource && attempt >= maxAttempts) {
          warn(
            `📡 [${logSource}] /internal/station-metadata fetch failed rails=[${railIds.join(",")}] attempt=${attempt}/${maxAttempts}:`,
            err?.message || err,
          );
        }
        if (!retryable || attempt >= maxAttempts) {
          if (railIds.length > 1) {
            const merged = [];
            for (const railId of railIds) {
              const one = await fetchStationMetadata([railId], { logSource });
              merged.push(...one);
            }
            return merged;
          }
          return [];
        }
        await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
      } finally {
        clearTimeout(timeout);
      }
    }

    return [];
  }

  async function fetchInternalSongInfo() {
    if (webPort) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);
      try {
        const res = await fetch(`http://${host}:${webPort}/internal/song-info`, {
          signal: controller.signal,
        });
        if (res.ok) return await res.json();
      } catch (err) {
        if (!managed) throw err;
      } finally {
        clearTimeout(timeout);
      }
    }

    if (managed) {
      const mirrored = readInternalSongMirror();
      if (!mirrored) return null;
      return {
        ...mirrored,
        albumArtUrl: resolvePublicAlbumArtUrl(mirrored.albumArtUrl) ?? mirrored.albumArtUrl ?? null,
      };
    }

    if (!webPort) {
      throw new Error("WEB_PORT not set in config.server.webPort");
    }

    return null;
  }

  async function fetchVoiceStations() {
    if (!webPort) {
      return { liveRailId: null, stations: [] };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(`http://${host}:${webPort}/internal/voice-stations`, {
        signal: controller.signal,
        headers: { Accept: "application/json", Connection: "close" },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      return await res.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Current live track heart state (public endpoint used for the Fluxer card). */
  async function fetchNowPlayingSocial() {
    if (!webPort) return null;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await fetch(`http://${host}:${webPort}/api/now-playing/social`, {
        signal: controller.signal,
        headers: { Accept: "application/json", Connection: "close" },
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Heart the current track for a Discord or Fluxer user. */
  async function postTrackHeart({ platform = "discord", userId }) {
    if (!webPort) return { ok: false, error: "Radio server unavailable" };
    const id = String(userId || "").trim();
    if (!id) return { ok: false, error: "Missing user id" };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      const body =
        platform === "discord"
          ? { discordUserId: id }
          : { platform, userId: id };
      const res = await fetch(`http://${host}:${webPort}/internal/discord-track-heart`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return { ok: false, error: data.error || `HTTP ${res.status}` };
      }
      return { ok: true, ...data };
    } catch (err) {
      return { ok: false, error: err?.message || "Request failed" };
    } finally {
      clearTimeout(timeout);
    }
  }

  async function postVoicePresence(payload, { removed = false } = {}) {
    if (!webPort) return;
    const body = removed ? { removed: true, connectionId: payload } : payload;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      await fetch(`http://${host}:${webPort}/internal/voice-presence`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      if (!managed) {
        warn(`⚠️ ${logPrefix}: failed to notify voice presence:`, err?.message || err);
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    fetchStationMetadata,
    fetchInternalSongInfo,
    fetchVoiceStations,
    fetchNowPlayingSocial,
    postTrackHeart,
    postVoicePresence,
    logSongInfoFetchError,
  };
}
