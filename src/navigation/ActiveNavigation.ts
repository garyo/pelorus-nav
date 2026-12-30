/**
 * Active navigation state machine.
 * Manages "go to waypoint" and "follow route" modes,
 * computing bearing and distance to the current target on each GPS tick.
 */

import { getAllRoutes, getAllWaypoints } from "../data/db";
import type { Route, Waypoint } from "../data/Route";
import type { StandaloneWaypoint } from "../data/Waypoint";
import { logUiAction } from "../diagnostics/uiActionLog";
import { getSettings } from "../settings";
import {
  bearingDelta,
  haversineDistanceNM,
  initialBearingDeg,
  pathDistanceNM,
} from "../utils/coordinates";
import type { NavigationData } from "./NavigationData";
import type { NavigationDataManager } from "./NavigationDataManager";
import { courseFrom, createStopTimer, routeAdvance } from "./route-advance";
import {
  CORRIDOR_FLOOR_NM,
  distanceToLegNM,
  type JoinFix,
  pickJoinLeg,
  suggestReverse,
} from "./route-join";
import { closingSpeedKn, type SpeedAverage } from "./speed-average";
import { waypointReached } from "./waypoint-passing";

const STORAGE_KEY = "pelorus-nav-active-nav";

/** Below this average closing speed on a waypoint no time to it is offered:
 *  the vessel is drifting, stopped, or sailing away, and the ETA would be
 *  nonsense. */
const MIN_CLOSING_KN = 0.5;
const MS_PER_HOUR = 3_600_000;
/** Course over ground, or null when unknown or the vessel is all but still. */
function courseOf(data: NavigationData): number | null {
  return courseFrom(data.sog, data.cog ?? data.heading);
}

/** Serializable form of active navigation state for localStorage. */
type PersistedNavState =
  | { type: "idle" }
  | { type: "goto"; waypointId: string }
  | { type: "route"; routeId: string; legIndex: number };

/**
 * Pick the leg to resume after a restart, trusting persisted passage progress.
 *
 * Keep the persisted leg when the vessel is plausibly still on it — within a
 * corridor of the leg segment — and otherwise scan *forward* to the first
 * remaining leg whose corridor contains the vessel (it may have progressed
 * while the app was down; auto-advance still converges from there). Only
 * when the vessel is near none of the remaining legs did the restart move it
 * somewhere unrelated to its persisted progress — e.g. the dev simulator
 * resetting the boat to its start position on reload — and only then is the
 * leg re-derived from scratch (pickJoinLeg). A persisted leg of 0 (still
 * approaching the route's first waypoint) has no corridor to test and goes
 * straight to that re-derivation.
 */
export function resolveRestoredLeg(
  vesselLat: number,
  vesselLon: number,
  route: Route,
  persistedLeg: number,
  arrivalRadiusNM: number,
  cog: number | null = null,
): number {
  const count = route.waypoints.length;
  const corridorNM = Math.max(CORRIDOR_FLOOR_NM, 2 * arrivalRadiusNM);
  if (
    Number.isInteger(persistedLeg) &&
    persistedLeg >= 1 &&
    persistedLeg < count
  ) {
    for (let leg = persistedLeg; leg < count; leg++) {
      const from = route.waypoints[leg - 1];
      const to = route.waypoints[leg];
      if (distanceToLegNM(vesselLat, vesselLon, from, to) <= corridorNM) {
        return leg;
      }
    }
  }
  return pickJoinLeg({ lat: vesselLat, lon: vesselLon, cog }, route, {
    arrivalRadiusNM,
  }).legIndex;
}

/** " from 42.35252,-71.02816 cog 95", or "" without a fix — for the action log. */
function describeFix(fix: JoinFix | null): string {
  if (!fix) return "";
  const cog = fix.cog === null ? "-" : String(Math.round(fix.cog));
  return ` from ${fix.lat.toFixed(5)},${fix.lon.toFixed(5)} cog ${cog}`;
}

/** Pure computation — extract for testing. */
export function computeNavigation(
  vesselLat: number,
  vesselLon: number,
  targetLat: number,
  targetLon: number,
): { bearingDeg: number; distanceNM: number } {
  return {
    bearingDeg: initialBearingDeg(vesselLat, vesselLon, targetLat, targetLon),
    distanceNM: haversineDistanceNM(vesselLat, vesselLon, targetLat, targetLon),
  };
}

export type ActiveNavigationState =
  | { type: "idle" }
  | { type: "goto"; waypoint: StandaloneWaypoint | Waypoint }
  | { type: "route"; route: Route; legIndex: number };

export interface ActiveNavigationInfo {
  bearingDeg: number;
  distanceNM: number;
  targetName: string;
  targetLat: number;
  targetLon: number;
  /** Velocity made good toward the target, in knots. null when COG/SOG unknown. */
  vmgKn: number | null;
  /** Signed bearing correction (target − COG) in (−180, +180]. null when COG unknown. */
  steerDeg: number | null;
  /** Name of the waypoint currently being navigated to (the active target). */
  nextWaypointName: string | null;
  /**
   * Distance to the route's final waypoint (via the remaining legs), in NM.
   * Equals distanceNM on the final leg; null in goto mode, where the target
   * is the destination.
   */
  destDistanceNM: number | null;
  /**
   * Time to the active target at the passage-average closing speed, ms.
   * null with no average yet (first 30 s of fixes) or when not closing.
   */
  ttgWaypointMs: number | null;
  /** Time to the route's final waypoint, ms. null in goto mode, or as above. */
  ttgDestMs: number | null;
  /**
   * True while the average speed behind the times is provisional (see
   * speed-average.ts): settling after a speed change, or its window not yet
   * full after a start or a GPS gap. The HUD marks the times as such.
   */
  timesProvisional: boolean;
}

export type ActiveNavCallback = (
  info: ActiveNavigationInfo | null,
  state: ActiveNavigationState,
) => void;

/**
 * The vessel reached (or passed) a waypoint: an automatic route-leg
 * advance, or arrival at a temporary "Navigate to here" target.
 */
export interface ArrivalEvent {
  /** null for a goto target. */
  route: Route | null;
  waypoint: Waypoint;
  /** Index of `waypoint` in the route. */
  index: number;
  /** The new target, or null when `waypoint` was the last one. */
  next: Waypoint | null;
  /** When the fix that reached it was taken (ms epoch): fixes buffered while
   *  the app was frozen arrive late, all at once. */
  fixTime: number;
}

export type ArrivalListener = (event: ArrivalEvent) => void;

export class ActiveNavigationManager {
  private state: ActiveNavigationState = { type: "idle" };
  private listeners: ActiveNavCallback[] = [];
  private arrivalListeners: ArrivalListener[] = [];
  private reverseListeners: Array<(route: Route) => void> = [];
  private navManager: NavigationDataManager;
  private lastInfo: ActiveNavigationInfo | null = null;
  /**
   * Set when restore() resumed a persisted route leg with no GPS fix on hand
   * to validate it. The first fix re-runs resolveRestoredLeg; any explicit
   * leg change in the meantime clears it (the user's choice supersedes).
   */
  private pendingRestoreLegCheck = false;
  /** Fixes don't advance the route until this settles (holdAdvance). */
  private advanceHold: Promise<void> | null = null;
  /**
   * Set when startRoute() ran with no fix on hand and fell back to leg 1.
   * The first fix picks the leg properly (pickJoinLeg); any explicit leg
   * change in the meantime clears it.
   */
  private pendingJoinCheck = false;
  private readonly stopTimer = createStopTimer();

  constructor(navManager: NavigationDataManager) {
    this.navManager = navManager;
    this.navManager.subscribe(this.onGPSUpdate);
  }

  private readonly onGPSUpdate = (data: NavigationData): void => {
    const course = courseOf(data);
    const stopped = this.stopTimer.add(course, data.timestamp);
    if (this.state.type === "idle") return;

    // A route started before any fix: choose the leg now, from this fix,
    // before the target computation and auto-advance run against it.
    if (this.state.type === "route" && this.pendingJoinCheck) {
      this.pendingJoinCheck = false;
      const fix = {
        lat: data.latitude,
        lon: data.longitude,
        cog: data.cog ?? data.heading ?? null,
      };
      const route = this.state.route;
      const choice = pickJoinLeg(fix, route, {
        arrivalRadiusNM: getSettings().arrivalRadiusNM,
      });
      logUiAction(
        `nav route join on first fix (leg ${choice.legIndex}, ${choice.reason})${describeFix(fix)}`,
      );
      if (choice.legIndex !== this.state.legIndex) {
        this.state = { ...this.state, legIndex: choice.legIndex };
        this.persist();
      }
      this.maybeSuggestReverse(route, fix);
    }

    // A restored leg awaiting its first fix: validate it now, before this
    // tick's target computation and auto-advance run against it.
    if (this.state.type === "route" && this.pendingRestoreLegCheck) {
      this.pendingRestoreLegCheck = false;
      const resolved = resolveRestoredLeg(
        data.latitude,
        data.longitude,
        this.state.route,
        this.state.legIndex,
        getSettings().arrivalRadiusNM,
        data.cog ?? data.heading ?? null,
      );
      if (resolved !== this.state.legIndex) {
        this.state = { ...this.state, legIndex: resolved };
        this.persist();
      }
    }

    const target = this.getTarget();
    if (!target) return;

    const result = computeNavigation(
      data.latitude,
      data.longitude,
      target.lat,
      target.lon,
    );

    this.lastInfo = {
      bearingDeg: result.bearingDeg,
      distanceNM: result.distanceNM,
      targetName: target.name || "Target",
      targetLat: target.lat,
      targetLon: target.lon,
      ...this.deriveCourseInfo(result.bearingDeg, data),
      nextWaypointName: this.getNextWaypointName(),
      ...this.deriveRemaining(result.bearingDeg, result.distanceNM, data),
    };

    // A temporary goto target is done with on arrival: report it and stop,
    // so the target can be cleaned up. Other goto targets keep guiding —
    // a COB position or a saved waypoint is still wanted once reached.
    if (
      this.state.type === "goto" &&
      "temporary" in this.state.waypoint &&
      this.state.waypoint.temporary &&
      waypointReached(
        data.latitude,
        data.longitude,
        course,
        target,
        getSettings().arrivalRadiusNM,
        stopped,
      )
    ) {
      // Subscribers must see the goto state before it ends: the target's
      // cleanup keys on having been told about it.
      this.notify();
      this.emitArrival({
        route: null,
        waypoint: this.state.waypoint,
        index: 0,
        next: null,
        fixTime: data.timestamp,
      });
      this.stop();
      return;
    }

    // Route mode: advance on reaching the target or on passing it (see
    // waypoint-passing.ts); the final waypoint ends the route only when reached.
    if (this.state.type === "route") {
      const route = this.state.route;
      const nextIndex = this.state.legIndex + 1;
      const isLastWaypoint = nextIndex >= route.waypoints.length;
      const advance =
        this.advanceHold === null &&
        routeAdvance(
          data.latitude,
          data.longitude,
          course,
          stopped,
          route.waypoints,
          this.state.legIndex,
          getSettings().arrivalRadiusNM,
        ) !== "stay";

      if (advance) {
        const reached = route.waypoints[this.state.legIndex];
        if (!isLastWaypoint) {
          this.state = {
            type: "route",
            route,
            legIndex: nextIndex,
          };
          this.persist();
          this.emitArrival({
            route,
            waypoint: reached,
            index: nextIndex - 1,
            next: route.waypoints[nextIndex],
            fixTime: data.timestamp,
          });
          // Recompute for new target
          const newTarget = this.getTarget();
          if (newTarget) {
            const newResult = computeNavigation(
              data.latitude,
              data.longitude,
              newTarget.lat,
              newTarget.lon,
            );
            this.lastInfo = {
              bearingDeg: newResult.bearingDeg,
              distanceNM: newResult.distanceNM,
              targetName: newTarget.name || "Target",
              targetLat: newTarget.lat,
              targetLon: newTarget.lon,
              ...this.deriveCourseInfo(newResult.bearingDeg, data),
              nextWaypointName: this.getNextWaypointName(),
              ...this.deriveRemaining(
                newResult.bearingDeg,
                newResult.distanceNM,
                data,
              ),
            };
          }
        } else {
          // Arrived at final waypoint
          this.emitArrival({
            route,
            waypoint: reached,
            index: this.state.legIndex,
            next: null,
            fixTime: data.timestamp,
          });
          this.stop();
          return;
        }
      }
    }

    this.notify();
  };

  /** VMG and steer correction, from the same COG and SOG the HUD shows. */
  private deriveCourseInfo(
    bearingDeg: number,
    data: NavigationData,
  ): { vmgKn: number | null; steerDeg: number | null } {
    const { sog, cog: shownCog } = this.navManager.getDisplayVelocity();
    const cog = shownCog ?? data.heading;
    if (cog == null) return { vmgKn: null, steerDeg: null };
    const steer = bearingDelta(bearingDeg, cog);
    const vmg = sog !== null ? sog * Math.cos((steer * Math.PI) / 180) : null;
    return { vmgKn: vmg, steerDeg: steer };
  }

  /**
   * Distance and time to the route's end, plus time to the active target.
   * Times use the passage-average speed (see speed-average.ts): the current
   * leg at the average speed made good toward the target, the legs beyond
   * it at the plain average speed, since their bearings differ from the
   * present course. Times are null with no average yet; not closing on the
   * target leaves no time to it, and the route's end is then timed past it
   * (ttgDestPastTargetMs).
   */
  private deriveRemaining(
    bearingDeg: number,
    distanceNM: number,
    data: NavigationData,
  ): {
    destDistanceNM: number | null;
    ttgWaypointMs: number | null;
    ttgDestMs: number | null;
    timesProvisional: boolean;
  } {
    const destDistanceNM = this.destDistanceNM(distanceNM);
    const avg = this.navManager.getSpeedAverage();
    const closing = avg ? closingSpeedKn(avg, bearingDeg) : 0;
    if (avg === null || closing < MIN_CLOSING_KN) {
      return {
        destDistanceNM,
        ttgWaypointMs: null,
        ttgDestMs: avg ? this.ttgDestPastTargetMs(avg, data) : null,
        timesProvisional: avg?.provisional ?? false,
      };
    }
    const ttgWaypointMs = (distanceNM / closing) * MS_PER_HOUR;
    const ttgDestMs =
      destDistanceNM === null
        ? null
        : ttgWaypointMs +
          ((destDistanceNM - distanceNM) / avg.speedKn) * MS_PER_HOUR;
    return {
      destDistanceNM,
      ttgWaypointMs,
      ttgDestMs,
      timesProvisional: avg.provisional,
    };
  }

  /**
   * Time to the route's end for a vessel not closing on its target: one
   * that has left the target astern, short of passing it, and is making for
   * the waypoint after. The route is then timed from that waypoint as it
   * otherwise is from the target. Null when not closing on it either.
   */
  private ttgDestPastTargetMs(
    avg: SpeedAverage,
    data: NavigationData,
  ): number | null {
    if (this.state.type !== "route") return null;
    const beyond = this.state.route.waypoints.slice(this.state.legIndex + 1);
    const next = beyond[0];
    if (!next) return null;
    const { latitude: lat, longitude: lon } = data;
    const closing = closingSpeedKn(
      avg,
      initialBearingDeg(lat, lon, next.lat, next.lon),
    );
    if (closing < MIN_CLOSING_KN) return null;
    const toNextNM = haversineDistanceNM(lat, lon, next.lat, next.lon);
    return (
      (toNextNM / closing + pathDistanceNM(beyond) / avg.speedKn) * MS_PER_HOUR
    );
  }

  /**
   * Distance to the destination: for a route, vessel→target plus the legs
   * beyond it; for a goto, the target itself. null when not navigating.
   */
  private destDistanceNM(targetDistNM: number): number | null {
    if (this.state.type === "goto") return targetDistNM;
    if (this.state.type !== "route") return null;
    const remaining = this.state.route.waypoints.slice(this.state.legIndex);
    return targetDistNM + pathDistanceNM(remaining);
  }

  /** Name of the waypoint currently being navigated to. */
  private getNextWaypointName(): string | null {
    const target = this.getTarget();
    return target?.name ?? null;
  }

  private getTarget(): { lat: number; lon: number; name: string } | null {
    switch (this.state.type) {
      case "goto":
        return this.state.waypoint;
      case "route": {
        const wp = this.state.route.waypoints[this.state.legIndex];
        return wp ?? null;
      }
      default:
        return null;
    }
  }

  startGoto(waypoint: StandaloneWaypoint | Waypoint): void {
    logUiAction(`nav goto ${waypoint.name || "(unnamed)"}`);
    this.clearPendingChecks();
    this.state = { type: "goto", waypoint };
    this.persist();
    this.recompute();
  }

  startRoute(route: Route, startLeg?: number): void {
    if (route.waypoints.length < 2) return;
    const fix = this.joinFix();
    const { leg, reason } =
      startLeg === undefined
        ? this.pickStartLeg(route)
        : { leg: startLeg, reason: "chosen" };
    // The fix behind the choice, so a field report can replay it.
    logUiAction(
      `nav route ${route.name || "(unnamed)"} (leg ${leg}, ${reason})${describeFix(fix)}`,
    );
    this.clearPendingChecks();
    this.pendingJoinCheck = startLeg === undefined && fix === null;
    this.state = { type: "route", route, legIndex: leg };
    this.persist();
    this.recompute();
    // Offer to reverse a route the course runs against — after the state is
    // set, so a listener that reverses and restarts sees a consistent manager.
    if (startLeg === undefined && fix) this.maybeSuggestReverse(route, fix);
  }

  private maybeSuggestReverse(route: Route, fix: JoinFix): void {
    const opts = { arrivalRadiusNM: getSettings().arrivalRadiusNM };
    if (suggestReverse(fix, route, opts)) {
      for (const fn of this.reverseListeners) fn(route);
    }
  }

  private clearPendingChecks(): void {
    this.pendingRestoreLegCheck = false;
    this.pendingJoinCheck = false;
  }

  private joinFix(): JoinFix | null {
    const data = this.navManager.getLastData();
    return data
      ? {
          lat: data.latitude,
          lon: data.longitude,
          cog: courseOf(data),
        }
      : null;
  }

  /** Pick the initial leg from current GPS, falling back to leg 1 if unknown. */
  private pickStartLeg(route: Route): { leg: number; reason: string } {
    const fix = this.joinFix();
    if (!fix) return { leg: 1, reason: "no fix" };
    const choice = pickJoinLeg(fix, route, {
      arrivalRadiusNM: getSettings().arrivalRadiusNM,
    });
    return { leg: choice.legIndex, reason: choice.reason };
  }

  stop(): void {
    if (this.state.type !== "idle") logUiAction("nav stop");
    this.clearPendingChecks();
    this.state = { type: "idle" };
    this.lastInfo = null;
    this.persist();
    this.notify();
  }

  /** The navigated route was deleted — navigation to it must not survive. */
  noteRouteDeleted(routeId: string): void {
    if (this.state.type === "route" && this.state.route.id === routeId) {
      this.stop();
    }
  }

  /**
   * The navigated route was edited and saved — steer to the new geometry.
   * Waypoints may have moved, been inserted, or deleted, so the old leg
   * index is meaningless; re-derive the target from the current position
   * exactly as when starting fresh on the route.
   */
  noteRouteEdited(route: Route): void {
    if (this.state.type !== "route" || this.state.route.id !== route.id) {
      return;
    }
    if (route.waypoints.length < 2) {
      this.stop();
      return;
    }
    logUiAction(`nav route re-targeted after edit (${route.name || "?"})`);
    this.clearPendingChecks();
    this.state = {
      type: "route",
      route,
      legIndex: this.pickStartLeg(route).leg,
    };
    this.persist();
    this.recompute();
  }

  /** The goto target waypoint was deleted — navigation to it must not survive. */
  noteWaypointDeleted(waypointId: string): void {
    if (
      this.state.type === "goto" &&
      "id" in this.state.waypoint &&
      this.state.waypoint.id === waypointId
    ) {
      this.stop();
    }
  }

  /**
   * Don't advance the route on fixes until `until` settles: the native side
   * may have followed it further while the app was away (native-route-watch),
   * and a fix seen here first would announce a waypoint already announced.
   */
  holdAdvance(until: Promise<unknown>): void {
    const hold: Promise<void> = until
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (this.advanceHold === hold) this.advanceHold = null;
      });
    this.advanceHold = hold;
  }

  /**
   * Catch up to `legIndex`, reached on the route while the app was away,
   * without announcing the waypoints passed: they were announced then. Past
   * the last waypoint, the route is finished.
   */
  catchUpToLeg(legIndex: number): void {
    if (this.state.type !== "route" || legIndex <= this.state.legIndex) return;
    logUiAction(`nav route caught up to leg ${legIndex} from the background`);
    if (legIndex >= this.state.route.waypoints.length) {
      this.stop();
      return;
    }
    this.clearPendingChecks();
    this.state = { ...this.state, legIndex };
    this.persist();
    this.recompute();
  }

  /** Jump to a specific leg by waypoint index (legIndex=N targets waypoint[N]). */
  setLeg(index: number): void {
    if (this.state.type !== "route") return;
    if (index < 0 || index >= this.state.route.waypoints.length) return;
    this.clearPendingChecks();
    this.state = { ...this.state, legIndex: index };
    this.persist();
    this.recompute();
  }

  nextLeg(): void {
    if (this.state.type !== "route") return;
    const next = this.state.legIndex + 1;
    if (next < this.state.route.waypoints.length) {
      this.clearPendingChecks();
      this.state = { ...this.state, legIndex: next };
      this.persist();
      this.recompute();
    }
  }

  prevLeg(): void {
    if (this.state.type !== "route") return;
    if (this.state.legIndex > 0) {
      this.clearPendingChecks();
      this.state = { ...this.state, legIndex: this.state.legIndex - 1 };
      this.persist();
      this.recompute();
    }
  }

  getState(): ActiveNavigationState {
    return this.state;
  }

  getInfo(): ActiveNavigationInfo | null {
    return this.lastInfo;
  }

  subscribe(callback: ActiveNavCallback): void {
    this.listeners.push(callback);
  }

  /**
   * Automatic leg advances only — reaching or passing a waypoint under way.
   * A user jumping legs by hand (setLeg/nextLeg) is not an arrival.
   */
  onArrival(callback: ArrivalListener): void {
    this.arrivalListeners.push(callback);
  }

  /**
   * Route navigation started on a route whose direction runs against the
   * vessel's course (see suggestReverse). The listener decides what to do —
   * typically offer to reverse the route and start again.
   */
  onReverseSuggested(callback: (route: Route) => void): void {
    this.reverseListeners.push(callback);
  }

  private emitArrival(event: ArrivalEvent): void {
    for (const fn of this.arrivalListeners) fn(event);
  }

  unsubscribe(callback: ActiveNavCallback): void {
    const idx = this.listeners.indexOf(callback);
    if (idx >= 0) this.listeners.splice(idx, 1);
  }

  private notify(): void {
    for (const fn of this.listeners) {
      fn(this.lastInfo, this.state);
    }
  }

  private recompute(): void {
    const data = this.navManager.getLastData();
    if (data) {
      this.onGPSUpdate(data);
    } else {
      // No GPS data yet — notify with target info but no computed nav
      const target = this.getTarget();
      if (target) {
        this.lastInfo = {
          bearingDeg: 0,
          distanceNM: 0,
          targetName: target.name || "Target",
          targetLat: target.lat,
          targetLon: target.lon,
          vmgKn: null,
          steerDeg: null,
          nextWaypointName: this.getNextWaypointName(),
          destDistanceNM: this.destDistanceNM(0),
          ttgWaypointMs: null,
          ttgDestMs: null,
          timesProvisional: false,
        };
      }
      this.notify();
    }
  }

  /** Restore persisted navigation state from localStorage + IndexedDB. */
  async restore(): Promise<void> {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as PersistedNavState;
      if (saved.type === "goto") {
        const waypoints = await getAllWaypoints();
        const wp = waypoints.find((w) => w.id === saved.waypointId);
        if (wp) {
          this.state = { type: "goto", waypoint: wp };
          this.recompute();
        } else {
          // Waypoint was deleted — clear persisted state
          this.persist();
        }
      } else if (saved.type === "route") {
        const routes = await getAllRoutes();
        const route = routes.find((r) => r.id === saved.routeId);
        if (route && route.waypoints.length >= 2) {
          // Resume the persisted leg rather than re-deriving from scratch —
          // on a route that doubles back, re-deriving (pickStartLeg) would
          // re-target an already-passed outbound waypoint mid-passage. The
          // persisted leg is validated against a GPS fix by resolveRestoredLeg
          // (see its contract): here when a fix is already on hand, otherwise
          // on the first fix via pendingRestoreLegCheck. That validation is
          // what catches a restart that moved the vessel away from its
          // persisted progress — e.g. the dev simulator resetting the boat to
          // its start position on reload while the persisted legIndex still
          // points deep into the route. An out-of-range persisted index
          // (route shrank since it was saved) re-derives immediately.
          const persisted = saved.legIndex;
          const valid =
            Number.isInteger(persisted) &&
            persisted >= 0 &&
            persisted < route.waypoints.length;
          const data = this.navManager.getLastData();
          let legIndex: number;
          if (!valid) {
            legIndex = this.pickStartLeg(route).leg;
          } else if (data) {
            legIndex = resolveRestoredLeg(
              data.latitude,
              data.longitude,
              route,
              persisted,
              getSettings().arrivalRadiusNM,
              data.cog ?? data.heading ?? null,
            );
          } else {
            legIndex = persisted;
            this.pendingRestoreLegCheck = true;
          }
          this.state = { type: "route", route, legIndex };
          this.persist();
          this.recompute();
        } else {
          this.persist();
        }
      }
    } catch {
      // Ignore corrupt data
    }
  }

  private persist(): void {
    let saved: PersistedNavState;
    switch (this.state.type) {
      case "goto":
        saved = {
          type: "goto",
          waypointId:
            "id" in this.state.waypoint
              ? (this.state.waypoint as StandaloneWaypoint).id
              : "",
        };
        break;
      case "route":
        saved = {
          type: "route",
          routeId: this.state.route.id,
          legIndex: this.state.legIndex,
        };
        break;
      default:
        saved = { type: "idle" };
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
  }

  dispose(): void {
    this.navManager.unsubscribe(this.onGPSUpdate);
    this.listeners.length = 0;
    this.arrivalListeners.length = 0;
    this.reverseListeners.length = 0;
  }
}
