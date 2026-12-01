use std::collections::HashSet;
use super::thermal_reservoir::{ThermalReservoirSnapshot, ThermalScope};
use super::thermal_integration::ThermalIntegrationBudget;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ThermalSchedulerPolicy {
    /// Maximum game-time span advanced by one scheduled job.
    pub max_step_game_micros: i64,
    /// Global work is scheduled separately; this caps regional jobs per tick.
    pub max_regions_per_tick: usize,
    pub max_events_per_job: usize,
    pub max_reservoirs_per_job: usize,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ThermalScheduledJob {
    pub scope: ThermalScope,
    pub interval_start_game_micros: i64,
    pub interval_end_game_micros: i64,
    pub priority: u8,
    pub integration_budget: ThermalIntegrationBudget,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ThermalSchedulePlan {
    /// Global job, when due, is first; selected Regional jobs follow.
    pub jobs: Vec<ThermalScheduledJob>,
    /// Cursor for deterministic round-robin fairness among active regions.
    pub next_region_cursor: Option<u32>,
    /// Active regions deferred by the per-tick regional budget.
    pub deferred_active_regions: Vec<u32>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ThermalSchedulerError {
    InvalidTargetTime,
    InvalidPolicy,
    InvalidSnapshotTime,
    DuplicateActiveRegion,
    DuplicateRegionalSnapshot,
    ScopeMismatch,
    SnapshotExceedsReservoirBudget,
}

fn schedule_job(
    snapshot: &ThermalReservoirSnapshot,
    target_time: i64,
    policy: ThermalSchedulerPolicy,
    priority: u8,
) -> Result<Option<ThermalScheduledJob>, ThermalSchedulerError> {
    if snapshot.accounted_at_game_micros < 0 {
        return Err(ThermalSchedulerError::InvalidSnapshotTime);
    }
    if snapshot.accounted_at_game_micros > target_time || snapshot.accounted_at_game_micros == target_time {
        return Ok(None);
    }
    if snapshot.reservoirs.len() > policy.max_reservoirs_per_job {
        return Err(ThermalSchedulerError::SnapshotExceedsReservoirBudget);
    }
    let remaining = target_time - snapshot.accounted_at_game_micros;
    let end = snapshot.accounted_at_game_micros
        + policy.max_step_game_micros.min(remaining);
    Ok(Some(ThermalScheduledJob {
        scope: snapshot.scope.clone(),
        interval_start_game_micros: snapshot.accounted_at_game_micros,
        interval_end_game_micros: end,
        priority,
        integration_budget: ThermalIntegrationBudget {
            max_events: policy.max_events_per_job,
            max_reservoirs: policy.max_reservoirs_per_job,
        },
    }))
}

/// Builds one bounded scheduling plan. It does not execute jobs, spawn workers,
/// mutate snapshots, or perform offline catch-up. Only explicitly active regions
/// are eligible; inactive regions remain untouched for lazy catch-up later.
pub fn build_thermal_schedule(
    global: &ThermalReservoirSnapshot,
    regional: &[ThermalReservoirSnapshot],
    active_region_ids: &[u32],
    target_game_micros: i64,
    previous_region_cursor: Option<u32>,
    policy: ThermalSchedulerPolicy,
) -> Result<ThermalSchedulePlan, ThermalSchedulerError> {
    if target_game_micros < 0 { return Err(ThermalSchedulerError::InvalidTargetTime); }
    if policy.max_step_game_micros <= 0
        || policy.max_regions_per_tick == 0
        || policy.max_events_per_job == 0
        || policy.max_reservoirs_per_job == 0 {
        return Err(ThermalSchedulerError::InvalidPolicy);
    }
    if global.scope != ThermalScope::Global { return Err(ThermalSchedulerError::ScopeMismatch); }

    let mut jobs = Vec::new();
    if let Some(job) = schedule_job(global, target_game_micros, policy, 255)? {
        jobs.push(job);
    }

    let mut active = Vec::with_capacity(active_region_ids.len());
    let mut seen_active = HashSet::new();
    for id in active_region_ids {
        if !seen_active.insert(*id) { return Err(ThermalSchedulerError::DuplicateActiveRegion); }
        active.push(*id);
    }
    active.sort_unstable();

    let mut region_by_id = std::collections::HashMap::new();
    for snapshot in regional {
        let region_id = match &snapshot.scope {
            ThermalScope::Regional { region_id } => *region_id,
            ThermalScope::Global => return Err(ThermalSchedulerError::ScopeMismatch),
        };
        if region_by_id.insert(region_id, snapshot).is_some() {
            return Err(ThermalSchedulerError::DuplicateRegionalSnapshot);
        }
    }

    // Rotate after the last served region, wrapping to the smallest ID.
    if let Some(cursor) = previous_region_cursor {
        let split = active.partition_point(|id| *id <= cursor);
        active.rotate_left(split);
    }

    let mut deferred = Vec::new();
    let mut selected_count = 0usize;
    let mut next_cursor = previous_region_cursor;
    for id in active {
        let Some(snapshot) = region_by_id.get(&id) else { continue; };
        if selected_count >= policy.max_regions_per_tick {
            deferred.push(id);
            continue;
        }
        if let Some(job) = schedule_job(snapshot, target_game_micros, policy, 200)? {
            jobs.push(job);
            selected_count += 1;
            next_cursor = Some(id);
        }
    }

    Ok(ThermalSchedulePlan {
        jobs,
        next_region_cursor: next_cursor,
        deferred_active_regions: deferred,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::thermal_reservoir::{ThermalReservoir, ThermalReservoirKind};

    fn snapshot(scope: ThermalScope, time: i64) -> ThermalReservoirSnapshot {
        ThermalReservoirSnapshot {
            accounted_at_game_micros: time,
            scope,
            reservoirs: vec![ThermalReservoir {
                reservoir_id: "thermal".into(), kind: ThermalReservoirKind::SurfaceSolid,
                mass_kg: 1.0, specific_heat_capacity_j_per_kg_k: 1.0,
                temperature_k: 300.0, reference_temperature_k: 200.0,
            }],
        }
    }
    fn policy() -> ThermalSchedulerPolicy {
        ThermalSchedulerPolicy { max_step_game_micros: 100, max_regions_per_tick: 2,
            max_events_per_job: 64, max_reservoirs_per_job: 8 }
    }

    #[test]
    fn schedules_global_and_active_regions_with_bounded_intervals() {
        let global = snapshot(ThermalScope::Global, 100);
        let regions = vec![
            snapshot(ThermalScope::Regional { region_id: 1 }, 0),
            snapshot(ThermalScope::Regional { region_id: 2 }, 50),
            snapshot(ThermalScope::Regional { region_id: 3 }, 90),
        ];
        let plan = build_thermal_schedule(&global, &regions, &[1, 2, 3], 1_000, None, policy()).unwrap();
        assert_eq!(plan.jobs.len(), 3);
        assert_eq!(plan.jobs[0].scope, ThermalScope::Global);
        assert_eq!(plan.jobs[0].interval_end_game_micros, 200);
        assert_eq!(plan.jobs[1].scope, ThermalScope::Regional { region_id: 1 });
        assert_eq!(plan.jobs[2].scope, ThermalScope::Regional { region_id: 2 });
        assert_eq!(plan.deferred_active_regions, vec![3]);
        assert_eq!(plan.next_region_cursor, Some(2));
    }

    #[test]
    fn round_robin_cursor_prevents_starvation() {
        let global = snapshot(ThermalScope::Global, 10);
        let regions = vec![
            snapshot(ThermalScope::Regional { region_id: 1 }, 0),
            snapshot(ThermalScope::Regional { region_id: 2 }, 0),
            snapshot(ThermalScope::Regional { region_id: 3 }, 0),
        ];
        let plan = build_thermal_schedule(&global, &regions, &[1, 2, 3], 100,
            Some(2), policy()).unwrap();
        assert_eq!(plan.jobs[1].scope, ThermalScope::Regional { region_id: 3 });
        assert_eq!(plan.jobs[2].scope, ThermalScope::Regional { region_id: 1 });
    }

    #[test]
    fn inactive_and_up_to_date_regions_are_not_scheduled() {
        let global = snapshot(ThermalScope::Global, 100);
        let regions = vec![
            snapshot(ThermalScope::Regional { region_id: 1 }, 100),
            snapshot(ThermalScope::Regional { region_id: 2 }, 0),
        ];
        let plan = build_thermal_schedule(&global, &regions, &[1], 100, None, policy()).unwrap();
        assert!(plan.jobs.is_empty());
    }

    #[test]
    fn caps_step_without_overflow_near_maximum_game_time() {
        let start = i64::MAX - 10;
        let global = snapshot(ThermalScope::Global, start);
        let plan = build_thermal_schedule(&global, &[], &[], i64::MAX, None, policy()).unwrap();
        assert_eq!(plan.jobs[0].interval_end_game_micros, i64::MAX);
    }

    #[test]
    fn rejects_snapshots_above_reservoir_budget() {
        let mut global = snapshot(ThermalScope::Global, 0);
        global.reservoirs.push(global.reservoirs[0].clone());
        let mut constrained = policy();
        constrained.max_reservoirs_per_job = 1;
        assert_eq!(build_thermal_schedule(&global, &[], &[], 100, None, constrained),
            Err(ThermalSchedulerError::SnapshotExceedsReservoirBudget));
    }

    #[test]
    fn rejects_duplicate_active_ids_and_scope_mismatch() {
        let global = snapshot(ThermalScope::Global, 0);
        assert_eq!(build_thermal_schedule(&global, &[], &[1, 1], 100, None, policy()),
            Err(ThermalSchedulerError::DuplicateActiveRegion));
        let wrong = snapshot(ThermalScope::Regional { region_id: 1 }, 0);
        assert_eq!(build_thermal_schedule(&wrong, &[], &[], 100, None, policy()),
            Err(ThermalSchedulerError::ScopeMismatch));
    }
}
