import { describe, expect, it } from "vitest";
import {
  courseFrom,
  createStopTimer,
  routeAdvance,
  STOPPED_AFTER_MS,
} from "./route-advance";

const north = [
  { lat: 42.35, lon: -71.05 },
  { lat: 42.36, lon: -71.05 },
  { lat: 42.37, lon: -71.05 },
];
const RADIUS = 0.05;

describe("routeAdvance", () => {
  it("stays short of the target", () => {
    expect(routeAdvance(42.355, -71.05, 0, false, north, 1, RADIUS)).toBe(
      "stay",
    );
  });

  it("moves on inside the arrival radius only once the target is abeam", () => {
    expect(routeAdvance(42.3596, -71.05, 0, false, north, 1, RADIUS)).toBe(
      "stay",
    );
    expect(routeAdvance(42.36005, -71.05, 0, false, north, 1, RADIUS)).toBe(
      "next",
    );
  });

  it("moves on once the target is passed abeam, well off it", () => {
    expect(routeAdvance(42.3601, -71.06, 0, false, north, 1, RADIUS)).toBe(
      "next",
    );
  });

  it("finishes only on reaching the last waypoint", () => {
    expect(routeAdvance(42.3701, -71.06, 0, false, north, 2, RADIUS)).toBe(
      "stay",
    );
    expect(routeAdvance(42.3699, -71.05, 0, false, north, 2, RADIUS)).toBe(
      "stay",
    );
    expect(routeAdvance(42.37005, -71.05, 0, false, north, 2, RADIUS)).toBe(
      "finish",
    );
  });

  it("finishes on stopping by the last waypoint, not on losing the course", () => {
    const short = (stopped: boolean, leg: number) =>
      routeAdvance(
        42.3599 + (leg - 1) / 100,
        -71.05,
        null,
        stopped,
        north,
        leg,
        RADIUS,
      );
    expect(short(false, 2)).toBe("stay");
    expect(short(true, 2)).toBe("finish");
    expect(short(true, 1)).toBe("stay");
  });
});

describe("courseFrom", () => {
  it("drops the course when all but stopped", () => {
    expect(courseFrom(0.2, 90)).toBeNull();
    expect(courseFrom(null, 90)).toBeNull();
    expect(courseFrom(5, 90)).toBe(90);
    expect(courseFrom(5, null)).toBeNull();
  });
});

describe("createStopTimer", () => {
  it("reports a stop once the course has been missing long enough", () => {
    const timer = createStopTimer();
    expect(timer.add(90, 0)).toBe(false);
    expect(timer.add(null, 1000)).toBe(false);
    expect(timer.add(null, 1000 + STOPPED_AFTER_MS - 1)).toBe(false);
    expect(timer.add(null, 1000 + STOPPED_AFTER_MS)).toBe(true);
    expect(timer.add(90, 20_000)).toBe(false);
  });

  it("starts over on a course between, or a clock set back", () => {
    const timer = createStopTimer();
    timer.add(null, 10_000);
    timer.add(90, 15_000);
    expect(timer.add(null, 18_000)).toBe(false);
    expect(timer.add(null, 5_000)).toBe(false);
    expect(timer.add(null, 5_000 + STOPPED_AFTER_MS)).toBe(true);
  });
});
