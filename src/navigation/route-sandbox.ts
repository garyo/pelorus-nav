/**
 * The route follower the native apps run while the app's WebView is frozen
 * in the background, to chime as each waypoint is passed: Android's service
 * evaluates it in a JavaScriptSandbox (the system WebView's engine in a
 * process of its own, with no page; RouteSandbox.kt), iOS in a
 * JavaScriptCore context (RouteSandbox.swift). It filters each fix and
 * decides with the app's own code, so a receiver whose speed and course the
 * app distrusts is distrusted here too; the app replays the buffered fixes
 * when it wakes and reaches the same leg.
 *
 * Bundled for both by `bun tools/build-route-sandbox.ts`, which exposes the
 * global `pelorusRoute`.
 */

import { GPSFilter } from "./GPSFilter";
import {
  type FilterMode,
  filterQuality,
  GPSQualityDetector,
} from "./GPSQualityDetector";
import type { NavigationData } from "./NavigationData";
import { courseFrom, createStopTimer, routeAdvance } from "./route-advance";
import { VIBRATE_ARRIVAL, VIBRATE_PASS } from "./waypoint-chime-cues";

export interface SandboxWaypoint {
  lat: number;
  lon: number;
  name: string;
}

export interface SandboxRoute {
  waypoints: SandboxWaypoint[];
  legIndex: number;
  arrivalRadiusNM: number;
  filterMode: FilterMode;
}

/** What the service announces: null `next` for arrival at the last waypoint. */
export interface SandboxArrival {
  reached: string;
  next: string | null;
  /** The leg now steered, for the service to resume from after a restart. */
  legIndex: number;
  vibrate: number[];
}

let route: SandboxRoute | null = null;

// These follow the receiver, not the route, so they outlast a change of route.
const filter = new GPSFilter();
const quality = new GPSQualityDetector();
const stopTimer = createStopTimer();

/** Follow `json` (a SandboxRoute), or nothing when it is empty. */
export function setRoute(json: string): void {
  route = json ? (JSON.parse(json) as SandboxRoute) : null;
}

/** Advance on one raw fix, taken at `timeMs`; returns a SandboxArrival as JSON, or "" for none. */
export function onFix(
  lat: number,
  lon: number,
  sogKn: number | null,
  cogDeg: number | null,
  accuracyM: number | null,
  timeMs: number,
): string {
  if (!route) return "";
  const raw: NavigationData = {
    latitude: lat,
    longitude: lon,
    sog: sogKn,
    cog: cogDeg,
    heading: null,
    accuracy: accuracyM,
    timestamp: timeMs,
    source: "native",
  };
  const q = filterQuality(route.filterMode, quality.onFix(raw).q);
  const fix = filter.filter(raw, q);
  const course = courseFrom(fix.sog, fix.cog);
  const step = routeAdvance(
    fix.latitude,
    fix.longitude,
    course,
    stopTimer.add(course, timeMs),
    route.waypoints,
    route.legIndex,
    route.arrivalRadiusNM,
  );
  if (step === "stay") return "";
  const reached = route.waypoints[route.legIndex];
  const next = step === "finish" ? null : route.waypoints[route.legIndex + 1];
  if (step === "finish") route = null;
  else route.legIndex++;
  const arrival: SandboxArrival = {
    reached: reached?.name ?? "",
    next: next ? next.name : null,
    legIndex: route ? route.legIndex : -1,
    vibrate: next ? VIBRATE_PASS : VIBRATE_ARRIVAL,
  };
  return JSON.stringify(arrival);
}
