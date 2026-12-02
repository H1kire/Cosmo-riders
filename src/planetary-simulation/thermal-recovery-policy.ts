import type { ThermalQuarantineRecord } from "./contracts/thermal-persistence";
import type { ThermalScope } from "./contracts/thermal-reservoir";
import type { ThermalRecoveryDiagnosticReport } from "./thermal-recovery-diagnostics";

export type ThermalRecoveryPolicyAction =
  | "allow"
  | "quarantine"
  | "remain-quarantined"
  | "block";

export type ThermalRecoveryPolicyReason =
  | "recovery-healthy"
  | "regional-recovery-corruption"
  | "global-recovery-corruption"
  | "storage-inspection-failed"
  | "scope-already-quarantined"
  | "quarantine-scope-mismatch";

export interface ThermalRecoveryPolicyDecision {
  readonly action: ThermalRecoveryPolicyAction;
  readonly reason: ThermalRecoveryPolicyReason;
  readonly scope: ThermalScope;
  readonly evidenceRequired: boolean;
}

/**
 * Pure policy boundary between read-only recovery diagnostics and lifecycle
 * side effects. Only deterministic Regional record corruption is eligible
 * for quarantine. Global failures block activation without inventing a
 * Global quarantine record; storage/inspection failures never quarantine
 * because the integrity of the evidence itself is unknown.
 */
export function decideThermalRecoveryPolicy(input: {
  readonly report: ThermalRecoveryDiagnosticReport;
  readonly existingQuarantine?: ThermalQuarantineRecord | null;
}): ThermalRecoveryPolicyDecision {
  const { report, existingQuarantine = null } = input;
  const scope = report.scope;

  if (existingQuarantine !== null) {
    const matchesScope = scope.kind === "regional"
      && existingQuarantine.scope.kind === "regional"
      && existingQuarantine.scope.regionId === scope.regionId;
    if (!matchesScope) {
      return {
        action: "block",
        reason: "quarantine-scope-mismatch",
        scope,
        evidenceRequired: true,
      };
    }
    return {
      action: "remain-quarantined",
      reason: "scope-already-quarantined",
      scope,
      evidenceRequired: true,
    };
  }

  if (report.status === "healthy" && report.failure === null) {
    return {
      action: "allow",
      reason: "recovery-healthy",
      scope,
      evidenceRequired: false,
    };
  }

  if (report.status === "inspectionFailed" || report.failure?.source === "storage") {
    return {
      action: "block",
      reason: "storage-inspection-failed",
      scope,
      evidenceRequired: true,
    };
  }

  if (scope.kind === "regional") {
    return {
      action: "quarantine",
      reason: "regional-recovery-corruption",
      scope,
      evidenceRequired: true,
    };
  }

  return {
    action: "block",
    reason: "global-recovery-corruption",
    scope,
    evidenceRequired: true,
  };
}
