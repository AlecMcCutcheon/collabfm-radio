import { useEffect, useRef, useState } from "react";
import type { TrackTimeInfo } from "../types/api";

interface TrackProgressBarProps {
  timeInfo?: TrackTimeInfo;
  /** Changes when the track changes, so a new song resets the bar at once. */
  trackId?: string;
  className?: string;
}

interface Anchor {
  positionMs: number;
  durationMs: number;
  playing: boolean;
  /** performance.now() when this sample was anchored. */
  wall: number;
}

interface Correction {
  /** Displayed position minus the new sample, eased back to 0. */
  offsetMs: number;
  startWall: number;
  durationMs: number;
}

const CORRECTION_MS = 400;
const HARD_JUMP_MS = 1500;
const PAINT_INTERVAL_MS = 100;

function clampPosition(value: number, durationMs: number): number {
  return Math.min(Math.max(value, 0), durationMs);
}

function estimateAt(anchor: Anchor | null, wall: number): number {
  if (!anchor) return 0;
  const advanced = anchor.playing ? wall - anchor.wall : 0;
  return clampPosition(anchor.positionMs + advanced, anchor.durationMs);
}

function correctionAt(correction: Correction | null, wall: number): number {
  if (!correction) return 0;
  const progress = (wall - correction.startWall) / correction.durationMs;
  if (progress >= 1) return 0;
  return correction.offsetMs * (1 - Math.max(progress, 0));
}

export function formatProgressTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function TrackProgressBar({ timeInfo, trackId, className = "" }: TrackProgressBarProps) {
  const anchorRef = useRef<Anchor | null>(null);
  const correctionRef = useRef<Correction | null>(null);
  const fillRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<string | undefined>(trackId);
  const sampleAtRef = useRef<number | null>(null);
  const paintedRef = useRef<{ positionMs: number; durationMs: number }>({
    positionMs: -1,
    durationMs: -1,
  });
  const [label, setLabel] = useState<{ positionMs: number; durationMs: number }>({
    positionMs: 0,
    durationMs: timeInfo?.durationMs ?? 0,
  });

  // Re-anchor on every new sample, and ease small corrections instead of jumping.
  useEffect(() => {
    if (!timeInfo) return;
    const durationMs = Number(timeInfo.durationMs);
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    if (sampleAtRef.current === timeInfo.at) return;

    const wall = performance.now();
    const targetPosition = clampPosition(Number(timeInfo.positionMs) || 0, durationMs);
    const previous = anchorRef.current;
    const displayedNow = estimateAt(previous, wall) + correctionAt(correctionRef.current, wall);
    const trackChanged = trackRef.current !== trackId;
    const drift = targetPosition - displayedNow;

    anchorRef.current = {
      positionMs: targetPosition,
      durationMs,
      playing: timeInfo.playing === true,
      wall,
    };

    if (!previous || trackChanged || Math.abs(drift) > HARD_JUMP_MS) {
      correctionRef.current = null;
    } else if (Math.abs(drift) > 50) {
      correctionRef.current = {
        offsetMs: -drift,
        startWall: wall,
        durationMs: CORRECTION_MS,
      };
    } else {
      correctionRef.current = null;
    }

    trackRef.current = trackId;
    sampleAtRef.current = timeInfo.at;

    if (fillRef.current) {
      fillRef.current.style.width = `${(targetPosition / durationMs) * 100}%`;
    }
  }, [timeInfo, trackId]);

  // Paint the bar every frame without re-rendering React; the label only changes per half second.
  useEffect(() => {
    let frame = 0;
    let lastPaint = 0;

    const paint = (now: number) => {
      frame = requestAnimationFrame(paint);
      const anchor = anchorRef.current;
      if (!anchor) return;
      if (now - lastPaint < PAINT_INTERVAL_MS) return;
      lastPaint = now;

      const correction = correctionRef.current;
      const position = clampPosition(
        estimateAt(anchor, now) + correctionAt(correction, now),
        anchor.durationMs,
      );
      if (correction && now - correction.startWall >= correction.durationMs) {
        correctionRef.current = null;
      }

      if (fillRef.current) {
        fillRef.current.style.width = `${(position / anchor.durationMs) * 100}%`;
      }

      const painted = paintedRef.current;
      const moved = Math.abs(position - painted.positionMs) >= 500;
      if (moved || painted.durationMs !== anchor.durationMs) {
        paintedRef.current = { positionMs: position, durationMs: anchor.durationMs };
        setLabel({ positionMs: position, durationMs: anchor.durationMs });
      }
    };

    frame = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(frame);
  }, []);

  const durationSeconds = Math.max(0, Math.round(label.durationMs / 1000));
  const positionSeconds = Math.min(durationSeconds, Math.max(0, Math.round(label.positionMs / 1000)));

  return (
    <div className={className}>
      <div
        className="h-1.5 w-full overflow-hidden rounded-full bg-gray-600/70"
        role="progressbar"
        aria-label="Track progress"
        aria-valuemin={0}
        aria-valuemax={durationSeconds}
        aria-valuenow={positionSeconds}
        aria-valuetext={`${formatProgressTime(label.positionMs)} of ${formatProgressTime(label.durationMs)}`}
      >
        <div ref={fillRef} className="h-full rounded-full bg-radio-green" style={{ width: "0%" }} />
      </div>
      <p className="mt-1 text-[11px] tabular-nums text-gray-400">
        {formatProgressTime(label.positionMs)} / {formatProgressTime(label.durationMs)}
      </p>
    </div>
  );
}
