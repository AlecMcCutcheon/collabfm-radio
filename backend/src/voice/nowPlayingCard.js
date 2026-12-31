// Renders the voice bot "Now Playing" card (Discord and Fluxer) as a PNG with the
// same look and data as the website's now-playing panel: cover art, title, artist,
// source/license, progress bar with times, station/status, hearts, and footer.
//
// Fluxer's media proxy could not reliably load the site's cover art URLs (often
// local or SVG), so the bots fetch the art themselves and draw it into the image.

import path from "node:path";
import { fileURLToPath } from "node:url";
import canvas from "@napi-rs/canvas";
import { friendlySourceLabel } from "../content/sourceLabel.js";
import { NOW_PLAYING_CARD_FILENAME } from "../discord/voiceNowPlayingEmbed.js";

const { createCanvas, GlobalFonts, loadImage } = canvas;

export { NOW_PLAYING_CARD_FILENAME };

const CARD_WIDTH = 960;
const CARD_HEIGHT = 408;
const PAD_X = 38;

const COLORS = {
  accent: "#87CEFA", // radio-accent
  green: "#90EE90", // radio-green
  red: "#FF6F6F", // radio-red
  text: "#e5e7eb",
  muted: "#9ca3af",
  footerMuted: "#8b95a5",
  border: "#4b5563",
  pillBg: "rgba(17, 24, 39, 0.55)",
  barBg: "rgba(75, 85, 99, 0.75)",
  heart: "#f472b6",
};

const FONT_FILES = ["Inter-Regular.ttf", "Inter-SemiBold.ttf", "Inter-Bold.ttf"];
const FONT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../assets/fonts",
);

let fontsRegistered = false;

function ensureFonts() {
  if (fontsRegistered) return;
  fontsRegistered = true;
  for (const file of FONT_FILES) {
    try {
      GlobalFonts.registerFromPath(path.join(FONT_DIR, file), "Inter");
    } catch (err) {
      console.warn(`⚠️ Now-playing card: could not register font ${file}:`, err?.message || err);
    }
  }
}

function roundRect(ctx, x, y, width, height, radius) {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function normalizeText(value) {
  if (value == null) return "";
  const trimmed = String(value).trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (lower === "n/a" || lower === "unknown" || lower === "unknown title" || lower === "unknown artist") {
    return "";
  }
  return trimmed;
}

export function formatCardTime(ms) {
  const total = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/**
 * Current track position for the card. Extrapolates from the sample timestamp
 * when the track is playing, with a short cap so clock skew cannot jump the bar.
 */
export function resolveCardProgress(timeInfo, now = Date.now()) {
  if (!timeInfo) return null;
  const durationMs = Number(timeInfo.durationMs);
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
  let positionMs = Number(timeInfo.positionMs);
  if (!Number.isFinite(positionMs) || positionMs < 0) positionMs = 0;
  if (timeInfo.playing) {
    const at = Number(timeInfo.at);
    if (Number.isFinite(at) && at > 0) {
      const elapsed = now - at;
      if (elapsed > 0 && elapsed <= 15_000) positionMs += elapsed;
    }
  }
  return {
    positionMs: Math.max(0, Math.min(positionMs, durationMs)),
    durationMs,
  };
}

function fitText(ctx, text, maxWidth) {
  const value = String(text ?? "");
  if (!value) return "";
  if (ctx.measureText(value).width <= maxWidth) return value;
  const ellipsis = "…";
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = `${value.slice(0, mid).trimEnd()}${ellipsis}`;
    if (ctx.measureText(candidate).width <= maxWidth) low = mid;
    else high = mid - 1;
  }
  return low > 0 ? `${value.slice(0, low).trimEnd()}${ellipsis}` : ellipsis;
}

function hashString(input) {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  return hash >>> 0;
}

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) % 10000) / 10000;
  };
}

const FALLBACK_PALETTE = [
  "#3b82f6",
  "#8b5cf6",
  "#a855f7",
  "#0ea5e9",
  "#14b8a6",
  "#f97316",
  "#ec4899",
  "#10b981",
];

/** Abstract cover in the same spirit as the site's procedural art. */
function drawFallbackCover(ctx, x, y, size, title, artist) {
  const seed = hashString(`${title || "Unknown Track"}|${artist || "Unknown Artist"}`);
  const rand = seededRandom(seed);
  const colorA = FALLBACK_PALETTE[Math.floor(rand() * FALLBACK_PALETTE.length)];
  const colorB =
    FALLBACK_PALETTE[
      (FALLBACK_PALETTE.indexOf(colorA) + 2 + Math.floor(rand() * (FALLBACK_PALETTE.length - 2))) %
        FALLBACK_PALETTE.length
    ];

  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, size, size);
  ctx.clip();

  ctx.fillStyle = "#0f172a";
  ctx.fillRect(x, y, size, size);
  const gradient = ctx.createLinearGradient(x, y, x + size, y + size);
  gradient.addColorStop(0, colorA);
  gradient.addColorStop(1, colorB);
  ctx.globalAlpha = 0.65;
  ctx.fillStyle = gradient;
  ctx.fillRect(x, y, size, size);

  for (let i = 0; i < 8; i += 1) {
    const cx = x + rand() * size;
    const cy = y + rand() * size;
    const r = size * (0.16 + rand() * 0.32);
    const color = FALLBACK_PALETTE[Math.floor(rand() * FALLBACK_PALETTE.length)];
    const blob = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    blob.addColorStop(0, color);
    blob.addColorStop(1, "rgba(0, 0, 0, 0)");
    ctx.globalAlpha = 0.32 + rand() * 0.24;
    ctx.fillStyle = blob;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.globalAlpha = 0.1;
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.moveTo(x + size * 0.12, y);
  ctx.lineTo(x + size * 0.44, y);
  ctx.lineTo(x + size * 0.12, y + size);
  ctx.lineTo(x - size * 0.2, y + size);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawCover(ctx, image, x, y, size, title, artist) {
  ctx.save();
  roundRect(ctx, x, y, size, size, 20);
  ctx.clip();
  ctx.fillStyle = "#111827";
  ctx.fillRect(x, y, size, size);
  if (image && image.width > 0 && image.height > 0) {
    const scale = Math.max(size / image.width, size / image.height);
    const drawWidth = image.width * scale;
    const drawHeight = image.height * scale;
    try {
      ctx.drawImage(
        image,
        x + (size - drawWidth) / 2,
        y + (size - drawHeight) / 2,
        drawWidth,
        drawHeight,
      );
    } catch {
      drawFallbackCover(ctx, x, y, size, title, artist);
    }
  } else {
    drawFallbackCover(ctx, x, y, size, title, artist);
  }
  ctx.restore();

  ctx.save();
  roundRect(ctx, x, y, size, size, 20);
  ctx.lineWidth = 2;
  ctx.strokeStyle = "rgba(75, 85, 99, 0.95)";
  ctx.stroke();
  ctx.restore();
}

function drawHeart(ctx, cx, cy, size, color) {
  const scale = size / 24;
  ctx.save();
  ctx.translate(cx - size / 2, cy - size / 2);
  ctx.scale(scale, scale);
  ctx.beginPath();
  ctx.moveTo(12, 21);
  ctx.bezierCurveTo(4, 14.5, 2, 10.5, 2, 7.5);
  ctx.bezierCurveTo(2, 4.5, 4.4, 2.5, 7, 2.5);
  ctx.bezierCurveTo(9, 2.5, 10.8, 3.6, 12, 5.4);
  ctx.bezierCurveTo(13.2, 3.6, 15, 2.5, 17, 2.5);
  ctx.bezierCurveTo(19.6, 2.5, 22, 4.5, 22, 7.5);
  ctx.bezierCurveTo(22, 10.5, 20, 14.5, 12, 21);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}

function measurePill(ctx, text, withDot) {
  ctx.font = "600 16px Inter";
  return 14 * 2 + (withDot ? 9 + 8 : 0) + ctx.measureText(text).width;
}

function drawPill(ctx, { x, y, height, width, text, dotColor = null, textColor = COLORS.text }) {
  roundRect(ctx, x, y, width, height, height / 2);
  ctx.fillStyle = COLORS.pillBg;
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = "rgba(75, 85, 99, 0.9)";
  ctx.stroke();

  let cursor = x + 14;
  if (dotColor) {
    ctx.beginPath();
    ctx.arc(cursor + 4.5, y + height / 2, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = dotColor;
    ctx.fill();
    cursor += 17;
  }
  ctx.font = "600 16px Inter";
  ctx.fillStyle = textColor;
  ctx.textBaseline = "middle";
  ctx.fillText(text, cursor, y + height / 2 + 1);
  ctx.textBaseline = "alphabetic";
}

function buildLinkLine({ url, licenseUrl, licenseType, sourceLabel, sourceSite }) {
  const parts = [];
  if (url) {
    parts.push(friendlySourceLabel(sourceSite, url, sourceLabel) || "Source");
  } else if (sourceLabel) {
    parts.push(sourceLabel);
  }
  if (licenseUrl) parts.push(licenseType || "License");
  return parts.join("  ·  ");
}

// -----------------
// COVER ART FETCHING
// -----------------
const artCache = new Map();
const artFailureCache = new Map();
const artFetchInFlight = new Map();
const ART_CACHE_TTL_MS = 10 * 60 * 1000;
const ART_FAILURE_TTL_MS = 60 * 1000;
const ART_CACHE_MAX = 24;
const ART_FETCH_TIMEOUT_MS = 2000;
const ART_MAX_BYTES = 8 * 1024 * 1024;

/** Rewrite local/procedural art URLs to the main server origin the bot can reach. */
export function resolveArtFetchUrl(albumArtUrl, localOrigin = "") {
  const text = String(albumArtUrl || "").trim();
  if (!text) return null;
  const origin = String(localOrigin || "").replace(/\/+$/, "");

  if (text.startsWith("//")) return null;
  if (text.startsWith("/")) {
    return origin ? `${origin}${text.replace(/^\/api\/art\/track\b/, "/art/track")}` : null;
  }

  try {
    const parsed = new URL(text);
    if (!["http:", "https:"].includes(parsed.protocol)) return null;
    if (origin && (parsed.pathname === "/art/track" || parsed.pathname === "/api/art/track")) {
      const pathname = parsed.pathname.replace(/^\/api\/art\/track\b/, "/art/track");
      return `${origin}${pathname}${parsed.search}`;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function decodeInlineDataImage(value) {
  const text = String(value || "").trim();
  if (!/^data:image\//i.test(text)) return null;
  const comma = text.indexOf(",");
  if (comma < 0) return null;
  const meta = text.slice(5, comma).toLowerCase();
  const payload = text.slice(comma + 1);
  let bytes;
  try {
    if (meta.split(";").includes("base64")) {
      const normalized = payload.replace(/\s+/g, "");
      if (!normalized || normalized.length > Math.ceil((ART_MAX_BYTES * 4) / 3) + 8) return null;
      bytes = Buffer.from(normalized, "base64");
    } else {
      const decoded = decodeURIComponent(payload);
      if (Buffer.byteLength(decoded) > ART_MAX_BYTES) return null;
      bytes = Buffer.from(decoded, "utf8");
    }
  } catch {
    return null;
  }
  if (!bytes.length || bytes.length > ART_MAX_BYTES) return null;
  return bytes;
}

async function fetchArtworkBytes(albumArtUrl, localOrigin) {
  // Generic Media Session sites often hand the extension blob URLs; the
  // extension converts those to data:image URLs so they work in the browser.
  // Discord and Fluxer cannot fetch data: URLs themselves, so decode them here.
  const inlineBytes = decodeInlineDataImage(albumArtUrl);
  if (inlineBytes) return inlineBytes;

  const fetchUrl = resolveArtFetchUrl(albumArtUrl, localOrigin);
  if (!fetchUrl) return null;

  const cached = artCache.get(fetchUrl);
  if (cached && Date.now() - cached.ts < ART_CACHE_TTL_MS) return cached.bytes;

  // A slow or unreachable cover URL must not add its timeout to every card
  // refresh (which would back up the bot's update loop). Remember failures briefly.
  const failedAt = artFailureCache.get(fetchUrl);
  if (failedAt && Date.now() - failedAt < ART_FAILURE_TTL_MS) return null;

  const rememberFailure = () => {
    if (artFailureCache.size >= ART_CACHE_MAX) {
      const oldestKey = artFailureCache.keys().next().value;
      if (oldestKey) artFailureCache.delete(oldestKey);
    }
    artFailureCache.set(fetchUrl, Date.now());
  };

  const existingFetch = artFetchInFlight.get(fetchUrl);
  if (existingFetch) return existingFetch;

  const fetchPromise = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ART_FETCH_TIMEOUT_MS);
      let res;
      try {
        res = await globalThis.fetch(fetchUrl, {
          signal: controller.signal,
          headers: { Accept: "image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8" },
        });
      } finally {
        clearTimeout(timer);
      }
      if (!res?.ok) {
        rememberFailure();
        return null;
      }
      const contentLength = Number(res.headers?.get?.("content-length") || 0);
      if (contentLength > ART_MAX_BYTES) {
        rememberFailure();
        return null;
      }
      const arrayBuffer = await res.arrayBuffer();
      if (!arrayBuffer || arrayBuffer.byteLength === 0 || arrayBuffer.byteLength > ART_MAX_BYTES) {
        rememberFailure();
        return null;
      }
      const bytes = Buffer.from(arrayBuffer);
      if (artCache.size >= ART_CACHE_MAX) {
        const oldestKey = artCache.keys().next().value;
        if (oldestKey) artCache.delete(oldestKey);
      }
      artCache.set(fetchUrl, { bytes, ts: Date.now() });
      artFailureCache.delete(fetchUrl);
      return bytes;
    } catch {
      rememberFailure();
      return null;
    } finally {
      artFetchInFlight.delete(fetchUrl);
    }
  })();

  artFetchInFlight.set(fetchUrl, fetchPromise);
  return fetchPromise;
}

async function loadCoverImage(data, localOrigin) {
  let bytes = null;
  if (Buffer.isBuffer(data.coverImage) && data.coverImage.length > 0) {
    bytes = data.coverImage;
  } else if (data.coverImage instanceof Uint8Array && data.coverImage.byteLength > 0) {
    bytes = Buffer.from(data.coverImage);
  } else {
    bytes = await fetchArtworkBytes(data.albumArtUrl, localOrigin);
  }
  if (!bytes) return null;

  try {
    return await loadImage(bytes);
  } catch {
    return null;
  }
}

// -----------------
// CARD RENDERING
// -----------------
/**
 * Render the now-playing card to a PNG buffer.
 * @param {object} data
 * @param {object} [options]
 * @param {number} [options.now]
 * @param {string} [options.localOrigin]
 */
export async function renderNowPlayingCard(data = {}, options = {}) {
  ensureFonts();
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const localOrigin = options.localOrigin || "";
  // A transparent right margin keeps the visible card narrower in clients that
  // scale wide images to a fixed preview box (Discord uses about 400x300).
  const cardMarginRight = Math.max(
    0,
    Math.min(Number(options.cardMarginRight) || 0, CARD_WIDTH / 2),
  );
  const CARD_LEFT = 0;
  const CARD_RIGHT = CARD_WIDTH - cardMarginRight;
  const CARD_INNER_WIDTH = CARD_RIGHT - CARD_LEFT;
  const CONTENT_LEFT = CARD_LEFT + PAD_X;
  const CONTENT_RIGHT = CARD_RIGHT - PAD_X;

  const brand = normalizeText(data.radioDisplayName) || "Radio";
  const station = normalizeText(data.stationLabel) || "Main station";
  const dj = normalizeText(data.djName);
  const title = normalizeText(data.title);
  const artist = normalizeText(data.artist);
  const broadcastActive = !!data.broadcastActive;
  const isLive = !!data.isLive;
  const heartCount =
    data.heartCount != null && Number.isFinite(Number(data.heartCount))
      ? Math.max(0, Math.round(Number(data.heartCount)))
      : null;
  const footerText = normalizeText(data.footerText);
  const progress = resolveCardProgress(data.timeInfo, now);
  const linkLine = buildLinkLine(data);

  let statusText = "Waiting for broadcast";
  let statusDot = "#94a3b8";
  if (broadcastActive && isLive) {
    statusText = "LIVE";
    statusDot = COLORS.red;
  } else if (broadcastActive) {
    statusText = "On stage";
    statusDot = "#a855f7";
  }

  const coverImage = await loadCoverImage(data, localOrigin);

  const canvas = createCanvas(CARD_WIDTH, CARD_HEIGHT);
  const ctx = canvas.getContext("2d");

  // Background
  ctx.save();
  roundRect(ctx, CARD_LEFT + 1, 1, CARD_INNER_WIDTH - 2, CARD_HEIGHT - 2, 28);
  ctx.clip();
  const bg = ctx.createLinearGradient(CARD_LEFT, 0, CARD_RIGHT, CARD_HEIGHT);
  bg.addColorStop(0, "#323c4d");
  bg.addColorStop(1, "#1b2230");
  ctx.fillStyle = bg;
  ctx.fillRect(CARD_LEFT, 0, CARD_INNER_WIDTH, CARD_HEIGHT);

  const glowX = CARD_LEFT + CARD_INNER_WIDTH * 0.86;
  const glow = ctx.createRadialGradient(glowX, -60, 0, glowX, -60, 460);
  glow.addColorStop(0, "rgba(135, 206, 250, 0.10)");
  glow.addColorStop(1, "rgba(135, 206, 250, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(CARD_LEFT, 0, CARD_INNER_WIDTH, CARD_HEIGHT);
  ctx.restore();

  // Border
  ctx.save();
  roundRect(ctx, CARD_LEFT + 1, 1, CARD_INNER_WIDTH - 2, CARD_HEIGHT - 2, 28);
  ctx.lineWidth = 2;
  ctx.strokeStyle = COLORS.border;
  ctx.stroke();
  ctx.restore();

  // Header: brand + status/station pills
  const pillHeight = 34;
  const pillY = 27;
  const rightEdge = CONTENT_RIGHT;
  const statusWidth = measurePill(ctx, statusText, true);
  const stationWidth = measurePill(ctx, station, false);
  const stationX = rightEdge - stationWidth;
  const statusX = stationX - 10 - statusWidth;

  ctx.font = "700 25px Inter";
  ctx.fillStyle = COLORS.accent;
  ctx.textBaseline = "alphabetic";
  const brandMaxWidth = Math.max(120, statusX - 18 - CONTENT_LEFT);
  ctx.fillText(fitText(ctx, brand, brandMaxWidth), CONTENT_LEFT, 52);

  drawPill(ctx, {
    x: stationX,
    y: pillY,
    height: pillHeight,
    width: stationWidth,
    text: station,
  });
  drawPill(ctx, {
    x: statusX,
    y: pillY,
    height: pillHeight,
    width: statusWidth,
    text: statusText,
    dotColor: statusDot,
    textColor: broadcastActive && isLive ? COLORS.red : COLORS.text,
  });

  ctx.fillStyle = "rgba(75, 85, 99, 0.45)";
  ctx.fillRect(CONTENT_LEFT, 78, CONTENT_RIGHT - CONTENT_LEFT, 1);

  // Cover art
  const coverSize = 184;
  const coverX = CONTENT_LEFT;
  const coverY = 100;
  drawCover(ctx, coverImage, coverX, coverY, coverSize, title, artist);

  // Text column
  const contentX = CONTENT_LEFT + 210;
  const contentRight = CONTENT_RIGHT;
  const contentWidth = contentRight - contentX;

  ctx.font = "700 15px Inter";
  ctx.fillStyle = COLORS.red;
  if ("letterSpacing" in ctx) ctx.letterSpacing = "2px";
  ctx.fillText("NOW PLAYING", contentX, 124);
  if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";

  // Hearts
  if (heartCount != null) {
    const countText = String(heartCount);
    ctx.font = "700 18px Inter";
    const countWidth = ctx.measureText(countText).width;
    const heartSize = 20;
    const groupWidth = heartSize + 8 + countWidth;
    const groupX = contentRight - groupWidth;
    drawHeart(ctx, groupX + heartSize / 2, 118, heartSize, COLORS.heart);
    ctx.fillStyle = COLORS.text;
    ctx.fillText(countText, groupX + heartSize + 8, 125);
  }

  // Title
  let displayTitle = title;
  let titleColor = COLORS.green;
  if (!displayTitle) {
    displayTitle = broadcastActive ? "Track info pending…" : "Waiting for broadcast";
    titleColor = COLORS.muted;
  }
  ctx.font = "700 42px Inter";
  ctx.fillStyle = titleColor;
  ctx.fillText(fitText(ctx, displayTitle, contentWidth), contentX, 174);

  // Artist
  if (artist) {
    ctx.font = "600 27px Inter";
    ctx.fillStyle = "rgba(144, 238, 144, 0.82)";
    ctx.fillText(fitText(ctx, artist, contentWidth), contentX, 216);
  }

  // Source / license links
  if (linkLine) {
    ctx.font = "400 19px Inter";
    ctx.fillStyle = COLORS.muted;
    ctx.fillText(fitText(ctx, linkLine, contentWidth), contentX, 254);
  }

  // Progress bar
  if (progress) {
    const barX = contentX;
    const barY = 282;
    const barWidth = contentWidth;
    const barHeight = 8;
    roundRect(ctx, barX, barY, barWidth, barHeight, barHeight / 2);
    ctx.fillStyle = COLORS.barBg;
    ctx.fill();

    const ratio = Math.max(0, Math.min(1, progress.positionMs / progress.durationMs));
    const fillWidth = Math.max(ratio > 0 ? barHeight : 0, barWidth * ratio);
    if (fillWidth > 0) {
      roundRect(ctx, barX, barY, fillWidth, barHeight, barHeight / 2);
      ctx.fillStyle = COLORS.green;
      ctx.fill();
    }

    ctx.font = "600 17px Inter";
    ctx.fillStyle = COLORS.muted;
    const timeText = `${formatCardTime(progress.positionMs)} / ${formatCardTime(progress.durationMs)}`;
    ctx.fillText(timeText, contentX, 316);
  }

  // Footer
  ctx.fillStyle = "rgba(75, 85, 99, 0.45)";
  ctx.fillRect(CONTENT_LEFT, 338, CONTENT_RIGHT - CONTENT_LEFT, 1);

  ctx.font = "600 16px Inter";
  ctx.fillStyle = "#cbd5e1";
  let footerLeft = "";
  if (dj) footerLeft = `DJ: ${dj}`;
  if (footerLeft) {
    const leftMax = Math.min(360, CONTENT_RIGHT - CONTENT_LEFT - 220);
    ctx.fillText(fitText(ctx, footerLeft, leftMax), CONTENT_LEFT, 374);
  }

  if (footerText) {
    ctx.font = "400 15px Inter";
    ctx.fillStyle = COLORS.footerMuted;
    ctx.textAlign = "right";
    ctx.fillText(
      fitText(ctx, footerText, CONTENT_RIGHT - CONTENT_LEFT - 380),
      CONTENT_RIGHT,
      374,
    );
    ctx.textAlign = "left";
  }

  return canvas.toBuffer("image/png");
}
