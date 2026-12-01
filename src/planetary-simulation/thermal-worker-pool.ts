import {
  isThermalWorkerResultCurrent,
  thermalScopeKey,
  type ThermalWorkerExecuteRequest,
  type ThermalWorkerResponse,
} from "./thermal-worker-protocol";
import type { ThermalReservoirSnapshot } from "./contracts/thermal-reservoir";
import type { ThermalScheduledJob } from "./contracts/thermal-scheduler";
import type { ThermalTransferBatch } from "./contracts/thermal-transfer";

export class ThermalWorkerTaskError extends Error {
  constructor(message: string, readonly taskId?: number) {
    super(message);
    this.name = "ThermalWorkerTaskError";
  }
}

interface WorkerLike {
  onmessage: ((event: MessageEvent<ThermalWorkerResponse | { readonly type: "ready" }>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(value: ThermalWorkerExecuteRequest): void;
  terminate(): void;
}
interface Task {
  readonly request: ThermalWorkerExecuteRequest;
  readonly resolve: (snapshot: ThermalReservoirSnapshot) => void;
  readonly reject: (error: Error) => void;
  readonly signal?: AbortSignal;
  abort?: () => void;
  settled: boolean;
}
interface Slot { readonly worker: WorkerLike; ready: boolean; task: Task | null; }

/**
 * Bounded thermal Worker executor. Newer submissions for the same scope
 * supersede older work; callers must still compare the returned revision with
 * their authoritative revision before committing persistence.
 */
export class ThermalWorkerPool {
  readonly concurrency: number;
  readonly maxPendingTasks: number;
  private readonly slots: Slot[] = [];
  private readonly queue: Task[] = [];
  private readonly latestRevisionByScope = new Map<string, string>();
  private nextTaskId = 0;
  private disposed = false;
  private startupFailure: string | null = null;

  constructor(options: { concurrency?: number; maxPendingTasks?: number; workerFactory?: () => WorkerLike } = {}) {
    const cores = typeof navigator !== "undefined" && Number.isFinite(navigator.hardwareConcurrency)
      ? navigator.hardwareConcurrency : 4;
    this.concurrency = Math.max(1, Math.min(2, Math.max(1, cores - 1), Math.floor(options.concurrency ?? 2)));
    this.maxPendingTasks = Math.max(this.concurrency, Math.min(16, Math.floor(options.maxPendingTasks ?? this.concurrency * 4)));
    const factory = options.workerFactory ?? (() =>
      new Worker(new URL("./thermal-simulation-worker.ts", import.meta.url), { type: "module" }) as unknown as WorkerLike);
    if (typeof Worker === "undefined" && !options.workerFactory) {
      this.startupFailure = "Web Worker API is unavailable.";
      return;
    }
    for (let i = 0; i < this.concurrency; i++) {
      try {
        const worker = factory();
        const slot: Slot = { worker, ready: false, task: null };
        worker.onmessage = event => {
          if (event.data?.type === "ready") { slot.ready = true; this.pump(); return; }
          this.finish(slot, event.data as ThermalWorkerResponse);
        };
        worker.onerror = event => {
          event.preventDefault?.();
          const failedTask = slot.task;
          slot.task = null;
          if (failedTask) {
            this.releaseScopeRevision(failedTask);
            this.settle(failedTask, new ThermalWorkerTaskError(event.message || "Thermal Worker failed.", failedTask.request.taskId));
          }
          worker.terminate();
          const index = this.slots.indexOf(slot);
          if (index >= 0) this.slots.splice(index, 1);
          this.failQueuedIfUnavailable();
          this.pump();
        };
        this.slots.push(slot);
      } catch (error) {
        this.startupFailure = error instanceof Error ? error.message : String(error);
      }
    }
  }

  submit(input: {
    readonly job: ThermalScheduledJob;
    readonly openingSnapshot: ThermalReservoirSnapshot;
    readonly snapshotRevision: string;
    readonly batch: ThermalTransferBatch;
    readonly signal?: AbortSignal;
  }): Promise<ThermalReservoirSnapshot> {
    if (this.disposed) return Promise.reject(new ThermalWorkerTaskError("Thermal Worker pool is disposed."));
    if (input.signal?.aborted) return Promise.reject(new DOMException("Thermal task aborted.", "AbortError"));
    if (!input.snapshotRevision.trim()) return Promise.reject(new ThermalWorkerTaskError("Snapshot revision is required."));
    try {
      if (BigInt(input.snapshotRevision) < 0n) throw new Error("negative");
    } catch {
      return Promise.reject(new ThermalWorkerTaskError("Snapshot revision must be a non-negative decimal integer."));
    }
    if (this.slots.length === 0) return Promise.reject(new ThermalWorkerTaskError(this.startupFailure ?? "No thermal Workers are available."));
    const scopeKey = thermalScopeKey(input.job.scope);
    const taskId = ++this.nextTaskId;
    const request: ThermalWorkerExecuteRequest = {
      type: "execute", taskId, scopeKey, snapshotRevision: input.snapshotRevision,
      job: input.job, openingSnapshot: input.openingSnapshot, batch: input.batch,
    };
    return new Promise((resolve, reject) => {
      const task: Task = { request, resolve, reject, signal: input.signal, settled: false };
      const hasPendingScope = this.queue.some(item => item.request.scopeKey === scopeKey)
        || this.slots.some(slot => slot.task?.request.scopeKey === scopeKey);
      const previous = this.latestRevisionByScope.get(scopeKey);
      if (previous !== undefined && hasPendingScope) {
        let previousRevision: bigint, incomingRevision: bigint;
        try {
          previousRevision = BigInt(previous);
          incomingRevision = BigInt(input.snapshotRevision);
        } catch {
          reject(new ThermalWorkerTaskError("Snapshot revisions must be decimal integers.", taskId));
          return;
        }
        if (incomingRevision <= previousRevision) {
          reject(new ThermalWorkerTaskError("Thermal task revision is stale or already scheduled.", taskId));
          return;
        }
        this.supersedeScope(scopeKey);
      } else if (!hasPendingScope) {
        this.latestRevisionByScope.delete(scopeKey);
      }
      if (this.queue.length + this.slots.filter(slot => slot.task).length >= this.maxPendingTasks) {
        reject(new ThermalWorkerTaskError("Thermal Worker queue reached its configured task limit.", taskId));
        return;
      }
      this.latestRevisionByScope.set(scopeKey, input.snapshotRevision);
      if (input.signal) {
        task.abort = () => {
          this.removeQueued(task);
          this.settle(task, new DOMException("Thermal task aborted.", "AbortError"));
        };
        input.signal.addEventListener("abort", task.abort, { once: true });
      }
      this.queue.push(task);
      this.pump();
    });
  }

  private supersedeScope(scopeKey: string): void {
    for (const task of [...this.queue]) {
      if (task.request.scopeKey === scopeKey) {
        this.removeQueued(task);
        this.settle(task, new ThermalWorkerTaskError("Thermal task superseded by a newer snapshot revision.", task.request.taskId));
      }
    }
    for (const slot of this.slots) {
      const task = slot.task;
      if (task?.request.scopeKey === scopeKey) {
        // Keep the slot occupied until the old Worker message is drained. Workers
        // cannot be preempted; reusing this slot early would misroute its reply.
        this.settle(task, new ThermalWorkerTaskError("Thermal task superseded by a newer snapshot revision.", task.request.taskId));
      }
    }
    this.pump();
  }

  private removeQueued(task: Task): void {
    const index = this.queue.indexOf(task);
    if (index >= 0) this.queue.splice(index, 1);
    this.releaseScopeRevision(task);
  }

  private releaseScopeRevision(task: Task): void {
    const key = task.request.scopeKey;
    if (this.latestRevisionByScope.get(key) !== task.request.snapshotRevision) return;
    const stillPending = this.queue.some(item => item.request.scopeKey === key)
      || this.slots.some(slot => slot.task?.request.scopeKey === key);
    if (!stillPending) this.latestRevisionByScope.delete(key);
  }

  private settle(task: Task, error?: Error, snapshot?: ThermalReservoirSnapshot): void {
    if (task.settled) return;
    task.settled = true;
    if (task.abort) task.signal?.removeEventListener("abort", task.abort);
    if (error) task.reject(error);
    else if (snapshot) task.resolve(snapshot);
    else task.reject(new ThermalWorkerTaskError("Thermal Worker returned an empty result.", task.request.taskId));
  }

  private finish(slot: Slot, response: ThermalWorkerResponse): void {
    const task = slot.task;
    if (!task) return;
    slot.task = null;
    this.releaseScopeRevision(task);
    if (!response || response.taskId !== task.request.taskId) {
      this.settle(task, new ThermalWorkerTaskError("Thermal Worker returned a mismatched task ID.", task.request.taskId));
      this.pump();
      return;
    }
    if (!isThermalWorkerResultCurrent(response, {
      scopeKey: task.request.scopeKey, snapshotRevision: task.request.snapshotRevision,
    })) {
      this.settle(task, new ThermalWorkerTaskError("Thermal Worker returned a stale scope or snapshot revision.", task.request.taskId));
    } else if (response.type === "error") {
      this.settle(task, new ThermalWorkerTaskError(response.error, response.taskId));
    } else {
      this.settle(task, undefined, response.snapshot);
    }
    this.pump();
  }

  private pump(): void {
    if (this.disposed) return;
    for (const slot of this.slots) {
      if (!slot.ready || slot.task) continue;
      let task: Task | undefined;
      while (this.queue.length && !task) {
        const candidate = this.queue.shift()!;
        if (!candidate.settled) task = candidate;
      }
      if (!task) continue;
      slot.task = task;
      try { slot.worker.postMessage(task.request); }
      catch (error) {
        slot.task = null;
        this.releaseScopeRevision(task);
        this.settle(task, new ThermalWorkerTaskError(error instanceof Error ? error.message : String(error), task.request.taskId));
      }
    }
  }

  private failQueuedIfUnavailable(): void {
    if (this.slots.length > 0) return;
    const message = this.startupFailure ?? "All thermal Workers failed.";
    for (const task of this.queue.splice(0)) {
      this.releaseScopeRevision(task);
      this.settle(task, new ThermalWorkerTaskError(message, task.request.taskId));
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const task of this.queue.splice(0)) this.settle(task, new DOMException("Thermal Worker pool disposed.", "AbortError"));
    for (const slot of this.slots) {
      if (slot.task) this.settle(slot.task, new DOMException("Thermal Worker pool disposed.", "AbortError"));
      slot.worker.terminate();
    }
    this.slots.length = 0;
    this.latestRevisionByScope.clear();
  }

  get queuedCount(): number { return this.queue.length; }
  get activeCount(): number { return this.slots.filter(slot => slot.task !== null).length; }
  get workerCount(): number { return this.slots.length; }
  get startupError(): string | null { return this.startupFailure; }
}
