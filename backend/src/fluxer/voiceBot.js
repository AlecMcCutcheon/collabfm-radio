// Fluxer voice bot.
// Joins Fluxer voice channels and streams the same radio stations as the Discord
// relay bot. Runs inside relay-bot.js so both bots share one PCM relay feed,
// station pacing, and now-playing refresh loop.
//
// Fluxer has no slash commands, buttons, or select menus yet, so the bot uses
// prefix commands in a text channel (!join, !station, !leave, !heart) and a
// ❤️ reaction on the now-playing card for track hearts.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { AttachmentBuilder, Client, Events, Routes } from "@fluxerjs/core";
import { getSetting, setSetting, isFluxerGuildWhitelisted } from "../db/index.js";
import { getFluxerBotConfig, normalizeFluxerPrefix } from "../settings/runtime.js";
import { getBrandingSettings } from "../http/branding.js";
import { credentialsFingerprint } from "../discord/verifyBot.js";
import { resolveFluxerApiBase } from "./verifyBot.js";
import {
  FLUXER_NOTICE_FOOTER_PREFIX,
  buildVoiceNowPlayingEmbedData,
  voiceNoticeSnapshot,
} from "../discord/voiceNowPlayingEmbed.js";
import {
  NOW_PLAYING_CARD_FILENAME,
  renderNowPlayingCard,
} from "../voice/nowPlayingCard.js";
import {
  deleteBotMessagesInChannel,
  findCollabFmVoiceNoticeMessage,
  forgetNoticeChannel,
  pruneAllStaleVoiceNotices,
  rememberNoticeChannel,
} from "../discord/voiceNoticeCleanup.js";
import { isVoiceMessageCleanupEnabled } from "../voice/voiceMessageCleanupSettings.js";
import { buildStationChoices, resolveStationQuery } from "../voice/voiceStations.js";
import { MAIN_STATION_ID } from "../radio/pcmRelayProtocol.js";

const LOG = "Fluxer bot";
const SETTING_KEY = "fluxerBot";
const LOGIN_RETRY_MS = 30_000;
const VOICE_MOVE_GRACE_MS = 2000;
const RESTORE_DELAY_MS = 3000;
const NOTICE_VERIFY_MS = 60_000;
const HEART_EMOJI = "❤️";
const HEART_EMOJI_BASE = "❤";

/** ffmpeg: PCM s16le 48 kHz stereo (the relay frame format) → WebM/Opus for Fluxer voice. */
const FFMPEG_PCM_TO_WEBM_ARGS = [
  "-hide_banner",
  "-loglevel",
  "error",
  "-f",
  "s16le",
  "-ar",
  "48000",
  "-ac",
  "2",
  "-i",
  "pipe:0",
  "-ac",
  "1",
  "-ar",
  "48000",
  "-c:a",
  "libopus",
  "-b:a",
  "96k",
  "-application",
  "audio",
  "-f",
  "webm",
  "-live",
  "1",
  "-cluster_time_limit",
  "500",
  "pipe:1",
];

function defaultStation() {
  return { stationMode: "main", stationRailId: null, stationLabel: "Main station" };
}

function stationLabelForEntry(entry) {
  return entry?.stationLabel || (entry?.stationMode === "main" ? "Main station" : "DJ station");
}

function isHeartEmojiName(name) {
  const cleaned = String(name || "").replace(/\uFE0F/g, "").trim();
  return cleaned === HEART_EMOJI_BASE;
}

/**
 * @param {object} options
 * @param {object} options.config        app config (server.webPort etc.)
 * @param {object} options.voiceApi      createVoiceApiClient() instance
 * @param {Function} options.buildPlaybackInfo  relay-bot playback resolver
 * @param {Function} options.stationByLabelMap   relay-bot station label map helper
 * @param {Function} options.resetRailPacing     clear the paced queue for a rail
 * @param {Function} options.getCurrentLiveRailId returns the current live rail id
 * @param {Function} options.onConnectionsChanged called when station/connections change
 * @param {string} options.localOrigin main-server origin the bot can fetch art from
 */
export function createFluxerVoiceBot({
  config,
  voiceApi,
  localOrigin = "",
  buildPlaybackInfo,
  stationByLabelMap,
  resetRailPacing,
  getCurrentLiveRailId,
  onConnectionsChanged = () => {},
  onHeartChanged = () => {},
}) {
  /** @type {Map<string, object>} guildId -> connection entry */
  const connections = new Map();
  /** @type {Map<string, NodeJS.Timeout>} guildId -> pending disconnect timer */
  const pendingDisconnects = new Map();
  const intentionalLeaves = new Set();
  const joining = new Set();
  const recoveryInProgress = new Set();
  const noticeLocks = new Map();

  let client = null;
  let voiceManager = null;
  let getVoiceManagerFn = null;
  let loginInFlight = false;
  let loginTimer = null;
  let loggedInToken = "";
  let restoreDone = false;
  let shuttingDown = false;

  function getConfig() {
    try {
      return getFluxerBotConfig();
    } catch {
      return { botToken: "", enabled: true, prefix: "!", instanceUrl: "", verified: null };
    }
  }

  function botId() {
    return client?.user?.id ? String(client.user.id) : null;
  }

  function botUsername() {
    return client?.user?.username || null;
  }

  function guildNameFor(guildId, fallback = "Fluxer server") {
    try {
      return client?.guilds?.get?.(String(guildId))?.name || fallback;
    } catch {
      return fallback;
    }
  }

  // -----------------
  // PERSISTENCE + SITE PRESENCE
  // -----------------
  function connectionPayload(guildId, info) {
    const stationMode = info?.stationMode === "dj" ? "dj" : "main";
    const username = botUsername();
    return {
      id: `fluxer:${guildId}`,
      platform: "fluxer",
      guildId: String(guildId),
      guildName: info.guildName || "Fluxer server",
      channelId: String(info.channelId || ""),
      channelName: info.channelName || "Voice channel",
      botName: `Fluxer bot${username ? ` (@${username})` : ""}`.slice(0, 64),
      connectedAt: info.connectedAt ?? Date.now(),
      lastSeen: Date.now(),
      stationMode,
      stationRailId: stationMode === "dj" ? String(info?.stationRailId || "") || null : null,
      stationLabel: stationLabelForEntry(info),
      noticeTextChannelId: info?.noticeTextChannelId ? String(info.noticeTextChannelId) : null,
    };
  }

  function persistConnections() {
    try {
      const current = getSetting(SETTING_KEY, {});
      setSetting(SETTING_KEY, {
        ...current,
        activeConnections: [...connections.entries()].map(([guildId, info]) =>
          connectionPayload(guildId, info),
        ),
        lastHeartbeat: Date.now(),
        processRunning: true,
        loggedIn: !!client?.user,
        botId: client?.user?.id ? String(client.user.id) : current.botId || null,
        botUsername: botUsername() || current.botUsername || null,
      });
    } catch {}
  }

  function touchHeartbeat() {
    try {
      const current = getSetting(SETTING_KEY, {});
      setSetting(SETTING_KEY, {
        ...current,
        lastHeartbeat: Date.now(),
        processRunning: true,
      });
    } catch {}
  }

  function notifyPresence(entry) {
    if (!entry) return;
    void voiceApi.postVoicePresence(connectionPayload(entry.guildId, entry));
  }

  function notifyPresenceRemoved(guildId) {
    void voiceApi.postVoicePresence(`fluxer:${guildId}`, { removed: true });
  }

  // -----------------
  // MEDIA / CONNECTION LIFECYCLE
  // -----------------
  function destroyMedia(entry) {
    if (!entry) return;
    try {
      entry.connection?.removeAllListeners?.();
    } catch {}
    try {
      entry.connection?.stop?.();
    } catch {}
    try {
      entry.connection?.destroy?.();
    } catch {}
    try {
      if (entry.ffmpeg) {
        entry.ffmpeg.stdin?.end?.();
        entry.ffmpeg.kill("SIGKILL");
      }
    } catch {}
  }

  function spawnPcmToWebmOpus(guildId) {
    const proc = spawn("ffmpeg", FFMPEG_PCM_TO_WEBM_ARGS, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderrLogged = false;
    proc.stderr?.on?.("data", (chunk) => {
      if (stderrLogged) return;
      const text = String(chunk || "").trim();
      if (!text) return;
      stderrLogged = true;
      console.warn(`⚠️ ${LOG}: ffmpeg (guild ${guildId}): ${text.slice(0, 300)}`);
    });
    proc.on("error", (err) => {
      console.error(`❌ ${LOG}: ffmpeg failed (guild ${guildId}): ${err?.message || err}`);
    });
    proc.on("exit", (code) => {
      if (code && code !== 0) {
        console.warn(`⚠️ ${LOG}: ffmpeg exited with code ${code} (guild ${guildId})`);
      }
    });
    proc.stdin?.on?.("error", () => {});
    return proc;
  }

  function cancelPendingDisconnect(guildId) {
    const timer = pendingDisconnects.get(guildId);
    if (!timer) return;
    clearTimeout(timer);
    pendingDisconnects.delete(guildId);
  }

  async function cleanupGuildNotice(guildId, entry = null) {
    if (!isVoiceMessageCleanupEnabled()) return;

    const botIdValue = botId();
    if (entry?.noticeMessageId) {
      try {
        const channel = await fetchAnyChannel(entry.noticeTextChannelId);
        const message = await channel?.messages?.fetch(entry.noticeMessageId);
        await message?.delete?.();
      } catch {}
      entry.noticeMessageId = null;
      entry.lastNoticeSnapshot = null;
    }

    const stored = getSetting(SETTING_KEY, {});
    const channelId =
      entry?.noticeTextChannelId || stored.noticeChannels?.[String(guildId)] || null;
    if (!channelId) {
      forgetNoticeChannel(guildId, SETTING_KEY);
      return;
    }

    try {
      const channel = await fetchAnyChannel(channelId);
      await deleteBotMessagesInChannel(channel, {
        botId: botIdValue,
        guildProtected: false,
        minAgeMs: 0,
      });
    } catch {}
    forgetNoticeChannel(guildId, SETTING_KEY);
  }

  function removeConnection(
    guildId,
    { notify = true, reason = "disconnect", cleanupNotice = true, intentional = false } = {},
  ) {
    cancelPendingDisconnect(guildId);
    const existing = connections.get(guildId);
    if (!existing) return;

    if (intentional) intentionalLeaves.add(guildId);
    connections.delete(guildId);
    destroyMedia(existing);
    if (cleanupNotice) void cleanupGuildNotice(guildId, existing);

    persistConnections();
    if (notify) notifyPresenceRemoved(guildId);
    onConnectionsChanged();
    console.log(
      `👋 ${LOG} disconnected from guild ${guildId} (${reason}). Remaining: ${connections.size}`,
    );
  }

  function scheduleVoiceDisconnect(guildId, reason = "voice leave") {
    cancelPendingDisconnect(guildId);
    const timer = setTimeout(() => {
      pendingDisconnects.delete(guildId);
      if (currentVoiceChannelId(guildId)) return;
      removeConnection(guildId, { reason });
    }, VOICE_MOVE_GRACE_MS);
    pendingDisconnects.set(guildId, timer);
  }

  function memberVoiceChannelId(guildId, userId) {
    if (!voiceManager || !guildId || !userId) return null;
    try {
      const direct = voiceManager.getVoiceChannelId?.(String(guildId), String(userId));
      if (direct) return String(direct);
    } catch {}
    try {
      const guildMap = voiceManager.voiceStates?.get?.(String(guildId));
      const channelId = guildMap?.get?.(String(userId));
      return channelId ? String(channelId) : null;
    } catch {
      return null;
    }
  }

  function currentVoiceChannelId(guildId) {
    const id = botId();
    if (!id) return null;
    return memberVoiceChannelId(guildId, id);
  }

  function resolveCachedChannel(channelId) {
    if (!client || !channelId) return null;
    try {
      return client.channels?.get?.(String(channelId)) || null;
    } catch {
      return null;
    }
  }

  async function fetchAnyChannel(channelId) {
    if (!client || !channelId) return null;
    const cached = resolveCachedChannel(channelId);
    if (cached) return cached;
    try {
      return await client.channels.fetch(String(channelId));
    } catch {
      return null;
    }
  }

  async function fetchVoiceChannel(channelId, guildId = null) {
    let channel = resolveCachedChannel(channelId);
    if (!channel && guildId) {
      try {
        channel = client?.guilds?.get?.(String(guildId))?.channels?.get?.(String(channelId)) || null;
      } catch {}
    }
    if (!channel) channel = await fetchAnyChannel(channelId);
    if (!channel) return null;
    const isVoice =
      typeof channel.isVoiceBased === "function" ? channel.isVoiceBased() : !!channel.isVoice;
    return isVoice ? channel : null;
  }

  async function playFluxerRadio(
    voiceChannel,
    { forceMainStation = false, textChannelId = null, newNoticeSession = false } = {},
  ) {
    const channel =
      typeof voiceChannel === "string" ? await fetchVoiceChannel(voiceChannel) : voiceChannel;
    if (!channel) throw new Error("Voice channel not found");
    const guildId = String(channel.guildId || channel.guild?.id || "");
    if (!guildId) throw new Error("Voice channel is missing a guild");
    joining.add(guildId);

    try {
      const existing = connections.get(guildId);
      const preservedStation = forceMainStation
        ? defaultStation()
        : existing
          ? {
              stationMode: existing.stationMode || "main",
              stationRailId: existing.stationRailId || null,
              stationLabel: existing.stationLabel || "Main station",
            }
          : defaultStation();

      const nextNoticeChannelId =
        textChannelId || existing?.noticeTextChannelId || null;
      const keepNotice =
        !newNoticeSession &&
        !!existing &&
        !textChannelId &&
        existing.noticeMessageId &&
        existing.noticeTextChannelId;
      const noticeState = keepNotice
        ? {
            noticeTextChannelId: existing.noticeTextChannelId,
            noticeMessageId: existing.noticeMessageId,
            noticeSessionId: existing.noticeSessionId || randomUUID(),
            lastNoticeSnapshot: existing.lastNoticeSnapshot ?? null,
            heartReactedKey: existing.heartReactedKey ?? null,
          }
        : {
            noticeTextChannelId: nextNoticeChannelId,
            noticeMessageId: null,
            noticeSessionId: randomUUID(),
            lastNoticeSnapshot: null,
            heartReactedKey: null,
          };
      if (noticeState.noticeTextChannelId) {
        rememberNoticeChannel(guildId, noticeState.noticeTextChannelId, SETTING_KEY);
      }

      if (existing) {
        connections.delete(guildId);
        destroyMedia(existing);
      }

      if (!voiceManager) throw new Error("Fluxer voice client is not ready");

      console.log(
        `🔗 ${LOG} joining voice channel ${channel.id} in guild ${guildId} (${guildNameFor(guildId)})`,
      );
      const connection = await voiceManager.join(channel);
      if (shuttingDown) {
        try {
          connection?.destroy?.();
        } catch {}
        return;
      }

      const ffmpeg = spawnPcmToWebmOpus(guildId);
      const entry = {
        platform: "fluxer",
        guildId,
        guildName: guildNameFor(guildId),
        channelId: String(channel.id),
        channelName: channel.name || "Voice channel",
        connection,
        ffmpeg,
        connectedAt: Date.now(),
        stationMode: preservedStation.stationMode,
        stationRailId: preservedStation.stationRailId,
        stationLabel: preservedStation.stationLabel,
        ...noticeState,
        onFrame: (frame) => {
          const stdin = entry.ffmpeg?.stdin;
          if (!stdin || stdin.destroyed || !stdin.writable) return;
          try {
            stdin.write(frame);
          } catch {}
        },
      };

      connections.set(guildId, entry);
      persistConnections();
      notifyPresence(entry);
      onConnectionsChanged();

      connection.on("error", (err) => {
        console.error(`❌ ${LOG} player error (guild ${guildId}):`, err?.message || err);
      });
      connection.on("disconnect", () => {
        handleConnectionDisconnect(guildId, connection);
      });
      connection.on("serverLeave", () => {
        console.log(`🔁 ${LOG} voice server asked us to leave (guild ${guildId}) — rejoining`);
        scheduleRejoin(guildId, "server leave");
      });

      try {
        await connection.play(ffmpeg.stdout);
      } catch (err) {
        console.error(`❌ ${LOG} play failed (guild ${guildId}):`, err?.message || err);
        removeConnection(guildId, { reason: "play failed" });
        return;
      }

      console.log(`🎶 ${LOG} streaming to guild ${guildId} (${entry.guildName})`);
    } catch (err) {
      console.error(`❌ ${LOG} failed to play relay radio (guild ${guildId}):`, err?.message || err);
      throw err;
    } finally {
      joining.delete(guildId);
    }
  }

  function handleConnectionDisconnect(guildId, connection) {
    if (intentionalLeaves.has(guildId)) {
      intentionalLeaves.delete(guildId);
      return;
    }
    const existing = connections.get(guildId);
    if (!existing || existing.connection !== connection) return;

    // Give Fluxer a moment: dragging the bot between channels fires a short disconnect.
    setTimeout(() => {
      const current = connections.get(guildId);
      if (!current || current.connection !== connection) return;
      const channelId = currentVoiceChannelId(guildId);
      if (channelId) {
        scheduleRejoin(guildId, "connection reset");
        return;
      }
      scheduleVoiceDisconnect(guildId, "connection lost");
    }, VOICE_MOVE_GRACE_MS);
  }

  function scheduleRejoin(guildId, reason = "rejoin") {
    if (recoveryInProgress.has(guildId) || joining.has(guildId)) return;
    recoveryInProgress.add(guildId);
    const existing = connections.get(guildId);
    const channelId = currentVoiceChannelId(guildId) || existing?.channelId || null;
    if (!channelId) {
      recoveryInProgress.delete(guildId);
      scheduleVoiceDisconnect(guildId, reason);
      return;
    }
    console.log(`🔁 ${LOG} rebuilding voice stream (guild ${guildId}, ${reason})`);
    void playFluxerRadio(channelId, {
      textChannelId: existing?.noticeTextChannelId || null,
    })
      .catch((err) => {
        console.warn(
          `⚠️ ${LOG} could not rejoin voice (guild ${guildId}):`,
          err?.message || err,
        );
      })
      .finally(() => {
        recoveryInProgress.delete(guildId);
      });
  }

  async function leaveVoiceGuild(guildId) {
    const key = String(guildId);
    if (!connections.has(key)) return false;
    intentionalLeaves.add(key);
    const existing = connections.get(key);
    removeConnection(key, {
      reason: "leave",
      intentional: true,
      cleanupNotice: true,
      notify: true,
    });
    try {
      existing?.connection?.removeAllListeners?.();
      existing?.connection?.disconnect?.();
    } catch {}
    try {
      voiceManager?.leave?.(key);
    } catch {}
    return true;
  }

  function applyGuildStation(guildId, { mode, railId, label }) {
    const entry = connections.get(String(guildId));
    if (!entry) return false;

    entry.stationMode = mode === "dj" ? "dj" : "main";
    entry.stationRailId = entry.stationMode === "dj" ? railId : null;
    entry.stationLabel = label || "Main station";
    entry.lastNoticeSnapshot = null;

    const targetRailId =
      entry.stationMode === "dj" ? entry.stationRailId : getCurrentLiveRailId?.() ?? null;
    if (targetRailId) {
      try {
        resetRailPacing?.(targetRailId);
      } catch {}
    }

    persistConnections();
    notifyPresence(entry);
    onConnectionsChanged();
    return true;
  }

  function reconcile() {
    for (const [guildId, entry] of [...connections.entries()]) {
      if (joining.has(guildId) || recoveryInProgress.has(guildId)) continue;
      if (Date.now() - (entry.connectedAt || 0) < 15000) continue;

      const channelId = currentVoiceChannelId(guildId);
      if (!channelId) {
        removeConnection(guildId, { reason: "reconcile" });
        continue;
      }

      const conn = entry.connection;
      let connected = false;
      try {
        connected =
          typeof conn?.isConnected === "function" ? !!conn.isConnected() : !!conn?.playing;
      } catch {
        connected = false;
      }
      if (connected) continue;
      scheduleRejoin(guildId, "watchdog");
    }
  }

  // -----------------
  // NOW-PLAYING NOTICE
  // -----------------
  async function syncGuildNotice(
    guildId,
    entry,
    mainStatus,
    stationByRail,
    stationsPayload,
    social = null,
  ) {
    const prev = noticeLocks.get(guildId) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => gate);
    noticeLocks.set(guildId, chain);
    try {
      await prev;
      await syncGuildNoticeInner(
        guildId,
        entry,
        mainStatus,
        stationByRail,
        stationsPayload,
        social,
      );
    } finally {
      release();
      if (noticeLocks.get(guildId) === chain) noticeLocks.delete(guildId);
    }
  }

  async function armHeartReaction(entry, message, playback, channel = null) {
    if (!playback?.broadcastActive || !playback?.title) return;
    const key = `${playback.title || ""}\u0000${playback.artist || ""}`;
    if (entry.heartReactedKey === key) return;
    let target = message;
    if (
      typeof target?.react !== "function" &&
      channel?.messages?.fetch &&
      entry.noticeMessageId
    ) {
      target = await channel.messages.fetch(entry.noticeMessageId).catch(() => null);
    }
    if (typeof target?.react !== "function") return;
    try {
      await target.react(HEART_EMOJI);
      entry.heartReactedKey = key;
    } catch {}
  }

  function presignedUploadsEnabled() {
    try {
      const features = client?.instance?.features;
      if (features && typeof features.presigned_attachment_uploads === "boolean") {
        return features.presigned_attachment_uploads;
      }
    } catch {}
    return true;
  }

  function errorStatus(err) {
    return Number(err?.statusCode ?? err?.status ?? err?.httpStatus ?? 0);
  }

  function isMissingMessageError(err) {
    if (errorStatus(err) === 404) return true;
    const text = `${err?.code ?? ""} ${err?.message ?? ""}`;
    return /10008|unknown message|message not found/i.test(text);
  }

  function isPresignedDisabledError(err) {
    if (errorStatus(err) === 403) return true;
    const text = `${err?.code ?? ""} ${err?.message ?? ""}`;
    return /FEATURE_TEMPORARILY_DISABLED|presigned_attachment_uploads|presigned uploads?/i.test(text);
  }

  async function editMessageWithCard(channel, messageId, buffer) {
    const cfg = getConfig();

    // Preferred: pre-upload the PNG, then replace the message's attachment list.
    if (typeof channel?.uploadAttachmentsForSend === "function" && presignedUploadsEnabled()) {
      try {
        const uploaded = await channel.uploadAttachmentsForSend([
          {
            id: 0,
            filename: NOW_PLAYING_CARD_FILENAME,
            data: buffer,
            contentType: "image/png",
          },
        ]);
        const attachments = (Array.isArray(uploaded) ? uploaded : [])
          .map((item, index) => ({
            id: item?.id ?? index,
            filename: item?.filename || NOW_PLAYING_CARD_FILENAME,
            uploadFilename: item?.upload_filename || item?.uploadFilename,
            fileSize: item?.file_size ?? item?.fileSize ?? buffer.length,
            contentType: item?.content_type || item?.contentType || "image/png",
          }))
          .filter((item) => item.uploadFilename);
        if (attachments.length > 0) {
          // Patch directly instead of fetching the message first; the extra GET
          // doubled the request count on every 5s card refresh.
          const wireAttachments = attachments.map((item) => ({
            id: item.id,
            filename: item.filename,
            upload_filename: item.uploadFilename,
            file_size: item.fileSize,
            content_type: item.contentType,
          }));
          const data = await client.rest.patch(Routes.channelMessage(channel.id, messageId), {
            body: { content: "", embeds: [], attachments: wireAttachments },
          });
          return { id: data?.id || messageId };
        }
      } catch (err) {
        if (!isPresignedDisabledError(err)) throw err;
      }
    }

    // Fallback for instances without presigned uploads: multipart PATCH, the same
    // request shape as a file upload on message create.
    const apiBase =
      client?.instance?.endpoints?.api_public ||
      (await resolveFluxerApiBase(cfg.instanceUrl));
    const form = new FormData();
    form.set(
      "payload_json",
      JSON.stringify({
        content: "",
        embeds: [],
        attachments: [{ id: 0, filename: NOW_PLAYING_CARD_FILENAME }],
      }),
    );
    form.append("files[0]", new Blob([buffer], { type: "image/png" }), NOW_PLAYING_CARD_FILENAME);
    const res = await globalThis.fetch(
      `${String(apiBase).replace(/\/+$/, "")}/v1/channels/${channel.id}/messages/${messageId}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bot ${cfg.botToken}`,
          Accept: "application/json",
        },
        body: form,
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const err = new Error(`Fluxer card edit failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
      err.statusCode = res.status;
      throw err;
    }
    return { id: messageId };
  }

  function buildFallbackEmbedPayload(playback, branding, footerText) {
    const embedData = buildVoiceNowPlayingEmbedData(
      {
        stationLabel: playback.stationLabel,
        djName: playback.djName,
        title: playback.title,
        artist: playback.artist,
        broadcastActive: playback.broadcastActive,
        isLive: playback.isLive,
        radioDisplayName: branding.radioDisplayName,
        albumArtUrl: playback.albumArtUrl,
        url: playback.url,
        licenseUrl: playback.licenseUrl,
        licenseType: playback.licenseType,
        sourceLabel: playback.sourceLabel,
        sourceSite: playback.sourceSite,
      },
      { footerText },
    );
    return { content: "", embeds: [embedData] };
  }

  async function editNoticeMessage(channel, messageId, cardBuffer, fallbackPayload) {
    if (cardBuffer) {
      return editMessageWithCard(channel, messageId, cardBuffer);
    }
    const message = await channel.messages.fetch(messageId);
    await message.edit({ ...fallbackPayload, attachments: [] });
    return message;
  }

  async function sendNoticeMessage(channel, cardBuffer, fallbackPayload) {
    if (cardBuffer) {
      const file = new AttachmentBuilder(cardBuffer, {
        name: NOW_PLAYING_CARD_FILENAME,
        description: "CollabFM Radio now playing",
      });
      return channel.send({ files: [file] });
    }
    return channel.send(fallbackPayload);
  }

  async function syncGuildNoticeInner(
    guildId,
    entry,
    mainStatus,
    stationByRail,
    stationsPayload,
    social = null,
  ) {
    if (!entry?.noticeTextChannelId) return;

    const liveRailId = stationsPayload?.liveRailId ?? null;
    const playback = buildPlaybackInfo(
      entry,
      mainStatus,
      stationByRail,
      stationByLabelMap(stationsPayload),
      liveRailId,
    );
    const stationKey = `${entry.stationMode || "main"}:${entry.stationRailId || "main"}`;
    const branding = getBrandingSettings();
    const prefix = normalizeFluxerPrefix(getConfig().prefix);
    const footerText = `${FLUXER_NOTICE_FOOTER_PREFIX}${prefix}join · ${prefix}station <name> · ${prefix}leave · react to heart`;
    const now = Date.now();
    const heartCount =
      playback.broadcastActive && playback.title && social && Number.isFinite(Number(social.heartCount))
        ? Math.max(0, Math.round(Number(social.heartCount)))
        : null;
    // Fluxer's client flickers when a card image is replaced, so only edit the
    // message when the track/station or heart count changes. No progress/time updates.
    const snapshot = [
      voiceNoticeSnapshot(playback, "", stationKey, branding.radioDisplayName),
      heartCount == null ? "no-hearts" : `hearts:${heartCount}`,
      footerText,
    ].join("\u0000");
    if (snapshot === entry.lastNoticeSnapshot && entry.noticeMessageId) {
      // Verify occasionally that the card still exists (cleanup or a moderator may delete it).
      if (now - Number(entry.lastNoticeVerifiedAt || 0) < NOTICE_VERIFY_MS) return;
      entry.lastNoticeVerifiedAt = now;
      let stillExists = true;
      try {
        const existingChannel = await fetchAnyChannel(entry.noticeTextChannelId);
        if (!existingChannel) return;
        await existingChannel.messages.fetch(entry.noticeMessageId);
      } catch (err) {
        if (isMissingMessageError(err)) {
          stillExists = false;
        } else {
          return;
        }
      }
      if (stillExists) return;
      entry.noticeMessageId = null;
      entry.lastNoticeSnapshot = null;
      entry.heartReactedKey = null;
    }

    let cardBuffer = null;
    try {
      cardBuffer = await renderNowPlayingCard(
        {
          ...playback,
          timeInfo: null,
          radioDisplayName: branding.radioDisplayName,
          heartCount,
          footerText,
        },
        { now, localOrigin },
      );
    } catch (err) {
      console.warn(`⚠️ ${LOG}: card render failed (guild ${guildId}):`, err?.message || err);
    }
    const fallbackPayload = buildFallbackEmbedPayload(playback, branding, footerText);

    const channel = await fetchAnyChannel(entry.noticeTextChannelId);
    if (!channel) return;
    if (typeof channel.isTextBased === "function" && !channel.isTextBased()) return;

    rememberNoticeChannel(guildId, entry.noticeTextChannelId, SETTING_KEY);

    const botIdValue = botId();
    if (entry.noticeMessageId) {
      try {
        const message = await editNoticeMessage(
          channel,
          entry.noticeMessageId,
          cardBuffer,
          fallbackPayload,
        );
        entry.lastNoticeSnapshot = snapshot;
        entry.lastNoticeVerifiedAt = now;
        await armHeartReaction(entry, message, playback, channel);
        return;
      } catch (err) {
        if (!isMissingMessageError(err)) throw err;
        entry.noticeMessageId = null;
        entry.heartReactedKey = null;
      }
    }

    if (botIdValue) {
      const existingNotice = await findCollabFmVoiceNoticeMessage(channel, botIdValue);
      if (existingNotice) {
        try {
          const message = await editNoticeMessage(
            channel,
            existingNotice.id,
            cardBuffer,
            fallbackPayload,
          );
          entry.noticeMessageId = message.id || existingNotice.id;
          entry.lastNoticeSnapshot = snapshot;
          entry.lastNoticeVerifiedAt = now;
          await armHeartReaction(entry, message, playback, channel);
          return;
        } catch (err) {
          if (!isMissingMessageError(err)) throw err;
          entry.noticeMessageId = null;
        }
      }
    }

    const message = await sendNoticeMessage(channel, cardBuffer, fallbackPayload);
    entry.noticeMessageId = message.id;
    entry.lastNoticeSnapshot = snapshot;
    entry.lastNoticeVerifiedAt = now;
    await armHeartReaction(entry, message, playback, channel);
  }

  async function refreshNotices(mainStatus, stationByRail, stationsPayload, sharedSocial = undefined) {
    if (!client || connections.size === 0) return;
    let social = sharedSocial;
    if (social === undefined) {
      social = null;
      try {
        social = await voiceApi.fetchNowPlayingSocial?.();
      } catch {}
    }
    const tasks = [...connections.entries()].map(async ([guildId, entry]) => {
      try {
        await syncGuildNotice(
          guildId,
          entry,
          mainStatus,
          stationByRail,
          stationsPayload,
          social,
        );
      } catch (err) {
        console.warn(
          `⚠️ ${LOG}: failed to sync now-playing card (guild ${guildId}):`,
          err?.message || err,
        );
      }
    });
    await Promise.allSettled(tasks);
  }

  async function pruneStaleNotices(isGuildProtected) {
    if (!client?.user?.id) return;
    await pruneAllStaleVoiceNotices(client, {
      // Fluxer active sessions must be protected here; the Discord callback only
      // knows about Discord connections.
      isGuildProtected: (guildId) =>
        connections.has(String(guildId)) ||
        (typeof isGuildProtected === "function" ? isGuildProtected(guildId) : false),
      settingKey: SETTING_KEY,
      listGuildIds: () => {
        try {
          return [...client.guilds.keys()].map(String);
        } catch {
          return [];
        }
      },
      activeNoticeMessageId: (guildId) =>
        connections.get(String(guildId))?.noticeMessageId || null,
    });
  }

  // -----------------
  // COMMANDS
  // -----------------
  async function replyTo(message, content) {
    try {
      await message.reply(content, { ping: false });
    } catch {
      try {
        const channel = await message.resolveChannel?.();
        await channel?.send?.(content);
      } catch {}
    }
  }

  async function isGuildAllowed(guildId) {
    try {
      return isFluxerGuildWhitelisted(guildId);
    } catch (err) {
      console.error(`⚠️ ${LOG}: whitelist check failed:`, err?.message || err);
      return false;
    }
  }

  async function handleJoinCommand(message, prefix) {
    const guildId = String(message.guildId);
    if (!(await isGuildAllowed(guildId))) {
      await replyTo(
        message,
        "❌ This server is not authorized for the radio voice bot. Ask the radio admin to whitelist this server.",
      );
      return;
    }

    const myChannelId = memberVoiceChannelId(guildId, message.author?.id);
    if (!myChannelId) {
      await replyTo(message, "❌ You must be in a voice channel!");
      return;
    }

    let broadcastActive = false;
    try {
      const songStatus = await voiceApi.fetchInternalSongInfo();
      if (songStatus) broadcastActive = !!songStatus.active;
    } catch (err) {
      voiceApi.logSongInfoFetchError?.(err);
      if (String(err?.message).includes("ECONNREFUSED") || err?.name === "AbortError") {
        await replyTo(
          message,
          "⚠️ Radio server is still starting up, please try again in a few seconds.",
        );
        return;
      }
    }

    try {
      await playFluxerRadio(myChannelId, {
        forceMainStation: true,
        textChannelId: message.channelId,
        newNoticeSession: true,
      });
      await replyTo(
        message,
        broadcastActive
          ? `📻 Joined on **Main station** (live DJ). Use \`${prefix}station <name>\` to listen to a specific DJ instead.`
          : `📻 Joined on **Main station**. I'll play when someone goes live. Use \`${prefix}station\` afterward to pick a DJ feed.`,
      );
    } catch (err) {
      await replyTo(message, `❌ Failed to join voice channel: ${err?.message || err}`);
    }
  }

  async function handleLeaveCommand(message) {
    const guildId = String(message.guildId);
    if (connections.has(guildId)) {
      await leaveVoiceGuild(guildId);
      await replyTo(message, "👋 Left the voice channel.");
    } else {
      await replyTo(message, "❌ I'm not in a voice channel in this server!");
    }
  }

  async function handleStationCommand(message, prefix, argText) {
    const guildId = String(message.guildId);
    if (!connections.has(guildId)) {
      await replyTo(
        message,
        `❌ I'm not in a voice channel here yet. Use \`${prefix}join\` first — you'll start on **Main station**, then use \`${prefix}station\` to switch.`,
      );
      return;
    }

    let payload;
    try {
      payload = await voiceApi.fetchVoiceStations();
    } catch (err) {
      voiceApi.logSongInfoFetchError?.(err);
      await replyTo(message, "⚠️ Could not reach the radio server. Try again in a few seconds.");
      return;
    }

    const entry = connections.get(guildId);
    if (!argText) {
      const choices = buildStationChoices(payload);
      const lines = choices.slice(0, 20).map((choice, index) => {
        const value = choice.value === MAIN_STATION_ID ? "main" : choice.name;
        const current =
          choice.value === MAIN_STATION_ID
            ? entry?.stationMode !== "dj"
            : entry?.stationMode === "dj" && entry?.stationRailId === choice.value;
        return `${current ? "▶️" : "•"} ${choice.name} — \`${prefix}station ${value.replace(/ \(live now\)$/i, "")}\``;
      });
      await replyTo(
        message,
        `📻 Current station: **${stationLabelForEntry(entry)}**\n${lines.join("\n")}`,
      );
      return;
    }

    const resolved = resolveStationQuery(argText, payload);
    if (!resolved.ok) {
      await replyTo(
        message,
        `❌ ${resolved.error} Use \`${prefix}station\` to see the stations on stage.`,
      );
      return;
    }

    applyGuildStation(guildId, resolved);
    await replyTo(
      message,
      resolved.mode === "main"
        ? "📻 Switched to **Main station** — following the live DJ."
        : `📻 Switched to **${resolved.label}**'s station.`,
    );
  }

  async function handleHeartCommand(message) {
    const result = await voiceApi.postTrackHeart({
      platform: "fluxer",
      userId: message.author?.id,
    });
    if (!result?.ok) {
      await replyTo(message, `❌ ${result?.error || "Could not heart this track."}`);
      return;
    }
    onHeartChanged();
    const label =
      result.title && result.artist
        ? `**${result.title}** by ${result.artist}`
        : result.title
          ? `**${result.title}**`
          : "this track";
    await replyTo(
      message,
      result.duplicate ? `You've already hearted ${label}.` : `❤️ Hearted ${label}!`,
    );
  }

  function helpText(prefix) {
    return [
      "🎵 **CollabFM Radio**",
      `\`${prefix}join\` — join your voice channel (Main station)`,
      `\`${prefix}station <name>\` — switch station (no name lists stations)`,
      `\`${prefix}heart\` — heart the current track`,
      `\`${prefix}leave\` — leave the voice channel`,
    ].join("\n");
  }

  async function handleMessageCreate(c, message) {
    try {
      if (!message || message.author?.bot) return;
      if (!message.guildId) return;
      const selfId = c.user?.id ? String(c.user.id) : null;
      if (selfId && String(message.author?.id) === selfId) return;

      const cfg = getConfig();
      const prefix = normalizeFluxerPrefix(cfg.prefix);
      const content = String(message.content || "").trim();
      if (!prefix || !content.toLowerCase().startsWith(prefix.toLowerCase())) return;
      const rest = content.slice(prefix.length).trim();
      if (!rest) return;

      const [cmdRaw, ...argsParts] = rest.split(/\s+/);
      const cmd = cmdRaw.toLowerCase();
      const argText = argsParts.join(" ").trim();

      if (cmd === "join") {
        await handleJoinCommand(message, prefix);
      } else if (cmd === "leave") {
        await handleLeaveCommand(message);
      } else if (cmd === "station" || cmd === "stations") {
        await handleStationCommand(message, prefix, argText);
      } else if (cmd === "heart") {
        await handleHeartCommand(message);
      } else if (cmd === "help") {
        await replyTo(message, helpText(prefix));
      }
    } catch (err) {
      console.error(`❌ ${LOG} command handler error:`, err?.message || err);
    }
  }

  async function handleReactionAdd(c, payload) {
    try {
      if (!payload) return;
      const selfId = c.user?.id ? String(c.user.id) : null;
      if (selfId && String(payload.userId) === selfId) return;
      const emojiName = payload.emoji?.name || payload.reaction?.emoji?.name || "";
      if (!isHeartEmojiName(emojiName)) return;
      const messageId = String(payload.messageId || "");
      if (!messageId) return;

      let matched = null;
      for (const entry of connections.values()) {
        if (entry.noticeMessageId && String(entry.noticeMessageId) === messageId) {
          matched = entry;
          break;
        }
      }
      if (!matched) return;
      if (!(await isGuildAllowed(matched.guildId))) return;

      const result = await voiceApi.postTrackHeart({
        platform: "fluxer",
        userId: payload.userId,
      });
      if (!result?.ok) {
        console.warn(
          `⚠️ ${LOG}: heart reaction failed (guild ${matched.guildId}):`,
          result?.error || "unknown error",
        );
      } else {
        onHeartChanged();
      }
    } catch (err) {
      console.warn(`⚠️ ${LOG}: heart reaction handler error:`, err?.message || err);
    }
  }

  function handleVoiceStateUpdate(c, data) {
    try {
      if (!data) return;
      const selfId = c.user?.id ? String(c.user.id) : null;
      if (!selfId || String(data.user_id) !== selfId) return;
      const guildId = data.guild_id ? String(data.guild_id) : "";
      if (!guildId) return;

      const entry = connections.get(guildId);
      const channelId = data.channel_id ? String(data.channel_id) : null;

      if (channelId) {
        cancelPendingDisconnect(guildId);
        if (entry && String(entry.channelId) !== channelId && !joining.has(guildId)) {
          const channel = resolveCachedChannel(channelId);
          console.log(
            `🔀 ${LOG} moved to voice channel ${channelId} in guild ${guildId} — rejoining`,
          );
          if (channel) entry.channelName = channel.name || entry.channelName;
          scheduleRejoin(guildId, "moved to another channel");
          return;
        }
        if (entry && String(entry.channelId) !== channelId) {
          entry.channelId = channelId;
          const channel = resolveCachedChannel(channelId);
          if (channel?.name) entry.channelName = channel.name;
          persistConnections();
          notifyPresence(entry);
        }
        return;
      }

      if (entry) {
        scheduleVoiceDisconnect(guildId, "voice state left");
      }
    } catch {}
  }

  // -----------------
  // PRESENCE
  // -----------------
  function applyPresence(activity) {
    if (!client?.user?.setPresence) return;
    try {
      const parts = [activity?.name, activity?.state].filter(Boolean);
      const name = parts.join(" — ").slice(0, 128);
      const type = Number.isFinite(activity?.type) ? Number(activity.type) : 2;
      client.user.setPresence({
        status: "online",
        activities: name ? [{ name, type }] : [],
      });
    } catch (err) {
      console.warn(`⚠️ ${LOG}: failed to set presence:`, err?.message || err);
    }
  }

  // -----------------
  // LOGIN / RESTORE
  // -----------------
  async function logout() {
    const oldClient = client;
    const oldVoiceManager = voiceManager;
    client = null;
    voiceManager = null;
    loggedInToken = "";
    restoreDone = false;

    for (const guildId of [...connections.keys()]) {
      const entry = connections.get(guildId);
      connections.delete(guildId);
      cancelPendingDisconnect(guildId);
      destroyMedia(entry);
    }
    for (const guildId of [...pendingDisconnects.keys()]) cancelPendingDisconnect(guildId);
    try {
      await oldClient?.destroy?.();
    } catch {}
    try {
      const current = getSetting(SETTING_KEY, {});
      setSetting(SETTING_KEY, {
        ...current,
        loggedIn: false,
        activeConnections: [],
      });
    } catch {}
    try {
      oldVoiceManager?.removeAllListeners?.();
    } catch {}
  }

  function onClientReady(c) {
    if (client !== c) return;
    const user = c.user;
    console.log(
      `🔗 ${LOG} logged in as @${user?.username || "bot"} (ID: ${user?.id || "?"})`,
    );
    persistConnections();
    restoreDone = false;
    setTimeout(() => {
      void restoreSavedConnections(c);
    }, RESTORE_DELAY_MS);
  }

  async function restoreSavedConnections(c) {
    if (restoreDone || client !== c || shuttingDown) return;
    restoreDone = true;

    const stored = getSetting(SETTING_KEY, {});
    const saved = Array.isArray(stored.activeConnections) ? stored.activeConnections : [];
    const savedByGuild = new Map(saved.map((conn) => [String(conn.guildId), conn]));
    let guildIds = [];
    try {
      guildIds = [...c.guilds.keys()].map(String);
    } catch {}
    const allGuildIds = new Set([...savedByGuild.keys(), ...guildIds]);
    let stations = null;

    for (const guildId of allGuildIds) {
      if (connections.has(guildId) || joining.has(guildId)) continue;
      try {
        if (!(await isGuildAllowed(guildId))) continue;
      } catch {
        continue;
      }

      const savedEntry = savedByGuild.get(guildId) || null;
      const ghostChannelId = currentVoiceChannelId(guildId);
      const channelId = ghostChannelId || savedEntry?.channelId || null;
      if (!channelId) continue;

      const channel = await fetchVoiceChannel(channelId, guildId);
      if (!channel) continue;

      const noticeChannelId =
        savedEntry?.noticeTextChannelId || stored.noticeChannels?.[guildId] || null;

      try {
        console.log(
          ghostChannelId
            ? `🔁 ${LOG} still shows in voice after restart (guild ${guildId}) — rejoining ${channel.name || channel.id}`
            : `🔁 ${LOG} rejoining its voice channel after restart (guild ${guildId}) — ${channel.name || channel.id}`,
        );
        await playFluxerRadio(channel, { textChannelId: noticeChannelId });
        if (!connections.has(guildId)) continue;

        const savedRailId =
          savedEntry?.stationMode === "dj" ? String(savedEntry.stationRailId || "") : "";
        if (!savedRailId) continue;
        if (!stations) stations = await voiceApi.fetchVoiceStations().catch(() => null);
        const stillLive = (stations?.stations || []).some((s) => s.wsId === savedRailId);
        if (stillLive) {
          applyGuildStation(guildId, {
            mode: "dj",
            railId: savedRailId,
            label: savedEntry.stationLabel || "DJ station",
          });
        } else {
          console.log(
            `🔁 ${LOG} saved DJ station ${savedRailId} is not on stage now (guild ${guildId}) — staying on Main station`,
          );
        }
      } catch (err) {
        console.warn(
          `⚠️ ${LOG} could not rejoin voice after restart (guild ${guildId}):`,
          err?.message || err,
        );
      }
    }
  }

  function attachClientHandlers(c) {
    c.on(Events.Error, (err) => {
      console.error("Fluxer client error:", err?.message || err);
    });
    c.on(Events.Ready, () => onClientReady(c));
    c.on(Events.MessageCreate, (message) => {
      void handleMessageCreate(c, message);
    });
    c.on(Events.MessageReactionAdd, (payload) => {
      void handleReactionAdd(c, payload);
    });
    c.on(Events.VoiceStateUpdate, (data) => {
      handleVoiceStateUpdate(c, data);
    });
  }

  async function tryLogin() {
    if (shuttingDown || loginInFlight) return;
    const cfg = getConfig();

    if (client) {
      const tokenChanged = cfg.botToken !== loggedInToken;
      if (!cfg.enabled || tokenChanged) {
        console.log(
          tokenChanged
            ? `🔁 ${LOG}: token changed — logging in again`
            : `⏸️ ${LOG} is disabled in Admin settings.`,
        );
        await logout();
      }
      return;
    }

    if (!cfg.enabled || !cfg.botToken || !cfg.verified?.at) return;
    const fp = credentialsFingerprint("fluxer", cfg.botToken);
    if (cfg.verified.fingerprint && cfg.verified.fingerprint !== fp) return;

    loginInFlight = true;
    let next = null;
    try {
      if (!getVoiceManagerFn) {
        const voicePkg = await import("@fluxerjs/voice");
        getVoiceManagerFn = voicePkg.getVoiceManager;
      }
      next =
        cfg.instanceUrl
          ? await Client.fromDiscovery(cfg.instanceUrl, { gatewayDebug: false })
          : new Client({ gatewayDebug: false });
      client = next;
      voiceManager = getVoiceManagerFn(next);
      attachClientHandlers(next);
      await next.login(cfg.botToken);
      loggedInToken = cfg.botToken;
    } catch (err) {
      console.error(`❌ ${LOG} failed to login:`, err?.message || err);
      if (client === next) {
        client = null;
        voiceManager = null;
      }
      try {
        await next?.destroy?.();
      } catch {}
    } finally {
      loginInFlight = false;
    }
  }

  function start() {
    if (loginTimer) return;
    try {
      const current = getSetting(SETTING_KEY, {});
      setSetting(SETTING_KEY, { ...current, loggedIn: false, processRunning: true });
    } catch {}
    console.log(`🤖 ${LOG}: starting (prefix commands, Fluxer voice)`);
    void tryLogin();
    loginTimer = setInterval(() => {
      void tryLogin();
    }, LOGIN_RETRY_MS);
  }

  function shutdown() {
    shuttingDown = true;
    if (loginTimer) {
      clearInterval(loginTimer);
      loginTimer = null;
    }
    for (const guildId of [...connections.keys()]) {
      const entry = connections.get(guildId);
      connections.delete(guildId);
      destroyMedia(entry);
      try {
        entry?.connection?.disconnect?.();
      } catch {}
    }
    for (const guildId of [...pendingDisconnects.keys()]) cancelPendingDisconnect(guildId);
    try {
      const current = getSetting(SETTING_KEY, {});
      setSetting(SETTING_KEY, {
        ...current,
        processRunning: false,
        loggedIn: false,
      });
    } catch {}
    try {
      client?.destroy?.();
    } catch {}
  }

  return {
    start,
    shutdown,
    tryLogin,
    touchHeartbeat,
    persistConnections,
    applyPresence,
    applyGuildStation,
    leaveVoiceGuild,
    refreshNotices,
    pruneStaleNotices,
    reconcile,
    entries: () => connections,
    hasGuild: (guildId) => connections.has(String(guildId)),
    botVoiceChannelId: (guildId) => currentVoiceChannelId(String(guildId)),
    getClient: () => client,
    getVoiceManager: () => voiceManager,
    _test: {
      handleMessageCreate,
      handleReactionAdd,
      handleVoiceStateUpdate,
      syncGuildNoticeInner,
      isHeartEmojiName,
      defaultStation,
    },
  };
}
