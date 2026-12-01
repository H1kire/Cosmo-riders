export interface ThermalValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export class ThermalSnapshotValidationError extends Error {
  constructor(readonly issues: readonly ThermalValidationIssue[]) {
    super(issues.map(issue => issue.path + " [" + issue.code + "]: " + issue.message).join("\n"));
    this.name = "ThermalSnapshotValidationError";
  }
}
