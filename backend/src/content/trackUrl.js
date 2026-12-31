const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.youtu.be",
]);

const SPOTIFY_HOSTS = new Set(["open.spotify.com", "play.spotify.com"]);
const SOUNDCLOUD_HOSTS = new Set([
  "soundcloud.com",
  "www.soundcloud.com",
  "m.soundcloud.com",
  "on.soundcloud.com",
]);

/**
 * Remove playlist and tracking parameters from YouTube links so the stored
 * song URL points at one video only. Non-YouTube URLs pass through unchanged.
 */
export function normalizeTrackUrl(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  let url;
  try {
    url = new URL(text);
  } catch {
    return text;
  }
  const host = url.hostname.toLowerCase();
  if (SPOTIFY_HOSTS.has(host) || SOUNDCLOUD_HOSTS.has(host)) {
    // Drop share and tracking query parameters.
    return `${url.origin}${url.pathname}`;
  }
  if (!YOUTUBE_HOSTS.has(host)) return text;

  if (host === "youtu.be" || host === "www.youtu.be") {
    const id = url.pathname.split("/").filter(Boolean)[0];
    if (!id) return text;
    return `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
  }

  if (url.pathname === "/watch") {
    const id = url.searchParams.get("v");
    if (!id) return text;
    return `${url.origin}/watch?v=${encodeURIComponent(id)}`;
  }

  // Shorts, live, embed and other paths: keep the path, drop query and hash.
  return `${url.origin}${url.pathname}`;
}
