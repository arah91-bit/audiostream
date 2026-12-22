import { formatDuration, formatTimestamp } from './api';

export const MIN_PLAYBACK_SPEED = 0.5;
export const MAX_PLAYBACK_SPEED = 3;
export const SPEED_STEP = 0.05;

/**
 * Rounds and clamps a playback speed to `[0.5, 3]` at 0.01 precision to avoid
 * binary floating-point drift from repeated 0.05x steps.
 */
export function normalizePlaybackSpeed(speed: number): number {
  if (!Number.isFinite(speed)) return 1;
  const clamped = Math.max(MIN_PLAYBACK_SPEED, Math.min(MAX_PLAYBACK_SPEED, speed));
  return Math.round(clamped * 100) / 100;
}

/**
 * Steps `currentSpeed` by `delta` (e.g., `-0.05` or `+0.05`) and clamps to `[0.5, 3]`.
 */
export function stepPlaybackSpeed(currentSpeed: number, delta: number): number {
  return normalizePlaybackSpeed(currentSpeed + delta);
}

/**
 * Converts audio-timeline remaining seconds to wall-clock seconds at `speed`
 * when `adjustForSpeed` is enabled.
 */
export function adjustRemainingSeconds(
  remainingSeconds: number,
  speed: number,
  adjustForSpeed = true
): number {
  const safeRemaining = Number.isFinite(remainingSeconds) ? Math.max(0, remainingSeconds) : 0;
  if (!adjustForSpeed) return safeRemaining;
  const safeSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1;
  return safeRemaining / safeSpeed;
}

/**
 * Formats a remaining time readout (e.g., `-20:00`) adjusted for playback speed when enabled.
 */
export function formatRemainingTimestamp(
  remainingSeconds: number,
  speed: number,
  adjustForSpeed = true
): string {
  return `-${formatTimestamp(adjustRemainingSeconds(remainingSeconds, speed, adjustForSpeed))}`;
}

/**
 * Formats an individual chapter's duration, preserving seconds for chapters under one minute.
 */
export function formatChapterDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0m';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  return formatDuration(seconds);
}
