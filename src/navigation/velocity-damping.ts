/**
 * Damps the displayed speed and course over ground while they are jumpy.
 *
 * A good receiver's speed and course are shown as they come, with no lag.
 * Some receivers send speeds that leap from fix to fix (a Dual XGPS on foot
 * dropped to zero and back while moving steadily), and speed derived from
 * positions that lurch does the same. While that happens, the readings move
 * toward the mean of the last several seconds, in proportion to how jumpy the
 * speed is. The course follows the speed's jumpiness: both come from the same
 * velocity, and a turn alone must not count as noise.
 *
 * Jumpiness is measured by reversals: how far the speed goes back on itself
 * from one fix to the next. Speeding up, stopping and slow wave surge have few,
 * so real changes show at once. Speed from positions is already filtered,
 * so its errors come as humps several seconds long with few reversals; there,
 * the spread of the speeds counts too. Both are discounted when the speeds
 * mostly run one way, and at higher speeds, where the same wobble matters less.
 */

import { circularInterpolate } from "./CourseSmoothing";

/** Span averaged when damping the receiver's own velocity... */
const RECEIVER_WINDOW_MS = 10_000;
/** ...and one derived from positions, whose errors last longer. */
const POSITIONS_WINDOW_MS = 15_000;
/** A gap between fixes longer than this starts over. */
const MAX_GAP_MS = 10_000;
/** Fewer fixes than this can't show whether the speed is jumpy. */
const MIN_SAMPLES = 4;
/** Jumpiness (knots) at which damping begins... */
const JUMPY_MIN_KN = 0.05;
/** ...and at which the window's mean is shown outright. */
const JUMPY_FULL_KN = 0.2;
/** Above this mean speed, those thresholds grow in proportion to it. */
const SCALE_ABOVE_KN = 5;

export interface Velocity {
  /** Speed over ground, knots, or null if unknown. */
  sog: number | null;
  /** Course over ground, degrees true, or null if unknown. */
  cog: number | null;
}

interface Sample {
  t: number;
  sog: number;
  cog: number | null;
}

export interface VelocityDamper {
  /** Add a fix's velocity; returns the one to show. `fromPositions` marks a
   *  velocity derived from positions in place of the receiver's own. */
  add(
    velocity: Velocity,
    timestampMs: number,
    fromPositions: boolean,
  ): Velocity;
  /** How strongly the last fix was damped: 0 = as is, 1 = the mean. */
  strength(): number;
  reset(): void;
}

function meanOf(values: number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/** Mean size of the speed's reversals: where it rises then falls, or falls
 *  then rises, the smaller of the two steps. */
function reversalKn(sogs: number[]): number {
  let sum = 0;
  for (let i = 1; i < sogs.length - 1; i++) {
    const before = sogs[i] - sogs[i - 1];
    const after = sogs[i + 1] - sogs[i];
    if (before * after < 0) sum += Math.min(Math.abs(before), Math.abs(after));
  }
  return sum / (sogs.length - 2);
}

function standardDeviation(values: number[], mean: number): number {
  return Math.sqrt(meanOf(values.map((v) => (v - mean) ** 2)));
}

/** 1 when the speeds end where they began, down to 0 when they only rise or
 *  only fall. */
function aimlessness(sogs: number[]): number {
  let travel = 0;
  for (let i = 1; i < sogs.length; i++) {
    travel += Math.abs(sogs[i] - sogs[i - 1]);
  }
  if (travel === 0) return 0;
  return 1 - Math.abs(sogs[sogs.length - 1] - sogs[0]) / travel;
}

/** How strongly to damp these speeds, 0 to 1. */
function dampingStrength(
  sogs: number[],
  mean: number,
  fromPositions: boolean,
): number {
  const reversal = reversalKn(sogs);
  const wobble = fromPositions
    ? Math.max(reversal, standardDeviation(sogs, mean))
    : reversal;
  const jumpy =
    (wobble * aimlessness(sogs)) / Math.max(1, mean / SCALE_ABOVE_KN);
  const strength = (jumpy - JUMPY_MIN_KN) / (JUMPY_FULL_KN - JUMPY_MIN_KN);
  return Math.max(0, Math.min(1, strength));
}

/** Course of the summed velocities, so faster fixes count for more; null when
 *  none has a course. */
function meanCourseDeg(samples: Sample[]): number | null {
  let east = 0;
  let north = 0;
  for (const { sog, cog } of samples) {
    if (cog === null) continue;
    const rad = (cog * Math.PI) / 180;
    east += sog * Math.sin(rad);
    north += sog * Math.cos(rad);
  }
  if (east === 0 && north === 0) return null;
  return ((Math.atan2(east, north) * 180) / Math.PI + 360) % 360;
}

export function createVelocityDamper(): VelocityDamper {
  let samples: Sample[] = [];
  let strength = 0;

  const reset = (): void => {
    samples = [];
    strength = 0;
  };

  return {
    add({ sog, cog }, timestampMs, fromPositions): Velocity {
      if (sog === null) {
        reset();
        return { sog, cog };
      }
      const last = samples[samples.length - 1];
      if (last !== undefined) {
        const dt = timestampMs - last.t;
        if (dt === 0) samples.pop();
        else if (dt < 0 || dt > MAX_GAP_MS) reset();
      }
      samples.push({ t: timestampMs, sog, cog });
      const windowMs = fromPositions ? POSITIONS_WINDOW_MS : RECEIVER_WINDOW_MS;
      samples = samples.filter((s) => timestampMs - s.t <= windowMs);
      if (samples.length < MIN_SAMPLES) {
        strength = 0;
        return { sog, cog };
      }

      const sogs = samples.map((s) => s.sog);
      const mean = meanOf(sogs);
      strength = dampingStrength(sogs, mean, fromPositions);
      if (strength === 0) return { sog, cog };

      const meanCog = meanCourseDeg(samples);
      return {
        sog: sog + strength * (mean - sog),
        // A false drop to zero speed has no course of its own.
        cog:
          cog === null || meanCog === null
            ? meanCog
            : circularInterpolate(cog, meanCog, strength),
      };
    },
    strength: () => strength,
    reset,
  };
}
