import { GeodesicSurfaceRuntime, type GeodesicTileState } from '../geodesic/geodesic-surface-runtime.ts';
import { selectGeodesicLod, selectVisibleGeodesicTiles, type GeodesicLodStats } from '../geodesic/quadtree-selector.ts';
import { baseGeoTiles, type GeoTile, type Vec3 } from '../geodesic/icosphere.ts';
import { createProgressiveRefinementGroups } from '../geodesic/progressive-lod-transition.ts';
import { VirtualSurfaceManager } from '../geodesic/virtual-surface-manager.ts';
import type { SurfaceProfile } from '../geodesic/surface-tile.ts';
import { WebGPUSurfacePageCache } from './webgpu-surface-page-cache.ts';
import { WebGPUSurfaceRuntime } from './webgpu-surface-runtime.ts';
import { selectGlobalSurfaceUploadCandidates, type GlobalSurfaceUploadCandidate } from './global-surface-upload-scheduler.ts';
import { WebGPUGeodesicSurfaceRenderer } from './webgpu-geodesic-surface-renderer.ts';
import { solarIrradianceForDisplay } from '../lighting/lighting-system.ts';
import { thermalEmissionForSurface, type ThermalEmission } from '../materials/thermal-emission.ts';
import { resolveRegionalThermalEmissions, resolveRegionalThermalLeafBindings, type RegionalThermalSurfaceBinding } from '../materials/regional-thermal-emission.ts';
import type { ThermalReservoirSnapshot } from '../../planetary-simulation/contracts/thermal-reservoir.ts';
import type { SolidVolumeGpuLease } from './solid-volume-gpu-bridge.ts';
import { GeodesicSurfaceResidencyManager, isSurfaceDetailInRange } from '../geodesic/geodesic-surface-residency-manager.ts';

export interface WebGPUGeodesicSurfaceSettings {
  readonly pageResolution: number;
  readonly meshResolution: number;
  readonly gpuBudgetBytes: number;
  readonly cpuBudgetBytes: number;
  readonly workerCount: number;
  readonly uploadsPerFrame: number;
  readonly maxPages?: number;
}
interface BodyLike {
  readonly id: string;
  readonly model: ArrayLike<number>;
  readonly position: readonly [number, number, number];
}
interface TopologyTransition {
  /** Попереднє повне покриття залишається видимим до готовності всіх нових листків. */
  readonly source: readonly GeodesicTileState[];
  targetSignature: string;
  /** Час початку змішування після повної готовності цільового покриття. */
  blendStartedAt: number | null;
  readonly completedSourceKeys: Set<string>;
  readonly blendStartedAtBySource: Map<string,number>;
}
interface RegionalThermalRenderState {
  readonly snapshots: readonly ThermalReservoirSnapshot[];
  readonly bindings: readonly RegionalThermalSurfaceBinding[];
  readonly emissivity: number;
  topologyVersion: number;
  emissions: ReadonlyMap<string, ThermalEmission>;
}
interface PlanetTopology {
  readonly runtime: GeodesicSurfaceRuntime;
  splitKeys: Set<string>;
  visibleSignature: string | null;
  lastStats: GeodesicLodStats | null;
  lastSelection: { readonly tiles: readonly GeoTile[]; readonly stats: GeodesicLodStats } | null;
  lastSelectionCamera: Vec3 | null;
  lastSelectionFov: number;
  lastSelectionWidth: number;
  lastSelectionHeight: number;
  lastSelectionBudget: number;
  lastSelectionTargetTiles: number;
  lastSelectionErrorPx: number;
  transition: TopologyTransition | null;
}
const MAX_PAGE_LAYERS = 1024;
const METERS_PER_AU = 149597870700;

/** Leaves enough shared texture-array layers for every later visible solid body to keep its 20 root faces. */
export function resolveAvailableSurfacePageBudget(
  capacity: number,
  occupied: number,
  remainingSurfaceBodies: number,
  minimumRootPages = 20
): number {
  const safeCapacity = Number.isFinite(capacity) ? Math.max(0, Math.floor(capacity)) : 0;
  const safeOccupied = Number.isFinite(occupied) ? Math.max(0, Math.min(safeCapacity, Math.floor(occupied))) : safeCapacity;
  const safeRemaining = Number.isFinite(remainingSurfaceBodies) ? Math.max(0, Math.floor(remainingSurfaceBodies)) : 0;
  const safeMinimum = Number.isFinite(minimumRootPages) ? Math.max(1, Math.floor(minimumRootPages)) : 20;
  const freeCapacity = safeCapacity - safeOccupied;
  // Reserve for later bodies only while preserving one complete root cover for
  // the current (higher-priority) body. If total root demand exceeds the array
  // layer limit, earlier bodies must receive pages first instead of all being
  // blocked until the final few bodies in the draw order.
  if (freeCapacity < safeMinimum) return 0;
  const futureReserve = Math.min(safeRemaining * safeMinimum, freeCapacity - safeMinimum);
  return Math.max(0, freeCapacity - futureReserve);
}
/** Fair per-body share of the remaining frame upload allowance. Bodies with no eligible pages consume nothing. */
export function resolveSurfaceUploadAllowance(remainingUploads: number, remainingBodies: number): number {
  const uploads = Number.isFinite(remainingUploads) ? Math.max(0, Math.floor(remainingUploads)) : 0;
  const bodies = Number.isFinite(remainingBodies) ? Math.max(0, Math.floor(remainingBodies)) : 0;
  return uploads === 0 ? 0 : Math.ceil(uploads / (bodies + 1));
}
const LOD_CROSSFADE_MS = 420;
const clockNow = () => typeof performance !== 'undefined' ? performance.now() : Date.now();

/** WebGPU geodesic renderer with screen-error Quadtree LOD, 2:1 balancing and edge stitching. */
export class WebGPUGeodesicSurfaceSystem {
  private readonly manager: VirtualSurfaceManager;
  private ownsManager = true;
  private readonly pages: WebGPUSurfacePageCache;
  private readonly residency = new GeodesicSurfaceResidencyManager();
  private readonly runtimes = new Map<string, WebGPUSurfaceRuntime>();
  private readonly topologies = new Map<string, PlanetTopology>();
  /** Authoritative thermal inputs plus emissions projected onto the current LOD leaf cover. */
  private readonly regionalThermalStates = new Map<string, RegionalThermalRenderState>();
  private readonly active = new Set<string>();
  /** Parent bodies kept at canonical root detail while one of their satellites is in view. */
  private retainedRootBodies = new Set<string>();
  private readonly frameRetainedRootBodies = new Set<string>();
  private readonly desiredMeshes = new Map<string, Set<string>>();
  private readonly pendingMeshes = new Set<string>();
  /** Shared relief-morph clock prevents cracks between tiles uploaded in different frames. */
  private readonly bodyMorphStartedAt = new Map<string, number>();
  private readonly meshLastUsedAt = new Map<string, number>();
  private renderer: WebGPUGeodesicSurfaceRenderer | null = null;
  private rendererPromise: Promise<void> | null = null;
  private rendererGeneration = 0;
  private rendererInitializationError: string | null = null;
  private disposed = false;
  private frameShadowOccluders = new Float32Array(32);
  private frameSunRadius = 0;
  private frameShadowsEnabled = true;
  private currentSunPosition: readonly [number, number, number] = [0, 0, 0];
  private currentSunIntensity = 1;
  private frameDrawCalls=0;
  private frameTriangles=0;
  private frameSubmittedVertices=0;
  private uploadsRemainingThisFrame=0;
  private meshRequestsRemainingThisFrame=0;
  private readonly frameUploadCandidates: GlobalSurfaceUploadCandidate[] = [];
  private readonly frameUploadRuntimes = new Map<string, { runtime: WebGPUSurfaceRuntime; priorities: Map<string, number> }>();
  private uploadBodyCursor = 0;
  private readonly frameVisibleTiles=new Set<string>();
  /** Per-body pipeline counters keep selected topology separate from pages/meshes actually ready to draw. */
  private readonly frameBodyTileStats=new Map<string,{selected:number;targetResidentPages:number;targetResidentMeshes:number;targetReady:number;targetPending:number}>();
  private frameReservedPageCount=0;
  private frameBodiesAttempted=0;
  private frameBodiesOutOfRange=0;
  private frameBodiesBudgetBlocked=0;
  private frameBodiesWaitingSource=0;
  private frameBodiesWaitingTarget=0;
  private frameBodiesWaitingRenderer=0;
  private frameMissingPageTiles=0;
  private frameMissingMeshTiles=0;
  private meshTaskErrors=0;
  private lastMeshTaskError:string|null=null;
  private topologyErrors=0;
  private lastTopologyError:string|null=null;
  private activeSolidVolume: SolidVolumeGpuLease | null = null;
  private frameErrors=0;
  private lastFrameError:string|null=null;

  constructor(
    private readonly device: any,
    private readonly settings: WebGPUGeodesicSurfaceSettings,
    private sampleCount: 1 | 4 = 1,
    sharedManager?: VirtualSurfaceManager
  ) {
    // The CPU manager and its IndexedDB-backed pages do not depend on a GPU device.
    // A recovered backend can transfer the manager into the replacement surface system.
    this.manager = sharedManager ?? new VirtualSurfaceManager({ cpuBudgetBytes: settings.cpuBudgetBytes, workerCount: settings.workerCount });
    this.pages = new WebGPUSurfacePageCache(device, settings.pageResolution, 2, settings.gpuBudgetBytes, Math.min(MAX_PAGE_LAYERS, settings.maxPages ?? MAX_PAGE_LAYERS));
  }

  /** Transfers the CPU cache/worker pool to a replacement system during WebGPU device recovery. */
  releaseManagerForRecovery(): VirtualSurfaceManager {
    if (this.disposed) throw new Error('Cannot transfer a disposed geodesic surface system.');
    this.ownsManager = false;
    return this.manager;
  }

  initializeStep(): void {
    if (this.disposed || this.rendererInitializationError) return;
    try {
      if (!this.pages.ready) this.pages.initializeStep();
      if (this.pages.ready && !this.renderer && !this.rendererPromise) {
        const generation=this.rendererGeneration;
        this.rendererPromise = WebGPUGeodesicSurfaceRenderer.create(this.device, this.pages, this.sampleCount)
          .then(renderer => {
            if (this.disposed || generation!==this.rendererGeneration) renderer.dispose();
            else this.renderer = renderer;
          })
          .catch(error => {
            if(generation===this.rendererGeneration){
              this.rendererInitializationError = error instanceof Error ? error.message : String(error);
              this.rendererPromise = null;
            }
          });
      }
    } catch (error) {
      // GPU allocation/format failures must not abort the whole scene render loop.
      this.rendererInitializationError = error instanceof Error ? error.message : String(error);
      this.rendererPromise = null;
    }
  }

  /** Rebuilds only sample-count-dependent pipelines; generated pages and GPU page arrays stay resident. */
  reconfigureSampleCount(sampleCount:1|4):void{
    if(this.disposed||sampleCount===this.sampleCount)return;
    this.sampleCount=sampleCount;
    this.rendererGeneration++;
    this.renderer?.dispose();
    this.renderer=null;
    this.rendererPromise=null;
    this.rendererInitializationError=null;
    this.initializeStep();
  }

  /** Publishes authoritative regional snapshots for the next surface draw. */
  setRegionalThermalState(
    bodyId: string,
    snapshots: readonly ThermalReservoirSnapshot[],
    bindings: readonly RegionalThermalSurfaceBinding[],
    emissivity = 1
  ): void {
    if (this.disposed) throw new Error("Cannot update thermal state on a disposed surface system.");
    if (!bodyId.trim()) throw new TypeError("Thermal surface body ID must be non-empty.");
    const topology = this.topologyFor(bodyId);
    const state: RegionalThermalRenderState = {
      snapshots: snapshots.map(snapshot => ({
        ...snapshot,
        scope: { ...snapshot.scope },
        reservoirs: snapshot.reservoirs.map(reservoir => ({ ...reservoir })),
      })),
      bindings: bindings.map(binding => ({ regionId: binding.regionId, tileKeys: [...binding.tileKeys] })),
      emissivity,
      topologyVersion: -1,
      emissions: new Map(),
    };
    this.regionalThermalStates.set(bodyId, state);
    this.refreshRegionalThermalState(bodyId, topology);
  }

  /** Removes regional overrides; the existing body-wide profile emission remains the fallback. */
  clearRegionalThermalState(bodyId: string): void {
    this.regionalThermalStates.delete(bodyId);
  }

  recordFrameError(error: unknown): void {
    this.frameErrors++;
    this.lastFrameError=error instanceof Error?error.message:String(error);
  }

  beginFrame(): void {
    this.active.clear();this.desiredMeshes.clear();this.frameRetainedRootBodies.clear();
    // Visible root-face pins persist across frames; setVisibleTiles() applies only actual set differences.
    this.frameDrawCalls=0;this.frameTriangles=0;this.frameSubmittedVertices=0;this.uploadsRemainingThisFrame=this.settings.uploadsPerFrame;this.frameUploadCandidates.length=0;this.frameUploadRuntimes.clear();this.meshRequestsRemainingThisFrame=Math.min(4,this.manager.workerPool.maxPendingTasks);this.frameVisibleTiles.clear();this.frameBodyTileStats.clear();this.frameReservedPageCount=0;this.frameBodiesAttempted=0;this.frameBodiesOutOfRange=0;this.frameBodiesBudgetBlocked=0;this.frameBodiesWaitingSource=0;this.frameBodiesWaitingTarget=0;this.frameBodiesWaitingRenderer=0;this.frameMissingPageTiles=0;this.frameMissingMeshTiles=0;
  }

  /**
   * Keeps canonical root coverage resident for off-camera bodies in the focused
   * parent-planet system. Detailed pages are pinned only while their body is in
   * the camera; generated detail remains available through the CPU/IndexedDB cache.
   */
  retainBodySurface(body:BodyLike,profile:SurfaceProfile,_cameraPosition:ArrayLike<number>):void{
    if(this.disposed)return;
    const runtime=this.runtimes.get(body.id)??this.runtimeFor(body.id,profile);
    this.active.add(body.id);this.frameRetainedRootBodies.add(body.id);
    runtime.setVisibleTiles([]);runtime.setRootCpuResidencyPinned(true);runtime.demoteGpuPages();runtime.prefetchRootTiles(1);
  }

  /** Compatibility alias for solid ancestors retained by older callers. */
  retainBodyRoots(body:BodyLike,profile:SurfaceProfile,cameraPosition:ArrayLike<number>):void{
    this.retainBodySurface(body,profile,cameraPosition);
  }

  drawBody(
    pass: any,
    body: BodyLike,
    profile: SurfaceProfile,
    viewProjection: ArrayLike<number>,
    cameraPosition: ArrayLike<number>,
    sunPosition: readonly [number, number, number],
    cameraForward: ArrayLike<number>,
    verticalFovRadians: number,
    viewportWidthPx: number,
    viewportHeightPx: number,
    shadowOccluders: Float32Array = new Float32Array(32),
    sunRadius = 0,
    shadowsEnabled = true,
    targetErrorPx = this.settings.meshResolution >= 64 ? 1.5 : 2.5,
    remainingSurfaceBodies = 0,
    solidVolume?: SolidVolumeGpuLease
  ): boolean {
    if (this.disposed || profile.kind === 'gas-giant' || profile.kind === 'ice-giant') return false;
    this.activeSolidVolume = solidVolume ?? null;
    this.frameBodiesAttempted++;
    this.frameShadowOccluders.set(shadowOccluders);
    this.frameSunRadius = shadowsEnabled ? sunRadius : 0;
    this.frameShadowsEnabled = shadowsEnabled;
    this.currentSunPosition = sunPosition;
    const sunDistanceAU = Math.hypot(
      sunPosition[0] - body.position[0],
      sunPosition[1] - body.position[1],
      sunPosition[2] - body.position[2]
    );
    this.currentSunIntensity = solarIrradianceForDisplay(sunDistanceAU);
    const model = body.model;
    if (!Number.isFinite(Number(model[0])) || !Number.isFinite(Number(model[5]))) return false;

    // Переводимо відносну позицію камери з AU у метри та в локальну систему планети.
    const cameraDeltaWorld: Vec3 = [
      (Number(cameraPosition[0]) - body.position[0]) * METERS_PER_AU,
      (Number(cameraPosition[1]) - body.position[1]) * METERS_PER_AU,
      (Number(cameraPosition[2]) - body.position[2]) * METERS_PER_AU
    ];
    const axisX = normalize([Number(model[0]), Number(model[1]), Number(model[2])]);
    const axisY = normalize([Number(model[4]), Number(model[5]), Number(model[6])]);
    const axisZ = normalize([Number(model[8]), Number(model[9]), Number(model[10])]);
    const localCamera: Vec3 = [dot(cameraDeltaWorld, axisX), dot(cameraDeltaWorld, axisY), dot(cameraDeltaWorld, axisZ)];
    const forwardWorld = normalize([Number(cameraForward[0]), Number(cameraForward[1]), Number(cameraForward[2])]);
    const localForward: Vec3 = normalize([dot(forwardWorld, axisX), dot(forwardWorld, axisY), dot(forwardWorld, axisZ)]);

    const cameraDistance = Math.hypot(...localCamera);
    const residency = this.residency.update(body.id, cameraDistance);
    const existingRuntime = this.runtimes.get(body.id);
    const thermalEmission = thermalEmissionForSurface(profile.temperatureK) ?? undefined;

    // Beyond the Saturn–Titan apocentre range, render the lightweight native
    // WebGPU body sphere only. Keep cached surface data during the 15 s grace
    // period, then demote its GPU pages; never generate distant visible LOD.
    if (!isSurfaceDetailInRange(cameraDistance)) {
      this.frameBodiesOutOfRange++;
      if (existingRuntime) {
        existingRuntime.setVisibleTiles([]);
        if (residency.shouldPrefetchRoots) existingRuntime.prefetchRootTiles(1);
        if (residency.shouldDemoteGpuPages) {
          existingRuntime.setRootCpuResidencyPinned(false);
          existingRuntime.demoteGpuPages();
        }
      }
      this.desiredMeshes.set(body.id, new Set());
      return false;
    }

    const runtime = existingRuntime ?? this.runtimeFor(body.id, profile);
    const bodyMorphStart = this.bodyMorphStartedAt.get(body.id) ?? clockNow();
    this.bodyMorphStartedAt.set(body.id, bodyMorphStart);
    const bodyMorph = Math.min(1, Math.max(0, (clockNow() - bodyMorphStart) / 280));
    const topology = this.topologyFor(body.id);
    this.active.add(body.id);
    const lodCamera = {
      positionM: localCamera, forward: localForward, verticalFovRadians,
      viewportWidthPx, viewportHeightPx
    };
    // Only the front-facing root pages need GPU layers. The complete 20-face
    // topology remains intact; the permanent coverage sphere fills the hidden side.
    const visibleRootCount = Math.max(1, selectVisibleGeodesicTiles(
      baseGeoTiles(), lodCamera, profile.meanRadiusM
    ).length);
    // Shared page budget reserves the actual visible root footprint for later bodies.
    const occupiedPageBudget = Math.max(this.pages.pinnedPages, this.frameReservedPageCount);
    const availablePageBudget = resolveAvailableSurfacePageBudget(
      this.pages.capacity, occupiedPageBudget, remainingSurfaceBodies, visibleRootCount
    );
    if (availablePageBudget < visibleRootCount) { this.frameBodiesBudgetBlocked++; return false; }
    // Root-page prefetch and visible geodesic LOD share the same physical range.
    if (residency.warm) runtime.setRootCpuResidencyPinned(true);
    if (residency.shouldPrefetchRoots) runtime.prefetchRootTiles(1);
    const previousCamera = topology.lastSelectionCamera;
    const currentRadialDistance = Math.hypot(...localCamera);
    const previousRadialDistance = previousCamera ? Math.hypot(...previousCamera) : null;
    // Camera azimuth/elevation is deliberately ignored. Rebuild only after a
    // meaningful zoom change, with a 5% radial hysteresis band to prevent jitter.
    const movementLimit = Math.max(profile.meanRadiusM * 0.01, currentRadialDistance * 0.05);
    const moved = previousRadialDistance === null ||
      Math.abs(currentRadialDistance - previousRadialDistance) > movementLimit;
    const focalPixels = viewportHeightPx / (2 * Math.tan(verticalFovRadians / 2));
    const projectedRadiusPx = profile.meanRadiusM * focalPixels / Math.max(1, currentRadialDistance);
    // A clearly resolved body receives a full 560-leaf cover. Only when it is
    // genuinely tiny on screen do we return to the twenty canonical root faces.
    // Separate enter/exit thresholds prevent oscillation at the transition.
    const wasFullDetail = (topology.lastSelection?.tiles.length ?? 0) >= 560;
    const targetTileCount = wasFullDetail
      ? (projectedRadiusPx < 12 ? 20 : 560)
      : (projectedRadiusPx > 20 ? 560 : 20);
    // Keep the existing cover as a floor while other bodies compete for pages.
    // This prevents a resident 560-tile body from collapsing when cache pins vary.
    const currentTileCount = topology.lastSelection?.tiles.length ?? 20;
    // LOD topology is a complete sphere, while only a camera-visible fraction
    // needs GPU pages. Scale the full-cover leaf budget by the visible root ratio.
    const visibleRatio = Math.max(1 / 20, visibleRootCount / 20);
    const rawSelectionBudget = Math.max(20, Math.min(560, this.pages.capacity,
      Math.floor(availablePageBudget / visibleRatio)));
    const budgetCeiling = 20 + 3 * Math.floor((rawSelectionBudget - 20) / 3);
    const selectionBudget = Math.max(currentTileCount, budgetCeiling);
    const selectionTarget = Math.min(targetTileCount, selectionBudget);
    const selectionChanged = moved ||
      topology.lastSelectionFov !== verticalFovRadians ||
      topology.lastSelectionWidth !== viewportWidthPx ||
      topology.lastSelectionHeight !== viewportHeightPx ||
      topology.lastSelectionErrorPx !== targetErrorPx ||
      topology.lastSelectionBudget !== selectionBudget ||
      topology.lastSelectionTargetTiles !== selectionTarget;
    let selection = topology.lastSelection;
    if (!selection || selectionChanged) {
      selection = selectGeodesicLod({
        positionM: localCamera,
        forward: localForward,
        verticalFovRadians,
        viewportWidthPx,
        viewportHeightPx
      }, {
        planetRadiusM: profile.meanRadiusM,
        targetErrorPx: Math.max(0.5, Math.min(8, targetErrorPx)),
        maxDepth: 12,
        maxTiles: selectionBudget,
        minTiles: selectionTarget,
        previousSplitKeys: topology.splitKeys
      });
      topology.lastSelection = selection;
      topology.lastSelectionCamera = [...localCamera];
      topology.lastSelectionFov = verticalFovRadians;
      topology.lastSelectionWidth = viewportWidthPx;
      topology.lastSelectionHeight = viewportHeightPx;
      topology.lastSelectionBudget = selectionBudget;
      topology.lastSelectionTargetTiles = selectionTarget;
      topology.lastSelectionErrorPx = targetErrorPx;
    }

    if (!topology.transition && this.pages.capacity < 40) {
      // Якщо немає місця одночасно для кореневого та цільового наборів, залишаємо всі 20 граней без LOD-перемикання.
      selection = { tiles: baseGeoTiles(), stats: selection.stats };
    }

    const visibleSelectionTiles = selectVisibleGeodesicTiles(
      selection.tiles, lodCamera, profile.meanRadiusM
    );
    const visibleSelectionKeys = new Set(visibleSelectionTiles.map(tile => tile.id.key));
    const signature = selection.tiles.map(tile => tile.id.key).sort().join(',');
    if (signature !== topology.visibleSignature && !topology.transition) {
      const source = topology.runtime.getTileStates().filter(state => state.visible);
      // availablePageBudget already excludes pinned/reserved pages. Count only target
      // pages that must be uploaded; source pages are already resident and must not be
      // charged twice, otherwise large moon LODs stall at the twenty root faces.
      const additionalTargetPages = visibleSelectionTiles.reduce(
        (count, tile) => count + (runtime.hasResidentPage(tile) ? 0 : 1), 0
      );
      const canCrossfade = source.length > 0 && additionalTargetPages <= availablePageBudget;
      if (source.length > 0 && !canCrossfade) {
        // Не перемикаємо дерево без бюджету на одночасне старе й нове покриття:
        // інакше старі сторінки будуть відкріплені раніше, ніж завантажаться нові.
        // Поточна поверхня залишається стабільною, а новий LOD буде повторно оцінено
        // на наступних кадрах, коли спільний бюджет дозволить безпечний crossfade.
      } else {
        const nextTransition: TopologyTransition | null = canCrossfade
          ? { source, targetSignature: signature, blendStartedAt: null, completedSourceKeys:new Set<string>(), blendStartedAtBySource:new Map<string,number>() }
          : null;
        try {
          // Спочатку атомарно приймаємо нове дерево. Незавершений transition не можна
          // публікувати до успішної балансировки та перевірки бюджету сторінок.
          topology.runtime.reconcile(
            selection.tiles,
            visibleSelectionKeys,
            selectionBudget
          );
          topology.transition = nextTransition;
          topology.visibleSignature = signature;
          topology.lastStats = selection.stats;
          topology.splitKeys = collectSplitKeys(topology.runtime.activeTiles);
        } catch (error) {
          // Зберігаємо останнє коректне покриття, але не приховуємо причину невдалого LOD reconcile.
          this.topologyErrors++;
          this.lastTopologyError=error instanceof Error?error.message:String(error);
        }
      }
    }
    // Camera azimuth/elevation does not rebuild the full topology, but it must
    // update visibility against the tree that is actually active. During a crossfade
    // that tree can intentionally differ from the newest camera selection.
    const activeVisibleTiles = selectVisibleGeodesicTiles(
      topology.runtime.activeTiles, lodCamera, profile.meanRadiusM
    );
    topology.runtime.setVisible(new Set(activeVisibleTiles.map(tile => tile.id.key)));
    this.refreshRegionalThermalState(body.id, topology);
    // Поки поточний LOD crossfade не завершений, не замінюємо його цільовий набір новим.
    // Це не дозволяє руху камери нескінченно скидати blendStartedAt і закріплювати обидва набори сторінок.

    let sourceStates = topology.transition?.source ?? [];
    if (topology.transition && sourceStates.length) {
      const visibleSourceKeys = new Set(selectVisibleGeodesicTiles(
        sourceStates.map(state => state.tile), lodCamera, profile.meanRadiusM
      ).map(tile => tile.id.key));
      sourceStates = sourceStates.filter(state => visibleSourceKeys.has(state.tile.id.key));
      if (sourceStates.length === 0) topology.transition = null;
    }
    const states = topology.runtime.getTileStates().filter(state => state.visible);
    const targetTiles = states.map(state => state.tile);
    const unionByKey = new Map<string, GeoTile>();
    for (const state of sourceStates) unionByKey.set(state.tile.id.key, state.tile);
    for (const tile of targetTiles) unionByKey.set(tile.id.key, tile);
    const retainedTiles = [...unionByKey.values()];
    // Резервуємо також ще не завантажені сторінки, щоб наступні планети
    // не перепланували той самий вільний GPU-бюджет до завершення Worker uploads.
    this.frameReservedPageCount += retainedTiles.length;
    const retainedMeshKeys = new Set([...sourceStates, ...states].map(state =>
      state.tile.id.key + ':' + this.settings.meshResolution + ':' + profile.meanRadiusM + ':' + state.stitchMask
    ));
    runtime.retainMeshes(retainedMeshKeys);
    runtime.setVisibleTiles(retainedTiles);
    const sourceKeys = new Set(sourceStates.map(state => state.tile.id.key));
    const runtimePriorityByKey = new Map(states.map(state => [state.tile.id.key, state.priority] as const));
    if (this.pages.ready && this.uploadsRemainingThisFrame > 0) {
      this.collectVisibleTileUploadCandidates(body.id, runtime, tile =>
        (sourceKeys.has(tile.id.key) ? 1_000_000 : 0) +
        (runtimePriorityByKey.get(tile.id.key) ?? 0) -
        tile.id.level * 100 +
        dot(tileCenter(tile), localCamera) / Math.max(1, Math.hypot(...localCamera))
      );
    }

    const renderer = this.renderer;
    if (!renderer || targetTiles.length === 0) {
      this.frameBodiesWaitingRenderer++;
      return false;
    }
    const lightDirection = normalize([
      sunPosition[0] - body.position[0],
      sunPosition[1] - body.position[1],
      sunPosition[2] - body.position[2]
    ]);
    const desired = new Set<string>();
    const renderStates = topology.transition ? [...sourceStates, ...states] : states;
    const uniqueRenderStates = [...new Map(renderStates.map(state => [state.tile.id.key + '|s' + state.stitchMask, state])).values()];
    for (const state of uniqueRenderStates) {
      const tile = state.tile;
      const meshKey = body.id + '|' + tile.id.key + '|s' + state.stitchMask;
      desired.add(meshKey);
      if (this.meshRequestsRemainingThisFrame>0 && !renderer.hasMesh(meshKey) && !this.pendingMeshes.has(meshKey) &&
          this.manager.pendingCount < this.manager.workerPool.maxPendingTasks) {
        this.meshRequestsRemainingThisFrame--;
        this.pendingMeshes.add(meshKey);
        void runtime.requestTileMesh(
          tile, profile.meanRadiusM, this.settings.meshResolution, state.stitchMask,
          sourceKeys.has(tile.id.key) ? 10_000 : 10 + tile.id.level
        )
          .then(mesh => {
            if (!this.disposed && this.renderer===renderer && this.desiredMeshes.get(body.id)?.has(meshKey)) {
            renderer.uploadMesh(mesh, meshKey);
          }
          })
          .catch(error => {
            this.meshTaskErrors++;
            this.lastMeshTaskError=error instanceof Error?error.message:String(error);
          })
          .finally(() => this.pendingMeshes.delete(meshKey));
      }
    }
    const targetItems = states.map(state => ({ state, layer: runtime.getPageLayer(state.tile.id.key), key: body.id + '|' + state.tile.id.key + '|s' + state.stitchMask }));
    const targetResidentPages=targetItems.filter(item=>item.layer!==undefined).length;
    const targetResidentMeshes=targetItems.filter(item=>renderer.hasMesh(item.key)).length;
    const targetReadyTiles=targetItems.filter(item=>item.layer!==undefined&&renderer.hasMesh(item.key)).length;
    const targetReady = targetItems.length > 0 && targetReadyTiles===targetItems.length;
    this.frameBodyTileStats.set(body.id,{selected:targetItems.length,targetResidentPages,targetResidentMeshes,targetReady:targetReadyTiles,targetPending:targetItems.length-targetReadyTiles});
    if (topology.transition) {
      const transition = topology.transition;
      const sourceItems = sourceStates.map(state => ({ state, layer: runtime.getPageLayer(state.tile.id.key), key: body.id + '|' + state.tile.id.key + '|s' + state.stitchMask }));
      const sourceReady = sourceItems.length > 0 && sourceItems.every(item => item.layer !== undefined && renderer.hasMesh(item.key));
      this.desiredMeshes.set(body.id, desired);
      if (!sourceReady) {
        this.frameBodiesWaitingSource++;
        this.frameMissingPageTiles+=sourceItems.filter(item=>item.layer===undefined).length;
        this.frameMissingMeshTiles+=sourceItems.filter(item=>!renderer.hasMesh(item.key)).length;
        return false;
      }

      const progressiveGroups=createProgressiveRefinementGroups(
        sourceStates.map(item=>item.tile),
        states.map(item=>item.tile)
      );
      if(progressiveGroups){
        const sourceByKey=new Map(sourceItems.map(item=>[item.state.tile.id.key,item]));
        const targetByKey=new Map(targetItems.map(item=>[item.state.tile.id.key,item]));
        let waitingForGroups=false;
        for(const group of progressiveGroups){
          const source=sourceByKey.get(group.source.id.key);
          const targets=group.targets.map(tile=>targetByKey.get(tile.id.key)).filter((item):item is typeof targetItems[number]=>Boolean(item));
          if(!source||targets.length!==group.targets.length){
            waitingForGroups=true;
            continue;
          }
          if(transition.completedSourceKeys.has(group.source.id.key)){
            this.drawTileStates(pass,targets,renderer,viewProjection,model,profile.meanRadiusM,lightDirection,cameraPosition,{
              transitionAlpha:1,morph:bodyMorph,transitionRole:'blend',forceMorph:true
            });
            this.drawTileStates(pass,targets,renderer,viewProjection,model,profile.meanRadiusM,lightDirection,cameraPosition,{
              transitionAlpha:1,morph:bodyMorph,transitionRole:'depth',forceMorph:true
            });
            continue;
          }
          const groupReady=targets.length>0&&targets.every(item=>item.layer!==undefined&&renderer.hasMesh(item.key));
          if(!groupReady){
            waitingForGroups=true;
            this.drawTileStates(pass,[source],renderer,viewProjection,model,profile.meanRadiusM,lightDirection,cameraPosition,{morph:bodyMorph});
            continue;
          }
          const startedAt=transition.blendStartedAtBySource.get(group.source.id.key)??clockNow();
          transition.blendStartedAtBySource.set(group.source.id.key,startedAt);
          const blend=Math.min(1,Math.max(0,(clockNow()-startedAt)/LOD_CROSSFADE_MS));
          this.drawTileStates(pass,[source],renderer,viewProjection,model,profile.meanRadiusM,lightDirection,cameraPosition,{
            morph:bodyMorph,forceMorph:true,transitionRole:'source'
          });
          this.drawTileStates(pass,targets,renderer,viewProjection,model,profile.meanRadiusM,lightDirection,cameraPosition,{
            transitionAlpha:blend,morph:bodyMorph,transitionRole:'blend',forceMorph:true
          });
          this.drawTileStates(pass,targets,renderer,viewProjection,model,profile.meanRadiusM,lightDirection,cameraPosition,{
            transitionAlpha:1,morph:bodyMorph,transitionRole:'depth',forceMorph:true
          });
          if(blend>=1)transition.completedSourceKeys.add(group.source.id.key);
        }
        if(transition.completedSourceKeys.size===progressiveGroups.length){
          topology.transition=null;
          runtime.setVisibleTiles(targetTiles);
          runtime.retainMeshes(new Set(states.map(state=>state.tile.id.key+':'+this.settings.meshResolution+':'+profile.meanRadiusM+':'+state.stitchMask)));
          this.desiredMeshes.set(body.id,new Set(targetItems.map(item=>item.key)));
        }else if(waitingForGroups){
          this.frameBodiesWaitingTarget++;
          this.frameMissingPageTiles+=targetItems.filter(item=>item.layer===undefined).length;
          this.frameMissingMeshTiles+=targetItems.filter(item=>!renderer.hasMesh(item.key)).length;
        }
        return true;
      }

      // Coarsening/non-nested transitions keep the conservative whole-cover path.
      this.drawTileStates(pass, sourceItems, renderer, viewProjection, model, profile.meanRadiusM, lightDirection, cameraPosition, { morph: bodyMorph, forceMorph: true, transitionRole: 'source' });
      if (!targetReady) {
        this.frameBodiesWaitingTarget++;
        this.frameMissingPageTiles+=targetItems.filter(item=>item.layer===undefined).length;
        this.frameMissingMeshTiles+=targetItems.filter(item=>!renderer.hasMesh(item.key)).length;
        this.drawTileStates(pass, sourceItems, renderer, viewProjection, model, profile.meanRadiusM, lightDirection, cameraPosition, {
          morph: bodyMorph, forceMorph: true, transitionRole: 'depth'
        });
        return true;
      }
      if (transition.blendStartedAt === null) transition.blendStartedAt = clockNow();
      const blend = Math.min(1, Math.max(0, (clockNow() - transition.blendStartedAt) / LOD_CROSSFADE_MS));
      this.drawTileStates(pass, targetItems, renderer, viewProjection, model, profile.meanRadiusM, lightDirection, cameraPosition, {
        transitionAlpha: blend, morph: bodyMorph, transitionRole: 'blend', forceMorph: true
      });
      this.drawTileStates(pass, targetItems, renderer, viewProjection, model, profile.meanRadiusM, lightDirection, cameraPosition, {
        transitionAlpha: 1, morph: bodyMorph, transitionRole: 'depth', forceMorph: true
      });
      if (blend >= 1) {
        topology.transition = null;
        runtime.setVisibleTiles(targetTiles);
        runtime.retainMeshes(new Set(states.map(state => state.tile.id.key + ':' + this.settings.meshResolution + ':' + profile.meanRadiusM + ':' + state.stitchMask)));
        this.desiredMeshes.set(body.id, new Set(targetItems.map(item => item.key)));
      }
      return true;
    }
    this.desiredMeshes.set(body.id, new Set(targetItems.map(item => item.key)));
    if (!targetReady) {
      this.frameBodiesWaitingTarget++;
      this.frameMissingPageTiles+=targetItems.filter(item=>item.layer===undefined).length;
      this.frameMissingMeshTiles+=targetItems.filter(item=>!renderer.hasMesh(item.key)).length;
      // The smooth coverage sphere is already drawn underneath this renderer.
      // Paint every tile that is ready now instead of hiding the entire generated
      // surface until the slowest visible page/mesh finishes uploading.
      const readyItems=targetItems.filter(item=>item.layer!==undefined&&renderer.hasMesh(item.key));
      if(readyItems.length>0){
        this.drawTileStates(pass,readyItems,renderer,viewProjection,model,profile.meanRadiusM,lightDirection,cameraPosition,{morph:bodyMorph});
        return true;
      }
      return false;
    }
    this.drawTileStates(pass, targetItems, renderer, viewProjection, model, profile.meanRadiusM, lightDirection, cameraPosition, { morph: bodyMorph });
    return true;
  }

  private drawCanonicalRootFaces(pass:any,body:BodyLike,profile:SurfaceProfile,localCamera:Vec3,sunPosition:readonly [number,number,number],viewProjection:ArrayLike<number>,cameraPosition:ArrayLike<number>,remainingSurfaceBodies:number,thermalEmission?:ThermalEmission):boolean{
    const roots=baseGeoTiles(),runtime=this.runtimes.get(body.id)??this.runtimeFor(body.id,profile),topology=this.topologyFor(body.id);
    this.active.add(body.id);runtime.setRootCpuResidencyPinned(true);
    topology.runtime.setVisible(new Set(roots.map(tile=>tile.id.key)));
    this.refreshRegionalThermalState(body.id, topology);
    topology.visibleSignature=roots.map(tile=>tile.id.key).sort().join(',');
    const stats:GeodesicLodStats={tested:20,culledFrustum:0,culledHorizon:0,split:0,leaves:20,maxLevel:0,maxScreenErrorPx:0};
    topology.lastSelection={tiles:roots,stats};topology.lastStats=stats;topology.splitKeys.clear();topology.transition=null;
    const occupied=Math.max(Math.max(0,this.pages.pinnedPages-runtime.pinnedPageCount),this.frameReservedPageCount);
    const available=resolveAvailableSurfacePageBudget(this.pages.capacity,occupied,remainingSurfaceBodies,20);
    if(available<20){this.frameBodiesBudgetBlocked++;return false;}this.frameReservedPageCount+=20;
    runtime.setVisibleTiles(roots);const states=topology.runtime.getTileStates();
    const meshKeys=new Set(states.map(state=>body.id+'|'+state.tile.id.key+'|s'+state.stitchMask));runtime.retainMeshes(meshKeys);
    if(this.pages.ready&&this.uploadsRemainingThisFrame>0)this.collectVisibleTileUploadCandidates(body.id,runtime,tile=>dot(tileCenter(tile),localCamera)/Math.max(1,Math.hypot(...localCamera)));
    const renderer=this.renderer;if(!renderer){this.frameBodiesWaitingRenderer++;return false;}
    const lightDirection=normalize([sunPosition[0]-body.position[0],sunPosition[1]-body.position[1],sunPosition[2]-body.position[2]]),desired=new Set<string>();
    for(const state of states){const key=body.id+'|'+state.tile.id.key+'|s'+state.stitchMask;desired.add(key);if(this.meshRequestsRemainingThisFrame>0&&!renderer.hasMesh(key)&&!this.pendingMeshes.has(key)&&this.manager.pendingCount<this.manager.workerPool.maxPendingTasks){this.meshRequestsRemainingThisFrame--;this.pendingMeshes.add(key);void runtime.requestTileMesh(state.tile,profile.meanRadiusM,this.settings.meshResolution,0,100).then(mesh=>{if(!this.disposed&&this.renderer===renderer&&this.desiredMeshes.get(body.id)?.has(key))renderer.uploadMesh(mesh,key);}).catch(error=>{this.meshTaskErrors++;this.lastMeshTaskError=error instanceof Error?error.message:String(error);}).finally(()=>this.pendingMeshes.delete(key));}}
    this.desiredMeshes.set(body.id,desired);
    const items=states.map(state=>({state,layer:runtime.getPageLayer(state.tile.id.key),key:body.id+'|'+state.tile.id.key+'|s'+state.stitchMask}));
    const residentPages=items.filter(item=>item.layer!==undefined).length,residentMeshes=items.filter(item=>renderer.hasMesh(item.key)).length,ready=items.filter(item=>item.layer!==undefined&&renderer.hasMesh(item.key));
    this.frameBodyTileStats.set(body.id,{selected:20,targetResidentPages:residentPages,targetResidentMeshes:residentMeshes,targetReady:ready.length,targetPending:20-ready.length});
    this.frameMissingPageTiles+=20-residentPages;this.frameMissingMeshTiles+=20-residentMeshes;
    this.drawTileStates(pass,ready,renderer,viewProjection,body.model,profile.meanRadiusM,lightDirection,cameraPosition,{thermalEmission});return ready.length>0;
  }

  private collectVisibleTileUploadCandidates(
    bodyId: string,
    runtime: WebGPUSurfaceRuntime,
    priority: (tile: GeoTile) => number
  ): void {
    const candidates = runtime.getVisibleTileUploadCandidates(priority);
    if (candidates.length === 0) return;
    let entry = this.frameUploadRuntimes.get(bodyId);
    if (!entry) {
      entry = { runtime, priorities: new Map<string, number>() };
      this.frameUploadRuntimes.set(bodyId, entry);
    }
    for (const candidate of candidates) {
      entry.priorities.set(candidate.tileKey, candidate.priority);
      this.frameUploadCandidates.push({ bodyId, tileKey: candidate.tileKey, priority: candidate.priority });
    }
  }

  afterSubmit(): void { this.renderer?.afterSubmit(); }

  endFrame(): void {
    if (this.pages.ready && this.uploadsRemainingThisFrame > 0 && this.frameUploadCandidates.length > 0) {
      const workerSlots = Math.max(0, this.manager.workerPool.maxPendingTasks - this.manager.pendingCount);
      const budget = Math.min(this.uploadsRemainingThisFrame, workerSlots);
      const selection = selectGlobalSurfaceUploadCandidates(this.frameUploadCandidates, budget, this.uploadBodyCursor);
      this.uploadBodyCursor = selection.nextBodyCursor;
      const selectedByBody = new Map<string, Set<string>>();
      for (const candidate of selection.candidates) {
        let keys = selectedByBody.get(candidate.bodyId);
        if (!keys) { keys = new Set<string>(); selectedByBody.set(candidate.bodyId, keys); }
        keys.add(candidate.tileKey);
      }
      let startedTotal = 0;
      for (const [bodyId, keys] of selectedByBody) {
        const entry = this.frameUploadRuntimes.get(bodyId);
        if (!entry) continue;
        startedTotal += entry.runtime.startSelectedTileUploads(keys, tile => entry.priorities.get(tile.id.key) ?? 0);
      }
      this.uploadsRemainingThisFrame = Math.max(0, this.uploadsRemainingThisFrame - startedTotal);
    }
    for (const [id, runtime] of this.runtimes) if (!this.active.has(id)) { runtime.setVisibleTiles([]); runtime.setRootCpuResidencyPinned(false); runtime.demoteGpuPages(); }
    for(const id of this.retainedRootBodies)if(!this.frameRetainedRootBodies.has(id)){
      const runtime=this.runtimes.get(id);
      runtime?.clearRetainedPages();
      if(!this.active.has(id))runtime?.setRootCpuResidencyPinned(false);
      runtime?.demoteGpuPages();
    }
    this.retainedRootBodies=new Set(this.frameRetainedRootBodies);
    if (!this.renderer) return;

    // Зберігаємо нещодавно використані меші короткий час, щоб панорамування камери
    // не запускало повторну генерацію тих самих GPU-буферів на сусідніх кадрах.
    const now = clockNow();
    const desired = new Set<string>();
    for (const keys of this.desiredMeshes.values()) for (const key of keys) desired.add(key);
    const allKeys = this.renderer.meshKeys();
    const idle = allKeys
      .filter(key => !desired.has(key))
      .sort((a, b) => (this.meshLastUsedAt.get(a) ?? 0) - (this.meshLastUsedAt.get(b) ?? 0));
    // Camera reversals are common during planetary inspection. Keep a bounded
    // mesh working set warm for eight seconds so turning back does not immediately
    // rebuild thousands of vertices; visible meshes are never evicted here.
    const overBudget = Math.max(0, allKeys.length - 384);
    const staleBefore = now - 8000;
    let evicted = 0;
    for (const key of idle) {
      const lastUsed = this.meshLastUsedAt.get(key) ?? 0;
      if (lastUsed > staleBefore && evicted >= overBudget) continue;
      this.renderer.releaseMesh(key);
      this.meshLastUsedAt.delete(key);
      evicted++;
    }
  }

  getPlanetLodStats(bodyId: string): GeodesicLodStats | null {
    return this.topologies.get(bodyId)?.lastStats ?? null;
  }

  getFrameDiagnostics() {
    return {
      surfaceBodyCount:this.active.size,visibleGeodesicTiles:this.frameVisibleTiles.size,
      geodesicDrawCalls:this.frameDrawCalls,geodesicTriangles:this.frameTriangles,geodesicSubmittedVertices:this.frameSubmittedVertices,
      surfaceBodiesAttempted:this.frameBodiesAttempted,surfaceBodiesOutOfRange:this.frameBodiesOutOfRange,
      surfaceBodiesBudgetBlocked:this.frameBodiesBudgetBlocked,surfaceBodiesWaitingSource:this.frameBodiesWaitingSource,
      surfaceBodiesWaitingTarget:this.frameBodiesWaitingTarget,surfaceBodiesWaitingRenderer:this.frameBodiesWaitingRenderer,
      surfaceMissingPageTiles:this.frameMissingPageTiles,surfaceMissingMeshTiles:this.frameMissingMeshTiles,
      selectedGeodesicTiles:[...this.frameBodyTileStats.values()].reduce((sum,item)=>sum+item.selected,0),
      targetResidentPages:[...this.frameBodyTileStats.values()].reduce((sum,item)=>sum+item.targetResidentPages,0),
      targetResidentMeshes:[...this.frameBodyTileStats.values()].reduce((sum,item)=>sum+item.targetResidentMeshes,0),
      targetReadyTiles:[...this.frameBodyTileStats.values()].reduce((sum,item)=>sum+item.targetReady,0),
      targetPendingTiles:[...this.frameBodyTileStats.values()].reduce((sum,item)=>sum+item.targetPending,0)
    };
  }

  getTopologyDiagnostics() {
    const bodies=[...this.topologies.entries()].map(([bodyId,topology])=>{
      const audit=topology.runtime.topologyAudit,states=topology.runtime.getTileStates();
      const pipeline=this.frameBodyTileStats.get(bodyId);
      const drawnTiles=[...this.frameVisibleTiles].filter(key=>key.startsWith(bodyId+'|')).length;
      return {bodyId,valid:audit?.valid??false,activeTiles:states.length,selectedTiles:topology.lastSelection?.tiles.length??states.length,visibleTopologyTiles:states.filter(state=>state.visible).length,drawnTiles,targetResidentPages:pipeline?.targetResidentPages??0,targetResidentMeshes:pipeline?.targetResidentMeshes??0,targetReadyTiles:pipeline?.targetReady??0,targetPendingTiles:pipeline?.targetPending??(topology.lastSelection?.tiles.length??0),neighborPairs:topology.runtime.neighborMap.links.length/2,uncoveredEdges:audit?.uncoveredEdges??-1,overcoveredEdges:audit?.overcoveredEdges??-1,balanceViolations:audit?.balanceViolations??-1,maxNeighborLevelDifference:audit?.maxNeighborLevelDifference??-1,faceCoverageError:audit?.faceCoverageError??-1,missingFaces:audit?.missingFaces??[],transitionActive:Boolean(topology.transition),selectionTested:topology.lastStats?.tested??0,selectionSplit:topology.lastStats?.split??0,selectionMaxLevel:topology.lastStats?.maxLevel??0};
    });
    return {valid:bodies.length>0&&bodies.every(body=>body.valid),bodyCount:bodies.length,invalidBodies:bodies.filter(body=>!body.valid).length,activeTiles:bodies.reduce((sum,body)=>sum+body.activeTiles,0),visibleTiles:bodies.reduce((sum,body)=>sum+body.visibleTopologyTiles,0),uncoveredEdges:bodies.reduce((sum,body)=>sum+Math.max(0,body.uncoveredEdges),0),overcoveredEdges:bodies.reduce((sum,body)=>sum+Math.max(0,body.overcoveredEdges),0),balanceViolations:bodies.reduce((sum,body)=>sum+Math.max(0,body.balanceViolations),0),transitionBodies:bodies.filter(body=>body.transitionActive).length,bodies};
  }

  getCacheDiagnostics() {
    const page = this.pages.diagnostics;
    const cpuStateCounts = this.manager.stateCounts;
    const runtimes=[...this.runtimes.values()];
    const lastUploadError=[...runtimes].reverse().find(runtime=>runtime.lastUploadError)?.lastUploadError??null;
    return {
      ...page,
      ...this.getFrameDiagnostics(),
      topology:this.getTopologyDiagnostics(),
      uploadTaskErrors:runtimes.reduce((sum,runtime)=>sum+runtime.uploadErrors,0),
      lastUploadTaskError:lastUploadError,
      rendererInitializationError: this.rendererInitializationError,
      meshTaskErrors:this.meshTaskErrors,lastMeshTaskError:this.lastMeshTaskError,
      topologyErrors:this.topologyErrors,lastTopologyError:this.lastTopologyError,
      frameErrors:this.frameErrors,lastFrameError:this.lastFrameError,
      cpuCacheBytes: this.manager.memoryBytes,
      cpuCacheBudgetBytes: this.manager.cpuBudgetBytes,
      cpuCachePages: this.manager.cacheSize,
      generatedPages: this.manager.generatedPages,
      tileRetryAttempts:this.manager.tileRetryAttempts,
      tileRetrySuccesses:this.manager.tileRetrySuccesses,
      meshRetryAttempts:this.manager.meshRetryAttempts,
      meshRetrySuccesses:this.manager.meshRetrySuccesses,
      cpuCacheHits: this.manager.cpuCacheHits,
      persistentCacheHits: this.manager.persistentCacheHits,
      persistentWrites: this.manager.persistentWrites,
      persistentErrors: this.manager.persistentErrors,
      persistencePendingWrites: this.manager.persistencePendingWrites,
      cpuPinnedPages: this.manager.cpuPinnedPages,
      persistenceAvailable: this.manager.persistenceAvailable,
      persistenceStore: this.manager.store.diagnostics,
      residency: this.residency.diagnostics,
      visiblePages: cpuStateCounts.Visible,
      queuedPages: cpuStateCounts.Queued,
      generatingPages: cpuStateCounts.Generating,
      failedPages: cpuStateCounts.Failed,
      workerCount: this.manager.workerCount,
      workerHardwareConcurrency: this.manager.workerHardwareConcurrency,
      workerActive: this.manager.activeWorkers,
      workerQueued: this.manager.queuedCount,
      workerStartupErrors: this.manager.workerStartupErrors,
      workerRuntimeErrors: this.manager.workerRuntimeErrors,
      workerTaskErrors: this.manager.workerTaskErrors,
      cancelledTasks: this.manager.cancelledTasks,
      disposedTasks: this.manager.disposedTasks,
      workerRestarts: this.manager.workerRestarts,
      meshGenerationMs: this.manager.lastMeshGenerationMs,
      surfaceGenerationMs: this.manager.lastSurfaceGenerationMs,
      rootPrefetchPending: runtimes.reduce((sum,runtime)=>sum+runtime.rootPrefetchPending,0),
      rootPrefetchCompleted: runtimes.reduce((sum,runtime)=>sum+runtime.rootPrefetchCompleted,0),
      firstWorkerFailure: this.manager.startupFailure
    };
  }

  private drawTileStates(
    pass: any,
    items: readonly { readonly state: GeodesicTileState; readonly layer: number | undefined; readonly key: string }[],
    renderer: WebGPUGeodesicSurfaceRenderer,
    viewProjection: ArrayLike<number>,
    model: ArrayLike<number>,
    radiusM: number,
    lightDirection: readonly [number, number, number],
    cameraPosition: ArrayLike<number>,
    options: { readonly transitionAlpha?: number; readonly forceMorph?: boolean; readonly morph?: number; readonly transitionRole?: 'source' | 'blend' | 'depth'; readonly thermalEmission?: ThermalEmission } = {}
  ): void {
    for (const item of items) {
      if (item.layer === undefined) continue;
      const bodyId = item.key.slice(0, item.key.indexOf('|'));
      const regionalEmission = this.regionalThermalStates.get(bodyId)?.emissions.get(item.state.tile.id.key);
      const drawn=renderer.draw(pass, item.key, {
        viewProjection, model, radiusM, pageLayer: item.layer, lightDirection,
        lightIntensity: this.currentSunIntensity,
        cameraPosition: [Number(cameraPosition[0]), Number(cameraPosition[1]), Number(cameraPosition[2])],
        sunPosition: this.currentSunPosition,
        sunRadius: this.frameSunRadius,
        shadowOccluders: this.frameShadowOccluders,
        shadowsEnabled: this.frameShadowsEnabled,
        thermalEmission: regionalEmission ?? options.thermalEmission,
        pageResolution: this.settings.pageResolution, gutter: 2,
        // All tiles on a body share one displacement phase, even when uploads finish asynchronously.
        morph: options.forceMorph ? 1 : Math.max(0, Math.min(1, options.morph ?? 1)),
        transitionAlpha: options.transitionAlpha,
        transitionRole: options.transitionRole,
        solidVolume: this.activeSolidVolume ?? undefined
      });
      if(drawn){const indexCount=renderer.getMeshIndexCount(item.key);this.meshLastUsedAt.set(item.key,clockNow());this.frameDrawCalls++;this.frameSubmittedVertices+=indexCount;this.frameTriangles+=Math.floor(indexCount/3);this.frameVisibleTiles.add(item.key);}
    }
  }

  /** Reprojects only after authoritative thermal input or the active LOD topology changes. */
  private refreshRegionalThermalState(bodyId: string, topology: PlanetTopology): void {
    const state = this.regionalThermalStates.get(bodyId);
    if (!state || state.topologyVersion === topology.runtime.version) return;
    const leafBindings = resolveRegionalThermalLeafBindings(topology.runtime.activeTiles, state.bindings);
    const resolved = resolveRegionalThermalEmissions(state.snapshots, leafBindings, state.emissivity);
    state.emissions = new Map(resolved.emissions);
    state.topologyVersion = topology.runtime.version;
  }

  private topologyFor(id: string): PlanetTopology {
    let topology = this.topologies.get(id);
    if (!topology) {
      const roots = baseGeoTiles();
      topology = {
        runtime: new GeodesicSurfaceRuntime(id, { maxDepth: 12, maxTiles: this.pages.capacity, stitchResolution: this.settings.meshResolution }),
        splitKeys: new Set<string>(),
        // Початковий стан відповідає повному набору двадцяти базових граней.
        visibleSignature: roots.map(tile => tile.id.key).sort().join(','),
        lastStats: null,
        lastSelection: null,
        lastSelectionCamera: null,
        lastSelectionFov: 0,
        lastSelectionWidth: 0,
        lastSelectionHeight: 0,
        lastSelectionBudget: 0,
        lastSelectionTargetTiles: 20,
        lastSelectionErrorPx: 0,
        transition: null
      };
      this.topologies.set(id, topology);
    }
    return topology;
  }

  private runtimeFor(id: string, profile: SurfaceProfile): WebGPUSurfaceRuntime {
    let runtime = this.runtimes.get(id);
    if (!runtime) {
      runtime = new WebGPUSurfaceRuntime(this.device, id, profile, {
        resolution: this.settings.pageResolution, gutter: 2,
        gpuBudgetBytes: this.settings.gpuBudgetBytes, cpuBudgetBytes: this.settings.cpuBudgetBytes,
        workerCount: this.settings.workerCount, maxPages: MAX_PAGE_LAYERS
      }, this.manager, this.pages);
      this.runtimes.set(id, runtime);
    }
    return runtime;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const runtime of this.runtimes.values()) runtime.dispose();
    this.runtimes.clear();
    this.topologies.clear();
    this.regionalThermalStates.clear();
    this.residency.clear();
    this.renderer?.dispose();
    this.renderer = null;
    if (this.ownsManager) this.manager.dispose();
    this.pages.dispose();
    this.pendingMeshes.clear();
    this.desiredMeshes.clear();
    this.bodyMorphStartedAt.clear();
    this.activeSolidVolume = null;
    this.meshLastUsedAt.clear();
  }
}

function normalize(value: readonly number[]): [number, number, number] {
  const length = Math.hypot(value[0], value[1], value[2]) || 1;
  return [value[0] / length, value[1] / length, value[2] / length];
}
function dot(a: readonly number[], b: readonly number[]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function tileCenter(tile: GeoTile): [number, number, number] {
  const a=normalize(tile.triangle.a),b=normalize(tile.triangle.b),c=normalize(tile.triangle.c);
  return normalize([a[0]+b[0]+c[0],a[1]+b[1]+c[1],a[2]+b[2]+c[2]]);
}
function collectSplitKeys(tiles: readonly GeoTile[]): Set<string> {
  const keys = new Set<string>();
  for (const tile of tiles) {
    for (let length = 0; length < tile.id.path.length; length++) {
      keys.add(tile.id.face.toString(36) + ':' + (length === 0 ? 'root' : tile.id.path.slice(0, length)));
    }
  }
  return keys;
}
