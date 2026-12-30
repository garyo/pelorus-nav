import { beforeEach, describe, expect, it, vi } from "vitest";
import type { onFix as OnFix, SandboxArrival } from "./route-sandbox";
import { VIBRATE_ARRIVAL, VIBRATE_PASS } from "./waypoint-chime-cues";

const route = {
  waypoints: [
    { lat: 42.35, lon: -71.05, name: "Alpha" },
    { lat: 42.36, lon: -71.05, name: "Bravo" },
    { lat: 42.37, lon: -71.05, name: "Charlie" },
  ],
  legIndex: 1,
  arrivalRadiusNM: 0.05,
  filterMode: "auto" as const,
};

const arrival = (json: string) => JSON.parse(json) as SandboxArrival;

describe("route sandbox", () => {
  let setRoute: (json: string) => void;
  let rawOnFix: typeof OnFix;
  let t = 0;
  /** One fix, `seconds` after the last; far enough apart to be taken as is. */
  const onFix = (
    lat: number,
    lon: number,
    sog: number,
    cog: number | null,
    seconds = 600,
  ) => {
    t += seconds * 1000;
    return rawOnFix(lat, lon, sog, cog, 5, t);
  };

  // A fresh module each time, as a new sandbox gets: it keeps the filter.
  beforeEach(async () => {
    vi.resetModules();
    ({ onFix: rawOnFix, setRoute } = await import("./route-sandbox"));
    t = 0;
    setRoute(JSON.stringify(route));
  });

  it("announces each waypoint once, then the arrival, then nothing", () => {
    expect(onFix(42.355, -71.05, 6, 0)).toBe("");
    expect(arrival(onFix(42.3601, -71.05, 6, 0))).toEqual({
      reached: "Bravo",
      next: "Charlie",
      legIndex: 2,
      vibrate: VIBRATE_PASS,
    });
    expect(onFix(42.3602, -71.05, 6, 0)).toBe("");
    expect(arrival(onFix(42.37005, -71.05, 6, 0))).toEqual({
      reached: "Charlie",
      next: null,
      legIndex: -1,
      vibrate: VIBRATE_ARRIVAL,
    });
    expect(onFix(42.3701, -71.05, 6, 0)).toBe("");
  });

  it("follows nothing once the route is cleared", () => {
    setRoute("");
    expect(onFix(42.3601, -71.05, 6, 0)).toBe("");
  });

  it("arrives on stopping at the last waypoint, not on a moment's zero speed", () => {
    setRoute(JSON.stringify({ ...route, legIndex: 2 }));
    const at = (sog: number, seconds: number) =>
      onFix(42.3695, -71.05, sog, 0, seconds);
    expect(at(3, 1)).toBe("");
    expect(at(0, 1)).toBe("");
    expect(at(3, 1)).toBe("");
    expect(at(0, 1)).toBe("");
    expect(at(0, 3)).toBe("");
    expect(arrival(at(0, 4)).reached).toBe("Charlie");
  });

  it("ignores the course of a receiver whose positions contradict it", () => {
    // North at 6 kn, the receiver reporting south: every waypoint ahead looks
    // astern, so inside the arrival circle it would count as reached.
    const MPS = 6 * (1852 / 3600);
    let lat = 42.35;
    let reachedAt: number | null = null;
    while (reachedAt === null && lat < 42.365) {
      lat += MPS / 111_111;
      if (onFix(lat, -71.05, 6, 180, 1)) reachedAt = lat;
    }
    expect(reachedAt).toBeCloseTo(42.36, 4);
  });
});
