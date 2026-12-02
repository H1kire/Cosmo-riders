import type {
  ThermalPersistenceCheckpoint,
  ThermalPersistenceHead,
  ThermalPersistenceJournalEntry,
  ThermalPersistenceRawEvidence,
} from "./contracts/thermal-persistence";
import type { ThermalScope } from "./contracts/thermal-reservoir";
import {
  inspectThermalRecovery,
  type ThermalRecoveryDiagnosticReport,
  type ThermalRecoveryDiagnosticStatus,
} from "./thermal-recovery-diagnostics";
import {
  createThermalRecoveryEvidence,
  verifyThermalRecoveryEvidence,
  type ThermalRecoveryEvidenceBundle,
} from "./thermal-recovery-evidence";

export type ThermalRecoveryRepairPreflightStatus =
  | "ready"
  | "invalidEvidence"
  | "scopeMismatch"
  | "sourceChanged"
  | "backupVerificationFailed"
  | "diagnosticRejected"
  | "preflightFailed";

export interface ThermalRecoveryRepairPreflightPlan {
  readonly scope: ThermalScope;
  readonly sourceScopeKey: string;
  readonly sourceRevision: string | null;
  readonly sourceDigestHex: string;
  readonly backupDigestHex: string;
  readonly requiresExclusiveLease: true;
  readonly requiresSourceRevalidationAtCommit: true;
  readonly sourceMutationPerformed: false;
  readonly permittedNextAction: "design-controlled-repair";
}

export interface ThermalRecoveryRepairPreflightReport {
  readonly status: ThermalRecoveryRepairPreflightStatus;
  readonly scope: ThermalScope;
  readonly inspectedAtUnixMs: number;
  readonly diagnosticStatus: ThermalRecoveryDiagnosticStatus | null;
  readonly backup: ThermalRecoveryEvidenceBundle | null;
  readonly plan: ThermalRecoveryRepairPreflightPlan | null;
  readonly failureCode: string | null;
}

function sameScope(a: ThermalScope, b: ThermalScope): boolean {
  return a.kind === b.kind && (a.kind === "global"
    || (b.kind === "regional" && a.regionId === b.regionId));
}

function scopeKey(scope: ThermalScope): string {
  return scope.kind === "global" ? "global" : `regional:${scope.regionId}`;
}

function recordScope(record: unknown): ThermalScope | null {
  if (!record || typeof record !== "object") return null;
  const scope = (record as { scope?: unknown }).scope;
  if (!scope || typeof scope !== "object") return null;
  const value = scope as { kind?: unknown; regionId?: unknown };
  if (value.kind === "global") return { kind: "global" };
  if (value.kind === "regional" && Number.isSafeInteger(value.regionId) && (value.regionId as number) >= 0) {
    return { kind: "regional", regionId: value.regionId as number };
  }
  return null;
}

function failure(
  scope: ThermalScope,
  inspectedAtUnixMs: number,
  status: ThermalRecoveryRepairPreflightStatus,
  code: string,
  diagnosticStatus: ThermalRecoveryDiagnosticStatus | null = null,
): ThermalRecoveryRepairPreflightReport {
  return {
    status, scope, inspectedAtUnixMs, diagnosticStatus,
    backup: null, plan: null, failureCode: code,
  };
}

/**
 * Read-only repair gate. It validates the exported evidence, proves that the
 * current raw source still matches it, diagnoses that same source snapshot,
 * and creates a separately sealed in-memory backup. It never writes storage.
 */
export async function createThermalRecoveryRepairPreflight(input: {
  readonly scope: ThermalScope;
  readonly evidence: ThermalRecoveryEvidenceBundle;
  readonly currentRecords: ThermalPersistenceRawEvidence;
  readonly inspectedAtUnixMs?: number;
}): Promise<ThermalRecoveryRepairPreflightReport> {
  const now = input.inspectedAtUnixMs ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0) {
    return failure(input.scope, 0, "preflightFailed", "invalidPreflightTimestamp");
  }

  try {
    if (!await verifyThermalRecoveryEvidence(input.evidence)) {
      return failure(input.scope, now, "invalidEvidence", "thermalEvidenceDigestInvalid");
    }
    if (!sameScope(input.evidence.scope, input.scope)) {
      return failure(input.scope, now, "scopeMismatch", "thermalEvidenceScopeMismatch");
    }

    const current = input.currentRecords;
    if (!current || !Array.isArray(current.journal)) {
      return failure(input.scope, now, "preflightFailed", "thermalEvidenceSourceShapeInvalid");
    }
    for (const record of [current.head, current.checkpoint, ...current.journal]) {
      if (record !== null && !sameScope(recordScope(record) ?? input.scope, input.scope)) {
        return failure(input.scope, now, "scopeMismatch", "thermalEvidenceSourceScopeMismatch");
      }
      if (record !== null && recordScope(record) === null) {
        return failure(input.scope, now, "scopeMismatch", "thermalEvidenceSourceScopeInvalid");
      }
    }

    if (input.scope.kind === "regional") {
      const quarantine = current.quarantine as {
        schemaVersion?: unknown;
        scope?: unknown;
        scopeKey?: unknown;
        reason?: unknown;
        detectedAtUnixMs?: unknown;
      } | null;
      const quarantineScope = recordScope(quarantine);
      if (!quarantine || quarantine.schemaVersion !== 1 || !quarantineScope
          || !sameScope(quarantineScope, input.scope)
          || quarantine.scopeKey !== scopeKey(input.scope)
          || typeof quarantine.reason !== "string" || !quarantine.reason.trim()
          || !Number.isSafeInteger(quarantine.detectedAtUnixMs) || (quarantine.detectedAtUnixMs as number) < 0) {
        return failure(input.scope, now, "diagnosticRejected", "regionalQuarantineRecordMissingOrInvalid");
      }
    } else if (current.quarantine !== null) {
      return failure(input.scope, now, "scopeMismatch", "globalScopeCannotContainRegionalQuarantine");
    }

    const sourceSeal = await createThermalRecoveryEvidence(
      input.scope, current, input.evidence.exportedAtUnixMs, input.evidence.diagnostic,
    );
    if (sourceSeal.integrity.digestHex !== input.evidence.integrity.digestHex) {
      return failure(input.scope, now, "sourceChanged", "thermalEvidenceSourceSnapshotChanged");
    }

    const diagnostic = inspectThermalRecovery(input.scope, {
      head: current.head as ThermalPersistenceHead | null,
      checkpoint: current.checkpoint as ThermalPersistenceCheckpoint | null,
      journal: current.journal as ThermalPersistenceJournalEntry[],
    }, now);
    const repairableStatuses: readonly ThermalRecoveryDiagnosticStatus[] = [
      "missingHead", "corruptCheckpoint", "corruptJournal", "authoritativeHeadMismatch",
    ];
    if (!repairableStatuses.includes(diagnostic.status)) {
      return failure(
        input.scope, now, "diagnosticRejected",
        diagnostic.status === "healthy" ? "thermalRecoverySourceIsHealthy" : "thermalRecoveryDiagnosticNotRepairable",
        diagnostic.status,
      );
    }

    let backup: ThermalRecoveryEvidenceBundle;
    try {
      backup = await createThermalRecoveryEvidence(
        input.scope, current, input.evidence.exportedAtUnixMs, input.evidence.diagnostic,
      );
      if (!await verifyThermalRecoveryEvidence(backup)) {
        return failure(input.scope, now, "backupVerificationFailed", "thermalRecoveryBackupDigestInvalid", diagnostic.status);
      }
    } catch {
      return failure(input.scope, now, "backupVerificationFailed", "thermalRecoveryBackupCreationFailed", diagnostic.status);
    }

    return {
      status: "ready",
      scope: { ...input.scope },
      inspectedAtUnixMs: now,
      diagnosticStatus: diagnostic.status,
      backup,
      plan: {
        scope: { ...input.scope },
        sourceScopeKey: scopeKey(input.scope),
        sourceRevision: current.head && typeof (current.head as { revision?: unknown }).revision === "string"
          ? (current.head as { revision: string }).revision : null,
        sourceDigestHex: input.evidence.integrity.digestHex,
        backupDigestHex: backup.integrity.digestHex,
        requiresExclusiveLease: true,
        requiresSourceRevalidationAtCommit: true,
        sourceMutationPerformed: false,
        permittedNextAction: "design-controlled-repair",
      },
      failureCode: null,
    };
  } catch {
    return failure(input.scope, now, "preflightFailed", "thermalRecoveryRepairPreflightFailed");
  }
}
