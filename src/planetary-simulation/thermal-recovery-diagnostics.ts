import type {
  ThermalPersistenceCheckpoint,
  ThermalPersistenceHead,
  ThermalPersistenceJournalEntry,
} from "./contracts/thermal-persistence";
import type { ThermalScope } from "./contracts/thermal-reservoir";
import { recoverThermalPersistence, type ThermalRecoveryError } from "./thermal-recovery";

export interface ThermalRecoveryInspectionInput {
  readonly head: ThermalPersistenceHead | null;
  readonly checkpoint: ThermalPersistenceCheckpoint | null;
  readonly journal: readonly ThermalPersistenceJournalEntry[];
}

export type ThermalRecoveryDiagnosticStatus =
  | "healthy"
  | "missingCheckpoint"
  | "missingHead"
  | "corruptCheckpoint"
  | "corruptJournal"
  | "authoritativeHeadMismatch"
  | "inspectionFailed";

export interface ThermalRecoveryDiagnosticReport {
  readonly scope: ThermalScope;
  readonly status: ThermalRecoveryDiagnosticStatus;
  readonly inspectedAtUnixMs: number;
  readonly checkpoint: {
    readonly present: boolean;
    readonly revision: string | null;
    readonly sequence: string | null;
  };
  readonly journal: {
    readonly entryCount: number;
    readonly replayedEntries: number | null;
  };
  readonly authoritativeHead: {
    readonly present: boolean;
    readonly revision: string | null;
    readonly accountedAtGameMicros: string | null;
  };
  readonly recoveredHead: {
    readonly revision: string;
    readonly sequence: string;
    readonly accountedAtGameMicros: string;
  } | null;
  readonly failure: {
    readonly source: "checkpoint" | "journal" | "head" | "storage";
    readonly code: string;
    readonly detail?: string;
  } | null;
}

function sameSnapshot(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function recoveryFailureSource(error: ThermalRecoveryError): "checkpoint" | "journal" {
  return error === "missingCheckpoint" || error === "invalidCheckpoint" ? "checkpoint" : "journal";
}

/**
 * Read-only inspection of the persisted checkpoint -> journal -> authoritative-head chain.
 * This function deliberately returns metadata only: it never repairs or rewrites source records.
 */
export function inspectThermalRecovery(
  scope: ThermalScope,
  input: ThermalRecoveryInspectionInput,
  inspectedAtUnixMs = Date.now(),
): ThermalRecoveryDiagnosticReport {
  const base = {
    scope,
    inspectedAtUnixMs,
    checkpoint: {
      present: input.checkpoint !== null,
      revision: input.checkpoint?.revision ?? null,
      sequence: input.checkpoint?.checkpointSequence ?? null,
    },
    journal: { entryCount: input.journal.length, replayedEntries: null as number | null },
    authoritativeHead: {
      present: input.head !== null,
      revision: input.head?.revision ?? null,
      accountedAtGameMicros: input.head?.snapshot?.accountedAtGameMicros ?? null,
    },
    recoveredHead: null,
  };

  try {
    const recovered = recoverThermalPersistence(input.checkpoint, input.journal, scope);
    if (recovered.ok === false) {
      const source = recoveryFailureSource(recovered.error);
      return {
        ...base,
        status: recovered.error === "missingCheckpoint" ? "missingCheckpoint" : source === "checkpoint" ? "corruptCheckpoint" : "corruptJournal",
        failure: {
          source,
          code: recovered.error,
          ...(recovered.detail ? { detail: recovered.detail } : {}),
        },
      };
    }
    if (!input.head) {
      return {
        ...base,
        journal: { ...base.journal, replayedEntries: recovered.replayedEntries },
        recoveredHead: {
          revision: recovered.head.revision,
          sequence: recovered.lastSequence,
          accountedAtGameMicros: recovered.head.snapshot.accountedAtGameMicros,
        },
        status: "missingHead",
        failure: { source: "head", code: "missingAuthoritativeHead" },
      };
    }
    if (input.head.scope.kind !== scope.kind
        || (scope.kind === "regional"
          && (input.head.scope.kind !== "regional" || input.head.scope.regionId !== scope.regionId))
        || input.head.revision !== recovered.head.revision
        || !sameSnapshot(input.head.snapshot, recovered.head.snapshot)) {
      return {
        ...base,
        journal: { ...base.journal, replayedEntries: recovered.replayedEntries },
        recoveredHead: {
          revision: recovered.head.revision,
          sequence: recovered.lastSequence,
          accountedAtGameMicros: recovered.head.snapshot.accountedAtGameMicros,
        },
        status: "authoritativeHeadMismatch",
        failure: { source: "head", code: "thermalPersistenceHeadDoesNotMatchJournal" },
      };
    }
    return {
      ...base,
      journal: { ...base.journal, replayedEntries: recovered.replayedEntries },
      recoveredHead: {
        revision: recovered.head.revision,
        sequence: recovered.lastSequence,
        accountedAtGameMicros: recovered.head.snapshot.accountedAtGameMicros,
      },
      status: "healthy",
      failure: null,
    };
  } catch (error) {
    return {
      ...base,
      status: "inspectionFailed",
      failure: {
        source: "storage",
        code: "thermalRecoveryInspectionFailed",
        detail: error instanceof Error ? error.message.slice(0, 512) : String(error).slice(0, 512),
      },
    };
  }
}
