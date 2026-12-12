(function () {
  // Player bar shows "3:26 / 3:42" (or "1:02:03 / 1:05:00", and "-3:42" while counting down).
  const PLAYER_BAR_SELECTOR = "ytmusic-player-bar .time-info";
  const TIME_INFO_SELECTOR = ".time-info.style-scope.ytmusic-player-bar";

  function parseTimecode(raw) {
    const text = String(raw || "").trim();
    if (!text) return null;
    const match = text.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
    if (!match) return null;
    const hours = match[1] ? Number(match[1]) : 0;
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) return null;
    if (seconds > 59 || minutes > 59) return null;
    return ((hours * 60 + minutes) * 60 + seconds) * 1000;
  }

  function findTimeInfoElement() {
    return (
      document.querySelector(TIME_INFO_SELECTOR) ||
      document.querySelector(PLAYER_BAR_SELECTOR) ||
      document.querySelector(".time-info")
    );
  }

  function isPlaying() {
    try {
      if (navigator.mediaSession && navigator.mediaSession.playbackState) {
        return navigator.mediaSession.playbackState === "playing";
      }
    } catch {}
    return true;
  }

  function getTimeInfo() {
    try {
      const el = findTimeInfoElement();
      if (!el) return null;

      const text = String(el.textContent || "").trim();
      if (!text || text.length > 32) return null;

      const parts = text.split("/");
      if (parts.length !== 2) return null;

      const rawPosition = parts[0].trim();
      const rawDuration = parts[1].trim();
      if (!rawPosition || !rawDuration) return null;

      const durationMs = parseTimecode(rawDuration.replace(/^-/, ""));
      const parsedPosition = parseTimecode(rawPosition.replace(/^-/, ""));
      if (durationMs == null || parsedPosition == null || durationMs <= 0) return null;

      // A leading "-" means time remaining, not elapsed.
      const positionMs = rawPosition.startsWith("-")
        ? Math.max(0, durationMs - parsedPosition)
        : parsedPosition;

      return {
        positionMs: Math.round(Math.min(positionMs, durationMs)),
        durationMs: Math.round(durationMs),
        playing: isPlaying(),
        at: Date.now(),
      };
    } catch {
      return null;
    }
  }

  const registry = (window.__collabfmSiteRegistry = window.__collabfmSiteRegistry || []);
  const section = { getTimeInfo };
  const existing = registry.find((site) => site.id === "youtube-music");

  if (existing) {
    existing.timeInfo = section;
  } else {
    registry.push({
      id: "youtube-music",
      label: "YouTube Music",
      matches: (host) => host === "music.youtube.com",
      timeInfo: section,
    });
  }
})();
