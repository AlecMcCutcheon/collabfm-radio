// audio-processor-worker.js — per-broadcaster PCM pacing rails → pcm_frame to main process

import { parentPort, workerData } from "node:worker_threads";

try {
  const noop = () => {};
  // @ts-ignore
  console.log = noop;
  // @ts-ignore
  console.info = noop;
  // @ts-ignore
  console.warn = noop;
} catch {}

const PCM_FRAME_BYTES = 3840;
const PCM_FRAME_MS = 20;

let runtimeConfig = {
  pcmMaxBufferMs: Number(workerData.PCM_MAX_BUFFER_MS || 4500),
  pcmMinBufferMs: Number(workerData.PCM_MIN_BUFFER_MS || 1500),
  pcmInitialBufferMs: Number(workerData.PCM_INITIAL_BUFFER_MS ?? 0),
  pcmUnderrunHoldMs: Number(workerData.PCM_UNDERRUN_HOLD_MS || 120),
  pcmRebufferMs: Number(workerData.PCM_REBUFFER_MS || 200),
};

function computeDerivedConfig() {
  const maxBufferMs = runtimeConfig.pcmMaxBufferMs;
  const minBufferMs = runtimeConfig.pcmMinBufferMs;
  const initialBufferMs = runtimeConfig.pcmInitialBufferMs;
  const underrunHoldMs = runtimeConfig.pcmUnderrunHoldMs;
  const rebufferMs = runtimeConfig.pcmRebufferMs;
  return {
    MAX_BUFFER_BYTES: PCM_FRAME_BYTES * Math.max(1, Math.floor(maxBufferMs / 20)),
    MIN_ADAPTIVE_BUFFER: PCM_FRAME_BYTES * Math.max(1, Math.floor(minBufferMs / 20)),
    MAX_ADAPTIVE_BUFFER: PCM_FRAME_BYTES * Math.max(150, Math.floor(maxBufferMs / 20) * 2),
    INITIAL_BUFFER_REQUIREMENT:
      initialBufferMs <= 0 ? 0 : PCM_FRAME_BYTES * Math.max(1, Math.floor(initialBufferMs / 20)),
    UNDERRUN_HOLD_FRAMES: Math.max(0, Math.floor(underrunHoldMs / 20)),
    REBUFFER_BYTES: PCM_FRAME_BYTES * Math.max(1, Math.floor(rebufferMs / 20)),
  };
}

let derived = computeDerivedConfig();

const rails = new Map();
let pacerTimer = null;
let pacerStartTs = 0;
let pacerTicks = 0;

function workerDebugLog(event, data = {}) {
  try {
    if (parentPort) {
      parentPort.postMessage({ type: "worker_log", event: `worker_${event}`, data });
    }
  } catch {}
}

function applyRuntimeConfig(next = {}) {
  if (next.pcmMaxBufferMs != null) {
    runtimeConfig.pcmMaxBufferMs = Number(next.pcmMaxBufferMs) || runtimeConfig.pcmMaxBufferMs;
  }
  if (next.pcmMinBufferMs != null) {
    runtimeConfig.pcmMinBufferMs = Number(next.pcmMinBufferMs) || runtimeConfig.pcmMinBufferMs;
  }
  derived = computeDerivedConfig();
  for (const rail of rails.values()) {
    rail.adaptiveBufferThreshold = derived.MAX_BUFFER_BYTES;
  }
  workerDebugLog("config_updated", {
    runtimeConfig,
    derived: { MAX_BUFFER_BYTES: derived.MAX_BUFFER_BYTES },
  });
}

function createRail(railId) {
  return {
    railId,
    pcmWriteRemainder: Buffer.alloc(0),
    adaptiveBufferThreshold: derived.MAX_BUFFER_BYTES,
    lastRealFrame: null,
    lastRealAudioTs: 0,
    underrunHoldRemaining: 0,
    started: false,
    rebuffering: false,
    underrunCount: 0,
    lastStatsTs: 0,
    lastPcmDebugTime: 0,
  };
}

function ensureRail(railId) {
  if (!railId) return null;
  if (!rails.has(railId)) {
    rails.set(railId, createRail(railId));
    workerDebugLog("rail_created", { railId });
  }
  return rails.get(railId);
}

function removeRail(railId) {
  if (!rails.has(railId)) return;
  rails.delete(railId);
  workerDebugLog("rail_removed", { railId });
}

function emitPcmFrame(rail, frame) {
  try {
    parentPort.postMessage({
      type: "pcm_frame",
      railId: rail.railId,
      data: Buffer.from(frame),
    });
  } catch {}
}

function pacerTick(rail) {
  try {
    const bufferLevel = rail.pcmWriteRemainder.length;

    // The start cushion applies once. Checking it on every tick made the pacer emit
    // silence whenever the buffer dipped below it, which is heard as a stutter.
    if (!rail.started) {
      if (derived.INITIAL_BUFFER_REQUIREMENT > 0 && bufferLevel < derived.INITIAL_BUFFER_REQUIREMENT) {
        emitPcmFrame(rail, Buffer.alloc(PCM_FRAME_BYTES));
        return;
      }
      rail.started = true;
    }

    // After a gap, wait for a small cushion again. Without this, one late chunk turns
    // into a run of silence frames and the listener hears a stutter.
    if (rail.rebuffering) {
      if (bufferLevel < derived.REBUFFER_BYTES) {
        emitPcmFrame(rail, Buffer.alloc(PCM_FRAME_BYTES));
        return;
      }
      rail.rebuffering = false;
    }

    let frame;

    if (bufferLevel >= PCM_FRAME_BYTES) {
      frame = rail.pcmWriteRemainder.subarray(0, PCM_FRAME_BYTES);
      rail.pcmWriteRemainder = rail.pcmWriteRemainder.subarray(PCM_FRAME_BYTES);
      rail.lastRealFrame = Buffer.from(frame);
      rail.underrunHoldRemaining = derived.UNDERRUN_HOLD_FRAMES;
      rail.lastRealAudioTs = Date.now();
    } else if (
      rail.lastRealFrame &&
      rail.underrunHoldRemaining > 0 &&
      rail.lastRealAudioTs > 0 &&
      Date.now() - rail.lastRealAudioTs < 5000
    ) {
      frame = rail.lastRealFrame;
      rail.underrunHoldRemaining--;
    } else {
      frame = Buffer.alloc(PCM_FRAME_BYTES);
      rail.underrunHoldRemaining = 0;
      rail.rebuffering = true;
      rail.underrunCount++;
    }

    emitPcmFrame(rail, frame);

    const statsNow = Date.now();
    if (statsNow - rail.lastStatsTs > 15000) {
      rail.lastStatsTs = statsNow;
      try {
        parentPort.postMessage({
          type: "pcm_stats",
          railId: rail.railId,
          bufferMs: Math.round(bufferLevel / 192),
          underruns: rail.underrunCount,
        });
      } catch {}
      rail.underrunCount = 0;
    }
  } catch (error) {
    workerDebugLog("pacer_error", { railId: rail.railId, error: error.message });
  }
}

// Anchor every tick to the wall clock. Adding 20 ms to a running counter let the
// pacer run a little fast, so the buffer drained and eventually underran.
function schedulePacerTick() {
  if (pacerTimer) return;
  const now = Date.now();
  if (!pacerStartTs) {
    pacerStartTs = now;
    pacerTicks = 0;
  }
  const target = pacerStartTs + (pacerTicks + 1) * PCM_FRAME_MS;
  const delay = Math.max(0, Math.min(PCM_FRAME_MS * 2, target - now));
  pacerTimer = setTimeout(() => {
    pacerTimer = null;
    pacerTicks++;
    // If the event loop stalled, move the anchor instead of bursting frames.
    if (Date.now() - (pacerStartTs + pacerTicks * PCM_FRAME_MS) > PCM_FRAME_MS * 2) {
      pacerStartTs = Date.now() - pacerTicks * PCM_FRAME_MS;
    }
    for (const rail of rails.values()) {
      pacerTick(rail);
    }
    schedulePacerTick();
  }, delay);
}

function startGlobalPacer() {
  if (pacerTimer) return;
  pacerStartTs = 0;
  pacerTicks = 0;
  schedulePacerTick();
  workerDebugLog("pacer_started", { railCount: rails.size });
}

function stopGlobalPacer() {
  if (pacerTimer) {
    clearTimeout(pacerTimer);
    pacerTimer = null;
  }
  pacerStartTs = 0;
  pacerTicks = 0;
  for (const railId of [...rails.keys()]) {
    removeRail(railId);
  }
  workerDebugLog("pacer_stopped");
}

function appendPcm(rail, dataBuffer) {
  rail.pcmWriteRemainder = rail.pcmWriteRemainder.length
    ? Buffer.concat([rail.pcmWriteRemainder, dataBuffer])
    : dataBuffer;

  const bufferLimit = Math.max(rail.adaptiveBufferThreshold, derived.MAX_BUFFER_BYTES);
  if (rail.pcmWriteRemainder.length > bufferLimit) {
    rail.pcmWriteRemainder = rail.pcmWriteRemainder.subarray(rail.pcmWriteRemainder.length - bufferLimit);
  }

  const now = Date.now();
  if (now - rail.lastPcmDebugTime > 10000) {
    workerDebugLog("pcm_data_received", {
      railId: rail.railId,
      chunkSize: dataBuffer.length,
      totalBufferSize: rail.pcmWriteRemainder.length,
    });
    rail.lastPcmDebugTime = now;
  }
}

function decodePcmPayload(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  if (raw && raw.type === "Buffer" && Array.isArray(raw.data)) return Buffer.from(raw.data);
  if (Array.isArray(raw)) return Buffer.from(raw);
  if (raw && typeof raw === "object" && raw.data) return Buffer.from(raw.data);
  return null;
}

parentPort.on("message", (message) => {
  try {
    switch (message.type) {
      case "start":
        startGlobalPacer();
        parentPort.postMessage({ type: "started" });
        break;

      case "stop":
        stopGlobalPacer();
        parentPort.postMessage({ type: "stopped" });
        break;

      case "ensure_rail":
        ensureRail(message.railId);
        break;

      case "remove_rail":
        removeRail(message.railId);
        break;

      case "update_config":
        applyRuntimeConfig(message.config || {});
        break;

      case "pcm_data": {
        const railId = message.railId;
        if (!railId) break;
        const rail = ensureRail(railId);
        const dataBuffer = decodePcmPayload(message.data);
        if (rail && dataBuffer?.length) {
          appendPcm(rail, dataBuffer);
        }
        break;
      }

      default:
        workerDebugLog("unknown_message_type", { type: message.type });
    }
  } catch (error) {
    workerDebugLog("message_error", { error: error.message, type: message.type });
  }
});

process.on("exit", () => {
  stopGlobalPacer();
});

workerDebugLog("worker_ready", { workerId: workerData.workerId, mode: "pcm-rail-pacer" });
