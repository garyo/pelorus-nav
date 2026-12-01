import * as maplibregl from "maplibre-gl";
import { regionsInViewWithHysteresis } from "../data/chart-catalog";
import { appErrorLog } from "../diagnostics/errorLog";
import { applySlotAnchors } from "../plugins/slots";
import type {
  ChartBlend,
  DepthUnit,
  DetailLevel,
  DisplayTheme,
  StreetUnderlayMode,
  SymbologyScheme,
} from "../settings";
import { getSettings, onSettingsChange } from "../settings";
import { hideStatusBanner, showStatusBanner } from "../ui/StatusBanner";
import {
  basemapSpriteName,
  getBasemapCoverage,
  getBasemapLayers,
  getBasemapSources,
  hasStoredBasemap,
  isLiftedBasemapLabel,
  isViewportCovered,
} from "./basemap-underlay";
import {
  attachChartLoadMonitor,
  type ChartLoadStatus,
} from "./ChartLoadMonitor";
import type { ChartProvider } from "./ChartProvider";
import { ChartScaleControl } from "./ChartScaleControl";
import { canvasWouldExceedTextureLimit, maxCanvasSize } from "./gl-limits";
import {
  applyOSMUnderlay,
  applyUnderlay,
  getOSMUnderlayLayer,
  getOSMUnderlaySource,
} from "./osm-underlay";
import { getRasterChartLayers, getRasterChartSources } from "./raster-charts";
import { getIconScheme } from "./styles/icon-sets";
import { zoomBandKey } from "./VectorChartProvider";

const SPRITE_WARNING_BANNER_ID = "chart-sprite-warning";
const SPRITE_WARNING_DISMISS_MS = 15_000;

export interface ChartManagerOptions {
  container: string | HTMLElement;
  center: [number, number];
  zoom: number;
  providers: ChartProvider[];
  /** ID of the provider to activate initially. Defaults to first provider. */
  initialProviderId?: string;
  /** Whether any chart regions are downloaded for offline use — informs the
   *  chart-load failure banner's wording. */
  hasOfflineCharts?: () => boolean;
  /** Called before a chart-load Retry rebuilds the style — the app evicts
   *  poisoned streaming-source caches here (pmtiles caches a rejected
   *  header promise forever, so a failed source can't recover without it). */
  onChartRetry?: () => void;
}

/**
 * Manages the MapLibre map instance and chart provider switching.
 * Owns the map lifecycle and exposes it for other layers to use.
 */
export class ChartManager {
  readonly map: maplibregl.Map;
  /** Live chart-load failure state (for ambient UI like the chart pill). */
  readonly loadStatus: ChartLoadStatus;

  private providers: Map<string, ChartProvider>;
  private activeProviderId: string | null = null;
  private prevDepthUnit: DepthUnit;
  private prevDetailLevel: DetailLevel;
  private prevLayerGroups: Record<string, boolean>;
  private prevDisplayTheme: DisplayTheme;
  private prevSymbology: SymbologyScheme;
  private prevStreetUnderlay: StreetUnderlayMode;
  private prevChartBlend: ChartBlend;
  private prevActiveRegion: string;
  private prevShallowDepth: number;
  private prevDeepDepth: number;
  private prevWhiteDeepWater: boolean;
  private prevTextScale: number;
  private prevIconScale: number;
  private prevHiddenRasterCharts: string;
  /** Region ids whose layers are in the style as of the last build. */
  private lastRegionIds: string[] = [];
  private lastViewCovered = false;
  /** Zoom band the style's layer pruning was built for (see zoomBandKey). */
  private lastZoomBand: number | null = null;
  /** Map zoom at construction, for the build that runs before `map` exists. */
  private readonly initialZoom: number;

  constructor(options: ChartManagerOptions) {
    if (options.providers.length === 0) {
      throw new Error("ChartManager requires at least one provider");
    }

    this.initialZoom = options.zoom;
    this.providers = new Map(options.providers.map((p) => [p.id, p]));

    const initialId = options.initialProviderId ?? options.providers[0].id;
    const initialProvider = this.providers.get(initialId);
    if (!initialProvider) {
      throw new Error(`Provider "${initialId}" not found`);
    }

    // Build initial style from the first provider
    this.map = new maplibregl.Map({
      container: options.container,
      style: this.buildStyle(initialProvider),
      center: options.center,
      zoom: options.zoom,
      attributionControl: false,
      // No label cross-fade: a chartplotter wants labels immediately, and
      // every fade frame is a full (~1 s) panel refresh on e-ink.
      fadeDuration: 0,
      // Dev only: lets the headless render harnesses capture the chart with
      // the one-liner getCanvas().toDataURL(). Preserving the buffer costs a
      // copy every frame, so prod goes without — captureMapScreenshot reads
      // the framebuffer mid-frame instead, which needs no copy at all.
      canvasContextAttributes: import.meta.env.DEV
        ? { preserveDrawingBuffer: true }
        : undefined,
      // MapLibre's default cap assumes MAX_TEXTURE_SIZE is at least 4096.
      // Where the driver reports less, a canvas larger than that limit makes
      // the offscreen render targets sized from it fail to allocate — see
      // gl-limits.
      maxCanvasSize: maxCanvasSize(),
    });

    this.activeProviderId = initialId;

    // Surface chart/basemap load failures (banner + persistent error log)
    // and funnel remaining MapLibre errors into shared diagnostics.
    this.loadStatus = attachChartLoadMonitor(this.map, {
      retry: () => {
        options.onChartRetry?.();
        this.reloadStyle();
      },
      hasOfflineCharts: options.hasOfflineCharts,
      hasStoredStreetBasemap: () =>
        hasStoredBasemap(getSettings().activeRegion),
    });

    this.map.addControl(new ChartScaleControl(), "bottom-left");

    // Detect sprite loading failures and warn the user
    this.setupSpriteWarning();

    // When panning/zooming brings a different set of regions into view, rebuild
    // so their layers appear (and out-of-view ones drop). Cheap now that the
    // style only carries in-view regions; the set rarely changes, so most
    // moveends are a no-op equality check.
    this.map.on("moveend", () => this.recomputeRegionsInView());
    // The initial style is built before the map exists, so it carries the
    // ACTIVE region's layers only. Recompute from real viewport bounds as
    // soon as the map has them — a session restored outside the active
    // region would otherwise render no chart until the first pan. (Online,
    // the startup streaming-version refresh happened to mask this by
    // rebuilding the style as a side effect; offline, nothing did.)
    this.map.once("load", () => this.recomputeRegionsInView());

    const initial = getSettings();
    this.prevDepthUnit = initial.depthUnit;
    this.prevDetailLevel = initial.detailLevel;
    this.prevLayerGroups = { ...initial.layerGroups };
    this.prevDisplayTheme = initial.displayTheme;
    this.prevSymbology = initial.symbologyScheme;
    this.prevStreetUnderlay = initial.streetUnderlay;
    this.prevChartBlend = initial.chartBlend;
    this.prevActiveRegion = initial.activeRegion;
    this.prevShallowDepth = initial.shallowDepth;
    this.prevDeepDepth = initial.deepDepth;
    this.prevWhiteDeepWater = initial.whiteDeepWater;
    this.prevTextScale = initial.textScale;
    this.prevIconScale = initial.iconScale;
    this.prevHiddenRasterCharts = JSON.stringify(initial.hiddenRasterCharts);

    // Re-apply style only when chart-relevant settings change. Structural
    // changes (which layers exist, their geometry/colours) need a style rebuild;
    // a layer-group toggle alone only flips visibility, which is ~1000× cheaper.
    onSettingsChange(() => {
      const s = getSettings();
      const structuralChanged =
        s.depthUnit !== this.prevDepthUnit ||
        s.detailLevel !== this.prevDetailLevel ||
        s.displayTheme !== this.prevDisplayTheme ||
        s.symbologyScheme !== this.prevSymbology ||
        s.streetUnderlay !== this.prevStreetUnderlay ||
        s.chartBlend !== this.prevChartBlend ||
        s.activeRegion !== this.prevActiveRegion ||
        s.shallowDepth !== this.prevShallowDepth ||
        s.deepDepth !== this.prevDeepDepth ||
        s.whiteDeepWater !== this.prevWhiteDeepWater ||
        s.textScale !== this.prevTextScale ||
        s.iconScale !== this.prevIconScale ||
        JSON.stringify(s.hiddenRasterCharts) !== this.prevHiddenRasterCharts;
      const layersChanged =
        JSON.stringify(s.layerGroups) !== JSON.stringify(this.prevLayerGroups);

      if (structuralChanged) {
        this.prevDepthUnit = s.depthUnit;
        this.prevDetailLevel = s.detailLevel;
        this.prevLayerGroups = { ...s.layerGroups };
        this.prevDisplayTheme = s.displayTheme;
        this.prevSymbology = s.symbologyScheme;
        this.prevStreetUnderlay = s.streetUnderlay;
        this.prevChartBlend = s.chartBlend;
        this.prevActiveRegion = s.activeRegion;
        this.prevShallowDepth = s.shallowDepth;
        this.prevDeepDepth = s.deepDepth;
        this.prevWhiteDeepWater = s.whiteDeepWater;
        this.prevTextScale = s.textScale;
        this.prevIconScale = s.iconScale;
        this.prevHiddenRasterCharts = JSON.stringify(s.hiddenRasterCharts);
        // A rebuild re-applies layer-group visibility too, so it subsumes
        // layersChanged.
        this.throttledRefreshStyle();
      } else if (layersChanged) {
        this.applyLayerGroupVisibility(this.prevLayerGroups, s.layerGroups);
        this.prevLayerGroups = { ...s.layerGroups };
      }
    });
  }

  /**
   * Flip `visibility` on the layers of any layer group whose toggle changed,
   * instead of rebuilding the whole style. Layers carry their group in
   * `metadata.group` (set by getNauticalLayers). Plugin overlays manage their
   * own group visibility, so their groups simply match no chart layers here.
   */
  private applyLayerGroupVisibility(
    prev: Record<string, boolean>,
    next: Record<string, boolean>,
  ): void {
    const changed = new Set<string>();
    for (const [group, on] of Object.entries(next)) {
      if (prev[group] !== on) changed.add(group);
    }
    if (changed.size === 0) return;
    for (const layer of this.map.getStyle().layers) {
      const group = (layer.metadata as { group?: string } | undefined)?.group;
      if (group && changed.has(group)) {
        this.map.setLayoutProperty(
          layer.id,
          "visibility",
          next[group] === false ? "none" : "visible",
        );
      }
    }
  }

  /** Rebuild the style iff the set of in-view regions, the basemap coverage
   *  of the viewport, or the layer-pruning zoom band has changed. Runs on
   *  moveend only, so a zoom gesture triggers at most one rebuild, at its
   *  end — zooming in adds the layers about to become renderable; zooming
   *  out sheds the ones that no longer can. (Zoom-out rebuilds could be
   *  deferred — pruning late is harmless — but rebuilds are already
   *  throttled and moveend-gated, so symmetry keeps this simple.) */
  private recomputeRegionsInView(): void {
    const ids = regionsInViewWithHysteresis(
      this.viewportBounds(),
      getSettings().activeRegion,
      this.lastRegionIds,
    );
    const covered = this.viewCoveredByBasemap();
    if (
      ids.join(",") !== this.lastRegionIds.join(",") ||
      covered !== this.lastViewCovered ||
      zoomBandKey(this.map.getZoom()) !== this.lastZoomBand
    ) {
      this.lastViewCovered = covered;
      this.throttledRefreshStyle();
    }
  }

  private refreshPending = false;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly REFRESH_THROTTLE_MS = 250;

  /** Throttle style rebuilds — fire immediately, then at most once per 250ms. */
  private throttledRefreshStyle(): void {
    if (!this.refreshTimer) {
      this.refreshStyle();
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = null;
        if (this.refreshPending) {
          this.refreshPending = false;
          this.refreshStyle();
        }
      }, ChartManager.REFRESH_THROTTLE_MS);
    } else {
      this.refreshPending = true;
    }
  }

  /** Re-apply the current provider's style (e.g. after settings change). */
  refreshStyle(): void {
    const provider = this.getActiveProvider();
    if (provider) {
      this.map.setStyle(this.buildStyle(provider), { diff: true });
    }
  }

  /**
   * Rebuild the style from scratch, re-creating every source. The retry path
   * for failed chart loads: a diffed refresh sees identical sources and
   * re-fetches nothing, and MapLibre never re-requests an errored source
   * header on its own.
   */
  reloadStyle(): void {
    const provider = this.getActiveProvider();
    if (!provider) return;
    const center = this.map.getCenter();
    const zoom = this.map.getZoom();
    const bearing = this.map.getBearing();
    const pitch = this.map.getPitch();
    this.map.setStyle(this.buildStyle(provider), { diff: false });
    this.map.jumpTo({ center, zoom, bearing, pitch });
  }

  /** Current map viewport as [west, south, east, north]. */
  private viewportBounds(): [number, number, number, number] {
    const b = this.map.getBounds();
    return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  }

  /**
   * True when the stored basemap's own tile coverage spans the whole
   * viewport at the current zoom. Decides the OSM-under-basemap zoom cap:
   * where the basemap covers everything, streaming OSM past planning zooms
   * is wasted network (and failed-fetch churn offline); anywhere it doesn't
   * — abroad, inland past the coastal band, or zoomed in past the band's
   * last zoom outside the harbor pockets — OSM is the only surroundings.
   */
  private viewCoveredByBasemap(): boolean {
    return (
      this.map !== undefined &&
      isViewportCovered(
        getBasemapCoverage(),
        this.viewportBounds(),
        this.map.getZoom(),
      )
    );
  }

  /** Get the currently active provider, or null if none. */
  getActiveProvider(): ChartProvider | null {
    if (!this.activeProviderId) return null;
    return this.providers.get(this.activeProviderId) ?? null;
  }

  /** Get all registered provider IDs and names. */
  getProviders(): Array<{ id: string; name: string }> {
    return [...this.providers.values()].map((p) => ({
      id: p.id,
      name: p.name,
    }));
  }

  /** Switch to a different chart provider. */
  setActiveProvider(providerId: string): void {
    const provider = this.providers.get(providerId);
    if (!provider) {
      throw new Error(`Provider "${providerId}" not found`);
    }
    if (providerId === this.activeProviderId) return;

    // Full rebuild (diff:false) since sources change across providers
    // (e.g. different pmtiles:// URLs).
    this.activeProviderId = providerId;
    this.reloadStyle();
  }

  /**
   * Show a warning banner when MapLibre can't find sprite images.
   * A burst of missing images right after style load usually means the
   * sprite sheet failed to load (e.g. offline / stale cache).
   */
  private setupSpriteWarning(): void {
    let missingCount = 0;
    let warningShown = false;
    let resetTimer: ReturnType<typeof setTimeout> | null = null;

    this.map.on("styleimagemissing", (e) => {
      // Basemap POI icons are best-effort: the Protomaps sheets don't cover
      // every POI kind in the tiles, so misses there are normal, not a sign
      // the S-52 sheet failed to load.
      if (e.id.startsWith("basemap:")) return;
      missingCount++;
      // A few missing images can be normal; a burst means the sheet failed
      if (missingCount >= 5 && !warningShown) {
        warningShown = true;
        appErrorLog.log(
          "chart-sprites",
          "error",
          `sprite images missing (burst of ${missingCount}, e.g. "${e.id}") — sprite sheet likely failed to load`,
        );
        showStatusBanner({
          id: SPRITE_WARNING_BANNER_ID,
          message:
            "Chart symbols could not be loaded — icons may appear incorrect. Check your network connection.",
        });
        setTimeout(
          () => hideStatusBanner(SPRITE_WARNING_BANNER_ID),
          SPRITE_WARNING_DISMISS_MS,
        );
      }
    });

    // Reset counter after each style load so a fresh load gets a fresh check
    this.map.on("style.load", () => {
      missingCount = 0;
      warningShown = false;
      if (resetTimer) clearTimeout(resetTimer);
      // Allow a short window after style load for missing-image events
      resetTimer = setTimeout(() => {
        missingCount = 0;
      }, 5000);
    });
  }

  private buildStyle(provider: ChartProvider): maplibregl.StyleSpecification {
    const settings = getSettings();
    const { sprite } = getIconScheme(
      settings.symbologyScheme,
      settings.displayTheme,
    );

    let sources: Record<string, maplibregl.SourceSpecification> = {
      ...provider.getSources(),
    };
    // Limit chart layers to the regions in view (active + viewport overlaps).
    // `this.map` is undefined during the initial build (it's the `style` arg of
    // the Map constructor) → no bounds → active region only.
    const regionIds = regionsInViewWithHysteresis(
      this.map ? this.viewportBounds() : null,
      settings.activeRegion,
      this.lastRegionIds,
    );
    this.lastRegionIds = regionIds;
    // Prune chart layers that can't render near this zoom (their minzoom is
    // more than a level above it) — at overview zooms that's most of the
    // per-region layer stack. recomputeRegionsInView rebuilds when the zoom
    // band changes, so pruned layers are back in the style before they're
    // needed.
    const zoom = this.map ? this.map.getZoom() : this.initialZoom;
    this.lastZoomBand = zoomBandKey(zoom);
    let layers = provider.getLayers(regionIds, zoom);

    // Composite raster charts (RNC) for vector providers — vector-preferred
    // quilt: the raster sits below the ENC area fills (so ENC wins where it has
    // cells) and shows through where ENC has no data (e.g. the BVI). The no-data
    // hatch is moved below the raster so it only shows where NEITHER covers.
    // "raster" blend puts the raster on top instead; "vector" hides it.
    if (provider.type === "vector" && settings.chartBlend !== "vector") {
      const rasterLayers = getRasterChartLayers(settings.hiddenRasterCharts);
      if (rasterLayers.length > 0) {
        sources = { ...sources, ...getRasterChartSources() };
        if (settings.chartBlend === "raster") {
          layers = [...layers, ...rasterLayers];
        } else {
          const hatch = layers.filter((l) => l.id === "s57-no-coverage");
          const rest = layers.filter((l) => l.id !== "s57-no-coverage");
          const bgIdx = rest.findIndex((l) => l.type === "background");
          const at = bgIdx >= 0 ? bgIdx + 1 : 0;
          layers = [
            ...rest.slice(0, at),
            ...hatch,
            ...rasterLayers,
            ...rest.slice(at),
          ];
        }
      }
    }

    // Merge street underlay for vector chart providers. "auto" prefers the
    // active region's offline vector basemap when downloaded; "osm" forces
    // the network OSM raster tiles.
    if (settings.streetUnderlay !== "off" && provider.type === "vector") {
      if (
        settings.streetUnderlay === "auto" &&
        hasStoredBasemap(settings.activeRegion)
      ) {
        // The offline basemap is clipped to a coastal band at every zoom,
        // so alone it leaves everywhere else blank (an imported chart abroad
        // floats in empty ocean; inland past the band goes empty too). Slide
        // the cached OSM raster beneath it: capped to planning zooms while
        // the basemap's own coverage spans the viewport (streaming past z10
        // there is pure waste), uncapped anywhere it doesn't. Absent
        // offline; the basemap still wins wherever it has tiles.
        const osm = getOSMUnderlaySource();
        sources = {
          ...sources,
          ...getBasemapSources(settings.activeRegion),
          [osm.id]: osm.source,
        };
        const basemapLayers = getBasemapLayers(settings.displayTheme);
        layers = applyUnderlay(
          layers,
          [
            getOSMUnderlayLayer(
              settings.displayTheme,
              this.viewCoveredByBasemap() ? 10 : 24,
            ),
            ...basemapLayers.filter((l) => !isLiftedBasemapLabel(l)),
          ],
          0.3,
          basemapLayers.filter(isLiftedBasemapLabel),
          { layerOpacitySupported: !canvasWouldExceedTextureLimit() },
        );
      } else {
        const osm = getOSMUnderlaySource();
        sources = { ...sources, [osm.id]: osm.source };
        layers = applyOSMUnderlay(layers, 0.3, settings.displayTheme, {
          layerOpacitySupported: !canvasWouldExceedTextureLimit(),
        });
      }
    }

    return {
      version: 8,
      // "default" is the S-52 sheet (unprefixed icon refs); "basemap" is the
      // Protomaps sheet the street-underlay icons resolve against.
      sprite: [
        { id: "default", url: `${window.location.origin}/sprites/${sprite}` },
        {
          id: "basemap",
          url: `${window.location.origin}/sprites/${basemapSpriteName(settings.displayTheme)}`,
        },
      ],
      glyphs: "local-glyphs://{fontstack}/{range}",
      sources,
      // Invisible anchor layers demarcate the z-order bands plugin overlays
      // place into (see src/plugins/slots.ts).
      layers: applySlotAnchors(layers),
    };
  }

  /**
   * Register an additional chart provider at runtime (e.g. from a plugin).
   * Does not change the active provider; it becomes selectable in the UI.
   */
  registerProvider(provider: ChartProvider): void {
    this.providers.set(provider.id, provider);
  }
}
