// relay-bot.js — Discord voice bot (Admin → Discord voice bot credentials)
// /join, /leave, /station; per-channel now-playing embeds + simple global presence.

import { AttachmentBuilder, Client, GatewayIntentBits, SlashCommandBuilder, Partials, ActivityType } from "discord.js";
import { GatewayOpcodes } from "discord-api-types/v10";
import { randomUUID } from "node:crypto";
import {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  StreamType,
  VoiceConnectionStatus,
  entersState,
} from "@discordjs/voice";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import fetch from "node-fetch";
import { initDatabase, getSetting, setSetting, isGuildWhitelisted } from "./src/db/index.js";
import { registerVoiceBotCommands } from "./src/discord/registerVoiceCommands.js";
import { ensureDefaultSettings, getVoiceBotConfig } from "./src/settings/runtime.js";
import { ensureOperationalSettings, getAudioSettings } from "./src/settings/operational.js";
import { createFluxerVoiceBot } from "./src/fluxer/voiceBot.js";
import { createVoiceApiClient } from "./src/voice/voiceApiClient.js";
import { buildStationChoices, resolveStationSelection } from "./src/voice/voiceStations.js";
import { getBrandingSettings } from "./src/http/branding.js";
import {
  NOW_PLAYING_CARD_FILENAME,
  buildVoiceNowPlayingEmbed,
  voiceNoticeSnapshot,
} from "./src/discord/voiceNowPlayingEmbed.js";
import {
  renderNowPlayingCard,
  resolveCardProgress,
} from "./src/voice/nowPlayingCard.js";
import {
  buildVoiceHeartButtonRow,
  parseVoiceHeartCustomId,
} from "./src/discord/voiceHeartButton.js";
import {
  buildVoiceStationSelectRow,
  parseVoiceStationSelectCustomId,
  voiceStationMenuKey,
} from "./src/discord/voiceStationSelect.js";
import {
  deleteCollabFmVoiceNoticesInChannel,
  findCollabFmVoiceNoticeMessage,
  forgetNoticeChannel,
  pruneAllStaleVoiceNotices,
  rememberNoticeChannel,
} from "./src/discord/voiceNoticeCleanup.js";
import { isVoiceMessageCleanupEnabled } from "./src/voice/voiceMessageCleanupSettings.js";
import {
  PcmRelayDecoder,
  MAIN_STATION_ID,
  PCM_FRAME_BYTES,
} from "./src/radio/pcmRelayProtocol.js";
import { loadAppConfig } from "./src/config/loadConfig.js";

// -----------------
// CONFIG
// -----------------
const BACKEND_ROOT = path.dirname(new URL(import.meta.url).pathname);
const CONFIG_PATH = path.join(BACKEND_ROOT, "config.json");
let config;
try {
  config = loadAppConfig(CONFIG_PATH, BACKEND_ROOT);
  console.log(`✅ Voice bot configuration loaded from ${CONFIG_PATH}`);
} catch (err) {
  console.error(`❌ Voice bot failed to load config from ${CONFIG_PATH}:`, err.message);
  process.exit(1);
}

const STORAGE_DIR = config.server?.storageDir || path.join(BACKEND_ROOT, "local/storage");
initDatabase(STORAGE_DIR);
ensureDefaultSettings(config);
ensureOperationalSettings(config);

function touchVoiceBotHeartbeat() {
  try {
    const current = getSetting("voiceBot", {});
    setSetting("voiceBot", {
      ...current,
      lastHeartbeat: Date.now(),
      processRunning: true,
    });
  } catch {}
}

function voiceConnectionPayload(guildId, info) {
  const stationMode = info?.stationMode === "dj" ? "dj" : "main";
  return {
    id: `voice:${guildId}`,
    platform: "discord",
    guildId: String(guildId),
    guildName: info.guildName || "Discord server",
    channelId: String(info.channelId || ""),
    channelName: info.channelName || "Voice channel",
    botName: client.user?.username || "Discord bot",
    connectedAt: info.connectedAt ?? Date.now(),
    lastSeen: Date.now(),
    stationMode,
    stationRailId: stationMode === "dj" ? String(info?.stationRailId || "") || null : null,
    stationLabel: info ? stationLabelForEntry(info) : "Main station",
    noticeTextChannelId: info?.noticeTextChannelId ? String(info.noticeTextChannelId) : null,
  };
}

function persistVoiceBotConnections() {
  try {
    const current = getSetting("voiceBot", {});
    const activeConnections = [...relayConnections.entries()].map(([guildId, info]) =>
      voiceConnectionPayload(guildId, info),
    );
    setSetting("voiceBot", {
      ...current,
      activeConnections,
      lastHeartbeat: Date.now(),
      processRunning: true,
    });
  } catch {}
}

async function notifyMainServerVoicePresence(guildId, info, { removed = false } = {}) {
  if (!WEB_PORT) return;

  const payload = removed
    ? { removed: true, connectionId: `voice:${guildId}` }
    : voiceConnectionPayload(guildId, info);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    await fetch(`http://${BROADCAST_API_HOST}:${WEB_PORT}/internal/voice-presence`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (err) {
    if (!MANAGED_VOICE_BOT) {
      console.warn(`⚠️ Relay bot: failed to notify voice presence (${guildId}):`, err.message);
    }
  } finally {
    clearTimeout(timeout);
  }
}

function clearVoiceBotHeartbeat() {
  try {
    const current = getSetting("voiceBot", {});
    setSetting("voiceBot", {
      ...current,
      processRunning: false,
      activeConnections: [],
    });
  } catch {}
}

function shutdownVoiceBots() {
  try {
    fluxerVoiceBot.shutdown();
  } catch {}
  clearVoiceBotHeartbeat();
  process.exit(0);
}

process.on("SIGTERM", shutdownVoiceBots);
process.on("SIGINT", shutdownVoiceBots);

function loadVoiceCredentials() {
  const voice = getVoiceBotConfig(config);
  return { botToken: voice.botToken, clientId: voice.clientId, enabled: voice.enabled !== false };
}

let RELAY_TOKEN = "";
let RELAY_CLIENT_ID = "";
const PCM_RELAY_PORT = config.server?.pcmRelayPort || 4100;
const MANAGED_VOICE_BOT = process.env.VOICE_BOT_MANAGED === "1";
const PCM_RELAY_HOST =
  process.env.PCM_RELAY_HOST || (MANAGED_VOICE_BOT ? "127.0.0.1" : "collabfm");
const BROADCAST_API_HOST =
  process.env.BROADCAST_API_HOST || (MANAGED_VOICE_BOT ? "127.0.0.1" : "collabfm");
const WEB_PORT = config.server?.webPort;
const LOCAL_API_ORIGIN = WEB_PORT ? `http://${BROADCAST_API_HOST}:${WEB_PORT}` : "";

// Shared main-server API client (song info, stations, station metadata, hearts, presence).
const voiceApi = createVoiceApiClient({
  webPort: WEB_PORT,
  host: BROADCAST_API_HOST,
  managed: MANAGED_VOICE_BOT,
  logPrefix: "Relay bot",
});
const { fetchVoiceStations, fetchInternalSongInfo, fetchStationMetadata } = voiceApi;

// Audio format must match main server PCM bus (see pcmRelayProtocol.js)
const PCM_FRAME_BYTES_LOCAL = PCM_FRAME_BYTES;

/**
 * Discord voice bitrate limits depend on server boosts. The channel's own bitrate is the
 * effective cap for this connection, so aim the Opus encoder at it.
 */
const VOICE_ENCODER_MIN_BPS = 64_000;
const VOICE_ENCODER_MAX_BPS = 384_000;
const OPUS_SET_BITRATE_CTL = 4002;
// Opus may code a frame as mono when the stereo image looks narrow. Force two
// channels so music keeps its stereo image on Discord.
const OPUS_SET_FORCE_CHANNELS_CTL = 4022;

function resolveVoiceEncoderBitrateBps(voiceChannel) {
  const raw = Number(voiceChannel?.bitrate);
  const requested = Number.isFinite(raw) && raw > 0 ? raw : 96_000;
  return Math.min(VOICE_ENCODER_MAX_BPS, Math.max(VOICE_ENCODER_MIN_BPS, Math.round(requested)));
}

/**
 * Highest bitrate this server allows: set by its boost tier (0/96, 1/128, 2/256, 3/384 kbps).
 * The goal is a ceiling, not the channel's own setting — the channel can be lower.
 */
function resolveServerMaxBitrateBps(voiceChannel) {
  const direct = Number(voiceChannel?.guild?.maximumBitrate);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const tier = Number(voiceChannel?.guild?.premiumTier);
  const byTier = { 0: 96_000, 1: 128_000, 2: 256_000, 3: 384_000 };
  return byTier[Number.isFinite(tier) ? tier : 0] || 96_000;
}

/**
 * Set the Opus encoder bitrate on the resource's encoder.
 * prism-media's setBitrate stops at 128 kbps, so call the Opus library directly to reach
 * boosted-server rates (128/256/384 kbps).
 */
function applyVoiceEncoderBitrate(resource, targetBps, guildId, voiceChannel) {
  const prismEncoder = resource?.encoder || null;
  if (!prismEncoder) {
    console.warn(`⚠️ Relay bot has no Opus encoder (guild ${guildId}) — bitrate stays at library default`);
    return null;
  }

  const lib = prismEncoder.encoder || null;
  let applied = false;
  try {
    if (lib && typeof lib.setBitrate === "function") {
      lib.setBitrate(targetBps);
      applied = true;
    } else if (lib && typeof lib.applyEncoderCTL === "function") {
      lib.applyEncoderCTL(OPUS_SET_BITRATE_CTL, targetBps);
      applied = true;
    } else if (lib && typeof lib.encoderCTL === "function") {
      lib.encoderCTL(OPUS_SET_BITRATE_CTL, targetBps);
      applied = true;
    }
  } catch (error) {
    console.warn(`⚠️ Relay bot could not set Opus bitrate (guild ${guildId}): ${error?.message || error}`);
  }

  // Fallback path: prism's own setter (capped at 128 kbps by the library).
  if (!applied && typeof prismEncoder.setBitrate === "function") {
    try {
      prismEncoder.setBitrate(targetBps);
      applied = true;
    } catch {}
  }

  const channels = Number(prismEncoder._options?.channels) || 0;
  let stereoForced = false;
  if (channels === 2 && lib && typeof lib.applyEncoderCTL === "function") {
    try {
      lib.applyEncoderCTL(OPUS_SET_FORCE_CHANNELS_CTL, 2);
      stereoForced = true;
    } catch {}
  }

  const libName = prismEncoder.constructor?.type || "unknown";
  const channelBps = Number(voiceChannel?.bitrate);
  const serverMaxBps = resolveServerMaxBitrateBps(voiceChannel);
  const channelLabel = Number.isFinite(channelBps) && channelBps > 0
    ? ` (channel ${Math.round(channelBps / 1000)} kbps, server max ${Math.round(serverMaxBps / 1000)} kbps)`
    : ` (channel cap unknown, server max ${Math.round(serverMaxBps / 1000)} kbps)`;
  console.log(`🎚️ Relay encoder bitrate (guild ${guildId}): ${Math.round(targetBps / 1000)} kbps${channelLabel} via ${libName}${stereoForced ? ", stereo forced" : ""}`);
  if (Number.isFinite(channelBps) && channelBps > 0 && channelBps < serverMaxBps) {
    console.warn(`⚠️ Relay bot is capped by the voice channel setting (${Math.round(channelBps / 1000)} kbps), not by the server limit (${Math.round(serverMaxBps / 1000)} kbps). Raise it in Channel settings → Overview → Bitrate.`);
  }
  if (!applied) {
    console.warn(`⚠️ Relay bot failed to set Opus bitrate (guild ${guildId}) — encoder keeps its default`);
  }
  if (libName === "opusscript") {
    console.warn("⚠️ Relay bot is using opusscript (pure JS Opus). Native @discordjs/opus gives better quality and lower CPU.");
  }
  return targetBps;
}

function discordRelayJoinBufferFrames() {
  const audio = getAudioSettings();
  const bufferMs = Number(audio.discordRelayBufferMs);
  if (Number.isFinite(bufferMs) && bufferMs > 0) {
    return Math.min(20, Math.max(8, Math.floor(bufferMs / 20)));
  }
  return Math.min(20, Math.max(8, Math.floor(Number(audio.discordBufferFrames) || 40)));
}

function defaultGuildStation() {
  return {
    stationMode: "main",
    stationRailId: null,
    stationLabel: "Main station",
  };
}

function stationLabelForEntry(entry) {
  return entry?.stationLabel || (entry?.stationMode === "main" ? "Main station" : "DJ station");
}

// -----------------
// DISCORD CLIENT
// -----------------
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
  ],
  partials: [Partials.Channel],
  // The Fluxer SDK loads its own undici, which takes over the shared dispatcher
  // that discord.js's bundled undici uses. On Node 22 that makes Discord reject
  // the built-in FormData on file uploads. Global fetch keeps uploads working.
  rest: {
    makeRequest: (url, init) => globalThis.fetch(url, init),
  },
});

// Track per-guild connections
const relayConnections = new Map(); // guildId -> { connection, player, buffered, onData }

// Fluxer voice bot runs in this process too, sharing the PCM relay feed and station logic.
const fluxerVoiceBot = createFluxerVoiceBot({
  config,
  voiceApi,
  localOrigin: LOCAL_API_ORIGIN,
  buildPlaybackInfo: playbackInfoForEntry,
  stationByLabelMap,
  resetRailPacing: (railId) => resetRailPacingForRail(railId),
  getCurrentLiveRailId: () => currentLiveRailId,
  onConnectionsChanged: () => {
    void updatePresenceFromBroadcastStatus();
  },
  onHeartChanged: () => {
    void updatePresenceFromBroadcastStatus();
  },
});

// Discord may emit a brief "left channel" voice state while dragging between channels.
const VOICE_MOVE_GRACE_MS = 2000;
const pendingVoiceDisconnects = new Map(); // guildId -> timeout
const intentionalVoiceLeaves = new Set(); // guildId
const voiceJoinInProgress = new Set(); // guildId — /join until first now-playing sync
const noticeSyncLocks = new Map(); // guildId — serialize embed send/edit per guild
const NOTICE_VERIFY_MS = 60_000;

function destroyRelayMedia(entry) {
  if (!entry) return;
  try {
    if (entry.connection) {
      entry.connection.removeAllListeners("stateChange");
      entry.connection.destroy();
    }
    if (entry.player) entry.player.stop();
    if (entry.buffered) entry.buffered.end();
  } catch {}
}

function botVoiceChannel(guildId) {
  return client.guilds.cache.get(guildId)?.members.me?.voice?.channel ?? null;
}

function isGuildProtectedFromCleanup(guildId) {
  if (!guildId) return false;
  if (voiceJoinInProgress.has(guildId)) return true;
  if (relayConnections.has(guildId)) return true;
  return !!botVoiceChannel(guildId);
}

function activeDiscordNoticeMessageId(guildId) {
  return relayConnections.get(String(guildId))?.noticeMessageId || null;
}

function cancelPendingVoiceDisconnect(guildId) {
  const pending = pendingVoiceDisconnects.get(guildId);
  if (!pending) return;
  clearTimeout(pending);
  pendingVoiceDisconnects.delete(guildId);
}

function removeRelayConnection(
  guildId,
  { notify = true, reason = "disconnect", intentional = false } = {},
) {
  cancelPendingVoiceDisconnect(guildId);
  const existing = relayConnections.get(guildId);
  if (!existing) return;

  if (intentional) intentionalVoiceLeaves.add(guildId);
  destroyRelayMedia(existing);
  void cleanupGuildVoiceNotices(guildId, existing);

  relayConnections.delete(guildId);
  persistVoiceBotConnections();
  if (notify) void notifyMainServerVoicePresence(guildId, null, { removed: true });
  void updatePresenceFromBroadcastStatus();
  console.log(`👋 Relay bot disconnected from guild ${guildId} (${reason}). Remaining: ${relayConnections.size}`);
}

async function cleanupGuildVoiceNotices(guildId, entry = null) {
  if (!isVoiceMessageCleanupEnabled()) return;

  const existing = entry || relayConnections.get(guildId);
  const botId = client.user?.id;
  if (!botId) return;

  if (existing?.noticeMessageId) {
    await deleteVoiceNotice(existing);
    existing.noticeMessageId = null;
    existing.lastNoticeSnapshot = null;
  }

  const voice = getSetting("voiceBot", {});
  const channelId =
    existing?.noticeTextChannelId || voice.noticeChannels?.[String(guildId)] || null;
  if (!channelId) {
    forgetNoticeChannel(guildId);
    return;
  }

  try {
    const channel = await client.channels.fetch(channelId);
    await deleteCollabFmVoiceNoticesInChannel(channel, {
      botId,
      guildProtected: false,
      minAgeMs: 0,
    });
  } catch {}

  forgetNoticeChannel(guildId);
}

async function leaveVoiceGuild(guildId) {
  if (!relayConnections.has(guildId)) return false;

  intentionalVoiceLeaves.add(guildId);

  try {
    const me = client.guilds.cache.get(guildId)?.members?.me;
    if (me?.voice?.channelId) {
      await me.voice.disconnect();
    }
  } catch {}

  removeRelayConnection(guildId, { reason: "/leave", intentional: true });
  return true;
}

function scheduleVoiceDisconnect(guildId, reason = "voice leave") {
  cancelPendingVoiceDisconnect(guildId);
  const timer = setTimeout(() => {
    pendingVoiceDisconnects.delete(guildId);
    if (botVoiceChannel(guildId)) return;
    removeRelayConnection(guildId, { reason });
  }, VOICE_MOVE_GRACE_MS);
  pendingVoiceDisconnects.set(guildId, timer);
}

function updateRelayConnectionChannel(guildId, voiceState) {
  const existing = relayConnections.get(guildId);
  if (!existing) return false;

  const newChannel = voiceState.channel;
  existing.channelId = voiceState.channelId;
  existing.channelName = newChannel?.name || "Voice channel";
  existing.guildName = voiceState.guild?.name || existing.guildName;

  persistVoiceBotConnections();
  void notifyMainServerVoicePresence(guildId, existing);
  console.log(
    `🔀 Relay bot moved to #${existing.channelName} in ${existing.guildName} (guild ${guildId})`,
  );
  return true;
}

// -----------------
// PRESENCE + PER-CHANNEL NOW PLAYING EMBEDS
// -----------------
let lastGlobalPresenceSnapshot = null;
let lastPresenceTrackKey = null;
let lastSongInfoFetchErrorAt = 0;

const PRESENCE_TEXT_MAX = 128;

function truncatePresenceText(text, maxLen = PRESENCE_TEXT_MAX) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return "";
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen - 1)}…`;
}

function buildGlobalPresenceActivity(status) {
  if (!status?.active) {
    return {
      snapshot: "inactive:waiting",
      activity: {
        name: "Custom Status",
        type: ActivityType.Custom,
        state: "Waiting for broadcast",
      },
    };
  }

  const title = normalizePlaybackText(status?.title);
  const artist = normalizePlaybackText(status?.artist);
  const stageCount = Math.max(0, Math.floor(Number(status?.stageCount) || 0));

  const name = title ? truncatePresenceText(title) : truncatePresenceText("On air");

  const stateParts = [];
  if (artist) stateParts.push(artist);
  stateParts.push("LIVE");
  if (stageCount > 0) {
    stateParts.push(`${stageCount} on stage`);
  }
  const state = truncatePresenceText(stateParts.join(" · "));

  const trackKey = `${title || ""}\0${artist || ""}`;
  if (trackKey !== lastPresenceTrackKey) {
    lastPresenceTrackKey = trackKey;
  }

  const activity = {
    name,
    type: ActivityType.Listening,
    state,
  };

  return {
    snapshot: [name, state, String(stageCount)].join("\0"),
    activity,
  };
}

function collectDjStationRailIds() {
  const railIds = new Set();
  for (const [, entry] of allVoiceEntries()) {
    if (entry.stationMode === "dj" && entry.stationRailId) {
      railIds.add(entry.stationRailId);
    }
  }
  return [...railIds];
}

function collectMetadataRailIds(stationsPayload) {
  const railIds = new Set(collectDjStationRailIds());
  for (const station of stationsPayload?.stations || []) {
    if (station?.wsId) railIds.add(station.wsId);
  }
  if (stationsPayload?.liveRailId) {
    railIds.add(stationsPayload.liveRailId);
  }
  return [...railIds];
}

function stationLabelKey(value) {
  return String(value || "").trim().toLowerCase();
}

function stationByLabelMap(stationsPayload) {
  const byLabel = new Map();
  for (const station of stationsPayload?.stations || []) {
    const key = stationLabelKey(station?.displayName);
    if (key && !byLabel.has(key)) byLabel.set(key, station);
  }
  return byLabel;
}

function reconcileDjStationRailIds(stationsPayload) {
  const stations = stationsPayload?.stations || [];
  if (!stations.length) return;

  const currentRailIds = new Set(stations.map((station) => station.wsId).filter(Boolean));
  const byLabel = stationByLabelMap(stationsPayload);
  let changed = false;

  for (const [, entry] of allVoiceEntries()) {
    if (entry.stationMode !== "dj") continue;
    if (entry.stationRailId && currentRailIds.has(entry.stationRailId)) continue;

    const match = byLabel.get(stationLabelKey(entry.stationLabel));
    if (!match?.wsId) continue;

    entry.stationRailId = match.wsId;
    entry.lastNoticeSnapshot = null;
    changed = true;
  }

  if (changed) {
    persistVoiceBotConnections();
    fluxerVoiceBot.persistConnections();
  }
}

function normalizePlaybackText(value) {
  if (value == null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "n/a" || lower === "unknown" || lower === "unknown title" || lower === "unknown artist") {
    return null;
  }
  return trimmed;
}

function listenRailIdForEntry(entry, liveRailId) {
  if (entry.stationMode === "dj" && entry.stationRailId) return entry.stationRailId;
  return liveRailId;
}

function playbackInfoForEntry(entry, mainStatus, stationByRail, stationByLabel, liveRailId) {
  const railId = listenRailIdForEntry(entry, liveRailId);
  const isMain = entry.stationMode !== "dj";
  const station =
    (railId ? stationByRail.get(railId) : null) ??
    (!isMain ? stationByLabel.get(stationLabelKey(entry.stationLabel)) : null) ??
    null;
  const followsLiveRail = isMain || (railId != null && railId === liveRailId);

  const title =
    normalizePlaybackText(station?.title) ??
    (followsLiveRail ? normalizePlaybackText(mainStatus?.title) : null);
  const artist =
    normalizePlaybackText(station?.artist) ??
    (followsLiveRail ? normalizePlaybackText(mainStatus?.artist) : null);
  const albumArtUrl =
    station?.albumArtUrl ?? (followsLiveRail ? mainStatus?.albumArtUrl : null) ?? null;
  const url = station?.url ?? (followsLiveRail ? mainStatus?.url : null) ?? null;
  const licenseUrl =
    station?.licenseUrl ?? (followsLiveRail ? mainStatus?.licenseUrl : null) ?? null;
  const licenseType =
    station?.licenseType ?? (followsLiveRail ? mainStatus?.licenseType : null) ?? null;
  const sourceLabel =
    station?.sourceLabel ?? (followsLiveRail ? mainStatus?.sourceLabel : null) ?? null;
  const sourceSite =
    station?.sourceSite ?? (followsLiveRail ? mainStatus?.sourceSite : null) ?? null;
  const timeInfo =
    station?.timeInfo ?? (followsLiveRail ? mainStatus?.timeInfo : null) ?? null;

  return {
    stationLabel: isMain
      ? "Main station"
      : entry.stationLabel || station?.displayName || "DJ station",
    djName: isMain
      ? normalizePlaybackText(mainStatus?.broadcasterDisplayName) ?? station?.displayName ?? null
      : station?.displayName || entry.stationLabel || null,
    title,
    artist,
    albumArtUrl,
    url,
    licenseUrl,
    licenseType,
    sourceLabel,
    sourceSite,
    timeInfo,
    broadcastActive: isMain ? !!mainStatus?.active : !!station && station.active !== false,
    isLive: station?.isLive ?? (railId != null && railId === liveRailId),
  };
}

function createNoticeSessionState({ textChannelId = null, newNoticeSession = false, existing = null } = {}) {
  if (newNoticeSession) {
    return {
      noticeTextChannelId: textChannelId || existing?.noticeTextChannelId || null,
      noticeMessageId: null,
      noticeSessionId: randomUUID(),
      lastNoticeSnapshot: null,
    };
  }

  if (existing) {
    return {
      noticeTextChannelId: existing.noticeTextChannelId ?? null,
      noticeMessageId: existing.noticeMessageId ?? null,
      noticeSessionId: existing.noticeSessionId ?? randomUUID(),
      lastNoticeSnapshot: existing.lastNoticeSnapshot ?? null,
    };
  }

  return {
    noticeTextChannelId: textChannelId || null,
    noticeMessageId: null,
    noticeSessionId: randomUUID(),
    lastNoticeSnapshot: null,
  };
}

async function deleteVoiceNotice(entry) {
  if (!entry?.noticeTextChannelId || !entry?.noticeMessageId) return;

  try {
    const channel = await client.channels.fetch(entry.noticeTextChannelId);
    if (!channel?.isTextBased?.()) return;
    const message = await channel.messages.fetch(entry.noticeMessageId);
    await message.delete();
  } catch {}
}

async function syncGuildVoiceNotice(guildId, entry, mainStatus, stationByRail, stationsPayload, social = null) {
  const prev = noticeSyncLocks.get(guildId) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const chain = prev.then(() => gate);
  noticeSyncLocks.set(guildId, chain);

  try {
    await prev;
    await syncGuildVoiceNoticeInner(guildId, entry, mainStatus, stationByRail, stationsPayload, social);
  } finally {
    release();
    if (noticeSyncLocks.get(guildId) === chain) {
      noticeSyncLocks.delete(guildId);
    }
  }
}

async function syncGuildVoiceNoticeInner(
  guildId,
  entry,
  mainStatus,
  stationByRail,
  stationsPayload,
  social = null,
) {
  if (!entry?.noticeTextChannelId) return;

  const liveRailId = stationsPayload?.liveRailId ?? null;
  const playback = playbackInfoForEntry(
    entry,
    mainStatus,
    stationByRail,
    stationByLabelMap(stationsPayload),
    liveRailId,
  );
  const stationKey = `${entry.stationMode || "main"}:${entry.stationRailId || "main"}`;
  const menuKey = voiceStationMenuKey(stationsPayload, entry);
  const branding = getBrandingSettings();
  const now = Date.now();
  const progress = resolveCardProgress(playback.timeInfo, now);
  const heartCount =
    playback.broadcastActive && playback.title && social && Number.isFinite(Number(social.heartCount))
      ? Math.max(0, Math.round(Number(social.heartCount)))
      : null;
  const snapshot = [
    voiceNoticeSnapshot(playback, menuKey, stationKey, branding.radioDisplayName),
    progress
      ? `${Math.floor(progress.positionMs / 1000)}/${Math.round(progress.durationMs / 1000)}`
      : "no-time",
    heartCount == null ? "no-hearts" : `hearts:${heartCount}`,
  ].join("\u0000");
  if (snapshot === entry.lastNoticeSnapshot && entry.noticeMessageId) {
    // Verify occasionally that the card still exists (cleanup or a moderator may delete it).
    if (now - Number(entry.lastNoticeVerifiedAt || 0) < NOTICE_VERIFY_MS) return;
    entry.lastNoticeVerifiedAt = now;
    let stillExists = true;
    try {
      const channel = await client.channels.fetch(entry.noticeTextChannelId);
      if (!channel?.isTextBased?.()) return;
      await channel.messages.fetch(entry.noticeMessageId);
    } catch (err) {
      if (err?.code === 10008 || err?.status === 404) {
        stillExists = false;
      } else {
        return;
      }
    }
    if (stillExists) return;
    entry.noticeMessageId = null;
    entry.lastNoticeSnapshot = null;
  }

  let cardBuffer = null;
  try {
    cardBuffer = await renderNowPlayingCard(
      {
        ...playback,
        radioDisplayName: branding.radioDisplayName,
        heartCount,
        footerText: "",
      },
      // Right margin keeps the card narrower inside Discord's ~400px image preview box.
      { now, localOrigin: LOCAL_API_ORIGIN, cardMarginRight: 40 },
    );
  } catch (err) {
    console.warn(
      `⚠️ Relay bot: now-playing card render failed (guild ${guildId}):`,
      err?.message || err,
    );
  }

  const embed = buildVoiceNowPlayingEmbed({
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
  });
  const components = [
    buildVoiceStationSelectRow({
      guildId,
      sessionId: entry.noticeSessionId,
      stationsPayload,
      entry,
    }),
  ];
  if (playback.broadcastActive && playback.title) {
    components.push(
      buildVoiceHeartButtonRow({
        guildId,
        sessionId: entry.noticeSessionId,
        enabled: true,
      }),
    );
  }

  const makeCardFile = () =>
    new AttachmentBuilder(cardBuffer, {
      name: NOW_PLAYING_CARD_FILENAME,
      description: "CollabFM Radio now playing",
    });
  const editPayload = () =>
    cardBuffer
      ? { content: "", embeds: [], components, files: [makeCardFile()], attachments: [] }
      : { content: "", embeds: [embed], components, attachments: [] };
  const sendPayload = () =>
    cardBuffer ? { files: [makeCardFile()], components } : { embeds: [embed], components };

  try {
    const channel = await client.channels.fetch(entry.noticeTextChannelId);
    if (!channel?.isTextBased?.()) return;

    rememberNoticeChannel(guildId, entry.noticeTextChannelId);

    const botId = client.user?.id;

    if (entry.noticeMessageId) {
      try {
        await channel.messages.edit(entry.noticeMessageId, editPayload());
        entry.lastNoticeSnapshot = snapshot;
        entry.lastNoticeVerifiedAt = now;
        return;
      } catch (err) {
        if (err?.code !== 10008) throw err;
        entry.noticeMessageId = null;
      }
    }

    if (botId) {
      const existingNotice = await findCollabFmVoiceNoticeMessage(channel, botId);
      if (existingNotice) {
        entry.noticeMessageId = existingNotice.id;
        await existingNotice.edit(editPayload());
        entry.lastNoticeSnapshot = snapshot;
        entry.lastNoticeVerifiedAt = now;
        return;
      }
    }

    const message = await channel.send(sendPayload());
    entry.noticeMessageId = message.id;
    entry.lastNoticeSnapshot = snapshot;
    entry.lastNoticeVerifiedAt = now;
  } catch (err) {
    console.warn(
      `⚠️ Relay bot: failed to sync now-playing card (guild ${guildId}):`,
      err?.message || err,
    );
  }
}

async function refreshAllVoiceNotices(mainStatus, stationByRail, stationsPayload) {
  let social = null;
  try {
    social = (await voiceApi.fetchNowPlayingSocial?.()) ?? null;
  } catch {}
  const tasks = [];
  for (const [guildId, entry] of relayConnections.entries()) {
    tasks.push(syncGuildVoiceNotice(guildId, entry, mainStatus, stationByRail, stationsPayload, social));
  }
  tasks.push(fluxerVoiceBot.refreshNotices(mainStatus, stationByRail, stationsPayload, social));
  await Promise.allSettled(tasks);
}

async function logDiscordStationSelection({
  logSource,
  guildId,
  resolved,
  stationsPayload = null,
}) {
  const payload = stationsPayload || (await fetchVoiceStations());
  const liveRailId = payload?.liveRailId ?? null;
  const listenRailId =
    resolved.mode === "dj" ? resolved.railId : liveRailId;

  if (!listenRailId) {
    console.log(
      `📡 [${logSource}] guild=${guildId} selected="${resolved.label}" mode=${resolved.mode} — no rail id to query`,
    );
    return;
  }

  const selectedMeta = await fetchStationMetadata([listenRailId], { logSource });

  const entry = relayConnections.get(guildId);
  if (!entry) return;

  const stationMeta = await fetchStationMetadata(collectMetadataRailIds(payload));
  const stationByRail = new Map(stationMeta.map((station) => [station.railId, station]));
  if (!stationByRail.has(listenRailId) && selectedMeta[0]) {
    stationByRail.set(listenRailId, selectedMeta[0]);
  }
  let mainStatus = null;
  try {
    mainStatus = await fetchInternalSongInfo();
  } catch {}

  const playback = playbackInfoForEntry(
    entry,
    mainStatus,
    stationByRail,
    stationByLabelMap(payload),
    liveRailId,
  );

  console.log(
    `📡 [${logSource}] guild=${guildId} discord embed playback selected="${resolved.label}" listenRail=${listenRailId}: ${JSON.stringify(playback)}`,
  );
}

async function postInternalDiscordTrackHeart(discordUserId) {
  return voiceApi.postTrackHeart({ platform: "discord", userId: discordUserId });
}

function logSongInfoFetchError(err) {
  const now = Date.now();
  if (now - lastSongInfoFetchErrorAt < 60_000) return;
  lastSongInfoFetchErrorAt = now;
  console.error(`⚠️ Relay bot: Failed to fetch internal song info:`, err.message);
}

function buildGatewayPresenceActivity(activity) {
  const gatewayActivity = {
    type: activity.type ?? ActivityType.Listening,
    name: activity.name,
  };
  if (activity.state) gatewayActivity.state = activity.state;
  if (activity.url) gatewayActivity.url = activity.url;
  return gatewayActivity;
}

function applyDiscordPresence(activity) {
  const packet = {
    status: "online",
    afk: false,
    since: 0,
    activities: activity?.name ? [buildGatewayPresenceActivity(activity)] : [],
  };
  client.ws.broadcast({ op: GatewayOpcodes.PresenceUpdate, d: packet });
}

let presenceRefreshInFlight = false;
let presenceRefreshPending = false;

async function updatePresenceFromBroadcastStatus() {
  if (!WEB_PORT && !MANAGED_VOICE_BOT) {
    console.error("⚠️ Relay bot: WEB_PORT not set in config.server.webPort; cannot update presence.");
    return;
  }

  // Never let slow card edits stack up a queue of old snapshots. If a refresh
  // is already running, remember that another one is needed and run it once
  // more with fresh data as soon as the current one finishes.
  if (presenceRefreshInFlight) {
    presenceRefreshPending = true;
    return;
  }
  presenceRefreshInFlight = true;

  try {
    const mainStatus = await fetchInternalSongInfo();
    const presence = buildGlobalPresenceActivity(mainStatus);

    let stationsPayload = { liveRailId: null, stations: [] };
    try {
      stationsPayload = await fetchVoiceStations();
    } catch {}
    reconcileDjStationRailIds(stationsPayload);

    const railIds = collectMetadataRailIds(stationsPayload);
    const stationMeta = railIds.length ? await fetchStationMetadata(railIds) : [];
    const stationByRail = new Map(stationMeta.map((station) => [station.railId, station]));

    if (presence.snapshot !== lastGlobalPresenceSnapshot) {
      lastGlobalPresenceSnapshot = presence.snapshot;
      try {
        if (typeof client.isReady === "function" && client.isReady() && client.user) {
          applyDiscordPresence(presence.activity);
        }
      } catch (err) {
        console.error("❌ Relay bot: Failed to set Discord presence:", err.message);
      }
      try {
        fluxerVoiceBot.applyPresence(presence.activity);
      } catch {}
      console.log(
        `🎧 Voice bot presence set: Listening to ${presence.activity.name || "…"}${presence.activity.state ? ` — ${presence.activity.state}` : ""}`,
      );
    }

    await refreshAllVoiceNotices(mainStatus, stationByRail, stationsPayload);
  } catch (err) {
    logSongInfoFetchError(err);
  } finally {
    presenceRefreshInFlight = false;
    if (presenceRefreshPending) {
      presenceRefreshPending = false;
      void updatePresenceFromBroadcastStatus();
    }
  }
}

// -----------------
// PCM RELAY CLIENT (from main server)
// -----------------
let pcmSocket = null;
let pcmReconnectTimer = null;
// Increments on every connect attempt. Sockets from an older generation must not
// touch shared state (old "close" handlers used to null the new socket).
let pcmSocketGeneration = 0;
let pcmFramesDelivered = 0;
let pcmSilenceFills = 0;
let pcmFrameLogTs = 0;
let lastPcmReceivedAt = 0;
let currentLiveRailId = null;

// Main server sends a keepalive packet every few seconds, so silence on the
// socket means a dead link — not "no broadcast".
const PCM_STALE_MS = 20_000;
const silentPcmFrame = Buffer.alloc(PCM_FRAME_BYTES);

const pcmRelayDecoder = new PcmRelayDecoder({
  onPcmFrame: (railId, frame) => queueTaggedPcmForVoice(railId, frame),
  onLiveRail: (railId) => {
    const next = railId || null;
    const changed = next !== currentLiveRailId;
    currentLiveRailId = next;
    if (changed) void updatePresenceFromBroadcastStatus();
  },
  onMetadataChanged: () => {
    void updatePresenceFromBroadcastStatus();
  },
});

const PCM_FRAME_MS = 20;
/** @type {Map<string, { queue: Buffer[], started: boolean }>} */
const railPacedQueues = new Map();
let pacedVoiceTimer = null;
let pacedVoiceNextAt = 0;

function pacedVoiceMaxDepth() {
  return Math.max(discordRelayJoinBufferFrames() * 2, 30);
}

function getRailPaceState(railId) {
  let state = railPacedQueues.get(railId);
  if (!state) {
    state = { queue: [], started: false };
    railPacedQueues.set(railId, state);
  }
  return state;
}

function allVoiceEntries() {
  const out = [];
  for (const [guildId, entry] of relayConnections) out.push([guildId, entry]);
  for (const [guildId, entry] of fluxerVoiceBot.entries()) out.push([guildId, entry]);
  return out;
}

function railHasSubscribers(railId) {
  for (const [, entry] of allVoiceEntries()) {
    if (frameMatchesGuildStation(railId, entry)) return true;
  }
  return false;
}

function frameMatchesGuildStation(railId, entry) {
  if (!entry) return false;
  if (entry.stationMode === "main") {
    return !!currentLiveRailId && railId === currentLiveRailId;
  }
  if (entry.stationMode === "dj") {
    return !!entry.stationRailId && railId === entry.stationRailId;
  }
  return false;
}

/** @param {Set<object>|null} servedEntries entries that received this frame */
function dispatchTaggedPcmToVoiceConnections(railId, frame, servedEntries = null) {
  for (const [, entry] of allVoiceEntries()) {
    if (!frameMatchesGuildStation(railId, entry)) continue;
    try {
      entry.onFrame(frame);
      servedEntries?.add(entry);
      pcmFramesDelivered++;
    } catch {}
  }
}

function pacedVoiceOutputTick() {
  const minFrames = discordRelayJoinBufferFrames();
  /** @type {Set<object>} */
  const servedEntries = new Set();

  for (const [railId, state] of railPacedQueues) {
    if (!railHasSubscribers(railId)) {
      state.queue.length = 0;
      state.started = false;
      continue;
    }

    if (!state.started) {
      if (state.queue.length < minFrames) continue;
      state.started = true;
    }

    const hasFrame = state.queue.length > 0;
    const frame = hasFrame ? state.queue.shift() : silentPcmFrame;
    if (!hasFrame) pcmSilenceFills++;
    dispatchTaggedPcmToVoiceConnections(railId, frame, servedEntries);
  }

  // Any connection that got no frame this tick still gets silence. This keeps the
  // audio stream fed when the live rail disappears (DJ stop, relay reconnect), so the
  // player does not go idle and stay silent until someone re-invites the bot.
  for (const [, entry] of allVoiceEntries()) {
    if (servedEntries.has(entry)) continue;
    pcmSilenceFills++;
    try {
      entry.onFrame(silentPcmFrame);
    } catch {}
  }

  const now = Date.now();
  if (pcmFramesDelivered > 0 && now - pcmFrameLogTs > 15000) {
    pcmFrameLogTs = now;
    console.log(`🔊 Relay bot delivered ${pcmFramesDelivered} PCM frames (${PCM_FRAME_BYTES_LOCAL} bytes each), ${pcmSilenceFills} silence fill(s)`);
    pcmFramesDelivered = 0;
    pcmSilenceFills = 0;
  }

  for (const [railId, state] of railPacedQueues) {
    if (!railHasSubscribers(railId) && state.queue.length === 0 && !state.started) {
      railPacedQueues.delete(railId);
    }
  }
}

function queueTaggedPcmForVoice(railId, frame) {
  if (!railHasSubscribers(railId)) return;

  lastPcmReceivedAt = Date.now();
  const state = getRailPaceState(railId);
  state.queue.push(Buffer.from(frame));
  while (state.queue.length > pacedVoiceMaxDepth()) {
    state.queue.shift();
  }
  schedulePacedVoiceOutput();
}
function schedulePacedVoiceOutput() {
  if (pacedVoiceTimer) return;
  const now = Date.now();
  // Re-anchor if the loop fell behind, otherwise the delay sticks at 0 and frames
  // are pushed faster than realtime (buffer grows, playback drifts).
  if (!pacedVoiceNextAt || pacedVoiceNextAt < now - 200) pacedVoiceNextAt = now;
  pacedVoiceNextAt += PCM_FRAME_MS;
  const delay = Math.max(0, Math.min(PCM_FRAME_MS * 2, pacedVoiceNextAt - Date.now()));
  pacedVoiceTimer = setTimeout(() => {
    pacedVoiceTimer = null;
    pacedVoiceOutputTick();
    schedulePacedVoiceOutput();
  }, delay);
}

function resetPacedVoiceOutput() {
  railPacedQueues.clear();
  if (pacedVoiceTimer) {
    clearTimeout(pacedVoiceTimer);
    pacedVoiceTimer = null;
  }
  pacedVoiceNextAt = 0;
  pcmRelayDecoder.reset();
}

function ingestPcmFromRelay(chunk) {
  if (!Buffer.isBuffer(chunk) || chunk.length === 0) return;
  // Any byte proves the relay link is alive, even when no rail has audio.
  lastPcmReceivedAt = Date.now();
  pcmRelayDecoder.ingest(chunk);
}

function schedulePcmRelayReconnect() {
  if (pcmReconnectTimer) return;
  pcmReconnectTimer = setTimeout(() => {
    pcmReconnectTimer = null;
    connectPcmRelay();
  }, 3000);
}

function connectPcmRelay() {
  if (pcmReconnectTimer) {
    clearTimeout(pcmReconnectTimer);
    pcmReconnectTimer = null;
  }

  const prior = pcmSocket;
  pcmSocket = null;
  if (prior) {
    try { prior.destroy(); } catch {}
  }

  const generation = ++pcmSocketGeneration;
  const isCurrent = () => generation === pcmSocketGeneration;

  console.log(`🔗 Relay bot connecting to PCM relay at ${PCM_RELAY_HOST}:${PCM_RELAY_PORT} ...`);
  const sock = net.createConnection({ host: PCM_RELAY_HOST, port: PCM_RELAY_PORT });
  pcmSocket = sock;

  sock.on("connect", () => {
    if (!isCurrent()) return;
    console.log("✅ Relay bot connected to PCM relay");
    lastPcmReceivedAt = Date.now();
    try { sock.setNoDelay(true); } catch {}
  });

  sock.on("data", (chunk) => {
    if (!isCurrent()) return;
    try {
      ingestPcmFromRelay(chunk);
    } catch (err) {
      console.error("❌ Relay PCM ingest error:", err.message);
    }
  });

  sock.on("error", (err) => {
    if (!isCurrent()) return;
    console.error("❌ Relay PCM socket error:", err.message);
  });

  sock.on("close", () => {
    // A socket from an older attempt must not clear the live one or stack timers.
    if (!isCurrent()) return;
    console.log("⚠️ Relay PCM socket closed, will retry in 3s...");
    pcmSocket = null;
    resetPacedVoiceOutput();
    currentLiveRailId = null;
    schedulePcmRelayReconnect();
  });
}

connectPcmRelay();

setInterval(() => {
  if (!relayConnections.size || !lastPcmReceivedAt) return;
  if (!pcmSocket || pcmSocket.destroyed) return; // reconnect path owns this
  if (Date.now() - lastPcmReceivedAt < PCM_STALE_MS) return;
  console.warn("⚠️ [relay-bot] PCM stream stale — reconnecting to main server");
  lastPcmReceivedAt = Date.now();
  try { pcmSocket.destroy(); } catch {}
}, 5000);

// -----------------
// AUDIO STREAMING
// -----------------
/** Peak level and average left/right difference of one PCM frame. */
function frameStereoStats(buf) {
  let peak = 0;
  let diff = 0;
  let count = 0;
  for (let i = 0; i + 3 < buf.length; i += 4) {
    const l = buf.readInt16LE(i);
    const r = buf.readInt16LE(i + 2);
    const absL = Math.abs(l);
    const absR = Math.abs(r);
    if (absL > peak) peak = absL;
    if (absR > peak) peak = absR;
    diff += Math.abs(l - r);
    count++;
  }
  return { peak, diff: count ? diff / count : 0 };
}

function createRelayFrameHandler(buffered, guildId) {
  const startupFrames = discordRelayJoinBufferFrames();
  let started = false;
  let channelCheckDone = false;
  const startupQueue = [];
  const pendingWrites = [];

  function flushPending() {
    while (pendingWrites.length > 0) {
      const frame = pendingWrites[0];
      try {
        if (!buffered.write(frame)) {
          buffered.once("drain", flushPending);
          return;
        }
        pendingWrites.shift();
      } catch {
        pendingWrites.length = 0;
        return;
      }
    }
  }

  const handler = (frame) => {
    try {
      const buf = Buffer.from(frame);
      if (!channelCheckDone) {
        const stats = frameStereoStats(buf);
        if (stats.peak > 200) {
          channelCheckDone = true;
          const stereo = stats.diff > 8;
          console.log(`🎚️ Relay input (guild ${guildId}): ${stereo ? "stereo" : "mono"} (L/R difference ${Math.round(stats.diff)})`);
        }
      }
      if (!started) {
        startupQueue.push(buf);
        if (startupQueue.length >= startupFrames) {
          started = true;
          for (const f of startupQueue) pendingWrites.push(f);
          startupQueue.length = 0;
          flushPending();
        }
        return;
      }
      pendingWrites.push(buf);
      flushPending();
    } catch {}
  };

  handler.reset = () => {
    started = false;
    startupQueue.length = 0;
    pendingWrites.length = 0;
  };

  return handler;
}

function mainStationAutocompleteChoices() {
  return [{ name: "Main station (follow live DJ)", value: MAIN_STATION_ID }];
}

function resetRailPacingForRail(railId) {
  if (!railId) return;
  const state = getRailPaceState(railId);
  state.queue.length = 0;
  state.started = false;
}

function applyGuildStation(guildId, { mode, railId, label }) {
  const entry = relayConnections.get(guildId);
  if (!entry) return false;

  entry.stationMode = mode;
  entry.stationRailId = railId;
  entry.stationLabel = label;
  entry.lastNoticeSnapshot = null;

  const targetRailId = mode === "dj" ? railId : currentLiveRailId;
  if (targetRailId) resetRailPacingForRail(targetRailId);

  entry.onFrame.reset?.();
  persistVoiceBotConnections();
  void notifyMainServerVoicePresence(guildId, entry);
  void updatePresenceFromBroadcastStatus();
  return true;
}

function botIsStreamingInGuild(guildId) {
  return !!relayConnections.get(guildId) && !!botVoiceChannel(guildId);
}

// One recovery at a time per guild, so a flapping connection cannot spawn joins.
const voiceRecoveryInProgress = new Set(); // guildId

async function recoverGuildVoiceConnection(guildId, connection) {
  if (voiceRecoveryInProgress.has(guildId)) return;
  voiceRecoveryInProgress.add(guildId);

  try {
    // Give @discordjs/voice a chance to resume on its own first.
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5000),
      ]);
      await entersState(connection, VoiceConnectionStatus.Ready, 15000);
      console.log(`🔁 Relay bot voice connection recovered (guild ${guildId})`);
      return;
    } catch {}

    const existing = relayConnections.get(guildId);
    if (!existing || existing.connection !== connection) return;

    const channel = botVoiceChannel(guildId);
    if (!channel) {
      removeRelayConnection(guildId, { reason: "voice connection lost" });
      return;
    }

    console.log(`🔁 Relay bot rebuilding stream after voice connection loss (guild ${guildId})`);
    await playRelayRadio(channel);
  } catch (err) {
    console.error(`❌ Relay voice recovery failed (guild ${guildId}):`, err?.message || err);
  } finally {
    voiceRecoveryInProgress.delete(guildId);
  }
}

function reconcileVoiceConnections(reason = "reconcile") {
  for (const [guildId, entry] of [...relayConnections.entries()]) {
    if (voiceJoinInProgress.has(guildId) || voiceRecoveryInProgress.has(guildId)) continue;
    if (Date.now() - (entry.connectedAt || 0) < 15000) continue;

    const channel = botVoiceChannel(guildId);
    if (!channel) {
      removeRelayConnection(guildId, { reason });
      continue;
    }

    const status = entry.connection?.state?.status;
    if (status === VoiceConnectionStatus.Ready) continue;

    if (status === VoiceConnectionStatus.Destroyed) {
      console.log(`🔁 Relay bot rebuilding dropped voice connection (guild ${guildId})`);
      void playRelayRadio(channel);
      continue;
    }

    void recoverGuildVoiceConnection(guildId, entry.connection);
  }
}

async function playRelayRadio(
  voiceChannel,
  { forceMainStation = false, textChannelId = null, newNoticeSession = false } = {},
) {
  const guildId = voiceChannel.guild.id;
  voiceJoinInProgress.add(guildId);

  try {
    const existing = relayConnections.get(guildId);
    const preservedStation = forceMainStation
      ? defaultGuildStation()
      : existing
        ? {
            stationMode: existing.stationMode || "main",
            stationRailId: existing.stationRailId || null,
            stationLabel: existing.stationLabel || "Main station",
          }
        : defaultGuildStation();
    const noticeState = createNoticeSessionState({
      textChannelId,
      newNoticeSession,
      existing,
    });
    if (textChannelId) {
      rememberNoticeChannel(guildId, textChannelId);
    }

    if (existing) {
      destroyRelayMedia(existing);
      relayConnections.delete(guildId);
      persistVoiceBotConnections();
    }

    console.log(`🔗 Relay bot joining voice channel ${voiceChannel.id} in guild ${guildId} (${voiceChannel.guild.name})`);
    const connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: guildId,
      adapterCreator: voiceChannel.guild.voiceAdapterCreator,
    });

    const joinBufferFrames = discordRelayJoinBufferFrames();
    const buffered = new PassThrough({ highWaterMark: PCM_FRAME_BYTES * (joinBufferFrames + 100) });
    const onFrame = createRelayFrameHandler(buffered, guildId);

    const player = createAudioPlayer({
      behaviors: {
        noSubscriber: "play",
        maxMissedFrames: 250,
      },
    });

    connection.subscribe(player);

    const resource = createAudioResource(buffered, {
      inputType: StreamType.Raw,
      silencePaddingFrames: 10,
    });

    const encoderBitrateBps = resolveVoiceEncoderBitrateBps(voiceChannel);
    applyVoiceEncoderBitrate(resource, encoderBitrateBps, guildId, voiceChannel);

    player.play(resource);

    relayConnections.set(guildId, {
      connection,
      player,
      buffered,
      onFrame,
      guildId,
      channelId: voiceChannel.id,
      channelName: voiceChannel.name,
      guildName: voiceChannel.guild.name,
      connectedAt: Date.now(),
      stationMode: preservedStation.stationMode,
      stationRailId: preservedStation.stationRailId,
      stationLabel: preservedStation.stationLabel,
      noticeTextChannelId: noticeState.noticeTextChannelId,
      noticeMessageId: noticeState.noticeMessageId,
      noticeSessionId: noticeState.noticeSessionId,
      lastNoticeSnapshot: noticeState.lastNoticeSnapshot,
    });
    persistVoiceBotConnections();
    void notifyMainServerVoicePresence(guildId, relayConnections.get(guildId));
    await updatePresenceFromBroadcastStatus();

    player.on(AudioPlayerStatus.Playing, () => {
      console.log(`🎶 Relay bot streaming to guild ${guildId} (${voiceChannel.guild.name})`);
    });

    player.on("error", (e) => {
      console.error(`❌ Relay player error (guild ${guildId}):`, e.message);
      removeRelayConnection(guildId, { reason: "player error" });
    });

    player.on(AudioPlayerStatus.Idle, () => {
      console.warn(`⚠️ Relay player went idle in guild ${guildId} — stream may have stalled`);
    });

    connection.on("stateChange", (oldState, newState) => {
      console.log(`🔗 Relay connection state (guild ${guildId}): ${oldState.status} -> ${newState.status}`);

      if (newState.status === VoiceConnectionStatus.Disconnected) {
        // Voice socket dropped (Discord reset, network blip, long session). The player
        // keeps "playing" into a dead connection, so the bot looks present but silent.
        void recoverGuildVoiceConnection(guildId, connection);
        return;
      }

      if (newState.status !== VoiceConnectionStatus.Destroyed) return;

      if (intentionalVoiceLeaves.has(guildId)) {
        intentionalVoiceLeaves.delete(guildId);
        return;
      }

      const existing = relayConnections.get(guildId);
      if (!existing || existing.connection !== connection) return;

      const channel = botVoiceChannel(guildId);
      if (channel) {
        console.log(`🔁 Relay bot rebuilding stream after voice connection reset (guild ${guildId})`);
        void playRelayRadio(channel);
        return;
      }

      scheduleVoiceDisconnect(guildId, "connection destroyed");
    });
  } catch (err) {
    console.error("❌ Failed to play relay radio:", err.message);
    throw err;
  } finally {
    voiceJoinInProgress.delete(guildId);
  }
}

// -----------------
// SLASH COMMANDS
// -----------------
function voiceBotRegistrationGuildIds() {
  return [...client.guilds.cache.keys()].map(String);
}

let relayCommandSyncPromise = null;

async function registerRelayCommands() {
  if (relayCommandSyncPromise) return relayCommandSyncPromise;

  relayCommandSyncPromise = (async () => {
    const creds = loadVoiceCredentials();
    if (!creds.clientId || !creds.botToken) return;
    const commands = [
    new SlashCommandBuilder()
      .setName("join")
      .setDescription("🎵 Join your voice channel on Main station (live DJ)"),
    new SlashCommandBuilder()
      .setName("leave")
      .setDescription("👋 Disconnect the bot from the voice channel"),
    new SlashCommandBuilder()
      .setName("station")
      .setDescription("📻 Switch station — use after /join (bot must be in voice)")
      .addStringOption((option) =>
        option
          .setName("name")
          .setDescription("Main station or a DJ on stage")
          .setRequired(true)
          .setAutocomplete(true),
      ),
  ].map((cmd) => cmd.toJSON());

  const guildIds = voiceBotRegistrationGuildIds();

  try {
    console.log(
      `📝 Syncing Discord voice bot slash commands (${guildIds.length} guild(s))...`,
    );
    await registerVoiceBotCommands({
      clientId: creds.clientId,
      botToken: creds.botToken,
      commands,
      guildIds,
    });
    console.log("✅ Discord voice bot slash commands synced");
  } catch (err) {
    console.error("❌ Failed to register relay bot commands:", err.message);
  }
  })();

  try {
    await relayCommandSyncPromise;
  } finally {
    relayCommandSyncPromise = null;
  }
}

async function isGuildAllowed(guildId) {
  try {
    return isGuildWhitelisted(guildId);
  } catch (err) {
    console.error("⚠️ Relay bot: whitelist check failed:", err.message);
    return false;
  }
}

function isUnknownInteraction(err) {
  return err?.code === 10062;
}

async function safeDeferReply(interaction) {
  try {
    await interaction.deferReply();
    return true;
  } catch (err) {
    if (isUnknownInteraction(err)) {
      console.warn("Discord interaction expired before deferReply");
      return false;
    }
    throw err;
  }
}

async function safeReply(interaction, content) {
  try {
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(content);
    } else {
      await interaction.reply(content);
    }
  } catch (err) {
    if (!isUnknownInteraction(err)) {
      console.error("Discord interaction reply failed:", err.message);
    }
  }
}

client.on("error", (err) => {
  console.error("Discord client error:", err?.message || err);
});

client.on("interactionCreate", async (interaction) => {
  if (interaction.isStringSelectMenu()) {
    const parsed = parseVoiceStationSelectCustomId(interaction.customId);
    if (!parsed) return;

    try {
      const entry = relayConnections.get(parsed.guildId);
      if (!entry || entry.noticeSessionId !== parsed.sessionId) {
        await interaction.reply({
          content: "This station picker is no longer active. Use `/join` to start a new session.",
          ephemeral: true,
        });
        return;
      }

      if (!(await isGuildAllowed(parsed.guildId))) {
        await interaction.reply({
          content: "❌ This server is not authorized for the radio voice bot.",
          ephemeral: true,
        });
        return;
      }

      if (!botIsStreamingInGuild(parsed.guildId)) {
        await interaction.reply({
          content: "❌ I'm not in a voice channel here. Use `/join` first.",
          ephemeral: true,
        });
        return;
      }

      const value = interaction.values[0];
      const payload = await fetchVoiceStations();
      const resolved = resolveStationSelection(value, payload);
      if (!resolved.ok) {
        await interaction.reply({
          content: `❌ ${resolved.error}`,
          ephemeral: true,
        });
        return;
      }

      await interaction.deferUpdate();
      applyGuildStation(parsed.guildId, resolved);
      entry.lastNoticeSnapshot = null;
      await logDiscordStationSelection({
        logSource: "discord-station-dropdown",
        guildId: parsed.guildId,
        resolved,
        stationsPayload: payload,
      });
      await updatePresenceFromBroadcastStatus();
    } catch (err) {
      console.warn("⚠️ Station select menu failed:", err?.message || err);
      try {
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({
            content: "⚠️ Could not switch station. Try again in a few seconds.",
            ephemeral: true,
          });
        }
      } catch {}
    }
    return;
  }

  if (interaction.isButton()) {
    const parsed = parseVoiceHeartCustomId(interaction.customId);
    if (!parsed) return;

    try {
      const entry = relayConnections.get(parsed.guildId);
      if (!entry || entry.noticeSessionId !== parsed.sessionId) {
        await interaction.reply({
          content: "This heart button is no longer active. Use `/join` to start a new session.",
          ephemeral: true,
        });
        return;
      }

      if (!(await isGuildAllowed(parsed.guildId))) {
        await interaction.reply({
          content: "❌ This server is not authorized for the radio voice bot.",
          ephemeral: true,
        });
        return;
      }

      if (!botIsStreamingInGuild(parsed.guildId)) {
        await interaction.reply({
          content: "❌ I'm not in a voice channel here. Use `/join` first.",
          ephemeral: true,
        });
        return;
      }

      const result = await postInternalDiscordTrackHeart(interaction.user.id);
      if (!result.ok) {
        await interaction.reply({
          content: `❌ ${result.error || "Could not heart this track."}`,
          ephemeral: true,
        });
        return;
      }

      const trackLabel =
        result.title && result.artist
          ? `**${result.title}** by ${result.artist}`
          : result.title
            ? `**${result.title}**`
            : "this track";
      const content = result.duplicate
        ? `You've already hearted ${trackLabel}.`
        : `❤️ Hearted ${trackLabel}!`;
      void updatePresenceFromBroadcastStatus();
      await interaction.reply({ content, ephemeral: true });
    } catch (err) {
      console.warn("⚠️ Voice heart button failed:", err?.message || err);
      try {
        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({
            content: "⚠️ Could not heart this track. Try again in a few seconds.",
            ephemeral: true,
          });
        }
      } catch {}
    }
    return;
  }

  if (interaction.isAutocomplete()) {
    if (interaction.commandName !== "station") return;
    if (!botIsStreamingInGuild(interaction.guildId)) {
      try {
        await interaction.respond([]);
      } catch {}
      return;
    }
    try {
      const payload = await fetchVoiceStations();
      const query = interaction.options.getFocused();
      const choices = buildStationChoices(payload, query);
      await interaction.respond(choices.slice(0, 25));
    } catch (err) {
      console.warn("⚠️ Station autocomplete fetch failed:", err?.message || err);
      try {
        await interaction.respond(mainStationAutocompleteChoices());
      } catch {}
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return;

  try {
    const member = interaction.member;
    const voiceChannel = member?.voice?.channel;

    if (interaction.commandName === "station") {
      const guildId = interaction.guildId;
      if (!botIsStreamingInGuild(guildId)) {
        await safeReply(
          interaction,
          "❌ I'm not in a voice channel here yet. Use `/join` first — you'll start on **Main station**, then use `/station` to switch.",
        );
        return;
      }

      const deferred = await safeDeferReply(interaction);
      if (!deferred) return;

      if (guildId && !(await isGuildAllowed(guildId))) {
        await safeReply(
          interaction,
          "❌ This server is not authorized for the radio voice bot. Ask the radio admin to whitelist your server.",
        );
        return;
      }

      const value = interaction.options.getString("name", true);
      try {
        const payload = await fetchVoiceStations();
        const resolved = resolveStationSelection(value, payload);
        if (!resolved.ok) {
          await safeReply(interaction, `❌ ${resolved.error}`);
          return;
        }

        applyGuildStation(guildId, resolved);
        await logDiscordStationSelection({
          logSource: "discord-station-command",
          guildId,
          resolved,
          stationsPayload: payload,
        });
        await updatePresenceFromBroadcastStatus();
        await safeReply(
          interaction,
          resolved.mode === "main"
            ? "📻 Switched to **Main station** — following the live DJ."
            : `📻 Switched to **${resolved.label}**'s station.`,
        );
      } catch (err) {
        logSongInfoFetchError(err);
        await safeReply(
          interaction,
          "⚠️ Could not reach the radio server. Try again in a few seconds.",
        );
      }
      return;
    }

    if (interaction.commandName === "join") {
      if (!voiceChannel) {
        await safeReply(interaction, "❌ You must be in a voice channel!");
        return;
      }

      const deferred = await safeDeferReply(interaction);
      if (!deferred) return;

      const guildId = interaction.guildId;
      if (guildId && !(await isGuildAllowed(guildId))) {
        await safeReply(
          interaction,
          "❌ This server is not authorized for the radio voice bot. Ask the radio admin to whitelist your server.",
        );
        return;
      }

      let broadcastActive = false;

      try {
        const songStatus = await fetchInternalSongInfo();
        if (songStatus) {
          broadcastActive = !!songStatus.active;
        }
      } catch (err) {
        logSongInfoFetchError(err);
        if (String(err.message).includes("ECONNREFUSED") || err.name === "AbortError") {
          await safeReply(
            interaction,
            "⚠️ Radio server is still starting up, please try again in a few seconds.",
          );
          return;
        }
      }

      try {
        await playRelayRadio(voiceChannel, {
          forceMainStation: true,
          textChannelId: interaction.channelId,
          newNoticeSession: true,
        });

        await safeReply(
          interaction,
          broadcastActive
            ? "📻 Joined on **Main station** (live DJ). Use `/station` to listen to a specific DJ instead."
            : "📻 Joined on **Main station**. I'll play when someone goes live. Use `/station` afterward to pick a DJ feed.",
        );
      } catch (err) {
        await safeReply(interaction, `❌ Failed to join voice channel: ${err.message}`);
      }
      return;
    }

    if (interaction.commandName === "leave") {
      const guildId = interaction.guildId;
      const existing = relayConnections.get(guildId);
      if (existing) {
        try {
          await leaveVoiceGuild(guildId);
        } catch (err) {
          console.error(`❌ Relay bot leave cleanup error (guild ${guildId}):`, err.message);
        }
        await safeReply(interaction, "👋 Left the voice channel.");
      } else {
        await safeReply(interaction, "❌ I'm not in a voice channel in this server!");
      }
    }
  } catch (err) {
    if (!isUnknownInteraction(err)) {
      console.error("Discord interaction handler error:", err?.message || err);
    }
    await safeReply(interaction, "❌ Something went wrong handling that command.");
  }
});

client.on("voiceStateUpdate", (oldState, newState) => {
  if (oldState.member?.id !== client.user.id) return;

  const guildId = oldState.guild.id;
  const wasConnected = !!oldState.channelId;
  const isConnected = !!newState.channelId;
  const movedChannel =
    wasConnected && isConnected && oldState.channelId !== newState.channelId;
  const leftVoice = wasConnected && !isConnected;
  const joinedVoice = !wasConnected && isConnected;

  if (movedChannel || joinedVoice) {
    cancelPendingVoiceDisconnect(guildId);
  }

  if (movedChannel) {
    if (!updateRelayConnectionChannel(guildId, newState)) {
      const channel = newState.channel;
      if (channel) void playRelayRadio(channel);
    }
    return;
  }

  if (leftVoice) {
    scheduleVoiceDisconnect(guildId, "voice state left");
    return;
  }

  if (joinedVoice) {
    if (updateRelayConnectionChannel(guildId, newState)) return;
    const channel = newState.channel;
    if (channel && !relayConnections.has(guildId)) {
      void playRelayRadio(channel);
    }
  }
});

client.on("guildCreate", async (guild) => {
  if (!(await isGuildAllowed(guild.id))) return;
  try {
    await registerRelayCommands();
  } catch (err) {
    console.warn(`⚠️ Voice bot command sync failed for guild ${guild.id}:`, err.message);
  }
});

// After a restart the old voice session is gone, but Discord can still show the bot in
// the voice channel until that dead connection times out. The saved connection record
// says where it was, and the bot's own voice state in the gateway cache shows the ghost.
// Join that channel with a fresh session: Discord replaces the stale state with the live
// one, so nobody has to remove the bot and add it again by hand.
let voiceRestoreStarted = false;
async function restoreVoiceConnectionsAfterRestart() {
  if (voiceRestoreStarted) return;
  voiceRestoreStarted = true;

  const stored = getSetting("voiceBot", {});
  const saved = Array.isArray(stored.activeConnections) ? stored.activeConnections : [];
  const savedByGuild = new Map(saved.map((c) => [String(c.guildId), c]));
  const guildIds = new Set([...savedByGuild.keys(), ...client.guilds.cache.keys()]);

  let stations = null;

  for (const guildId of guildIds) {
    if (relayConnections.has(guildId) || voiceJoinInProgress.has(guildId)) continue;
    const guild = client.guilds.cache.get(guildId);
    if (!guild) continue;
    try {
      if (!(await isGuildAllowed(guildId))) continue;
    } catch {
      continue;
    }

    const savedEntry = savedByGuild.get(guildId) || null;
    // The live notice belongs in the text channel the bot was started from, not in
    // whatever channel happens to be handy after the restart.
    const noticeChannelId =
      savedEntry?.noticeTextChannelId || stored.noticeChannels?.[String(guildId)] || null;
    const ghost = guild.members.me?.voice?.channel ?? null;
    const channelId = ghost?.id || savedEntry?.channelId || null;
    if (!channelId) continue;

    let channel = guild.channels.cache.get(channelId) || null;
    if (!channel) {
      channel = await guild.channels.fetch(channelId).catch(() => null);
    }
    if (!channel || typeof channel.isVoiceBased !== "function" || !channel.isVoiceBased()) continue;

    // Only post the live notice if that text channel still exists and is readable.
    let noticeChannelOk = null;
    if (noticeChannelId) {
      const noticeChannel =
        guild.channels.cache.get(String(noticeChannelId)) ||
        (await guild.channels.fetch(String(noticeChannelId)).catch(() => null));
      if (
        noticeChannel &&
        typeof noticeChannel.isTextBased === "function" &&
        noticeChannel.isTextBased()
      ) {
        noticeChannelOk = noticeChannel.id;
      } else {
        console.log(
          `🔁 Relay bot saved notice channel is gone (guild ${guildId}) — rejoining without a live message`,
        );
      }
    }

    try {
      console.log(
        ghost
          ? `🔁 Relay bot still shows in voice after restart (guild ${guildId}) — rejoining ${channel.name}`
          : `🔁 Relay bot rejoining its voice channel after restart (guild ${guildId}) — ${channel.name}`,
      );
      await playRelayRadio(channel, { textChannelId: noticeChannelOk });
      if (!relayConnections.has(guildId)) continue;

      const savedRailId = savedEntry?.stationMode === "dj" ? String(savedEntry.stationRailId || "") : "";
      if (!savedRailId) continue;
      if (!stations) stations = await fetchVoiceStations().catch(() => null);
      const stillLive = (stations?.stations || []).some((s) => s.wsId === savedRailId);
      if (stillLive) {
        applyGuildStation(guildId, {
          mode: "dj",
          railId: savedRailId,
          label: savedEntry.stationLabel || "DJ station",
        });
      } else {
        console.log(
          `🔁 Relay bot saved DJ station ${savedRailId} is not on stage now (guild ${guildId}) — staying on Main station`,
        );
      }
    } catch (err) {
      console.warn(
        `⚠️ Relay bot could not rejoin voice after restart (guild ${guildId}):`,
        err?.message || err,
      );
    }
  }
}

client.once("clientReady", async () => {
  touchVoiceBotHeartbeat();
  const creds = loadVoiceCredentials();
  console.log(`🔗 Discord voice bot logged in as ${client.user.tag} (ID: ${client.user.id})`);
  if (creds.clientId) {
    const inviteUrl = `https://discord.com/api/oauth2/authorize?client_id=${creds.clientId}&permissions=3263552&scope=bot%20applications.commands`;
    console.log(`🔗 Bot invite URL: ${inviteUrl}`);
    console.log("   Invite this bot to whitelisted servers, then use /join and /station in a voice channel.");
  }
  await registerRelayCommands();

  setTimeout(() => {
    void pruneAllStaleVoiceNotices(client, {
      isGuildProtected: isGuildProtectedFromCleanup,
      activeNoticeMessageId: activeDiscordNoticeMessageId,
    });
  }, 8000);

  void updatePresenceFromBroadcastStatus();
  // Let the gateway settle, then take back the voice channel the bot was in.
  setTimeout(() => {
    void restoreVoiceConnectionsAfterRestart();
  }, 3000);
});

let loginAttempted = false;

function tryLoginVoiceBot() {
  const creds = loadVoiceCredentials();
  if (!creds.enabled) {
    console.log("⏸️ Discord voice bot is disabled in Admin settings.");
    setTimeout(tryLoginVoiceBot, 30000);
    return;
  }
  if (!creds.botToken || !creds.clientId) {
    console.log("⏳ Discord voice bot not configured. Set Application ID and Bot Token in Admin → Discord bot.");
    setTimeout(tryLoginVoiceBot, 30000);
    return;
  }
  const stored = getSetting("voiceBot", {});
  if (!stored.verified?.at) {
    console.log("⏳ Discord voice bot credentials not verified. Use Admin → Discord bot → Verify credentials.");
    setTimeout(tryLoginVoiceBot, 30000);
    return;
  }
  if (loginAttempted && creds.botToken === RELAY_TOKEN && creds.clientId === RELAY_CLIENT_ID) {
    return;
  }
  RELAY_TOKEN = creds.botToken;
  RELAY_CLIENT_ID = creds.clientId;
  loginAttempted = true;
  client.login(RELAY_TOKEN).catch((err) => {
    console.error("❌ Discord voice bot failed to login:", err.message);
    loginAttempted = false;
    setTimeout(tryLoginVoiceBot, 30000);
  });
}

// Fluxer bot: logs in when its token is saved + verified (loops on its own).
fluxerVoiceBot.start();

// Shared polling for both bots. Runs even when Discord is not configured, so a
// Fluxer-only setup still updates presence, now-playing cards, and heartbeats.
setTimeout(() => {
  void updatePresenceFromBroadcastStatus();
}, 1500);
setInterval(updatePresenceFromBroadcastStatus, 5000);
setTimeout(() => {
  void (async () => {
    try {
      await pruneAllStaleVoiceNotices(client, {
        isGuildProtected: isGuildProtectedFromCleanup,
        settingKey: "voiceBot",
        activeNoticeMessageId: activeDiscordNoticeMessageId,
      });
    } catch {}
    try {
      await fluxerVoiceBot.pruneStaleNotices();
    } catch {}
  })();
}, 8000);
setInterval(() => {
  void pruneAllStaleVoiceNotices(client, {
    isGuildProtected: isGuildProtectedFromCleanup,
    settingKey: "voiceBot",
    activeNoticeMessageId: activeDiscordNoticeMessageId,
  });
  void fluxerVoiceBot.pruneStaleNotices();
}, 5 * 60 * 1000);
setInterval(() => {
  touchVoiceBotHeartbeat();
  persistVoiceBotConnections();
  fluxerVoiceBot.persistConnections();
}, 30000);
setInterval(() => {
  reconcileVoiceConnections("voice connection watchdog");
  fluxerVoiceBot.reconcile();
}, 60000);

tryLoginVoiceBot();
setInterval(tryLoginVoiceBot, 60000);


