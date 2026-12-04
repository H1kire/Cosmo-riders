import { VirtualSurfaceManager } from '../geodesic/virtual-surface-manager.ts';
import { baseGeoTiles, type GeoTile } from '../geodesic/icosphere.ts';
import type { GeodesicTileMesh } from '../geodesic/tile-mesh.ts';
import { surfaceTileKey, type SurfaceProfile, type SurfaceTileRequest } from '../geodesic/surface-tile.ts';
import { WebGPUSurfacePageCache } from './webgpu-surface-page-cache.ts';

export interface WebGPUSurfaceRuntimeOptions {
  readonly resolution?: number;
  readonly gutter?: number;
  readonly gpuBudgetBytes?: number;
  readonly cpuBudgetBytes?: number;
  readonly maxPages?: number;
  readonly workerCount?: number;
}

/** Поєднує геодезичний CPU tile pipeline з WebGPU page cache без WebGL-шляху. */
export class WebGPUSurfaceRuntime {
  readonly manager: VirtualSurfaceManager;
  readonly pages: WebGPUSurfacePageCache;
  readonly profile: SurfaceProfile;
  readonly resolution: number;
  readonly gutter: number;
  private readonly seed: number;
  private readonly planetId: string;
  private readonly visible = new Map<string, GeoTile>();
  /** Ключ сторінки незмінний для tile ID протягом життя цього runtime/profile. */
  private readonly pageKeyCache = new Map<string, string>();
  private readonly pinned = new Set<string>();
  private readonly retainedPageKeys = new Set<string>();
  private retainingSystemRoots = false;
  private readonly inFlight = new Map<string, Promise<number | undefined>>();
  private readonly meshInFlight = new Map<string, Promise<GeodesicTileMesh>>();
  private readonly rootPrefetchInFlight = new Set<string>();
  private rootPrefetchCursor = 0;
  private rootCpuResidencyPinned = false;
  private readonly rootPrefetchCompletedKeys = new Set<string>();
  private readonly meshes = new Map<string, GeodesicTileMesh>();
  private retainedMeshKeys: Set<string> | null = null;
  private disposed = false;
  private uploadTaskErrors = 0;
  private lastUploadTaskError: string | null = null;
  private readonly ownsManager: boolean;
  private readonly ownsPages: boolean;

  constructor(
    device: any,
    planetId: string,
    profile: SurfaceProfile,
    options: WebGPUSurfaceRuntimeOptions = {},
    manager?: VirtualSurfaceManager,
    sharedPages?: WebGPUSurfacePageCache
  ) {
    if (!planetId.trim()) throw new TypeError('Planet id must not be empty.');
    this.planetId = planetId;
    this.profile = profile;
    this.seed = profile.seed;
    this.resolution = options.resolution ?? 128;
    this.gutter = options.gutter ?? 2;
    if (!Number.isInteger(this.resolution) || this.resolution < 8 || this.resolution > 1024) {
      throw new RangeError('Surface tile resolution must be in [8, 1024].');
    }
    if (!Number.isInteger(this.gutter) || this.gutter < 0 || this.gutter > 16) {
      throw new RangeError('Surface tile gutter must be in [0, 16].');
    }
    this.ownsManager = !manager;
    this.ownsPages = !sharedPages;
    this.manager = manager ?? new VirtualSurfaceManager({ cpuBudgetBytes: options.cpuBudgetBytes, workerCount: options.workerCount });
    this.pages = sharedPages ?? new WebGPUSurfacePageCache(
      device,
      this.resolution,
      this.gutter,
      options.gpuBudgetBytes ?? 64 * 1024 * 1024,
      options.maxPages ?? 20
    );
  }

  get ready(): boolean { return this.pages.ready; }
  get visibleTileCount(): number { return this.visible.size; }
  get pinnedPageCount(): number { return this.pinned.size; }
  get pendingUploads(): number { return this.inFlight.size; }
  get residentPages(): number { return this.pages.residentPages; }
  get residentMeshes(): number { return this.meshes.size; }
  get pendingMeshes(): number { return this.meshInFlight.size; }
  get rootPrefetchPending(): number { return this.rootPrefetchInFlight.size; }
  get rootPrefetchCompleted(): number { return this.rootPrefetchCompletedKeys.size; }
  get uploadErrors(): number { return this.uploadTaskErrors; }
  get lastUploadError(): string | null { return this.lastUploadTaskError; }

  /** Викликати по одному разу за кадр до завершення п'ятиетапного виділення GPU-масивів. */
  initializeStep(): boolean {
    if (this.disposed) throw new Error('WebGPU surface runtime is disposed.');
    return this.pages.initializeStep();
  }

  /** Синхронізує видимі листки Quadtree та закріплює їх сторінки від LRU-витіснення. */
  setVisibleTiles(tiles: readonly GeoTile[]): void {
    if (this.disposed) throw new Error('WebGPU surface runtime is disposed.');
    const next = new Map<string, GeoTile>();
    for (const tile of tiles) {
      if (next.has(tile.id.key)) throw new Error('Visible geodesic tile list contains duplicate keys.');
      next.set(tile.id.key, tile);
    }
    const nextPageKeys = new Set([...next.values()].map(tile => this.pageKeyFor(tile)));
    for (const key of this.pinned) {
      if (!nextPageKeys.has(key) && !this.retainedPageKeys.has(key)) {
        this.pages.unpin(key);
        this.pinned.delete(key);
        this.manager.markVisible(key, false);
      }
    }
    this.visible.clear();
    for (const [key, tile] of next) {
      this.visible.set(key, tile);
      const pageKey = this.pageKeyFor(tile);
      this.manager.markVisible(pageKey, true);
      if (this.pages.getLayer(pageKey) !== undefined) {
        if (!this.pinned.has(pageKey) && this.pages.pin(pageKey)) this.pinned.add(pageKey);
        if (this.retainingSystemRoots && tile.id.level === 0) this.retainedPageKeys.add(pageKey);
      }
    }
  }

  /** Pins only canonical root pages for off-camera bodies in the focused system.
   * Visible detailed leaves are protected by setVisibleTiles; old detail remains in RAM/IndexedDB.
   */
  retainResidentRootPages(): number {
    if (this.disposed) return 0;
    this.retainingSystemRoots = true;
    let retained = 0;
    for (const tile of baseGeoTiles()) {
      const key = this.pageKeyFor(tile);
      if (this.retainedPageKeys.has(key)) continue;
      // A visible root already owns one pin; mark it retained without double-pinning.
      if (this.pinned.has(key) || this.pages.pin(key)) {
        this.pinned.add(key);
        this.retainedPageKeys.add(key);
        retained++;
      }
    }
    return retained;
  }

  /** Releases system-level pins; currently visible leaves stay protected by the visible set. */
  clearRetainedPages(): void {
    if (this.disposed || this.retainedPageKeys.size === 0) { this.retainingSystemRoots = false; return; }
    this.retainingSystemRoots = false;
    const visibleKeys = new Set([...this.visible.values()].map(tile => this.pageKeyFor(tile)));
    for (const key of this.retainedPageKeys) {
      if (visibleKeys.has(key)) continue;
      if (this.pinned.has(key)) {
        this.pages.unpin(key);
        this.pinned.delete(key);
      }
      this.manager.markVisible(key, false);
    }
    this.retainedPageKeys.clear();
  }

  /** Починає обмежену кількість завантажень і повертає кількість реально запущених запитів. */
  getVisibleTileUploadCandidates(priority: (tile: GeoTile) => number = () => 0): { readonly tileKey: string; readonly priority: number }[] {
    if (this.disposed || !this.pages.ready) return [];
    const candidates: { tileKey: string; priority: number }[] = [];
    for (const [tileKey, tile] of this.visible) {
      const pageKey = this.pageKeyFor(tile);
      if (this.pages.getLayer(pageKey) !== undefined || this.inFlight.has(pageKey)) continue;
      const value = priority(tile);
      if (!Number.isFinite(value)) continue;
      candidates.push({ tileKey, priority: value });
    }
    return candidates;
  }

  /** Starts only the globally selected visible requests; selection is shared across all bodies. */
  startSelectedTileUploads(
    tileKeys: ReadonlySet<string>,
    priority: (tile: GeoTile) => number = () => 0
  ): number {
    if (tileKeys.size === 0) return 0;
    const prepared = this.prepareVisibleTileUploads(priority, tileKeys.size, tileKeys);
    void Promise.all(prepared.tasks).catch(error => {
      this.uploadTaskErrors++;
      this.lastUploadTaskError=error instanceof Error?error.message:String(error);
    });
    return prepared.started;
  }

  startVisibleTileUploads(priority: (tile: GeoTile) => number = () => 0, maxNewRequests = this.manager.workerPool.maxPendingTasks): number {
    const prepared = this.prepareVisibleTileUploads(priority, maxNewRequests);
    void Promise.all(prepared.tasks).catch(error => {
      this.uploadTaskErrors++;
      this.lastUploadTaskError=error instanceof Error?error.message:String(error);
    });
    return prepared.started;
  }

  /** Сумісний асинхронний API для ініціалізаційних та тестових сценаріїв. */
  async uploadVisibleTiles(priority: (tile: GeoTile) => number = () => 0, maxNewRequests = this.manager.workerPool.maxPendingTasks): Promise<void> {
    const prepared = this.prepareVisibleTileUploads(priority, maxNewRequests);
    await Promise.all(prepared.tasks);
  }

  private prepareVisibleTileUploads(
    priority: (tile: GeoTile) => number,
    maxNewRequests: number,
    allowedTileKeys?: ReadonlySet<string>
  ): { readonly started: number; readonly tasks: Promise<number | undefined>[] } {
    if (this.disposed) throw new Error('WebGPU surface runtime is disposed.');
    if (!this.pages.ready) throw new Error('WebGPU surface page arrays are not initialized.');
    const tasks: Promise<number | undefined>[] = [];
    const availableRequests = Math.max(0, this.manager.workerPool.maxPendingTasks - this.manager.pendingCount);
    const requestBudget = Math.min(Math.max(0, Math.floor(maxNewRequests)), availableRequests);
    let started = 0;
    const ordered = [...this.visible.entries()].sort((a, b) => priority(b[1]) - priority(a[1]));
    for (const [tileKey, tile] of ordered) {
      if (allowedTileKeys && !allowedTileKeys.has(tileKey)) continue;
      const pageKey = this.pageKeyFor(tile);
      const request = this.requestFor(tile);
      const resident = this.pages.getLayer(pageKey);
      if (resident !== undefined) {
        if (!this.pinned.has(pageKey) && this.pages.pin(pageKey)) this.pinned.add(pageKey);
        if (this.retainingSystemRoots && tile.id.level === 0) this.retainedPageKeys.add(pageKey);
        continue;
      }
      let pending = this.inFlight.get(pageKey);
      if (!pending && started >= requestBudget) continue;
      if (!pending) {
        started++;
        this.manager.markUploadPending(pageKey);
        pending = this.manager.request(request, priority(tile)).then(surface => {
          if (this.disposed || !this.visible.has(tileKey)) return undefined;
          const layer = this.pages.upload(surface);
          this.manager.markGpuReady(pageKey);
          if (this.pages.pin(pageKey)) this.pinned.add(pageKey);
          if (this.retainingSystemRoots && tile.id.level === 0) this.retainedPageKeys.add(pageKey);
          return layer;
        }).finally(() => this.inFlight.delete(pageKey));
        this.inFlight.set(pageKey, pending);
      }
      tasks.push(pending);
    }
    return { started, tasks };
  }
  /**
   * Готує кореневе покриття поза поточним видимим LOD.
   * Один новий root tile за кадр на тіло: видимі запити мають вищий пріоритет,
   * а готові сторінки залишаються в CPU-кеші до моменту повороту камери.
   */
  prefetchRootTiles(maxNewRequests = 1): number {
    if (this.disposed || maxNewRequests <= 0) return 0;
    const roots = baseGeoTiles();
    let started = 0;
    let checked = 0;
    const limit = Math.min(roots.length, Math.floor(maxNewRequests));
    while (started < limit && checked < roots.length) {
      const tile = roots[this.rootPrefetchCursor % roots.length];
      this.rootPrefetchCursor = (this.rootPrefetchCursor + 1) % roots.length;
      checked++;
      const pageKey = this.pageKeyFor(tile);
      // A completed page may have left RAM after LRU pressure. Do not treat the
      // historical completion marker as residency: manager.request() can restore it
      // from IndexedDB instead of regenerating it.
      if (this.pages.getLayer(pageKey) !== undefined || this.manager.getCached(pageKey) ||
          this.rootPrefetchInFlight.has(pageKey)) continue;
      if (this.manager.pendingCount >= this.manager.workerPool.maxPendingTasks) break;
      this.rootPrefetchInFlight.add(pageKey);
      void this.manager.request(this.requestFor(tile), -100)
        .then(() => { this.rootPrefetchCompletedKeys.add(pageKey); })
        .catch(() => { /* A full queue or transient worker failure is retried on a later frame. */ })
        .finally(() => this.rootPrefetchInFlight.delete(pageKey));
      started++;
    }
    return started;
  }

  /** Отримує індексований трикутний меш з того самого обмеженого Worker Pool. */
  async requestTileMesh(tile: GeoTile, radiusM: number, resolution = 32, coarseEdgeMask = 0, priority = 0): Promise<GeodesicTileMesh> {
    if (this.disposed) throw new Error('WebGPU surface runtime is disposed.');
    const key = tile.id.key + ':' + resolution + ':' + radiusM + ':' + coarseEdgeMask;
    const cached = this.meshes.get(key);
    if (cached) return cached;
    let pending = this.meshInFlight.get(key);
    if (!pending) {
      pending = this.manager.requestMesh(tile, resolution, radiusM, priority, undefined, coarseEdgeMask).then(mesh => {
        if (!this.disposed && (this.retainedMeshKeys === null || this.retainedMeshKeys.has(key))) this.meshes.set(key, mesh);
        return mesh;
      }).finally(() => this.meshInFlight.delete(key));
      this.meshInFlight.set(key, pending);
    }
    return pending;
  }

  retainMeshes(keys: ReadonlySet<string>): void {
    this.retainedMeshKeys = new Set(keys);
    for (const key of this.meshes.keys()) if (!this.retainedMeshKeys.has(key)) this.meshes.delete(key);
  }

  hasResidentPage(tile: GeoTile): boolean {
    return !this.disposed && this.pages.getLayer(this.pageKeyFor(tile)) !== undefined;
  }

  getPageLayer(tileKey: string): number | undefined {
    const tile = this.visible.get(tileKey);
    return tile ? this.pages.getLayer(this.pageKeyFor(tile)) : undefined;
  }

  /** Pins or releases the body's twenty canonical root pages in the CPU warm cache. */
  setRootCpuResidencyPinned(pinned: boolean): void {
    if (this.disposed || this.rootCpuResidencyPinned === pinned) return;
    this.rootCpuResidencyPinned = pinned;
    for (const tile of baseGeoTiles()) {
      const key = this.pageKeyFor(tile);
      if (pinned) this.manager.pinCpu(key);
      else this.manager.unpinCpu(key);
    }
  }

  /** Demotes all currently known, non-pinned pages from GPU while retaining RAM/IndexedDB payloads. */
  demoteGpuPages(): number {
    if (this.disposed) return 0;
    let demoted = 0;
    for (const key of this.pageKeyCache.values()) if (this.pages.evict(key)) demoted++;
    return demoted;
  }

  private pageKeyFor(tile: GeoTile): string {
    const cached = this.pageKeyCache.get(tile.id.key);
    if (cached !== undefined) return cached;
    // Обмежуємо пам'ять кешу ключів для довгих сесій із багатьма LOD-рівнями.
    if (this.pageKeyCache.size >= 8192) this.pageKeyCache.clear();
    const key = surfaceTileKey(this.requestFor(tile));
    this.pageKeyCache.set(tile.id.key, key);
    return key;
  }

  private requestFor(tile: GeoTile): SurfaceTileRequest {
    return {
      planetId: this.planetId,
      seed: this.seed,
      tile: tile.id,
      resolution: this.resolution,
      gutter: this.gutter,
      profile: this.profile
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const key of this.pinned) this.pages.unpin(key);
    this.pinned.clear();
    this.visible.clear();
    if (this.ownsPages) this.pages.dispose();
    if (this.ownsManager) this.manager.dispose();
    this.inFlight.clear();
    this.meshInFlight.clear();
    this.rootPrefetchInFlight.clear();
    this.rootPrefetchCompletedKeys.clear();
    this.pageKeyCache.clear();
    this.meshes.clear();
  }
}
