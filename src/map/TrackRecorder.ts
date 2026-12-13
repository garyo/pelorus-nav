/**
 * Records GPS track data to IndexedDB.
 * Subscribes to NavigationDataManager, throttles to 1pt/sec,
 * and skips points < 5m from the last recorded point.
 *
 * Survives page refresh: persists the active track ID in localStorage.
 * On start(), resumes the previous track; the first fix then either
 * continues it or, after a gap longer than GAP_THRESHOLD_MS, starts a new one.
 * Track meta is not saved until the first point arrives (avoids zero-point tracks).
 */

import { Capacitor } from "@capacitor/core";
import {
  appendTrackPoint,
  deleteTrack,
  getAllTrackMetas,
  getTrackPoints,
  replaceTrackPoints,
  saveTrackMeta,
} from "../data/db";
import {
  computeTrackAggregates,
  isTrivialTrack,
  type TrackMeta,
  type TrackPoint,
} from "../data/Track";
import { appErrorLog, formatErrorDetail } from "../diagnostics/errorLog";
import type { NavigationData } from "../navigation/NavigationData";
import type { NavigationDataManager } from "../navigation/NavigationDataManager";
import { smoothTrack } from "../navigation/RTSmoother";
import { BackgroundGPS } from "../plugins/BackgroundGPS";
import { getSettings, onSettingsChange } from "../settings";
import { haversineDistanceNM } from "../utils/coordinates";
import { diag } from "../utils/diag";
import { formatLocalDateTime } from "../utils/format";
import { generateUUID } from "../utils/uuid";
import { INTERRUPTION_NOTICE_MIN_MS } from "./backlog-notice";

/** Trace each recorded point to diag.log. Off in shipping builds; pairs with
 *  GPS_TRACE in NavigationDataManager when debugging a new GPS source. */
const REC_TRACE = false;

const MIN_INTERVAL_MS = 1000;
const MIN_MOVE_NM = 5 / 1852; // 5 meters in NM
const GAP_THRESHOLD_MS = 30 * 60 * 1000; // 30 minutes
/** Tracks shorter than this skip the Stop-time RTS post-processor —
 *  too few points for the smoother to add value. */
const MIN_POINTS_FOR_SMOOTHING = 20;
/**
 * Reject GPS fixes with accuracy worse than this (meters). On Android,
 * FusedLocationProvider can fall back to cell-tower / WiFi-derived
 * locations when the GPS chip is asleep or signal is poor; those fixes
 * arrive with accuracy in the hundreds of meters and are sometimes
 * kilometers off the true position. Real GPS fixes are typically <15 m
 * even in marginal conditions, so 30 m is a comfortable floor. Fixes
 * with no accuracy field are accepted (some sources don't report it).
 */
const MAX_ACCURACY_M = 30;
/**
 * Single-point glitch detector. When the GPS goes silent for a while
 * (reception loss in a marina, under a bridge, between buildings) and
 * then returns a fix far away from the last good one, that fix is often
 * wrong — the chip "refound itself" in the wrong spot. The next fix
 * usually returns to the real position. We reject the spurious one by
 * requiring that any implied speed above SUSPICIOUS_SPEED_KN must come
 * from a gap of at most MAX_GAP_FOR_HIGH_SPEED_MS.
 *
 * Tuned conservatively: a real sport boat at 25 kn with a 30 s gap
 * (its fixes were arriving fine) is *not* rejected. A 4 kn sailboat
 * with a 79 s gap and a 17 kn implied speed *is* — the matching
 * real-world incident: Track 2026-05-22 13_14.gpx, idx 2760.
 *
 * The detector targets a *single* outlier, so the caller passes
 * `alreadyRejected` to cap it at one rejection per gap (see onNavData): a
 * genuine glitch snaps back within one fix, so a second fix still displaced
 * from the held anchor is real movement and must be accepted. Without this,
 * a fast vessel with sparse fixes (passive mode, a 30 kn ferry) poisons the
 * anchor and every following fix is mis-flagged — the track dies at the first
 * gap and never recovers until the vessel slows below SUSPICIOUS_SPEED_KN.
 */
const MAX_GAP_FOR_HIGH_SPEED_MS = 30_000;
const SUSPICIOUS_SPEED_KN = 15;
const ACTIVE_TRACK_KEY = "pelorus-nav-active-track";

/**
 * Returns true if the new fix (relative to the last accepted fix and its
 * timestamp) looks like a single-point GPS glitch and should be skipped.
 * Pure — exported for testing.
 */
export function isGapGlitch(
  prevLat: number,
  prevLon: number,
  prevTimestampMs: number,
  newLat: number,
  newLon: number,
  newTimestampMs: number,
  alreadyRejected = false,
  maxGapMs = MAX_GAP_FOR_HIGH_SPEED_MS,
  maxSpeedKn = SUSPICIOUS_SPEED_KN,
): boolean {
  // Reject at most one fix per gap: a real glitch returns to the track within
  // one fix, so a second still-displaced fix is the vessel actually moving.
  if (alreadyRejected) return false;
  const dtMs = newTimestampMs - prevTimestampMs;
  if (dtMs <= maxGapMs) return false;
  const distNM = haversineDistanceNM(prevLat, prevLon, newLat, newLon);
  const speedKn = (distNM * 3600 * 1000) / dtMs;
  return speedKn > maxSpeedKn;
}

/** The meta fields the recorder measures; the user edits every other one. */
function measurements(
  meta: TrackMeta,
): Pick<TrackMeta, "pointCount" | "durationMs" | "totalDistanceNM"> {
  return {
    pointCount: meta.pointCount,
    durationMs: meta.durationMs,
    totalDistanceNM: meta.totalDistanceNM,
  };
}

type RecorderListener = () => void;

/** A resumed track's first fix came `gapMs` after its last stored point;
 *  `newTrack` when the gap split off a new track. */
export interface RecordingInterruption {
  gapMs: number;
  newTrack: boolean;
}
type InterruptionListener = (gap: RecordingInterruption) => void;

export class TrackRecorder {
  private readonly navManager: NavigationDataManager;
  private recording = false;
  private currentTrack: TrackMeta | null = null;
  /** True once the first point has been saved (and meta persisted). */
  private trackPersisted = false;
  /** Id of a just-stopped track whose closing meta write (or trivial-track
   *  delete) hasn't landed yet. The track manager's trivial-row cleanup must
   *  not treat the stale first-persist meta as an abandoned stub during this
   *  window — it would race the closing save and delete the whole track. */
  private closingTrackId: string | null = null;
  private lastRecordedTime = 0;
  private lastLat = 0;
  private lastLon = 0;
  /** True when the previous fix was rejected as a gap-glitch (caps it at one). */
  private glitchRejectedSinceAccept = false;
  /**
   * Latched after a failed IndexedDB write (quota exhaustion, corrupt DB);
   * cleared by the next successful save. Drives the "recording is failing
   * to save" banner via onRecordingChange.
   */
  private saveFailing = false;
  private listeners: RecorderListener[] = [];
  private navCallback: ((data: NavigationData) => void) | null = null;
  /**
   * In-flight tryResumeTrack(). onNavData awaits this before touching
   * currentTrack — without it, a GPS fix arriving during the resume's IDB
   * lookup creates a new track that resume then overwrites, leaving an
   * orphan zero-point meta in IDB.
   */
  private resumePromise: Promise<void> | null = null;
  /** True while ingestBacklog feeds fixes; per-fix listener/resume-key
   *  updates are held until it finishes. */
  private ingesting = false;
  /**
   * Last stored fix time of the track resumed at start(), until the first
   * fix after it reports the gap to onInterruption listeners. Null once
   * reported, for a fresh recording, and after a backlog ingest — the
   * backlog's own notice covers that hole.
   */
  private resumedLastTime: number | null = null;
  private interruptionListeners: InterruptionListener[] = [];

  constructor(navManager: NavigationDataManager) {
    this.navManager = navManager;
    // The native side keeps the device's location running only for a
    // recording from it: tell it when the source changes mid-recording.
    let source = getSettings().gpsSource;
    onSettingsChange((s) => {
      if (s.gpsSource === source) return;
      source = s.gpsSource;
      if (this.recording) this.setNativeRecordingDemand(true);
    });
  }

  /** See closingTrackId — non-null while a stop()'s final write is in flight. */
  closingId(): string | null {
    return this.closingTrackId;
  }

  isRecording(): boolean {
    return this.recording;
  }

  getCurrentTrack(): TrackMeta | null {
    return this.currentTrack;
  }

  /** True while track points are failing to reach IndexedDB. */
  isSaveFailing(): boolean {
    return this.saveFailing;
  }

  /**
   * The recorder's meta with any user edits folded back in. The track
   * manager panel can rename/recolor/refolder the actively-recording
   * track, so a blind write of the recorder's in-memory copy would
   * clobber those edits. The recorder owns only what it measures —
   * pointCount and the aggregates; every other field comes from the
   * stored copy. Cheap enough for its callers (a read per minute at most).
   */
  private async mergeWithStoredMeta(meta: TrackMeta): Promise<TrackMeta> {
    const stored = (await getAllTrackMetas()).find((m) => m.id === meta.id);
    if (!stored) return meta;
    return { ...stored, ...measurements(meta) };
  }

  /**
   * Latch the save-failure state and log the first failure to the
   * persistent error log. Latched so a whole passage of failing writes
   * produces one entry, not thousands; a successful save clears it.
   */
  private recordSaveError(err: unknown): void {
    if (this.saveFailing) return;
    this.saveFailing = true;
    appErrorLog.log(
      "track-recorder",
      "error",
      `track save failed: ${formatErrorDetail(err)}`,
    );
    this.notify();
  }

  private clearSaveError(): void {
    if (!this.saveFailing) return;
    this.saveFailing = false;
    appErrorLog.log("track-recorder", "diag", "track save recovered");
    this.notify();
  }

  start(): void {
    if (this.recording) return;
    this.recording = true;
    diag(
      "rec",
      `start (saved track ${localStorage.getItem(ACTIVE_TRACK_KEY) ? "present" : "none"})`,
    );
    this.resumePromise = this.tryResumeTrack();
    this.resumePromise.catch(console.error);
    this.navCallback = (data) => {
      this.onNavData(data).catch((err) => {
        console.error(err);
        this.recordSaveError(err);
      });
    };
    this.navManager.subscribe(this.navCallback);
    this.updateNativeNotification("Recording track");
    this.setNativeRecordingDemand(true);
    this.notify();
  }

  stop(): void {
    if (!this.recording) return;
    this.recording = false;
    diag("rec", "stop");
    if (this.navCallback) {
      this.navManager.unsubscribe(this.navCallback);
      this.navCallback = null;
    }
    // Snapshot the meta so the post-processor can run after we clear
    // the recording state — saves UI latency by not blocking the Stop.
    const closingTrack =
      this.currentTrack && this.trackPersisted ? this.currentTrack : null;
    // Drop trivially short tracks (1-2 points, <5 sec, or essentially
    // no movement) — almost always an accidental Record→Stop, not real
    // data. Saves the user from a manager full of "0 sec · 0.0 nm" rows.
    const trivial = closingTrack !== null && isTrivialTrack(closingTrack);
    this.closingTrackId = closingTrack ? closingTrack.id : null;
    // The write is deliberately not awaited (Stop stays instant), so listeners
    // that re-read the store — the track manager's refresh() — can run before
    // it commits and miss the track entirely. Notify again once it lands.
    if (closingTrack && !trivial) {
      this.mergeWithStoredMeta(closingTrack)
        .then((merged) => saveTrackMeta(merged))
        .catch(console.error)
        .finally(() => {
          this.closingTrackId = null;
          this.notify();
        });
    } else if (closingTrack && trivial) {
      deleteTrack(closingTrack.id)
        .catch(console.error)
        .finally(() => {
          this.closingTrackId = null;
          this.notify();
        });
    }
    this.currentTrack = null;
    this.trackPersisted = false;
    this.lastRecordedTime = 0;
    this.glitchRejectedSinceAccept = false;
    this.saveFailing = false;
    this.resumePromise = null;
    this.resumedLastTime = null;
    localStorage.removeItem(ACTIVE_TRACK_KEY);
    this.updateNativeNotification("Navigating");
    this.setNativeRecordingDemand(false);
    this.notify();

    if (
      closingTrack &&
      !trivial &&
      closingTrack.pointCount >= MIN_POINTS_FOR_SMOOTHING
    ) {
      this.postProcessTrack(closingTrack).catch(console.error);
    }
  }

  /**
   * One-shot RTS smoother + outlier rejection on a closed track. Loads
   * all points, smooths them with full past+future context, marks
   * outliers as `dropped`, preserves the originals as `rawLat/rawLon`,
   * writes the result back, and updates the meta. Runs in the
   * background after stop() returns; the panel re-renders via notify()
   * when complete.
   */
  private async postProcessTrack(meta: TrackMeta): Promise<void> {
    const points = await getTrackPoints(meta.id);
    if (points.length < MIN_POINTS_FOR_SMOOTHING) return;

    const result = smoothTrack(points);
    const outlierSet = new Set(result.outliers);

    const newPoints: TrackPoint[] = points.map((raw, i) => {
      const sm = result.smoothed[i];
      const isOutlier = outlierSet.has(i);
      return {
        lat: isOutlier ? raw.lat : sm.lat,
        lon: isOutlier ? raw.lon : sm.lon,
        timestamp: raw.timestamp,
        sog: isOutlier ? raw.sog : sm.sog,
        cog: isOutlier ? raw.cog : sm.cog,
        accuracy: raw.accuracy,
        rawLat: raw.lat,
        rawLon: raw.lon,
        ...(isOutlier ? { dropped: true } : {}),
      };
    });

    await replaceTrackPoints(meta.id, newPoints);
    const { durationMs, totalDistanceNM } = computeTrackAggregates(newPoints);
    await saveTrackMeta({
      ...(await this.mergeWithStoredMeta(meta)),
      smoothed: true,
      pointCount: newPoints.length,
      durationMs,
      totalDistanceNM,
    });
    this.notify();
  }

  private updateNativeNotification(text: string): void {
    if (!Capacitor.isNativePlatform()) return;
    BackgroundGPS.setNotificationText({ text }).catch(console.error);
  }

  /** Keeps the native GPS service alive across an OS kill while recording,
   *  and the device's location running when recording from it. */
  private setNativeRecordingDemand(recording: boolean): void {
    if (Capacitor.getPlatform() !== "android") return;
    BackgroundGPS.setRecordingDemand({
      recording,
      fromDevice: getSettings().gpsSource === "capacitor-gps",
    }).catch(console.error);
  }

  onRecordingChange(fn: RecorderListener): void {
    this.listeners.push(fn);
  }

  private notify(): void {
    for (const fn of this.listeners) fn();
  }

  /**
   * Called at most once per start(), when a track resumed from a previous
   * session receives its first fix and no backlog was recovered: the gap
   * between the two is how long recording was down. A gap shorter than
   * INTERRUPTION_NOTICE_MIN_MS is a reload, not an interruption, and is not
   * reported.
   */
  onInterruption(fn: InterruptionListener): void {
    this.interruptionListeners.push(fn);
  }

  /**
   * Fixes the native service recorded while this page was dead (a process
   * kill under way, a WebView reload), handed over by the GPS provider at
   * reconnect. Each one takes the same path as a live fix — accuracy gate,
   * glitch cap, throttle, and the gap split — so the backlog either extends
   * the track it belongs to or opens the next one exactly as live fixes
   * would have. Points at or before the last stored fix are skipped: they
   * are the ones this page recorded itself before it died, or the cached
   * last-known fix FLP echoes on start. Resolves to the number recorded.
   */
  async ingestBacklog(points: NavigationData[]): Promise<number> {
    if (!this.recording) return 0;
    if (this.resumePromise) await this.resumePromise;
    // A backlog means the app died while the service kept recording; the
    // caller reports that hole itself, so the resume-gap report stands down.
    if (points.length > 0) this.resumedLastTime = null;
    const sorted = [...points].sort((a, b) => a.timestamp - b.timestamp);
    let recorded = 0;
    // Listeners (the track manager re-reads every track meta on each
    // notify) and the resume key are updated once at the end, not per fix.
    this.ingesting = true;
    try {
      for (const data of sorted) {
        if (data.timestamp <= this.lastRecordedTime) continue;
        const before = this.currentTrack;
        const countBefore = before?.pointCount ?? 0;
        try {
          await this.onNavData(data);
        } catch (err) {
          this.recordSaveError(err);
          break;
        }
        const after = this.currentTrack;
        if (after && (after !== before || after.pointCount > countBefore)) {
          recorded++;
        }
      }
    } finally {
      this.ingesting = false;
    }
    if (recorded > 0) {
      this.persistActiveTrack();
      this.notify();
    }
    diag("rec", `backlog n=${sorted.length} recorded=${recorded}`);
    return recorded;
  }

  private persistActiveTrack(): void {
    if (!this.currentTrack) return;
    localStorage.setItem(ACTIVE_TRACK_KEY, JSON.stringify(this.currentTrack));
  }

  /**
   * Resume the previously active track after a page reload. Whether the
   * next fix continues it or splits off a new track is decided by the fix
   * itself (see the gap check in onNavData) — a backlog recovered from the
   * native service can be much older than "now" and still belong to it.
   */
  private async tryResumeTrack(): Promise<void> {
    const saved = localStorage.getItem(ACTIVE_TRACK_KEY);
    if (!saved) return;

    try {
      const meta = JSON.parse(saved) as TrackMeta;
      const points = await getTrackPoints(meta.id);
      if (points.length === 0) return; // zero-point track, don't resume

      const lastPoint = points[points.length - 1];

      // Defensive: if onNavData already created a track (it awaits
      // resumePromise so this shouldn't fire), don't clobber it.
      if (this.currentTrack) return;

      // Resume this track
      this.currentTrack = { ...meta, pointCount: points.length };
      this.trackPersisted = true;
      this.lastRecordedTime = lastPoint.timestamp;
      this.lastLat = lastPoint.lat;
      this.lastLon = lastPoint.lon;
      this.resumedLastTime = lastPoint.timestamp;
      // Tell listeners (e.g. TrackLayer) a track is now active, so a
      // freshly-constructed map layer can seed its live-render buffer from
      // IndexedDB instead of starting empty.
      this.notify();
    } catch {
      // Corrupt localStorage entry — ignore
      localStorage.removeItem(ACTIVE_TRACK_KEY);
    }
  }

  /**
   * Report the resumed track's gap on the first fix after it. A fix at or
   * before the last stored point (the cached last-known fix FLP echoes on
   * start) says nothing about the gap and leaves the report armed.
   */
  private reportResumeGap(fixTime: number, newTrack: boolean): void {
    if (this.resumedLastTime === null || fixTime <= this.resumedLastTime) {
      return;
    }
    const gapMs = fixTime - this.resumedLastTime;
    this.resumedLastTime = null;
    if (gapMs < INTERRUPTION_NOTICE_MIN_MS) return;
    diag("rec", `resume gap=${Math.round(gapMs / 1000)}s newTrack=${newTrack}`);
    for (const fn of this.interruptionListeners) fn({ gapMs, newTrack });
  }

  private async onNavData(data: NavigationData): Promise<void> {
    // Wait for any in-flight tryResumeTrack — without this, a fix arriving
    // during resume's IDB lookup would create a new track that resume
    // immediately overwrites, leaving an orphan zero-point meta.
    if (this.resumePromise) await this.resumePromise;

    // Reject low-quality fixes outright. These are mostly cell-tower /
    // WiFi-derived positions that FLP returns when the GPS chip is asleep;
    // they corrupt the track without any salvageable signal.
    if (data.accuracy !== null && data.accuracy > MAX_ACCURACY_M) {
      return;
    }

    const now = data.timestamp;

    // Time gap → start a new track. Checked before the glitch test, which
    // must never measure a fix against an anchor from the previous track
    // (a resumed track's last point can be days old).
    const split =
      this.currentTrack !== null &&
      this.lastRecordedTime > 0 &&
      now - this.lastRecordedTime > GAP_THRESHOLD_MS;
    this.reportResumeGap(now, split);
    let closingSave: Promise<void> | null = null;
    if (split && this.currentTrack) {
      // Save the old track's final state, awaited only once this fix's own
      // state is in place (see the append below).
      if (this.trackPersisted) {
        closingSave = this.mergeWithStoredMeta(this.currentTrack).then(
          (merged) => saveTrackMeta(merged),
        );
      }
      this.currentTrack = null;
      this.trackPersisted = false;
      // Treat the first post-gap fix as a first point: without this, the
      // segment distance below is computed against the old track's last fix,
      // and the gap-jump itself (anchored overnight, motored off at dawn)
      // gets baked into the new track's totalDistanceNM.
      this.lastRecordedTime = 0;
    }

    // Single-point glitch reject: gap + implausibly high implied speed
    // signals a "GPS came back online in the wrong place" fix. Drop it;
    // we leave lastLat/lastLon/lastRecordedTime untouched so the *next*
    // good fix is compared against the previous good fix, not the glitch.
    // Capped at one rejection per gap (glitchRejectedSinceAccept) so a fast
    // vessel with sparse fixes isn't cascaded into a dead track.
    if (this.lastRecordedTime > 0) {
      if (
        isGapGlitch(
          this.lastLat,
          this.lastLon,
          this.lastRecordedTime,
          data.latitude,
          data.longitude,
          now,
          this.glitchRejectedSinceAccept,
        )
      ) {
        diag(
          "rec",
          `glitch drop gap=${Math.round((now - this.lastRecordedTime) / 1000)}s`,
        );
        this.glitchRejectedSinceAccept = true;
        return;
      }
      this.glitchRejectedSinceAccept = false;
    }

    // Throttle: min 1 second between points
    if (now - this.lastRecordedTime < MIN_INTERVAL_MS) return;

    // Distance from the previous accepted fix — used both to skip
    // anchor-noise points (MIN_MOVE_NM) and to accumulate the running
    // total distance below. Compute once.
    const isFirstPoint = this.lastRecordedTime === 0;
    const segmentNM = isFirstPoint
      ? 0
      : haversineDistanceNM(
          this.lastLat,
          this.lastLon,
          data.latitude,
          data.longitude,
        );
    if (!isFirstPoint && segmentNM < MIN_MOVE_NM) return;

    // Create new track if needed (but don't persist meta yet — see below)
    if (!this.currentTrack) {
      const date = new Date(now);
      const name = `Pelorus Track ${formatLocalDateTime(date)}`;
      this.currentTrack = {
        id: generateUUID(),
        name,
        createdAt: now,
        color: "#ff4444",
        visible: true,
        pointCount: 0,
        durationMs: 0,
        totalDistanceNM: 0,
      };
      this.trackPersisted = false;
    }

    const point: TrackPoint = {
      lat: data.latitude,
      lon: data.longitude,
      timestamp: now,
      sog: data.sog,
      cog: data.cog,
      accuracy: data.accuracy,
    };

    // The track this fix belongs to. stop() can null currentTrack while
    // the write below is in flight (a drained burst of fixes queues many
    // writes), so everything after the await goes through this reference
    // and bails if the track has changed hands.
    const track = this.currentTrack;

    // Snapshot the anchor + aggregates so a failed write can roll them
    // back: the next fix must be measured against the last point that
    // actually reached the store, or a save outage punches a silent
    // distance hole in the track.
    const prevRecordedTime = this.lastRecordedTime;
    const prevLat = this.lastLat;
    const prevLon = this.lastLon;
    const prevTotalDistanceNM = track.totalDistanceNM;
    const prevDurationMs = track.durationMs;

    // Incremental track aggregates so the panel can show "X min · Y nm"
    // without rescanning every point. createdAt is the first point's
    // timestamp (preserved across resume), so `now − createdAt` is the
    // full recording span.
    if (segmentNM > 0) {
      track.totalDistanceNM = (track.totalDistanceNM ?? 0) + segmentNM;
      // ↑ ?? guard for resume-from-localStorage of a legacy track
      //   whose persisted meta predates these fields.
    }
    track.durationMs = Math.max(0, now - track.createdAt);

    // Update state BEFORE awaiting, so a fix arriving mid-write is measured
    // against this one rather than its predecessor. A drained backlog
    // delivers its fixes back to back without waiting for this call, so
    // nothing above may await once the resume has settled: a fix that
    // yielded before updating the state would leave the next fix of the
    // burst to split off (or create) a track of its own.
    this.lastRecordedTime = now;
    this.lastLat = data.latitude;
    this.lastLon = data.longitude;

    if (closingSave) await closingSave;
    try {
      await appendTrackPoint(track.id, point);
    } catch (err) {
      if (this.currentTrack !== track) return;
      // The write failed (quota exhaustion, corrupt DB): roll back so the
      // next fix retries against the last stored point, latch the error
      // state (one log entry + banner, not one per point), and bail.
      this.lastRecordedTime = prevRecordedTime;
      this.lastLat = prevLat;
      this.lastLon = prevLon;
      track.totalDistanceNM = prevTotalDistanceNM;
      track.durationMs = prevDurationMs;
      this.recordSaveError(err);
      return;
    }
    // The point is stored either way; the bookkeeping below is only for
    // a track that is still the one being recorded.
    if (this.currentTrack !== track) return;
    this.clearSaveError();
    track.pointCount++;

    // Trace each recorded point to compare the recorder's rate against the
    // raw-fix / broadcast rate in the GPS_TRACE lines (debug builds only).
    if (REC_TRACE) {
      diag(
        "rec",
        `pt n=${track.pointCount} seg_m=${Math.round(segmentNM * 1852)} sog=${data.sog === null ? "-" : Math.round(data.sog * 100) / 100}`,
      );
    }

    // Persist meta only after the first point is in the store, so a meta
    // record always corresponds to ≥ 1 stored point.
    if (!this.trackPersisted) {
      await saveTrackMeta(track);
      if (this.currentTrack !== track) return;
      this.trackPersisted = true;
    } else if (track.pointCount % 60 === 0) {
      // Periodic point-count/aggregate save. Adopt the stored copy's
      // user-editable fields first, so a mid-recording rename in the track
      // manager survives this write and flows into the resume copy below.
      // Folded into the live object rather than replacing it: fixes still in
      // flight hold `track` and must go on counting into it, so its own
      // measurements (counted on while the read was pending) win.
      const merged = await this.mergeWithStoredMeta(track);
      if (this.currentTrack !== track) return;
      Object.assign(track, merged, measurements(track));
      await saveTrackMeta(track);
    }
    if (this.ingesting) return;
    this.notify();
    // Persist active track ID for resume-after-refresh
    this.persistActiveTrack();
  }
}
