// YouTube Music / YouTube — attach the current song URL to Media Session metadata.
(function () {
  const VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;

  function validVideoId(value) {
    const id = String(value || "").trim();
    return VIDEO_ID_RE.test(id) ? id : null;
  }

  function videoIdFromUrl(raw) {
    if (!raw) return null;
    try {
      const url = new URL(raw, location.origin);
      const host = url.hostname.toLowerCase();
      if (host === "youtu.be" || host === "www.youtu.be") {
        return validVideoId(url.pathname.split("/").filter(Boolean)[0]);
      }
      if (url.pathname === "/watch") {
        return validVideoId(url.searchParams.get("v"));
      }
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts[0] === "shorts" || parts[0] === "live" || parts[0] === "embed") {
        return validVideoId(parts[1]);
      }
    } catch {}
    return null;
  }

  function currentVideoId() {
    const fromLocation = videoIdFromUrl(location.href);
    if (fromLocation) return fromLocation;

    // On a YouTube Music playlist/album page the URL may not contain the
    // current video id. The player bar still links to the playing song.
    const playerBar = document.querySelector("ytmusic-player-bar");
    if (!playerBar) return null;
    const links = playerBar.querySelectorAll('a[href*="/watch?v="], a[href*="watch?"]');
    for (const link of links) {
      const id = videoIdFromUrl(link.href);
      if (id) return id;
    }
    return null;
  }

  function getTrackUrl() {
    const id = currentVideoId();
    if (!id) return null;
    const musicHost = String(location.hostname || "").toLowerCase() === "music.youtube.com";
    return `https://${musicHost ? "music.youtube.com" : "www.youtube.com"}/watch?v=${encodeURIComponent(id)}`;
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

  function matchesMusic(host) {
    return host === "music.youtube.com";
  }

  function matchesYoutube(host) {
    const normalized = String(host || "").replace(/^www\./, "");
    return normalized === "youtube.com" || normalized === "m.youtube.com" || normalized === "youtu.be";
  }

  function register(id, label, matches) {
    const registry = (window.__collabfmSiteRegistry = window.__collabfmSiteRegistry || []);
    let site = registry.find((item) => item.id === id);
    if (!site) {
      site = { id, label, matches };
      registry.push(site);
    }
    site.metadata = { getPlayerMetadata, enrichMetadata };
  }

  register("youtube-music", "YouTube Music", matchesMusic);
  register("youtube", "YouTube", matchesYoutube);
})();
