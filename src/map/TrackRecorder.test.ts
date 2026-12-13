import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendTrackPoint,
  deleteTrack,
  getAllTrackMetas,
  getTrackPoints,
  saveTrackMeta,
} from "../data/db";
import type { TrackMeta } from "../data/Track";
import { appErrorLog } from "../diagnostics/errorLog";
import type { NavigationData } from "../navigation/NavigationData";
import type { NavigationDataManager } from "../navigation/NavigationDataManager";
import {
  isGapGlitch,
  type RecordingInterruption,
  TrackRecorder,
} from "./TrackRecorder";

vi.mock("../data/db", () => ({
  appendTrackPoint: vi.fn().mockResolvedValue(undefined),
  saveTrackMeta: vi.fn().mockResolvedValue(undefined),
  deleteTrack: vi.fn().mockResolvedValue(undefined),
  getAllTrackMetas: vi.fn().mockResolvedValue([]),
  getTrackPoints: vi.fn().mockResolvedValue([]),
  replaceTrackPoints: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../diagnostics/errorLog", () => ({
  appErrorLog: { log: vi.fn() },
  formatErrorDetail: (reason: unknown) => String(reason),
}));

describe("isGapGlitch", () => {
  // Reference scenario: real bad point from Track 2026-05-22 13_14.gpx (idx 2760).
  // Previous good fix at 21:07:49.752, vessel cruising ~4 kn.
  // Bad fix arrives 79 s later, 697 m from the previous point (17 kn implied).
  const prevLat = 42.351486;
  const prevLon = -71.023647;
  const prevT = Date.parse("2026-05-22T21:07:49.752Z");

  it("rejects the real-world 79s-gap 17kn glitch", () => {
    const badLat = 42.348331;
    const badLon = -71.030973;
    const badT = Date.parse("2026-05-22T21:09:08.743Z");
    expect(isGapGlitch(prevLat, prevLon, prevT, badLat, badLon, badT)).toBe(
      true,
    );
  });

  it("accepts the recovery fix that follows (long gap but plausible speed)", () => {
    // 155 s after prevT, vessel is back on track ~288 m away → ~3.6 kn.
    const goodLat = 42.353058;
    const goodLon = -71.026434;
    const goodT = prevT + 155_000;
    expect(isGapGlitch(prevLat, prevLon, prevT, goodLat, goodLon, goodT)).toBe(
      false,
    );
  });

  it("accepts a fast boat with short gap", () => {
    // Powerboat at 25 kn for 2 s = ~25.7 m. Same start, dt small.
    const fastLat = prevLat + 0.00023; // ~26 m N
    const fastT = prevT + 2_000;
    expect(isGapGlitch(prevLat, prevLon, prevT, fastLat, prevLon, fastT)).toBe(
      false,
    );
  });

  it("accepts a slow point even with a long gap", () => {
    // Long gap (60 s) but tiny distance (< 30 m).
    const slowLat = prevLat + 0.0001;
    const slowT = prevT + 60_000;
    expect(isGapGlitch(prevLat, prevLon, prevT, slowLat, prevLon, slowT)).toBe(
      false,
    );
  });

  it("never rejects once a fix was already rejected against this anchor", () => {
    // Cascade guard: the second displaced fix after a rejection is real
    // movement (a true glitch snaps back within one fix), so accept it.
    const farLat = prevLat + 0.005; // ~550 m N
    const farT = prevT + 60_000; // 60 s gap, ~18 kn implied
    expect(isGapGlitch(prevLat, prevLon, prevT, farLat, prevLon, farT)).toBe(
      true,
    );
    // Same geometry, but we already rejected one fix against this anchor.
    expect(
      isGapGlitch(prevLat, prevLon, prevT, farLat, prevLon, farT, true),
    ).toBe(false);
  });
});

/**
 * Mirrors TrackRecorder.onNavData's accept/reject + anchor handling so we can
 * test the cascade behaviour without a DB or NavigationDataManager. Returns
 * the fixes that would be recorded. `guard` toggles the reject-at-most-one
 * cascade protection (false reproduces the pre-fix behaviour).
 */
function runRecorder(
  fixes: { lat: number; lon: number; t: number }[],
  guard: boolean,
): { lat: number; lon: number; t: number }[] {
  let anchor: { lat: number; lon: number; t: number } | null = null;
  let rejectedSinceAccept = false;
  const kept: { lat: number; lon: number; t: number }[] = [];
  for (const f of fixes) {
    if (anchor) {
      const already = guard ? rejectedSinceAccept : false;
      if (
        isGapGlitch(
          anchor.lat,
          anchor.lon,
          anchor.t,
          f.lat,
          f.lon,
          f.t,
          already,
        )
      ) {
        rejectedSinceAccept = true;
        continue;
      }
      rejectedSinceAccept = false;
    }
    kept.push(f);
    anchor = f;
  }
  return kept;
}

describe("gap-glitch cascade on a fast vessel", () => {
  // A 30 kn ferry heading due north, sampled in passive mode: mostly 18 s
  // spacing, but a dropped network fix opens a >30 s gap every ~12 fixes.
  // Every gap implies >15 kn, so the single-point detector flags it.
  const KN = 30;
  const startLat = 42.3;
  const lon = -71.0;
  const startT = Date.parse("2026-06-09T16:32:00.000Z");
  const degPerSec = KN / 3600 / 60; // 30 nm/h → deg latitude per second

  const fixes: { lat: number; lon: number; t: number }[] = [];
  let tSec = 0;
  for (let i = 0; i < 80; i++) {
    tSec += i % 12 === 11 ? 60 : 18; // periodic >30 s gap
    fixes.push({
      lat: startLat + degPerSec * tSec,
      lon,
      t: startT + tSec * 1000,
    });
  }

  it("pre-fix behaviour cascades: the track dies at the first gap", () => {
    const kept = runRecorder(fixes, false);
    // Records only up to the first >30 s gap, then every fix is mis-flagged.
    expect(kept.length).toBeLessThan(fixes.length * 0.3);
    // The last recorded fix is near the start, not the end of the trip.
    expect(kept[kept.length - 1].t).toBeLessThan(startT + 12 * 60 * 1000);
  });

  it("with the cascade guard the full trip is recorded (≤1 lost per gap)", () => {
    const kept = runRecorder(fixes, true);
    expect(kept.length).toBeGreaterThan(fixes.length * 0.9);
    // The track now reaches the end of the trip.
    expect(kept[kept.length - 1].t).toBe(fixes[fixes.length - 1].t);
  });
});

/** Minimal fake standing in for NavigationDataManager's subscribe/unsubscribe. */
class FakeNavManager {
  private cb: ((data: NavigationData) => void) | null = null;
  subscribe(cb: (data: NavigationData) => void): void {
    this.cb = cb;
  }
  unsubscribe(): void {
    this.cb = null;
  }
  feed(data: NavigationData): void {
    this.cb?.(data);
  }
}

function fix(lat: number, lon: number, t: number): NavigationData {
  return {
    latitude: lat,
    longitude: lon,
    cog: null,
    sog: null,
    heading: null,
    accuracy: null,
    timestamp: t,
    source: "test",
  };
}

describe("TrackRecorder gap-split distance", () => {
  const fakeStorage = new Map<string, string>();

  beforeEach(() => {
    fakeStorage.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => fakeStorage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        fakeStorage.set(k, v);
      },
      removeItem: (k: string) => {
        fakeStorage.delete(k);
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("starts the new track at 0 distance instead of charging it the gap-jump", async () => {
    const nav = new FakeNavManager();
    const recorder = new TrackRecorder(nav as unknown as NavigationDataManager);
    recorder.start();
    // No saved active track, so tryResumeTrack resolves on its first check.
    await Promise.resolve();
    await Promise.resolve();

    const t0 = Date.parse("2026-07-01T12:00:00.000Z");
    nav.feed(fix(42.0, -71.0, t0));
    await Promise.resolve();
    await Promise.resolve();

    // 40 min later, ~1.8 nm away — a low implied speed (~2.7 kn), so this
    // isn't flagged as a gap-glitch, but it's well past GAP_THRESHOLD_MS
    // (30 min) and splits off a new track.
    const t1 = t0 + 40 * 60 * 1000;
    nav.feed(fix(42.03, -71.0, t1));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const track = recorder.getCurrentTrack();
    expect(track).not.toBeNull();
    expect(track?.totalDistanceNM).toBe(0);
  });
});

describe("TrackRecorder drained burst", () => {
  const fakeStorage = new Map<string, string>();
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));
  const MIN = 60_000;

  beforeEach(() => {
    fakeStorage.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => fakeStorage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        fakeStorage.set(k, v);
      },
      removeItem: (k: string) => {
        fakeStorage.delete(k);
      },
    });
    vi.mocked(appendTrackPoint).mockClear();
    vi.mocked(saveTrackMeta).mockClear();
    vi.mocked(deleteTrack).mockClear();
    // The store holds what was saved, so the periodic meta save merges a
    // stored copy distinct from the recorder's live one.
    vi.mocked(getAllTrackMetas).mockImplementation(async () =>
      vi.mocked(saveTrackMeta).mock.calls.map(([meta]) => ({ ...meta })),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // The native buffer drained when the app comes back on screen: every fix
  // is delivered synchronously, one after another, without waiting for the
  // recorder to store the previous one. Field case: a 40-minute drive
  // recorded in the background after the car sat parked for 90 minutes.
  it("records a whole burst that begins past the gap split as one track", async () => {
    const nav = new FakeNavManager();
    const recorder = new TrackRecorder(nav as unknown as NavigationDataManager);
    recorder.start();
    await settle();

    const t0 = Date.parse("2026-12-11T19:40:00.000Z");
    for (let i = 0; i < 5; i++)
      nav.feed(fix(42.3, -71.2 + i * 0.001, t0 + i * 1000));
    await settle();
    const outbound = recorder.getCurrentTrack()?.id;

    const back = t0 + 90 * MIN;
    const count = 130;
    for (let i = 0; i < count; i++) {
      nav.feed(fix(42.3 + i * 0.002, -71.2, back + i * 16_000));
    }
    await settle();

    const returnTrack = recorder.getCurrentTrack();
    expect(returnTrack?.id).not.toBe(outbound);
    expect(returnTrack?.pointCount).toBe(count);
    const returnIds = new Set(
      vi
        .mocked(appendTrackPoint)
        .mock.calls.slice(5)
        .map(([id]) => id),
    );
    expect([...returnIds]).toEqual([returnTrack?.id]);

    recorder.stop();
    await settle();
    expect(deleteTrack).not.toHaveBeenCalled();
  });
});

describe("TrackRecorder save-failure handling", () => {
  const fakeStorage = new Map<string, string>();
  /** Flush the microtask queue so an in-flight onNavData settles. */
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));
  const t0 = Date.parse("2026-07-01T12:00:00.000Z");

  beforeEach(() => {
    fakeStorage.clear();
    vi.mocked(appendTrackPoint).mockReset().mockResolvedValue(undefined);
    vi.mocked(appErrorLog.log).mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => fakeStorage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        fakeStorage.set(k, v);
      },
      removeItem: (k: string) => {
        fakeStorage.delete(k);
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function startRecorder(): Promise<{
    nav: FakeNavManager;
    recorder: TrackRecorder;
  }> {
    const nav = new FakeNavManager();
    const recorder = new TrackRecorder(nav as unknown as NavigationDataManager);
    recorder.start();
    await settle();
    return { nav, recorder };
  }

  it("latches the error state on append failure and logs once, not per point", async () => {
    const { nav, recorder } = await startRecorder();
    vi.mocked(appendTrackPoint).mockRejectedValue(new Error("quota exceeded"));

    nav.feed(fix(42.0, -71.0, t0));
    await settle();
    expect(recorder.isSaveFailing()).toBe(true);
    expect(appErrorLog.log).toHaveBeenCalledTimes(1);
    expect(appErrorLog.log).toHaveBeenCalledWith(
      "track-recorder",
      "error",
      expect.stringContaining("quota exceeded"),
    );

    // Further failing points don't add log entries — the latch holds.
    nav.feed(fix(42.001, -71.0, t0 + 10_000));
    nav.feed(fix(42.002, -71.0, t0 + 20_000));
    await settle();
    expect(recorder.isSaveFailing()).toBe(true);
    expect(appErrorLog.log).toHaveBeenCalledTimes(1);
  });

  it("lets a write outlive stop() without throwing or latching an error", async () => {
    const { nav, recorder } = await startRecorder();
    let finishWrite: (() => void) | null = null;
    vi.mocked(appendTrackPoint).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishWrite = resolve;
        }),
    );

    nav.feed(fix(42.0, -71.0, t0));
    await settle();
    expect(finishWrite).not.toBeNull();
    // Stop lands while the point is still being written (a drained burst
    // of fixes queues many such writes).
    recorder.stop();
    (finishWrite as unknown as () => void)();
    await settle();

    expect(recorder.isSaveFailing()).toBe(false);
    expect(recorder.isRecording()).toBe(false);
    expect(appErrorLog.log).not.toHaveBeenCalled();
  });

  it("does not advance the anchor or aggregates on a failed append", async () => {
    const { nav, recorder } = await startRecorder();

    // First point lands normally, establishing the anchor.
    nav.feed(fix(42.0, -71.0, t0));
    await settle();
    expect(recorder.getCurrentTrack()?.pointCount).toBe(1);

    // Next point fails to save: pointCount and distance must not move.
    vi.mocked(appendTrackPoint).mockRejectedValue(new Error("quota exceeded"));
    nav.feed(fix(42.001, -71.0, t0 + 10_000)); // ~111 m north
    await settle();
    const track = recorder.getCurrentTrack();
    expect(track?.pointCount).toBe(1);
    expect(track?.totalDistanceNM).toBe(0);
    expect(track?.durationMs).toBe(0);

    // Recovery: the next fix is measured against the last STORED point
    // (42.0), not the lost one — the full segment distance is preserved.
    vi.mocked(appendTrackPoint).mockResolvedValue(undefined);
    nav.feed(fix(42.002, -71.0, t0 + 20_000)); // ~222 m from the stored point
    await settle();
    const after = recorder.getCurrentTrack();
    expect(after?.pointCount).toBe(2);
    expect(after?.totalDistanceNM ?? 0).toBeCloseTo(0.12, 2); // ~222 m in NM
  });

  it("clears the error state (and notifies) on the next successful save", async () => {
    const { nav, recorder } = await startRecorder();
    let notifiedFailing: boolean | null = null;
    recorder.onRecordingChange(() => {
      notifiedFailing = recorder.isSaveFailing();
    });

    vi.mocked(appendTrackPoint).mockRejectedValue(new Error("quota exceeded"));
    nav.feed(fix(42.0, -71.0, t0));
    await settle();
    expect(recorder.isSaveFailing()).toBe(true);
    expect(notifiedFailing).toBe(true);

    vi.mocked(appendTrackPoint).mockResolvedValue(undefined);
    nav.feed(fix(42.001, -71.0, t0 + 10_000));
    await settle();
    expect(recorder.isSaveFailing()).toBe(false);
    expect(notifiedFailing).toBe(false);
    expect(appErrorLog.log).toHaveBeenCalledWith(
      "track-recorder",
      "diag",
      "track save recovered",
    );
  });
});

describe("TrackRecorder periodic meta save vs panel edits", () => {
  const fakeStorage = new Map<string, string>();
  /** Flush the microtask queue so an in-flight onNavData settles. */
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));
  const t0 = Date.parse("2026-07-01T12:00:00.000Z");
  const ACTIVE_TRACK_KEY = "pelorus-nav-active-track";

  beforeEach(() => {
    fakeStorage.clear();
    vi.mocked(appendTrackPoint).mockReset().mockResolvedValue(undefined);
    vi.mocked(saveTrackMeta).mockReset().mockResolvedValue(undefined);
    vi.mocked(getAllTrackMetas).mockReset().mockResolvedValue([]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => fakeStorage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        fakeStorage.set(k, v);
      },
      removeItem: (k: string) => {
        fakeStorage.delete(k);
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a rename made in the track manager survives the next periodic meta save", async () => {
    const nav = new FakeNavManager();
    const recorder = new TrackRecorder(nav as unknown as NavigationDataManager);
    recorder.start();
    await settle();

    // First accepted point persists the meta with its auto-generated name.
    nav.feed(fix(42.0, -71.0, t0));
    await settle();
    const created = { ...vi.mocked(saveTrackMeta).mock.calls[0][0] };
    expect(created.pointCount).toBe(1);

    // The user renames/recolors/refolders the track in the manager panel,
    // which updates the stored copy directly.
    vi.mocked(getAllTrackMetas).mockResolvedValue([
      {
        ...created,
        name: "Nahant Loop",
        color: "#123456",
        folder: "Day Sails",
      },
    ]);

    // 59 more accepted points (10 s / ~111 m apart) reach the pointCount
    // % 60 periodic meta save.
    for (let i = 1; i < 60; i++) {
      nav.feed(fix(42.0 + i * 0.001, -71.0, t0 + i * 10_000));
      await settle();
    }

    const calls = vi.mocked(saveTrackMeta).mock.calls;
    expect(calls.length).toBe(2); // first-point persist + one periodic save
    const periodic = calls[1][0];
    expect(periodic.pointCount).toBe(60);
    expect(periodic.name).toBe("Nahant Loop");
    expect(periodic.color).toBe("#123456");
    expect(periodic.folder).toBe("Day Sails");

    // The recorder adopted the merged meta, and the localStorage resume
    // copy carries the rename too.
    expect(recorder.getCurrentTrack()?.name).toBe("Nahant Loop");
    const resume = JSON.parse(
      fakeStorage.get(ACTIVE_TRACK_KEY) ?? "{}",
    ) as TrackMeta;
    expect(resume.name).toBe("Nahant Loop");
    expect(resume.pointCount).toBe(60);
  });

  it("stop() re-reads the stored meta so panel edits survive the final save", async () => {
    const nav = new FakeNavManager();
    const recorder = new TrackRecorder(nav as unknown as NavigationDataManager);
    recorder.start();
    await settle();

    // Enough points/movement/duration to clear the trivial-track filter.
    for (let i = 0; i < 5; i++) {
      nav.feed(fix(42.0 + i * 0.001, -71.0, t0 + i * 10_000));
      await settle();
    }
    const created = { ...vi.mocked(saveTrackMeta).mock.calls[0][0] };

    vi.mocked(getAllTrackMetas).mockResolvedValue([
      { ...created, name: "Renamed While Recording" },
    ]);

    recorder.stop();
    await settle();

    const calls = vi.mocked(saveTrackMeta).mock.calls;
    const final = calls[calls.length - 1][0];
    expect(final.name).toBe("Renamed While Recording");
    expect(final.pointCount).toBe(5);
  });

  it("claims the closing track via closingId() until the final save lands", async () => {
    const nav = new FakeNavManager();
    const recorder = new TrackRecorder(nav as unknown as NavigationDataManager);
    recorder.start();
    await settle();
    for (let i = 0; i < 5; i++) {
      nav.feed(fix(42.0 + i * 0.001, -71.0, t0 + i * 10_000));
      await settle();
    }
    const trackId = vi.mocked(saveTrackMeta).mock.calls[0][0].id;

    // Hold the closing save open: the claim must persist while the write
    // is in flight (the panel's trivial-row cleanup checks it).
    let releaseSave: () => void = () => {};
    vi.mocked(saveTrackMeta).mockImplementationOnce(
      () =>
        new Promise((res) => {
          releaseSave = () => res(undefined);
        }),
    );
    recorder.stop();
    expect(recorder.closingId()).toBe(trackId);
    await settle();
    expect(recorder.closingId()).toBe(trackId);

    releaseSave();
    await settle();
    expect(recorder.closingId()).toBeNull();
  });
});

describe("TrackRecorder backlog ingest", () => {
  const fakeStorage = new Map<string, string>();
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));
  const t0 = Date.parse("2026-09-02T18:44:00.000Z");
  const MIN = 60_000;
  const savedTrack: TrackMeta = {
    id: "saved-track",
    name: "Pelorus Track",
    createdAt: t0 - 60 * MIN,
    color: "#ff4444",
    visible: true,
    pointCount: 1,
    durationMs: 60 * MIN,
    totalDistanceNM: 3,
  };

  beforeEach(() => {
    fakeStorage.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => fakeStorage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        fakeStorage.set(k, v);
      },
      removeItem: (k: string) => {
        fakeStorage.delete(k);
      },
    });
    vi.mocked(appendTrackPoint).mockClear();
    vi.mocked(saveTrackMeta).mockClear();
    vi.mocked(getAllTrackMetas).mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A recorder resumed onto `savedTrack`, whose last stored point is at t0. */
  async function resumedRecorder(): Promise<{
    nav: FakeNavManager;
    recorder: TrackRecorder;
  }> {
    fakeStorage.set("pelorus-nav-active-track", JSON.stringify(savedTrack));
    vi.mocked(getTrackPoints).mockResolvedValueOnce([
      { lat: 42.0, lon: -71.0, timestamp: t0, sog: null, cog: null },
    ]);
    const nav = new FakeNavManager();
    const recorder = new TrackRecorder(nav as unknown as NavigationDataManager);
    recorder.start();
    await settle();
    expect(recorder.getCurrentTrack()?.id).toBe(savedTrack.id);
    return { nav, recorder };
  }

  it("appends backlog fixes newer than the last stored point and skips the rest", async () => {
    const { recorder } = await resumedRecorder();

    const recorded = await recorder.ingestBacklog([
      fix(42.002, -71.0, t0 + 20_000),
      fix(42.0, -71.0, t0), // the page's own last fix, echoed by native
      fix(42.001, -71.0, t0 + 10_000),
    ]);

    expect(recorded).toBe(2);
    const appended = vi.mocked(appendTrackPoint).mock.calls;
    expect(appended.map((c) => c[0])).toEqual([savedTrack.id, savedTrack.id]);
    expect(appended.map((c) => c[1].timestamp)).toEqual([
      t0 + 10_000,
      t0 + 20_000,
    ]);
    expect(recorder.getCurrentTrack()?.pointCount).toBe(3);
  });

  it("keeps a track continuous when the backlog fills a hole the resume alone would have split", async () => {
    const { nav, recorder } = await resumedRecorder();

    // The app died at t0+29 min and relaunched at t0+39 min: without the
    // backlog, 39 min since the last stored point is past the split
    // threshold; with it, no two consecutive fixes are more than 10 min apart.
    const backlog = [];
    for (let m = 1; m <= 29; m++) {
      backlog.push(fix(42.0 + m * 0.002, -71.0, t0 + m * MIN));
    }
    await recorder.ingestBacklog(backlog);
    nav.feed(fix(42.07, -71.0, t0 + 39 * MIN));
    await settle();

    expect(recorder.getCurrentTrack()?.id).toBe(savedTrack.id);
    expect(recorder.getCurrentTrack()?.pointCount).toBe(1 + 29 + 1);
  });

  it("lets a backlog that starts after a long hole split off a new track", async () => {
    const { recorder } = await resumedRecorder();

    await recorder.ingestBacklog([
      fix(42.05, -71.0, t0 + 40 * MIN),
      fix(42.052, -71.0, t0 + 41 * MIN),
    ]);

    const track = recorder.getCurrentTrack();
    expect(track?.id).not.toBe(savedTrack.id);
    expect(track?.pointCount).toBe(2);
    expect(track?.totalDistanceNM).toBeCloseTo(0.12, 1);
  });

  it("records nothing while not recording", async () => {
    const nav = new FakeNavManager();
    const recorder = new TrackRecorder(nav as unknown as NavigationDataManager);
    expect(await recorder.ingestBacklog([fix(42.0, -71.0, t0)])).toBe(0);
    expect(appendTrackPoint).not.toHaveBeenCalled();
  });
});

describe("TrackRecorder resume-gap report", () => {
  const fakeStorage = new Map<string, string>();
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));
  const t0 = Date.parse("2026-09-30T14:00:00.000Z");
  const MIN = 60_000;
  const savedTrack: TrackMeta = {
    id: "saved-track",
    name: "Pelorus Track",
    createdAt: t0 - 60 * MIN,
    color: "#ff4444",
    visible: true,
    pointCount: 1,
    durationMs: 60 * MIN,
    totalDistanceNM: 3,
  };

  beforeEach(() => {
    fakeStorage.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => fakeStorage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        fakeStorage.set(k, v);
      },
      removeItem: (k: string) => {
        fakeStorage.delete(k);
      },
    });
    vi.mocked(getAllTrackMetas).mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A started recorder with its interruption reports collected; resumed
   *  onto `savedTrack` (last stored point at t0) unless `fresh`. */
  async function startRecorder(fresh = false) {
    if (!fresh) {
      fakeStorage.set("pelorus-nav-active-track", JSON.stringify(savedTrack));
      vi.mocked(getTrackPoints).mockResolvedValueOnce([
        { lat: 42.0, lon: -71.0, timestamp: t0, sog: null, cog: null },
      ]);
    }
    const nav = new FakeNavManager();
    const recorder = new TrackRecorder(nav as unknown as NavigationDataManager);
    const reports: RecordingInterruption[] = [];
    recorder.onInterruption((gap) => reports.push(gap));
    recorder.start();
    await settle();
    return { nav, recorder, reports };
  }

  it("reports a gap past the notice threshold once, on the same track", async () => {
    const { nav, recorder, reports } = await startRecorder();
    nav.feed(fix(42.001, -71.0, t0 + 5 * MIN));
    await settle();
    nav.feed(fix(42.002, -71.0, t0 + 10 * MIN));
    await settle();

    expect(reports).toEqual([{ gapMs: 5 * MIN, newTrack: false }]);
    expect(recorder.getCurrentTrack()?.id).toBe(savedTrack.id);
  });

  it("reports nothing for a gap below the threshold", async () => {
    const { nav, reports } = await startRecorder();
    nav.feed(fix(42.001, -71.0, t0 + MIN));
    await settle();
    nav.feed(fix(42.01, -71.0, t0 + 5 * MIN));
    await settle();

    expect(reports).toEqual([]);
  });

  it("waits past a stale echo of the last stored fix", async () => {
    const { nav, reports } = await startRecorder();
    nav.feed(fix(42.0, -71.0, t0));
    await settle();
    nav.feed(fix(42.001, -71.0, t0 + 5 * MIN));
    await settle();

    expect(reports).toEqual([{ gapMs: 5 * MIN, newTrack: false }]);
  });

  it("reports a new track when the gap split it", async () => {
    const { nav, recorder, reports } = await startRecorder();
    nav.feed(fix(42.001, -71.0, t0 + 32 * MIN));
    await settle();

    expect(reports).toEqual([{ gapMs: 32 * MIN, newTrack: true }]);
    expect(recorder.getCurrentTrack()?.id).not.toBe(savedTrack.id);
  });

  it("leaves the report to the backlog notice when a backlog was ingested", async () => {
    const { nav, recorder, reports } = await startRecorder();
    await recorder.ingestBacklog([fix(42.001, -71.0, t0 + 5 * MIN)]);
    nav.feed(fix(42.002, -71.0, t0 + 15 * MIN));
    await settle();

    expect(reports).toEqual([]);
  });

  it("reports nothing for a fresh recording", async () => {
    const { nav, reports } = await startRecorder(true);
    nav.feed(fix(42.0, -71.0, t0));
    await settle();
    nav.feed(fix(42.001, -71.0, t0 + 10 * MIN));
    await settle();

    expect(reports).toEqual([]);
  });
});
