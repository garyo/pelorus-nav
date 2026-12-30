/**
 * Keeps the native side's copy of the active route current (the Android
 * background service, or the iOS location plugin), so it can chime as
 * waypoints are passed while the app is frozen (see route-sandbox.ts). Sends
 * the route and leg whenever either changes, and nothing — clearing the
 * native copy — when not following a route, when the waypoint chime is
 * turned off, or when the position comes from a source only the frozen app
 * can read. `onFollowing` hears whether the native side follows a route by
 * the device's own GPS, which must then keep running in the background (a
 * Bluetooth GPS the native side reads itself, and needs no device GPS).
 */

import { Capacitor } from "@capacitor/core";
import { BackgroundGPS, type RouteWatchSource } from "../plugins/BackgroundGPS";
import { getSettings, onSettingsChange } from "../settings";
import type {
  ActiveNavigationManager,
  ActiveNavigationState,
} from "./ActiveNavigation";
import type { FilterMode } from "./GPSQualityDetector";
import type { SandboxRoute } from "./route-sandbox";

/**
 * Where the service reads positions for a GPS source: the device's own GPS,
 * or the Bluetooth serial receiver's stream. Null for sources that reach only
 * the app (Signal K, the BLE pod, the simulator), which freeze with it.
 */
export function routeWatchSource(gpsSource: string): RouteWatchSource | null {
  if (gpsSource === "capacitor-gps") return "device";
  if (gpsSource === "bt-spp") return "serial";
  return null;
}

/** The route the service should follow for `state`, or null for none. */
export function sandboxRouteFor(
  state: ActiveNavigationState,
  chime: boolean,
  arrivalRadiusNM: number,
  filterMode: FilterMode,
): SandboxRoute | null {
  if (!chime || state.type !== "route") return null;
  return {
    waypoints: state.route.waypoints.map(({ lat, lon, name }) => ({
      lat,
      lon,
      name,
    })),
    legIndex: state.legIndex,
    arrivalRadiusNM,
    filterMode,
  };
}

/**
 * The leg the native side reached on the app's route, when it is further
 * along than the app; null otherwise (another route, or none).
 */
export function nativeLegAhead(
  state: ActiveNavigationState,
  native: SandboxRoute | null,
): number | null {
  if (!native || state.type !== "route") return null;
  const mine = state.route.waypoints;
  const same =
    mine.length === native.waypoints.length &&
    mine.every((wp, i) => {
      const other = native.waypoints[i];
      return (
        wp.lat === other.lat &&
        wp.lon === other.lon &&
        (wp.name ?? "") === (other.name ?? "")
      );
    });
  return same && native.legIndex > state.legIndex ? native.legIndex : null;
}

/** How long a fix waits for the native side's route before advancing anyway. */
const CLAIM_TIMEOUT_MS = 2000;

export function startNativeRouteWatch(
  activeNav: ActiveNavigationManager,
  onFollowing: (following: boolean) => void,
): void {
  if (!Capacitor.isNativePlatform()) return;
  // What was last sent, compared by identity: the nav subscription fires on
  // every fix, and the route rarely changes.
  let sent: unknown[] | null = null;
  // While the native side's route is being claimed, the app's may be behind
  // it: sending it then would set the native side back.
  let claiming = false;
  const sync = () => {
    // Off screen the native side chimes, so it follows the route by itself:
    // an advance made here first would move it past a waypoint unannounced.
    if (claiming || (document.hidden && sent)) return;
    const state = activeNav.getState();
    const { waypointArrivalAlert, arrivalRadiusNM, gpsSource, gpsFilterMode } =
      getSettings();
    const source = routeWatchSource(gpsSource);
    const navigating = state.type !== "idle";
    const key = [
      navigating,
      state.type === "route" ? state.route : null,
      state.type === "route" ? state.legIndex : null,
      waypointArrivalAlert,
      arrivalRadiusNM,
      gpsFilterMode,
      source,
    ];
    if (sent?.every((v, i) => v === key[i])) return;
    sent = key;
    const route = source
      ? sandboxRouteFor(
          state,
          waypointArrivalAlert,
          arrivalRadiusNM,
          gpsFilterMode,
        )
      : null;
    BackgroundGPS.setRouteWatch({
      route,
      source: source ?? "device",
      navigating,
    }).then(
      () => onFollowing(route !== null && source === "device"),
      () => {
        // An older native shell without the method: no background chime.
      },
    );
  };
  activeNav.subscribe(sync);
  onSettingsChange(sync);

  // Back on screen: take chiming back from the native side, first catching
  // up on waypoints it passed meanwhile, before a fix can advance the route
  // here and announce one of them again.
  const claim = () => {
    claiming = true;
    const claimed = BackgroundGPS.claimRouteWatch().then(({ route }) => {
      const leg = nativeLegAhead(activeNav.getState(), route);
      if (leg !== null) activeNav.catchUpToLeg(leg);
    });
    const settled = Promise.race([
      claimed,
      new Promise((resolve) => setTimeout(resolve, CLAIM_TIMEOUT_MS)),
    ]).finally(() => {
      claiming = false;
      sync();
    });
    activeNav.holdAdvance(settled);
  };
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) claim();
  });
  claim();
}
