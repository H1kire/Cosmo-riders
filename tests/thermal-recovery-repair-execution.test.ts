import test from "node:test";
import assert from "node:assert/strict";
import { PlanetaryThermalPersistenceRuntimeAdapter } from "../src/planetary-simulation/thermal-persistence-runtime-adapter.ts";
import { PlanetaryThermalIndexedDbStore } from "../src/planetary-simulation/thermal-indexeddb-store.ts";
import { verifyThermalRecoveryEvidence } from "../src/planetary-simulation/thermal-recovery-evidence.ts";

const available = typeof globalThis.indexedDB !== "undefined";
let counter = 0;

async function corruptHead(databaseName: string, key: string, revision: string): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["thermalHeads"], "readwrite");
    const request = tx.objectStore("thermalHeads").get(key);
    request.onsuccess = () => {
      const head = request.result;
      if (!head) { tx.abort(); return; }
      head.revision = revision;
      tx.objectStore("thermalHeads").put(head);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
}

test("controlled repair restores a mismatched Head and atomically persists its backup and audit", { skip: !available }, async () => {
  const databaseName = `thermal-controlled-repair-${++counter}`;
  const scope = { kind: "regional", regionId: 77 } as const;
  const snapshot = (time: string) => ({ scope, accountedAtGameMicros: time, reservoirs: [] });
  const adapter = await PlanetaryThermalPersistenceRuntimeAdapter.open({
    databaseName, createTransactionId: () => `repair-seed-${counter}`, now: () => 9000,
  });
  try {
    assert.equal(await adapter.initialize(scope, snapshot("0")), true);
    assert.equal(await adapter.compareAndCommit({
      scope, expectedRevision: "0", opening: snapshot("0"), candidate: snapshot("10"),
      batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "10", events: [] },
    }), true);
    const lease = await adapter.acquireLease("repair-quarantine-writer", 5000);
    assert.ok(lease);
    await adapter.putQuarantine({
      schemaVersion: 1, scope,
      reason: "thermalPersistenceRecoveryFailed:authoritativeHeadMismatch",
      detectedAtUnixMs: 8000,
    });
    assert.equal(await adapter.releaseLease(), true);
    await corruptHead(databaseName, "regional:77", "99");

    const evidence = await adapter.exportRecoveryEvidence(scope);
    const preflight = await adapter.prepareRepairPreflight(scope, evidence);
    assert.equal(preflight.status, "ready");
    assert.equal(preflight.diagnosticStatus, "authoritativeHeadMismatch");
    const result = await adapter.executeControlledRepair({
      scope, evidence, preflight, ownerId: "repair-executor",
      leaseTtlMs: 5000, repairId: "repair-regional-77",
    });
    assert.equal(result.status, "committed");
    assert.ok(result.audit);
    assert.equal(result.leaseReleased, true);
    const recovered = await adapter.loadRecovered(scope);
    assert.equal(recovered.revision, "1");
    assert.equal(recovered.lastSequence, "1");
    const after = await adapter.exportRecoveryEvidence(scope);
    assert.equal(after.records.quarantine, null);
    assert.equal((after.records.head as { revision: string }).revision, "1");
    const audits = await adapter.listRepairAudits(scope);
    assert.equal(audits.length, 1);
    assert.equal(audits[0]?.sourceDigestHex, evidence.integrity.digestHex);
    const backup = await adapter.readRepairBackup("repair-regional-77");
    assert.ok(backup);
    assert.equal(await verifyThermalRecoveryEvidence(backup!), true);
    assert.deepEqual(backup!.records, evidence.records);
  } finally {
    await adapter.releaseLease().catch(() => false);
    adapter.close();
  }
});

test("controlled repair rejects stale source and persists neither backup nor audit", { skip: !available }, async () => {
  const databaseName = `thermal-controlled-repair-stale-${++counter}`;
  const scope = { kind: "regional", regionId: 78 } as const;
  const snapshot = (time: string) => ({ scope, accountedAtGameMicros: time, reservoirs: [] });
  const adapter = await PlanetaryThermalPersistenceRuntimeAdapter.open({
    databaseName, createTransactionId: () => `repair-stale-seed-${counter}`, now: () => 9100,
  });
  try {
    await adapter.initialize(scope, snapshot("0"));
    const lease = await adapter.acquireLease("repair-stale-quarantine", 5000);
    assert.ok(lease);
    await adapter.putQuarantine({
      schemaVersion: 1, scope, reason: "test:missingHead", detectedAtUnixMs: 9000,
    });
    await adapter.releaseLease();
    await corruptHead(databaseName, "regional:78", "5");
    const evidence = await adapter.exportRecoveryEvidence(scope);
    const preflight = await adapter.prepareRepairPreflight(scope, evidence);
    assert.equal(preflight.status, "ready");
    await corruptHead(databaseName, "regional:78", "6");
    const result = await adapter.executeControlledRepair({
      scope, evidence, preflight, ownerId: "repair-stale-executor",
      leaseTtlMs: 5000, repairId: "repair-stale-78",
    });
    assert.equal(result.status, "staleSource");
    assert.equal((await adapter.listRepairAudits(scope)).length, 0);
    assert.equal(await adapter.readRepairBackup("repair-stale-78"), null);
  } finally {
    await adapter.releaseLease().catch(() => false);
    adapter.close();
  }
});

test("controlled repair supports Global scope without Regional quarantine metadata", { skip: !available }, async () => {
  const databaseName = `thermal-controlled-repair-global-${++counter}`;
  const scope = { kind: "global" } as const;
  const snapshot = (time: string) => ({ scope, accountedAtGameMicros: time, reservoirs: [] });
  const adapter = await PlanetaryThermalPersistenceRuntimeAdapter.open({
    databaseName, createTransactionId: () => `repair-global-seed-${counter}`, now: () => 9200,
  });
  try {
    assert.equal(await adapter.initialize(scope, snapshot("0")), true);
    assert.equal(await adapter.compareAndCommit({
      scope, expectedRevision: "0", opening: snapshot("0"), candidate: snapshot("15"),
      batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "15", events: [] },
    }), true);
    await corruptHead(databaseName, "global", "42");
    const evidence = await adapter.exportRecoveryEvidence(scope);
    assert.equal(evidence.records.quarantine, null);
    const preflight = await adapter.prepareRepairPreflight(scope, evidence);
    assert.equal(preflight.status, "ready");
    const result = await adapter.executeControlledRepair({
      scope, evidence, preflight, ownerId: "repair-global-executor",
      leaseTtlMs: 5000, repairId: "repair-global-head",
    });
    assert.equal(result.status, "committed");
    const recovered = await adapter.loadRecovered(scope);
    assert.equal(recovered.revision, "1");
    assert.equal(recovered.lastSequence, "1");
    const audit = await adapter.listRepairAudits(scope);
    assert.equal(audit.length, 1);
    assert.equal(audit[0]?.scope.kind, "global");
    assert.ok(await adapter.readRepairBackup("repair-global-head"));
  } finally {
    await adapter.releaseLease().catch(() => false);
    adapter.close();
  }
});


test("post-commit verification independently validates Head, chain, backup, audit and quarantine", { skip: !available }, async () => {
  const databaseName = `thermal-repair-verify-${++counter}`;
  const scope = { kind: "regional", regionId: 81 } as const;
  const snapshot = (time: string) => ({ scope, accountedAtGameMicros: time, reservoirs: [] });
  const adapter = await PlanetaryThermalPersistenceRuntimeAdapter.open({
    databaseName, createTransactionId: () => `repair-verify-seed-${counter}`, now: () => 9300,
  });
  try {
    await adapter.initialize(scope, snapshot("0"));
    assert.equal(await adapter.compareAndCommit({
      scope, expectedRevision: "0", opening: snapshot("0"), candidate: snapshot("10"),
      batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "10", events: [] },
    }), true);
    const lease = await adapter.acquireLease("repair-verify-quarantine", 5000);
    assert.ok(lease);
    await adapter.putQuarantine({
      schemaVersion: 1, scope, reason: "test:head-mismatch", detectedAtUnixMs: 9200,
    });
    await adapter.releaseLease();
    await corruptHead(databaseName, "regional:81", "99");
    const evidence = await adapter.exportRecoveryEvidence(scope);
    const preflight = await adapter.prepareRepairPreflight(scope, evidence);
    assert.equal(preflight.status, "ready");
    assert.equal(preflight.backup?.integrity.digestHex, evidence.integrity.digestHex);
    const result = await adapter.executeControlledRepair({
      scope, evidence, preflight, ownerId: "repair-verify-executor",
      leaseTtlMs: 5000, repairId: "repair-verify-81",
    });
    assert.equal(result.status, "committed");
    const verification = await adapter.verifyRepairCommit("repair-verify-81");
    assert.equal(verification.status, "verified");
    assert.equal(verification.recoveredRevision, "1");
    assert.equal(verification.recoveredSequence, "1");
  } finally {
    await adapter.releaseLease().catch(() => false);
    adapter.close();
  }
});

test("post-commit verification detects a missing durable backup without mutating the repaired scope", { skip: !available }, async () => {
  const databaseName = `thermal-repair-verify-missing-backup-${++counter}`;
  const scope = { kind: "global" } as const;
  const snapshot = (time: string) => ({ scope, accountedAtGameMicros: time, reservoirs: [] });
  const adapter = await PlanetaryThermalPersistenceRuntimeAdapter.open({
    databaseName, createTransactionId: () => `repair-verify-global-${counter}`, now: () => 9400,
  });
  try {
    await adapter.initialize(scope, snapshot("0"));
    assert.equal(await adapter.compareAndCommit({
      scope, expectedRevision: "0", opening: snapshot("0"), candidate: snapshot("20"),
      batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "20", events: [] },
    }), true);
    await corruptHead(databaseName, "global", "50");
    const evidence = await adapter.exportRecoveryEvidence(scope);
    const preflight = await adapter.prepareRepairPreflight(scope, evidence);
    const result = await adapter.executeControlledRepair({
      scope, evidence, preflight, ownerId: "repair-verify-global-executor",
      leaseTtlMs: 5000, repairId: "repair-verify-global",
    });
    assert.equal(result.status, "committed");
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(["thermalRepairBackups"], "readwrite");
      tx.objectStore("thermalRepairBackups").delete("repair-verify-global");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    const verification = await adapter.verifyRepairCommit("repair-verify-global");
    assert.equal(verification.status, "backupMissing");
    assert.equal((await adapter.loadRecovered(scope)).revision, "1");
  } finally {
    await adapter.releaseLease().catch(() => false);
    adapter.close();
  }
});


test("post-commit verification recovers a committed repair when the adapter loses its response", { skip: !available }, async () => {
  const databaseName = `thermal-repair-lost-response-${++counter}`;
  const scope = { kind: "global" } as const;
  const snapshot = (time: string) => ({ scope, accountedAtGameMicros: time, reservoirs: [] });
  const baseStore = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 9500 });
  const store = new Proxy(baseStore, {
    get(target, property) {
      if (property === "repairAuthoritativeHead") {
        return async (input: Parameters<PlanetaryThermalIndexedDbStore["repairAuthoritativeHead"]>[0]) => {
          const committed = await target.repairAuthoritativeHead(input);
          if (committed) throw new Error("simulatedLostResponseAfterCommit");
          return committed;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(store, {
    databaseName, createTransactionId: () => `repair-lost-response-seed-${counter}`, now: () => 9500,
  });
  try {
    await adapter.initialize(scope, snapshot("0"));
    assert.equal(await adapter.compareAndCommit({
      scope, expectedRevision: "0", opening: snapshot("0"), candidate: snapshot("30"),
      batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "30", events: [] },
    }), true);
    await corruptHead(databaseName, "global", "88");
    const evidence = await adapter.exportRecoveryEvidence(scope);
    const preflight = await adapter.prepareRepairPreflight(scope, evidence);
    const attempted = await adapter.executeControlledRepair({
      scope, evidence, preflight, ownerId: "repair-lost-response-executor",
      leaseTtlMs: 5000, repairId: "repair-lost-response",
    });
    assert.equal(attempted.status, "failed");
    assert.equal(attempted.audit, null);
    const retried = await adapter.executeControlledRepair({
      scope, evidence, preflight, ownerId: "repair-lost-response-retry",
      leaseTtlMs: 5000, repairId: "repair-lost-response",
    });
    assert.equal(retried.status, "alreadyCommitted");
    assert.equal(retried.audit?.repairId, "repair-lost-response");
    const verification = await adapter.verifyRepairCommit("repair-lost-response");
    assert.equal(verification.status, "verified");
    assert.equal(verification.recoveredRevision, "1");
  } finally {
    await adapter.releaseLease().catch(() => false);
    adapter.close();
  }
});


test("controlled repair retry is idempotent and rejects repairId reuse for another operation", { skip: !available }, async () => {
  const databaseName = `thermal-controlled-repair-idempotent-${++counter}`;
  const regional = { kind: "regional", regionId: 91 } as const;
  const global = { kind: "global" } as const;
  const snapshot = (scope: typeof regional | typeof global, time: string) => ({
    scope, accountedAtGameMicros: time, reservoirs: [],
  });
  const adapter = await PlanetaryThermalPersistenceRuntimeAdapter.open({
    databaseName, createTransactionId: () => `repair-idempotent-seed-${counter}`, now: () => 9600,
  });
  try {
    await adapter.initialize(regional, snapshot(regional, "0"));
    assert.equal(await adapter.compareAndCommit({
      scope: regional, expectedRevision: "0",
      opening: snapshot(regional, "0"), candidate: snapshot(regional, "40"),
      batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "40", events: [] },
    }), true);
    const lease = await adapter.acquireLease("repair-idempotent-quarantine", 5000);
    assert.ok(lease);
    await adapter.putQuarantine({
      schemaVersion: 1, scope: regional, reason: "test:repair-idempotent", detectedAtUnixMs: 9500,
    });
    await adapter.releaseLease();
    await corruptHead(databaseName, "regional:91", "99");
    const evidence = await adapter.exportRecoveryEvidence(regional);
    const preflight = await adapter.prepareRepairPreflight(regional, evidence);
    const request = {
      scope: regional, evidence, preflight, ownerId: "repair-idempotent-first",
      leaseTtlMs: 5000, repairId: "stable-repair-id-91",
    };
    const first = await adapter.executeControlledRepair(request);
    assert.equal(first.status, "committed");
    const retry = await adapter.executeControlledRepair({
      ...request, ownerId: "repair-idempotent-second",
    });
    assert.equal(retry.status, "alreadyCommitted");
    assert.equal(retry.audit?.leaseOwnerId, first.audit?.leaseOwnerId);
    assert.equal((await adapter.listRepairAudits()).filter(item => item.repairId === request.repairId).length, 1);
    assert.equal((await adapter.loadRecovered(regional)).revision, "1");

    await adapter.initialize(global, snapshot(global, "0"));
    assert.equal(await adapter.compareAndCommit({
      scope: global, expectedRevision: "0",
      opening: snapshot(global, "0"), candidate: snapshot(global, "50"),
      batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "50", events: [] },
    }), true);
    await corruptHead(databaseName, "global", "77");
    const otherEvidence = await adapter.exportRecoveryEvidence(global);
    const otherPreflight = await adapter.prepareRepairPreflight(global, otherEvidence);
    const collision = await adapter.executeControlledRepair({
      scope: global, evidence: otherEvidence, preflight: otherPreflight,
      ownerId: "repair-id-collision", leaseTtlMs: 5000, repairId: request.repairId,
    });
    assert.equal(collision.status, "rejected");
    assert.equal(collision.failureCode, "thermalControlledRepairRepairIdConflictOrIntegrityFailure");
    assert.equal((await adapter.listRepairAudits()).filter(item => item.repairId === request.repairId).length, 1);
    assert.equal((await adapter.loadRecovered(global)).revision, "1");
  } finally {
    await adapter.releaseLease().catch(() => false);
    adapter.close();
  }
});

test("concurrent identical repair requests commit once and converge through idempotent retry", { skip: !available }, async () => {
  const databaseName = `thermal-controlled-repair-concurrent-${++counter}`;
  const scope = { kind: "regional", regionId: 103 } as const;
  const snapshot = (time: string) => ({ scope, accountedAtGameMicros: time, reservoirs: [] });
  const options = {
    databaseName,
    createTransactionId: () => `repair-concurrent-seed-${counter}`,
    now: () => 9700,
  };
  const firstAdapter = await PlanetaryThermalPersistenceRuntimeAdapter.open(options);
  const secondAdapter = await PlanetaryThermalPersistenceRuntimeAdapter.open(options);
  try {
    assert.equal(await firstAdapter.initialize(scope, snapshot("0")), true);
    assert.equal(await firstAdapter.compareAndCommit({
      scope, expectedRevision: "0", opening: snapshot("0"), candidate: snapshot("60"),
      batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "60", events: [] },
    }), true);
    const quarantineLease = await firstAdapter.acquireLease("repair-concurrent-quarantine", 5000);
    assert.ok(quarantineLease);
    await firstAdapter.putQuarantine({
      schemaVersion: 1, scope, reason: "test:concurrent-repair", detectedAtUnixMs: 9600,
    });
    assert.equal(await firstAdapter.releaseLease(), true);
    await corruptHead(databaseName, "regional:103", "99");

    const evidence = await firstAdapter.exportRecoveryEvidence(scope);
    const preflight = await firstAdapter.prepareRepairPreflight(scope, evidence);
    assert.equal(preflight.status, "ready");
    const repairId = "repair-concurrent-103";
    const [left, right] = await Promise.all([
      firstAdapter.executeControlledRepair({
        scope, evidence, preflight, ownerId: "repair-concurrent-left",
        leaseTtlMs: 5000, repairId,
      }),
      secondAdapter.executeControlledRepair({
        scope, evidence, preflight, ownerId: "repair-concurrent-right",
        leaseTtlMs: 5000, repairId,
      }),
    ]);

    const results = [left, right];
    assert.equal(results.filter(result => result.status === "committed").length, 1);
    assert.ok(results.every(result =>
      result.status === "committed" || result.status === "alreadyCommitted" || result.status === "leaseUnavailable"
    ));
    const loserAdapter = left.status === "committed" ? secondAdapter : firstAdapter;
    const loser = left.status === "committed" ? right : left;
    if (loser.status !== "alreadyCommitted") {
      const retry = await loserAdapter.executeControlledRepair({
        scope, evidence, preflight,
        ownerId: "repair-concurrent-retry", leaseTtlMs: 5000, repairId,
      });
      assert.equal(retry.status, "alreadyCommitted");
    }

    const audits = (await firstAdapter.listRepairAudits(scope)).filter(item => item.repairId === repairId);
    assert.equal(audits.length, 1);
    assert.equal((await firstAdapter.loadRecovered(scope)).revision, "1");
    assert.equal((await firstAdapter.verifyRepairCommit(repairId)).status, "verified");
  } finally {
    await firstAdapter.releaseLease().catch(() => false);
    await secondAdapter.releaseLease().catch(() => false);
    firstAdapter.close();
    secondAdapter.close();
  }
});
