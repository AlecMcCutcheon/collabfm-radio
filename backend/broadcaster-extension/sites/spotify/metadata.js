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

  const ROW_SELECTORS = [
    '[data-testid="tracklist-row"]',
    '[role="row"]',
  ];

  function isPlayingRow(row) {
    // Spotify marks the playing row with a green equaliser icon, a pause
    // button, or a "now playing" label.
    if (!row?.querySelector) return false;
    const markers = [
      'img[src*="equaliser"]',
      'img[src*="equalizer"]',
      '[data-testid="playing-indicator"]',
      '[aria-label="Now playing"]',
      'button[aria-label="Pause"]',
      'button[aria-label="Pause song"]',
    ];
    for (const selector of markers) {
      if (row.querySelector(selector)) return true;
    }
    return false;
  }

  function trackIdFromRow(row) {
    if (!isPlayingRow(row)) return null;
    const links = row.querySelectorAll('a[href*="/track/"]');
    for (const link of links) {
      const id = trackIdFromUrl(link.href);
      if (id) return id;
    }
    return null;
  }

  function trackIdFromPlayingRow() {
    for (const selector of ROW_SELECTORS) {
      for (const row of document.querySelectorAll(selector)) {
        const id = trackIdFromRow(row);
        if (id) return id;
      }
    }
    return null;
  }

  function currentTrackId() {
    // On album, playlist or search pages the URL is not a track. The playing
    // row in the list shows the song that is actually playing.
    const fromRow = trackIdFromPlayingRow();
    if (fromRow) return fromRow;

    // The now playing bar also links to the playing song when it is a track.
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

    const fromLocation = trackIdFromUrl(location.href);
    if (fromLocation) return fromLocation;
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
