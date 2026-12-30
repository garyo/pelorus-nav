import { describe, expect, it } from "vitest";
import { circularDistanceDeg } from "./CourseSmoothing";
import { createVelocityDamper } from "./velocity-damping";

/** A speed, heading east. */
const at = (sog: number | null) => ({ sog, cog: 90 });

/** Feed speeds one second apart; returns what would be shown. */
function run(sogs: number[], fromPositions = false): number[] {
  const damper = createVelocityDamper();
  return sogs.map(
    (s, i) =>
      damper.add({ sog: s, cog: 90 }, i * 1000, fromPositions).sog as number,
  );
}

const repeat = (pattern: number[], times: number): number[] =>
  Array.from({ length: times }, () => pattern).flat();

const spread = (v: number[]): number => Math.max(...v) - Math.min(...v);

describe("createVelocityDamper", () => {
  it("shows a steady speed, and a stop, as they come", () => {
    const sogs = [...repeat([6], 20), 5, 4, 3, 2, 1, 0, 0, 0];
    expect(run(sogs)).toEqual(sogs);
    expect(run(sogs, true)).toEqual(sogs);
  });

  it("shows a tack's dip in speed without lag", () => {
    const dip = [5.6, 5.2, 4.8, 4.4, 4, 3.6, 3.2, 3, 3.2, 3.4, 3.6, 3.8, 4];
    const sogs = [...repeat([6], 20), ...dip];
    run(sogs).forEach((shown, i) => {
      expect(shown).toBeCloseTo(sogs[i], 6);
    });
  });

  it("follows hard braking and acceleration that carry a little noise", () => {
    // Speeds from a drive with a Dual XGPS: 25 kn to a stop in 14 s, and off.
    const sogs = [
      25.5, 25.4, 25.5, 25.2, 24.4, 23.1, 23.0, 21.6, 19.8, 16.8, 13.2, 10.3,
      7.7, 6.2, 3.4, 1.5, 0, 0, 0, 0, 1.8, 2.1, 4.2, 7.4, 11, 14.9, 17.4, 18.7,
      19.4, 19.5, 19.5,
    ];
    run(sogs).forEach((shown, i) => {
      expect(Math.abs(shown - sogs[i])).toBeLessThan(0.3);
    });
  });

  it("follows the slow surge of waves", () => {
    const sogs = Array.from({ length: 60 }, (_, i) => 6 + Math.sin(i / 1.3));
    run(sogs).forEach((shown, i) => {
      expect(Math.abs(shown - sogs[i])).toBeLessThan(0.3);
    });
  });

  it("steadies a receiver that keeps dropping to zero", () => {
    const shown = run(repeat([2.5, 2.4, 0, 2.6, 2.5], 10)).slice(15);
    expect(spread(shown)).toBeLessThan(0.4);
    expect(shown[shown.length - 1]).toBeCloseTo(2, 0);
  });

  it("steadies slow humps only in speed derived from positions", () => {
    const sogs = Array.from(
      { length: 60 },
      (_, i) => 2.5 + 1.2 * Math.sin((2 * Math.PI * i) / 12),
    );
    expect(spread(run(sogs, true).slice(20))).toBeLessThan(1);
    expect(spread(run(sogs).slice(20))).toBeGreaterThan(2);
  });

  it("shows a stop within the window even after a jumpy spell", () => {
    const shown = run([...repeat([4, 8], 15), ...repeat([0], 16)]);
    expect(shown[shown.length - 1]).toBeCloseTo(0, 6);
  });

  it("returns to undamped once the speed settles", () => {
    const damper = createVelocityDamper();
    const sogs = [...repeat([4, 8], 10), ...repeat([6], 17)];
    sogs.forEach((s, i) => {
      damper.add(at(s), i * 1000, false);
      if (i === 19) expect(damper.strength()).toBe(1);
    });
    expect(damper.strength()).toBe(0);
  });

  it("starts over after a gap, a backward clock, no speed, or reset()", () => {
    const jumpy = () => {
      const damper = createVelocityDamper();
      repeat([4, 8], 10).forEach((s, i) => {
        damper.add(at(s), i * 1000, false);
      });
      return damper;
    };
    expect(jumpy().add(at(1), 60_000, false).sog).toBe(1);
    expect(jumpy().add(at(1), 0, false).sog).toBe(1);
    const silent = jumpy();
    expect(silent.add(at(null), 20_000, false).sog).toBe(null);
    expect(silent.add(at(1), 21_000, false).sog).toBe(1);
    const cleared = jumpy();
    cleared.reset();
    expect(cleared.add(at(1), 20_000, false).sog).toBe(1);
  });

  it("replaces a fix repeated at the same time", () => {
    const damper = createVelocityDamper();
    for (let i = 0; i < 10; i++) {
      damper.add(at(0), i * 1000, false);
      damper.add(at(5), i * 1000, false);
    }
    expect(damper.strength()).toBe(0);
  });

  it("steadies the course too, across north and through drops to zero", () => {
    const damper = createVelocityDamper();
    const cogs = [340, 20, null, 350, 10];
    for (let i = 0; i < 40; i++) {
      const cog = cogs[i % 5];
      const shown = damper.add(
        { sog: cog === null ? 0 : 2.5, cog },
        i * 1000,
        false,
      );
      if (i < 15) continue;
      expect(shown.cog).not.toBeNull();
      expect(circularDistanceDeg(shown.cog as number, 0)).toBeLessThan(8);
    }
  });

  it("shows a turn at steady speed without lag", () => {
    const damper = createVelocityDamper();
    for (let i = 0; i < 40; i++) {
      const cog = i < 20 ? 45 : Math.min(135, 45 + (i - 20) * 10);
      expect(damper.add({ sog: 6, cog }, i * 1000, false).cog).toBe(cog);
    }
  });

  it("has no course once stopped", () => {
    const damper = createVelocityDamper();
    let shown = damper.add({ sog: 4, cog: 90 }, 0, false);
    for (let i = 1; i < 40; i++) {
      const sog = i < 20 ? (i % 2 ? 8 : 4) : 0;
      shown = damper.add({ sog, cog: sog ? 90 : null }, i * 1000, false);
    }
    expect(shown).toEqual({ sog: 0, cog: null });
  });
});
