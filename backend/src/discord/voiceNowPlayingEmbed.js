import { EmbedBuilder } from "discord.js";
import { friendlySourceLabel } from "../content/sourceLabel.js";
import { getConfiguredPublicBaseUrl } from "../http/publicBaseUrl.js";

/** Public site art for this track, used when the cover art is not reachable by Discord. */
function fallbackArtUrl(title, artist) {
  const origin = getConfiguredPublicBaseUrl();
  if (!origin) return null;
  const params = new URLSearchParams({
    title: String(title || "Unknown Track"),
    artist: String(artist || "Unknown Artist"),
    size: "300",
  });
  return `${origin}/art/track?${params.toString()}`;
}

function normalizeTitle(title) {
  if (title == null) return null;
  const trimmed = String(title).trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "n/a" || lower === "unknown" || lower === "unknown title") return null;
  return trimmed;
}

function normalizeArtist(artist) {
  if (artist == null) return null;
  const trimmed = String(artist).trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "n/a" || lower === "unknown") return null;
  return trimmed;
}

function isDiscordReachableUrl(url) {
  try {
    const parsed = new URL(String(url).trim());
    if (!["http:", "https:"].includes(parsed.protocol)) return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host.endsWith(".local") ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.startsWith("172.16.") ||
      host.startsWith("172.17.") ||
      host.startsWith("172.18.") ||
      host.startsWith("172.19.") ||
      host.startsWith("172.2") ||
      host.startsWith("172.30.") ||
      host.startsWith("172.31.")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveDiscordEmbedArtUrl(albumArtUrl, { title = "", artist = "" } = {}) {
  const candidate = String(albumArtUrl || "").trim();
  if (isDiscordReachableUrl(candidate)) return candidate;
  return fallbackArtUrl(title, artist);
}

function isPublicHttpUrl(url) {
  return isDiscordReachableUrl(url);
}

function escapeDiscordMarkdownLabel(label) {
  return String(label || "")
    .trim()
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}

function formatDiscordMarkdownLink(label, url) {
  const href = String(url || "").trim();
  const text = escapeDiscordMarkdownLabel(label);
  if (!href || !text || !isPublicHttpUrl(href)) return null;
  return `[${text}](${href})`;
}

export function extractTrackLinkFields(metadata) {
  if (!metadata) return {};
  const url = String(metadata.url || "").trim() || null;
  const licenseUrl = String(metadata.licenseUrl || "").trim() || null;
  const licenseType = String(metadata.licenseType || "").trim() || null;
  const sourceLabel = String(metadata.sourceLabel || "").trim() || null;
  const sourceSite = String(metadata.sourceSite || "").trim() || null;
  return { url, licenseUrl, licenseType, sourceLabel, sourceSite };
}

function appendTrackMetadataLines(lines, artist, linkFields) {
  if (artist) lines.push(`*${artist}*`);
  const sourceLink = linkFields.url
    ? formatDiscordMarkdownLink(
        friendlySourceLabel(linkFields.sourceSite, linkFields.url, linkFields.sourceLabel),
        linkFields.url,
      )
    : null;
  const licenseLink = linkFields.licenseUrl
    ? formatDiscordMarkdownLink(linkFields.licenseType || "License", linkFields.licenseUrl)
    : null;
  if (sourceLink) lines.push(sourceLink);
  if (licenseLink) lines.push(licenseLink);
}

export function formatNowPlayingTrack(title, artist) {
  const normalizedTitle = normalizeTitle(title);
  const normalizedArtist = normalizeArtist(artist);
  if (normalizedTitle && normalizedArtist) {
    return `${normalizedTitle} by ${normalizedArtist}`;
  }
  if (normalizedTitle) return normalizedTitle;
  return null;
}

export function voiceNoticeSnapshot(
  playback,
  menuKey = "",
  stationKey = "",
  radioDisplayName = "",
) {
  return [
    stationKey,
    playback.stationLabel || "",
    playback.djName || "",
    playback.title || "",
    playback.artist || "",
    playback.albumArtUrl || "",
    playback.url || "",
    playback.licenseUrl || "",
    playback.licenseType || "",
    playback.sourceLabel || "",
    playback.sourceSite || "",
    playback.broadcastActive ? "1" : "0",
    playback.isLive ? "1" : "0",
    menuKey,
    String(radioDisplayName || "").trim(),
  ].join("\0");
}

/** Footer prefix that marks a now-playing card posted by the Fluxer bot. */
export const FLUXER_NOTICE_FOOTER_PREFIX = "Commands: ";

/** Attachment filename of the generated Fluxer now-playing image card. */
export const NOW_PLAYING_CARD_FILENAME = "collabfm-now-playing.png";

/**
 * Platform-neutral now-playing embed data (Discord APIEmbed / Fluxer RESTPostAPIEmbed shape).
 * The Discord bot wraps it in an EmbedBuilder; the Fluxer bot sends it as-is.
 */
export function buildVoiceNowPlayingEmbedData(
  {
    stationLabel,
    djName,
    title,
    artist,
    broadcastActive,
    isLive,
    radioDisplayName,
    albumArtUrl,
    url,
    licenseUrl,
    licenseType,
    sourceLabel,
    sourceSite,
  },
  { footerText = "Switch station ↓" } = {},
) {
  const normalizedTitle = normalizeTitle(title);
  const normalizedArtist = normalizeArtist(artist);
  const station = String(stationLabel || "Main station").trim() || "Main station";
  const brand = String(radioDisplayName || "Radio").trim() || "Radio";
  const dj = String(djName || "").trim();
  const artUrl = resolveDiscordEmbedArtUrl(albumArtUrl, { title, artist });
  const linkFields = extractTrackLinkFields({
    url,
    licenseUrl,
    licenseType,
    sourceLabel,
    sourceSite,
  });

  let statusText;
  let color;
  if (!broadcastActive) {
    statusText = "Waiting for broadcast";
    color = 0x334155;
  } else if (isLive) {
    statusText = "● LIVE";
    color = 0xdc2626;
  } else {
    statusText = "On stage";
    color = 0x9333ea;
  }

  let description;
  if (normalizedTitle || normalizedArtist) {
    const lines = [];
    if (normalizedTitle) lines.push(`**${normalizedTitle}**`);
    appendTrackMetadataLines(lines, normalizedArtist, linkFields);
    description = lines.join("\n");
  } else {
    description = broadcastActive ? "_Track info pending…_" : "_Nothing on air yet_";
  }

  const fields = [{ name: "\u200b", value: "\u200b" }];
  fields.push(
    { name: "Station", value: station, inline: true },
    { name: "Status", value: statusText, inline: true },
  );
  if (dj) fields.push({ name: "DJ", value: dj, inline: true });

  const data = {
    author: { name: brand },
    color,
    title: "Now Playing",
    description,
    fields,
    footer: { text: footerText },
  };
  if (artUrl) data.thumbnail = { url: artUrl };
  return data;
}

/** Discord EmbedBuilder built from the shared now-playing data. */
export function buildVoiceNowPlayingEmbed(options) {
  return new EmbedBuilder(buildVoiceNowPlayingEmbedData(options));
}
