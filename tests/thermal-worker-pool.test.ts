import test from "node:test";
import assert from "node:assert/strict";
import { ThermalWorkerPool } from "../src/planetary-simulation/thermal-worker-pool.ts";
import type { ThermalWorkerExecuteRequest, ThermalWorkerResponse } from "../src/planetary-simulation/thermal-worker-protocol.ts";

class FakeWorker {
  onmessage: ((event: MessageEvent<ThermalWorkerResponse | { readonly type: "ready" }>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  requests: ThermalWorkerExecuteRequest[] = [];
  terminated = false;
  constructor() { queueMicrotask(() => this.onmessage?.({ data: { type: "ready" } } as MessageEvent)); }
  postMessage(request: ThermalWorkerExecuteRequest): void { this.requests.push(request); }
  terminate(): void { this.terminated = true; }
  respond(index: number): void {
    const request = this.requests[index];
    this.onmessage?.({ data: {
      type: "result", taskId: request.taskId, scopeKey: request.scopeKey,
      snapshotRevision: request.snapshotRevision, snapshot: request.openingSnapshot,
    } } as MessageEvent);
  }
}

const input = (revision: string) => ({
  job: {
    scope: { kind: "regional" as const, regionId: 7 },
    intervalStartGameMicros: "10", intervalEndGameMicros: "20", priority: 200,
    integrationBudget: { maxEvents: 8, maxReservoirs: 4 },
  },
  openingSnapshot: {
    accountedAtGameMicros: "10", scope: { kind: "regional" as const, regionId: 7 }, reservoirs: [],
  },
  snapshotRevision: revision,
  batch: { intervalStartGameMicros: "10", intervalEndGameMicros: "20", events: [] },
});

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

test("thermal Worker pool is bounded and supersedes stale same-scope tasks safely", async () => {
  const workers: FakeWorker[] = [];
  const pool = new ThermalWorkerPool({
    concurrency: 1,
    maxPendingTasks: 4,
    workerFactory: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
  });
  const first = pool.submit(input("1")).then(
    () => null,
    error => error as Error,
  );
  await tick();
  assert.equal(workers[0].requests.length, 1);

  const second = pool.submit(input("2"));
  const firstError = await first;
  assert.match(firstError?.message ?? "", /superseded/);
  assert.equal(pool.activeCount, 1);

  workers[0].respond(0);
  await tick();
  assert.equal(workers[0].requests.length, 2);
  workers[0].respond(1);
  const result = await second;
  assert.equal(result.accountedAtGameMicros, "10");
  assert.equal(pool.concurrency, 1);
  pool.dispose();
  assert.equal(workers[0].terminated, true);
});

test("thermal Worker pool permits retrying the same revision after completion", async () => {
  const workers: FakeWorker[] = [];
  const pool = new ThermalWorkerPool({
    concurrency: 1,
    workerFactory: () => { const worker = new FakeWorker(); workers.push(worker); return worker; },
  });
  const first = pool.submit(input("12"));
  await tick();
  workers[0].respond(0);
  await first;

  const retry = pool.submit(input("12"));
  await tick();
  assert.equal(workers[0].requests.length, 2);
  workers[0].respond(1);
  await retry;
  pool.dispose();
});
