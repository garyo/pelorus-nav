/**
 * Instrument HUD: large, high-visibility data display at top of screen.
 * Shows SOG and COG (or other instruments) in big readable text.
 * When active navigation is running, DTW and BRG cells are appended.
 */

import { instrumentLog } from "../diagnostics/instrumentLog";
import type {
  ActiveNavigationInfo,
  ActiveNavigationManager,
  ActiveNavigationState,
} from "../navigation/ActiveNavigation";
import type { NavigationData } from "../navigation/NavigationData";
import type { NavigationDataManager } from "../navigation/NavigationDataManager";
import type { Settings } from "../settings";
import { getSettings, onSettingsChange } from "../settings";
import { formatDurationShort, formatEventTime } from "../utils/format";
import { applyDeclination, bearingModeLabel } from "../utils/magnetic";
import {
  convertSpeed,
  formatDistanceShort,
  speedUnitLabel,
} from "../utils/units";

export interface InstrumentDef {
  id: string;
  label: string;
  shortLabel?: string;
  /** Extra CSS class added to the cell (e.g. for smaller text on string-valued cells). */
  cellClass?: string;
  format(
    data: NavigationData | null,
    settings: Settings,
  ): { value: string; unit: string };
}

export const INSTRUMENTS: Map<string, InstrumentDef> = new Map([
  [
    "sog",
    {
      id: "sog",
      label: "Speed over Ground",
      shortLabel: "SOG",
      format(data, settings) {
        if (!data || data.sog === null) {
          return { value: "--", unit: speedUnitLabel(settings.speedUnit) };
        }
        return {
          value: convertSpeed(data.sog, settings.speedUnit).toFixed(1),
          unit: speedUnitLabel(settings.speedUnit),
        };
      },
    },
  ],
  [
    "cog",
    {
      id: "cog",
      label: "Course over Ground",
      shortLabel: "COG",
      format(data, settings) {
        const mode = settings.bearingMode;
        const label = bearingModeLabel(mode);
        if (!data || data.cog === null) return { value: "--", unit: label };
        const display = applyDeclination(
          data.cog,
          mode,
          data.latitude,
          data.longitude,
        );
        return {
          value: `${Math.round(display).toString().padStart(3, "0")}\u00b0`,
          unit: label,
        };
      },
    },
  ],
]);

const NAV_INSTRUMENT_IDS = ["dtw", "brg", "vmg", "steer"];

export interface InstrumentHUDHandle {
  element: HTMLElement;
  setActiveNav(activeNav: ActiveNavigationManager): void;
  /** Register a callback invoked when user clicks a nav instrument cell (DTW/BRG). */
  onNavCellClick(callback: () => void): void;
  /** Register a callback invoked when the user taps the GPS status badge. */
  onGpsBadgeClick(callback: () => void): void;
}

export function createInstrumentHUD(
  navManager: NavigationDataManager,
): InstrumentHUDHandle {
  const container = document.createElement("div");
  container.className = "instrument-hud";

  // GPS status badge (corner): a dot that pings on each fix, flips to a clear
  // "NO GPS" state when fixes stop arriving (signal loss). Lives in the corner
  // of the instrument panel so it's visible on every theme, e-ink included.
  const gpsBadge = document.createElement("div");
  gpsBadge.className = "instrument-gps";
  const gpsDot = document.createElement("span");
  gpsDot.className = "instrument-gps-dot";
  // Low-battery marker for GPS devices that report charge in their stream
  // (e.g. Dual XGPS): hidden unless the device says it's nearly empty.
  const gpsBatt = document.createElement("span");
  gpsBatt.className = "instrument-gps-batt";
  gpsBatt.title = "GPS battery low";
  const gpsText = document.createElement("span");
  gpsText.className = "instrument-gps-text";
  gpsBadge.append(gpsDot, gpsBatt, gpsText);
  gpsBadge.title = "GPS settings";
  gpsBadge.setAttribute("role", "button");
  let gpsBadgeClickCallback: (() => void) | null = null;
  gpsBadge.addEventListener("click", (e) => {
    e.stopPropagation();
    gpsBadgeClickCallback?.();
  });

  let lastData: NavigationData | null = null;
  let navActive = false;
  let navCellClickCallback: (() => void) | null = null;

  // Each fixless state names what the user should check: NO GPS = no source
  // connected; NO DATA = source connected but silent (check the device);
  // NO FIX = sentences flowing, no valid fix yet (wait for satellites).
  const FIXLESS_LABEL = {
    "no-gps": "NO GPS",
    "no-data": "NO DATA",
    "no-fix": "NO FIX",
  } as const;

  // Hysteresis so a battery bouncing around the threshold under load
  // doesn't blink the marker: show below 10%, clear above 15%.
  let gpsBattLow = false;
  const updateGpsStatus = (stale: boolean) => {
    gpsBadge.dataset.conn = stale ? "bad" : "ok";
    gpsDot.textContent = stale ? "✕" : "●"; // ✕ / ●
    gpsText.textContent = stale
      ? FIXLESS_LABEL[navManager.fixlessState()]
      : "GPS";
    const batt = navManager.gpsBatteryInfo();
    if (stale || batt === null) gpsBattLow = false;
    else if (batt.fraction < 0.1) gpsBattLow = true;
    else if (batt.fraction > 0.15) gpsBattLow = false;
    gpsBadge.dataset.batt = gpsBattLow ? "low" : "";
  };

  /** Brief pulse on the dot for each received fix — a live "fix" cue. */
  const pingFix = () => {
    gpsDot.classList.remove("instrument-gps-ping");
    void gpsDot.offsetWidth; // restart the animation
    gpsDot.classList.add("instrument-gps-ping");
  };

  // Persistent cell references — update text instead of rebuilding DOM
  type CellRef = {
    valuEl: HTMLSpanElement;
    unitEl: HTMLSpanElement;
    def: InstrumentDef;
  };
  let baseCells: CellRef[] = [];
  let navCells: CellRef[] = [];
  let navGroup: HTMLDivElement | null = null;
  let nextWpEl: HTMLDivElement | null = null;
  let nextWpNameEl: HTMLSpanElement | null = null;
  let nextWpTtgEl: HTMLSpanElement | null = null;
  let nextWpDestEl: HTMLSpanElement | null = null;
  let nextWpDestText: Text | null = null;
  let nextWpEtaEl: HTMLSpanElement | null = null;
  let activeNavRef: ActiveNavigationManager | null = null;

  /** Rebuild DOM structure (only when cell config or nav active state changes). */
  const rebuildStructure = () => {
    container.innerHTML = "";
    baseCells = [];
    navCells = [];
    navGroup = null;
    nextWpEl = null;
    nextWpNameEl = null;
    nextWpDestEl = null;
    const s = getSettings();
    const baseIds = s.instrumentCells;

    for (let i = 0; i < baseIds.length; i++) {
      const def = INSTRUMENTS.get(baseIds[i]);
      if (!def) continue;
      const { cell, valuEl, unitEl } = buildCell(def, i > 0, lastData, s);
      baseCells.push({ valuEl, unitEl, def });
      container.appendChild(cell);
    }

    if (navActive) {
      navGroup = document.createElement("div");
      navGroup.className = "instrument-nav-group";
      navGroup.style.cursor = "pointer";
      navGroup.addEventListener("click", () => {
        if (navCellClickCallback) navCellClickCallback();
      });
      // Full-width caption strip: next waypoint name on the left, distance
      // to the route's destination on the right. Hidden when neither
      // applies (unnamed goto target).
      nextWpEl = document.createElement("div");
      nextWpEl.className = "instrument-next-wp";
      // Name and time to it travel together: the name gives way to an
      // ellipsis, the time never does.
      const nextWpNextEl = document.createElement("span");
      nextWpNextEl.className = "instrument-next-wp-next";
      nextWpNameEl = document.createElement("span");
      nextWpNameEl.className = "instrument-next-wp-name";
      nextWpTtgEl = document.createElement("span");
      nextWpTtgEl.className = "instrument-next-wp-ttg";
      nextWpNextEl.append(nextWpNameEl, nextWpTtgEl);
      nextWpDestEl = document.createElement("span");
      nextWpDestEl.className = "instrument-next-wp-dest";
      nextWpDestText = document.createTextNode("");
      nextWpEtaEl = document.createElement("span");
      nextWpEtaEl.className = "instrument-next-wp-eta";
      nextWpDestEl.append(nextWpDestText, nextWpEtaEl);
      nextWpEl.append(nextWpNextEl, nextWpDestEl);
      navGroup.appendChild(nextWpEl);
      // Row containing DTW / BRG / VMG / STEER. Sized smaller than the
      // primary SOG/COG row.
      const navRow = document.createElement("div");
      navRow.className = "instrument-nav-row";
      for (let i = 0; i < NAV_INSTRUMENT_IDS.length; i++) {
        const def = INSTRUMENTS.get(NAV_INSTRUMENT_IDS[i]);
        if (!def) continue;
        const { cell, valuEl, unitEl } = buildCell(def, i > 0, lastData, s);
        cell.classList.add("instrument-cell--nav");
        navCells.push({ valuEl, unitEl, def });
        navRow.appendChild(cell);
      }
      navGroup.appendChild(navRow);
      container.appendChild(navGroup);
    }
    // Re-attach the GPS badge (innerHTML reset above removed it) and refresh
    // the freshly-built cells for the current freshness state.
    container.appendChild(gpsBadge);
    updateGpsStatus(navManager.isFixStale());
    updateValues();
  };

  /** Update just the text content of existing cells (cheap, no DOM rebuild). */
  const updateValues = () => {
    const s = getSettings();
    // On GPS signal loss, fixes stop arriving and the last one would otherwise
    // linger forever (e.g. frozen at 40 kn in a tunnel). Treat a stale fix as
    // no data so every motion/nav cell reads "--".
    const data =
      navManager.isFixStale() || !lastData
        ? null
        : { ...lastData, ...navManager.getDisplayVelocity() };
    const shown: string[] = data ? [] : ["NO GPS"];
    for (const c of [...baseCells, ...navCells]) {
      const f = c.def.format(data, s);
      c.valuEl.textContent = f.value;
      c.unitEl.textContent = f.unit;
      shown.push(`${c.def.shortLabel ?? c.def.label} ${f.value} ${f.unit}`);
    }
    if (
      nextWpEl &&
      nextWpNameEl &&
      nextWpTtgEl &&
      nextWpDestText &&
      nextWpEtaEl
    ) {
      const info = activeNavRef?.getInfo() ?? null;
      const name = info?.nextWaypointName ?? null;
      // Dest distance is position-derived, so blank it on a stale fix just
      // like the DTW cell.
      const dest = data ? (info?.destDistanceNM ?? null) : null;
      nextWpNameEl.textContent = name ? `Next: ${name}` : "";
      const ttg = data && info ? waypointTtg(info) : null;
      showTime(nextWpTtgEl, ttg);
      nextWpDestText.data =
        dest != null ? `Dest: ${formatDistanceShort(dest, s.speedUnit)}` : "";
      showTime(nextWpEtaEl, dest != null ? destEta(info) : null);
      nextWpEl.style.display =
        name || ttg !== null || dest != null ? "" : "none";
      // The caption as read, with the separators CSS draws between its parts.
      const toNext = [nextWpNameEl.textContent, nextWpTtgEl.textContent];
      const toDest = [nextWpDestText.data, nextWpEtaEl.textContent];
      shown.push(
        ...[
          toNext.filter(Boolean).join(" · "),
          toDest.filter(Boolean).join(" / "),
        ].filter(Boolean),
      );
    }
    instrumentLog.record(shown.join(" | "));
  };

  navManager.subscribe((data) => {
    lastData = data;
    updateValues();
    updateGpsStatus(false);
    pingFix();
  });

  // Re-evaluate freshness even when no fixes arrive, so a dropped link flips
  // the badge to "NO GPS" and blanks the motion cells rather than freezing.
  window.setInterval(() => {
    const stale = navManager.isFixStale();
    updateGpsStatus(stale);
    if (stale) updateValues();
  }, 1000);

  const applyVisibility = (s: Settings) => {
    container.style.display = s.showInstrumentHUD ? "flex" : "none";
  };
  applyVisibility(getSettings());

  // Only `instrumentCells` changes which cells exist — everything else
  // (units, bearing mode, etc.) just changes formatted text, handled by
  // updateValues(). Settings commit ~8×/s during slider drags, so a full
  // rebuild must be reserved for actual structure changes.
  let lastInstrumentCells = getSettings().instrumentCells;
  const instrumentCellsChanged = (cells: readonly string[]): boolean =>
    cells.length !== lastInstrumentCells.length ||
    cells.some((id, i) => id !== lastInstrumentCells[i]);

  onSettingsChange((s) => {
    applyVisibility(s);
    if (instrumentCellsChanged(s.instrumentCells)) {
      lastInstrumentCells = s.instrumentCells;
      rebuildStructure();
    } else {
      updateValues();
    }
  });

  rebuildStructure();

  return {
    element: container,
    onNavCellClick(callback: () => void) {
      navCellClickCallback = callback;
    },
    onGpsBadgeClick(callback: () => void) {
      gpsBadgeClickCallback = callback;
    },
    setActiveNav(activeNav: ActiveNavigationManager) {
      activeNavRef = activeNav;
      const onNavChange = (_info: unknown, state: ActiveNavigationState) => {
        const active = state.type !== "idle";
        if (active !== navActive) {
          navActive = active;
          rebuildStructure();
        }
        // Refresh the next-wp caption even when active didn't change
        // (e.g. advancing legs within an active route).
        updateValues();
      };
      activeNav.subscribe(onNavChange);
      if (activeNav.getState().type !== "idle") {
        navActive = true;
        rebuildStructure();
        updateValues();
      }
    },
  };
}

function buildCell(
  def: InstrumentDef,
  bordered: boolean,
  data: NavigationData | null,
  settings: Settings,
): { cell: HTMLDivElement; valuEl: HTMLSpanElement; unitEl: HTMLSpanElement } {
  const cell = document.createElement("div");
  cell.className = "instrument-cell";
  if (bordered) cell.classList.add("instrument-cell--bordered");
  if (def.cellClass) cell.classList.add(def.cellClass);

  const label = document.createElement("span");
  label.className = "instrument-label";
  label.title = def.label;
  label.textContent = def.shortLabel ?? def.label;

  const valueRow = document.createElement("div");
  valueRow.className = "instrument-value-row";

  const formatted = def.format(data, settings);

  const valuEl = document.createElement("span");
  valuEl.className = "instrument-value";
  valuEl.textContent = formatted.value;

  const unitEl = document.createElement("span");
  unitEl.className = "instrument-unit";
  unitEl.textContent = formatted.unit;

  // Meta column to the right of the digits: label on top, unit on bottom.
  const meta = document.createElement("div");
  meta.className = "instrument-meta";
  meta.append(label, unitEl);

  valueRow.append(valuEl, meta);
  cell.append(valueRow);
  return { cell, valuEl, unitEl };
}

/** A time for the HUD; `provisional` while its average speed is (see
 *  ActiveNavigationInfo.timesProvisional). */
interface TimeText {
  text: string;
  provisional: boolean;
}

/** Show a time, or hide its element when null. A provisional time gets a
 *  "~" and a muted style, so a time from a few seconds of speed isn't read
 *  as firm. */
function showTime(el: HTMLElement, time: TimeText | null): void {
  el.hidden = time === null;
  el.textContent = time ? `${time.provisional ? "~" : ""}${time.text}` : "";
  el.classList.toggle("instrument-time--provisional", !!time?.provisional);
}

/**
 * "25m": time to the active waypoint at the passage-average closing speed,
 * or "--" before that average exists or while not closing on the waypoint.
 */
function waypointTtg(info: ActiveNavigationInfo): TimeText {
  if (info.ttgWaypointMs == null) return { text: "--", provisional: false };
  return {
    text: formatDurationShort(info.ttgWaypointMs),
    provisional: info.timesProvisional,
  };
}

/**
 * "2:32 PM": arrival at the route's destination at the passage-average
 * speed, or "--" before that average exists.
 */
function destEta(info: ActiveNavigationInfo | null): TimeText {
  if (info?.ttgDestMs == null) return { text: "--", provisional: false };
  const now = new Date();
  return {
    text: formatEventTime(new Date(now.getTime() + info.ttgDestMs), now),
    provisional: info.timesProvisional,
  };
}
