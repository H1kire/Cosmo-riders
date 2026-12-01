# Planetary Thermal Simulation Scheduler

## Responsibility

The scheduler creates one bounded execution plan for thermal work. It does not run physics, create workers, mutate snapshots, persist results, or perform Global/Regional reconciliation. The Rust implementation is authoritative; TypeScript mirrors the planning contract for orchestration.

## Two simulation scales

Only two scopes exist:
- **Global** — at most one due Global job per plan.
- **Regional** — a bounded rotating selection of explicitly active regions.

There is no Local scope or player-centred simulation bubble. Inactive regions are not scheduled by this planner; they remain eligible for a later lazy catch-up workflow.

## Time advancement

Each job advances from its own snapshot accounting timestamp by at most `max_step_game_micros`, never beyond the requested target game time. A snapshot already at or ahead of the target produces no job. A later scheduler invocation can continue from the returned snapshot time; this avoids an unbounded catch-up loop in one tick.

## Work budgets and priorities

Every job carries a `ThermalIntegrationBudget` with maximum event and reservoir counts. The policy also caps the number of Regional jobs per tick. Global work has priority 255; selected active Regional jobs have priority 200. These are deterministic scheduling priorities, not operating-system thread priorities.

Active region IDs are sorted and rotated after the previous cursor. The returned cursor advances to the last region actually scheduled, providing deterministic round-robin fairness when more active regions exist than the per-tick limit. Active IDs without a corresponding Regional snapshot are ignored.

## Async execution boundary

The plan is a list of independent jobs suitable for dispatch to a bounded Worker pool in a later stage. This stage deliberately does not spawn threads or assume a browser runtime. The caller must execute jobs independently, validate completed snapshots, and commit results transactionally. A worker result must not overwrite a newer snapshot revision.

## Failure behavior

The planner rejects invalid policy/time, duplicate active IDs, duplicate Regional snapshots, scope mismatches, and snapshots larger than the configured reservoir budget. It does not silently truncate an oversized snapshot because that would make the simulation incomplete.
