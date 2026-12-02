import test from "node:test";
import assert from "node:assert/strict";
import type { ThermalQuarantineRecord } from "../src/planetary-simulation/contracts/thermal-persistence.ts";
import type { ThermalScope } from "../src/planetary-simulation/contracts/thermal-reservoir.ts";
import type { ThermalRecoveryDiagnosticReport } from "../src/planetary-simulation/thermal-recovery-diagnostics.ts";
import { decideThermalRecoveryPolicy } from "../src/planetary-simulation/thermal-recovery-policy.ts";

const globalScope: ThermalScope = { kind: "global" };
const regionalScope: ThermalScope = { kind: "regional", regionId: 12 };

function report(
  scope: ThermalScope,
  status: ThermalRecoveryDiagnosticReport["status"],
  source: "checkpoint" | "journal" | "head" | "storage" | null,
): ThermalRecoveryDiagnosticReport {
  return {
    scope,
    status,
    inspectedAtUnixMs: 100,
    checkpoint: { present: true, revision: "0", sequence: "0" },
    journal: { entryCount: 0, replayedEntries: 0 },
    authoritativeHead: { present: true, revision: "0", accountedAtGameMicros: "0" },
    recoveredHead: status === "healthy"
      ? { revision: "0", sequence: "0", accountedAtGameMicros: "0" }
      : null,
    failure: source === null ? null : { source, code: status },
  };
}

const quarantine: ThermalQuarantineRecord = {
  schemaVersion: 1,
  scope: regionalScope,
  reason: "thermalPersistenceRecoveryFailed:revisionChainMismatch",
  detectedAtUnixMs: 90,
};

test("healthy recovery is allowed without requiring evidence", () => {
  const decision = decideThermalRecoveryPolicy({
    report: report(globalScope, "healthy", null),
  });
  assert.equal(decision.action, "allow");
  assert.equal(decision.reason, "recovery-healthy");
  assert.equal(decision.evidenceRequired, false);
});

test("Regional deterministic recovery corruption is eligible for quarantine", () => {
  const decision = decideThermalRecoveryPolicy({
    report: report(regionalScope, "corruptJournal", "journal"),
  });
  assert.equal(decision.action, "quarantine");
  assert.equal(decision.reason, "regional-recovery-corruption");
  assert.equal(decision.evidenceRequired, true);
});

test("Global recovery corruption blocks activation without Regional quarantine", () => {
  const decision = decideThermalRecoveryPolicy({
    report: report(globalScope, "corruptCheckpoint", "checkpoint"),
  });
  assert.equal(decision.action, "block");
  assert.equal(decision.reason, "global-recovery-corruption");
  assert.equal(decision.evidenceRequired, true);
});

test("storage inspection failure blocks without quarantine at either scope", () => {
  for (const scope of [globalScope, regionalScope]) {
    const decision = decideThermalRecoveryPolicy({
      report: report(scope, "inspectionFailed", "storage"),
    });
    assert.equal(decision.action, "block");
    assert.equal(decision.reason, "storage-inspection-failed");
    assert.equal(decision.evidenceRequired, true);
  }
});

test("existing Regional quarantine remains authoritative even if a later report looks healthy", () => {
  const decision = decideThermalRecoveryPolicy({
    report: report(regionalScope, "healthy", null),
    existingQuarantine: quarantine,
  });
  assert.equal(decision.action, "remain-quarantined");
  assert.equal(decision.reason, "scope-already-quarantined");
  assert.equal(decision.evidenceRequired, true);
});

test("quarantine metadata for another scope cannot quarantine this scope", () => {
  const decision = decideThermalRecoveryPolicy({
    report: report({ kind: "regional", regionId: 13 }, "healthy", null),
    existingQuarantine: quarantine,
  });
  assert.equal(decision.action, "block");
  assert.equal(decision.reason, "quarantine-scope-mismatch");
  assert.equal(decision.evidenceRequired, true);
});
