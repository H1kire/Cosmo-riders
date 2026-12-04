export interface GlobalSurfaceUploadCandidate {
  readonly bodyId: string;
  readonly tileKey: string;
  readonly priority: number;
}

export interface GlobalSurfaceUploadSelection {
  readonly candidates: readonly GlobalSurfaceUploadCandidate[];
  readonly nextBodyCursor: number;
}

/**
 * Selects one upload per body before spending the remaining frame budget on
 * the globally highest-priority candidates. The rotating cursor prevents a
 * body from being permanently skipped when the budget is smaller than the
 * number of visible bodies.
 */
export function selectGlobalSurfaceUploadCandidates(
  candidates: readonly GlobalSurfaceUploadCandidate[],
  maxUploads: number,
  bodyCursor = 0
): GlobalSurfaceUploadSelection {
  const budget = Number.isFinite(maxUploads) ? Math.max(0, Math.floor(maxUploads)) : 0;
  if (budget === 0 || candidates.length === 0) {
    return { candidates: [], nextBodyCursor: Math.max(0, Math.floor(bodyCursor) || 0) };
  }

  const unique = new Map<string, GlobalSurfaceUploadCandidate>();
  for (const candidate of candidates) {
    if (!candidate.bodyId.trim() || !candidate.tileKey.trim() || !Number.isFinite(candidate.priority)) continue;
    const key = candidate.bodyId + '|' + candidate.tileKey;
    const previous = unique.get(key);
    if (!previous || candidate.priority > previous.priority) unique.set(key, candidate);
  }

  const byBody = new Map<string, GlobalSurfaceUploadCandidate[]>();
  for (const candidate of unique.values()) {
    const group = byBody.get(candidate.bodyId) ?? [];
    group.push(candidate);
    byBody.set(candidate.bodyId, group);
  }
  const bodyIds = [...byBody.keys()].sort();
  if (bodyIds.length === 0) {
    return { candidates: [], nextBodyCursor: Math.max(0, Math.floor(bodyCursor) || 0) };
  }
  for (const group of byBody.values()) {
    group.sort((a, b) => b.priority - a.priority || a.tileKey.localeCompare(b.tileKey));
  }

  const start = ((Math.floor(bodyCursor) % bodyIds.length) + bodyIds.length) % bodyIds.length;
  const selected: GlobalSurfaceUploadCandidate[] = [];
  const selectedKeys = new Set<string>();
  const nextBodyCursor = (start + Math.min(budget, bodyIds.length)) % bodyIds.length;

  // Fair first pass: each body can claim at most one slot before any body
  // receives a second one.
  for (let offset = 0; offset < bodyIds.length && selected.length < budget; offset++) {
    const bodyId = bodyIds[(start + offset) % bodyIds.length];
    const candidate = byBody.get(bodyId)?.[0];
    if (!candidate) continue;
    selected.push(candidate);
    selectedKeys.add(bodyId + '|' + candidate.tileKey);
  }

  // Remaining slots use one global priority ordering across all bodies.
  if (selected.length < budget) {
    const remainder = [...unique.values()]
      .filter(candidate => !selectedKeys.has(candidate.bodyId + '|' + candidate.tileKey))
      .sort((a, b) => b.priority - a.priority ||
        a.bodyId.localeCompare(b.bodyId) || a.tileKey.localeCompare(b.tileKey));
    for (const candidate of remainder) {
      if (selected.length >= budget) break;
      selected.push(candidate);
    }
  }

  return { candidates: selected, nextBodyCursor };
}
