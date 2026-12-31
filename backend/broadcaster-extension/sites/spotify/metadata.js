// Spotify Web Player — attach the current song URL to Media Session metadata.
(function () {
  const TRACK_ID_RE = /^[A-Za-z0-9]{22}$/;

  function cleanTrackId(value) {
    const id = String(value || "").trim();
    return TRACK_ID_RE.test(id) ? id : null;
  }

  function trackIdFromPath(pathname) {
    const parts = String(pathname || "").split("/").filter(Boolean);
    for (let index = 0; index < parts.length - 1; index += 1) {
      if (parts[index] === "track") {
        const id = cleanTrackId(parts[index + 1]);
        if (id) return id;
      }
    }
    return null;
  }

  function trackIdFromUrl(raw) {
    if (!raw) return null;
    try {
      const url = new URL(raw, location.origin);
      const host = url.hostname.toLowerCase();
      if (host !== "open.spotify.com" && host !== "play.spotify.com") return null;
      return trackIdFromPath(url.pathname);
    } catch {}
    return null;
  }

  function currentTrackId() {
    const fromLocation = trackIdFromUrl(location.href);
    if (fromLocation) return fromLocation;

    // On album, playlist or artist pages the URL is not a track. The now
    // playing bar still links to the playing song when it is a track link.
    const selectors = [
      '[data-testid="now-playing-widget"] a[href*="/track/"]',
      '[data-testid="now-playing-bar"] a[href*="/track/"]',
      'footer a[href*="/track/"]',
    ];
    for (const selector of selectors) {
      for (const link of document.querySelectorAll(selector)) {
        const id = trackIdFromUrl(link.href);
        if (id) return id;
      }
    }
    return null;
  }

  function getTrackUrl() {
    const id = currentTrackId();
    if (!id) return null;
    return `https://open.spotify.com/track/${id}`;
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
    return host === "open.spotify.com" || host === "play.spotify.com";
  }

  window.__collabfmSiteRegistry = window.__collabfmSiteRegistry || [];
  const registry = window.__collabfmSiteRegistry;
  let site = registry.find((item) => item.id === "spotify");
  if (!site) {
    site = { id: "spotify", label: "Spotify", matches };
    registry.push(site);
  }
  site.metadata = { getPlayerMetadata, enrichMetadata };
})();
