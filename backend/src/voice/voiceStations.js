import { MAIN_STATION_ID } from "../radio/pcmRelayProtocol.js";

/** Station picker choices (autocomplete / listings). Shared by Discord and Fluxer bots. */
export function buildStationChoices(stationsPayload, query = "") {
  const q = String(query || "").trim().toLowerCase();
  const choices = [
    {
      name: "Main station (follow live DJ)",
      value: MAIN_STATION_ID,
    },
  ];

  for (const station of stationsPayload?.stations || []) {
    const name = station.isLive
      ? `${station.displayName} (live now)`
      : station.displayName;
    choices.push({
      name: String(name || "DJ").slice(0, 100),
      value: station.wsId,
    });
  }

  if (!q) return choices;
  return choices.filter((choice) => choice.name.toLowerCase().includes(q));
}

/** Resolve a picker value (station wsId or "main") into a station selection. */
export function resolveStationSelection(value, stationsPayload) {
  if (value === MAIN_STATION_ID) {
    return { ok: true, mode: "main", railId: null, label: "Main station" };
  }

  const match = (stationsPayload?.stations || []).find((station) => station.wsId === value);
  if (!match) {
    return { ok: false, error: "That DJ is not on stage right now." };
  }

  return {
    ok: true,
    mode: "dj",
    railId: match.wsId,
    label: match.displayName || "DJ",
  };
}

/**
 * Resolve free-form text (Fluxer prefix command `!station <name>`):
 * "main"/"0", a station list number, a station id, or part of a DJ name.
 */
export function resolveStationQuery(query, stationsPayload) {
  const raw = String(query || "").trim();
  const q = raw.toLowerCase();
  const stations = Array.isArray(stationsPayload?.stations) ? stationsPayload.stations : [];

  if (!q || q === "main" || q === "main station" || q === "live" || q === "0") {
    return { ok: true, mode: "main", railId: null, label: "Main station" };
  }

  if (/^\d+$/.test(q)) {
    const index = Number(q) - 1;
    const pick = stations[index];
    if (!pick) {
      return { ok: false, error: "There is no station with that number." };
    }
    return {
      ok: true,
      mode: "dj",
      railId: pick.wsId,
      label: pick.displayName || "DJ",
    };
  }

  const byId = stations.find((station) => station.wsId === raw);
  if (byId) {
    return { ok: true, mode: "dj", railId: byId.wsId, label: byId.displayName || "DJ" };
  }

  const byName =
    stations.find((station) => String(station.displayName || "").trim().toLowerCase() === q) ||
    stations.find((station) => String(station.displayName || "").toLowerCase().includes(q));
  if (byName) {
    return { ok: true, mode: "dj", railId: byName.wsId, label: byName.displayName || "DJ" };
  }

  const live = stations.find((station) => station.isLive);
  if (live && q === "live now") {
    return { ok: true, mode: "dj", railId: live.wsId, label: live.displayName || "DJ" };
  }

  return { ok: false, error: "That DJ is not on stage right now." };
}
