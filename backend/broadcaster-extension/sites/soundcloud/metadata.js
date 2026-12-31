// SoundCloud — attach the current track URL to Media Session metadata.
(function () {
  // Site routes that look like /{user}/{slug} but are not track pages.
  const RESERVED_FIRST = new Set([
    "discover",
    "search",
    "stream",
    "you",
    "upload",
    "notifications",
    "messages",
    "feed",
    "charts",
    "tags",
    "people",
    "pages",
    "groups",
    "settings",
    "account",
    "login",
    "signin",
    "signup",
    "logout",
    "connect",
    "oauth",
    "session",
    "terms-of-use",
    "community-guidelines",
    "imprint",
    "jobs",
    "creators",
    "artists",
    "labels",
    "pro",
    "download",
    "mobile",
    "go",
    "stations",
    "playlists",
    "tracks",
    "sets",
    "albums",
    "likes",
    "reposts",
    "history",
    "library",
    "spotlight",
  ]);

  // Profile tabs that appear as the second path segment.
  const RESERVED_SECOND = new Set([
    "sets",
    "tracks",
    "popular-tracks",
    "albums",
    "likes",
    "reposts",
    "followers",
    "following",
    "comments",
    "spotlight",
    "playlists",
    "stations",
    "groups",
    "pages",
    "tags",
    "stats",
    "download",
  ]);

  function trackPathFromUrl(raw) {
    if (!raw) return null;
    try {
      const url = new URL(raw, location.origin);
      const host = url.hostname.toLowerCase();
      if (host !== "soundcloud.com" && host !== "www.soundcloud.com" && host !== "m.soundcloud.com") {
        return null;
      }
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts.length < 2) return null;

      const user = parts[0];
      const slug = parts[1];
      if (RESERVED_FIRST.has(user.toLowerCase())) return null;
      if (RESERVED_SECOND.has(slug.toLowerCase())) return null;

      // Private tracks add a secret segment that starts with "s-".
      if (parts.length === 3) {
        if (!parts[2].startsWith("s-")) return null;
        return `${user}/${slug}/${parts[2]}`;
      }
      if (parts.length > 3) return null;
      return `${user}/${slug}`;
    } catch {}
    return null;
  }

  function getTrackUrlFromPlayerBar() {
    const selectors = [
      ".playbackSoundBadge__titleLink",
      ".playControls__soundBadge a[href]",
      '[class*="playbackSoundBadge"] a[href]',
    ];
    for (const selector of selectors) {
      for (const link of document.querySelectorAll(selector)) {
        const trackPath = trackPathFromUrl(link.href);
        if (trackPath) return `https://soundcloud.com/${trackPath}`;
      }
    }
    return null;
  }

  function getTrackUrl() {
    // The player bar shows the track that is actually playing, even when the
    // page URL is a profile, playlist or search page.
    const fromPlayer = getTrackUrlFromPlayerBar();
    if (fromPlayer) return fromPlayer;
    const fromLocation = trackPathFromUrl(location.href);
    if (fromLocation) return `https://soundcloud.com/${fromLocation}`;
    return null;
  }

  function getPlayerMetadata() {
    // Let Media Session provide title, artist, and artwork; only add the URL.
    return null;
  }

  async function enrichMetadata(baseMeta) {
    if (!baseMeta?.title || !baseMeta?.artist) return baseMeta;
    const url = getTrackUrl();
    if (!url || baseMeta.url === url) return baseMeta;
    return { ...baseMeta, url };
  }

  function matches(host) {
    return host === "soundcloud.com" || host === "m.soundcloud.com";
  }

  window.__collabfmSiteRegistry = window.__collabfmSiteRegistry || [];
  const registry = window.__collabfmSiteRegistry;
  let site = registry.find((item) => item.id === "soundcloud");
  if (!site) {
    site = { id: "soundcloud", label: "SoundCloud", matches };
    registry.push(site);
  }
  site.matches = matches;
  site.metadata = { getPlayerMetadata, enrichMetadata };
})();
