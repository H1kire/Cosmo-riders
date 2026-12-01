//! Pure, non-mutating validation for planetary definitions and snapshots.

pub mod energy;
pub mod thermal;
pub mod transfer;
use std::collections::HashSet;
use super::model::{GlobalState, PlanetClass, PlanetDefinition, PlanetarySnapshot, RegionalState, WaterMassLedger, WaterReservoir, WaterTransferBatch, WaterTransferKind, PLANETARY_STATE_SCHEMA_VERSION};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ValidationCode {
    EmptyBodyId, BodyIdMismatch, NonFinite, MustBePositive, MustBeNonNegative,
    ZeroRotationPeriod, OutOfRange, UnsupportedProfile, UnsupportedField,
    DuplicateRegionId, NegativeGameTime, RegionTimeAfterSnapshot,
    UnsupportedSchemaVersion, UnsupportedModelVersion,
    WaterIceCoverageExceeded, RevisionNotIncreasing, SimulationTimeRegression,
    ModelVersionChanged, SchemaVersionChanged, EventSequenceRegression,
    RegionalTimeRegression, WaterMassNonFinite, WaterMassNegative, WaterMassTotalOverflow, TransferIntervalInvalid, TransferTimestampOutOfRange, TransferEventIdInvalid, DuplicateTransferEventId, TransferSequenceNotIncreasing, TransferMassInvalid, TransferSameReservoir, TransferBoundaryDirectionInvalid, TransferSourceInsufficient, TransferReplayOverflow, TransferClosingInventoryMismatch,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ValidationIssue {
    pub path: String,
    pub code: ValidationCode,
    pub message: &'static str,
}

fn issue(path: impl Into<String>, code: ValidationCode, message: &'static str) -> ValidationIssue {
    ValidationIssue { path: path.into(), code, message }
}

pub fn validate_definition(def: &PlanetDefinition) -> Vec<ValidationIssue> {
    let mut out = Vec::new();
    if def.body_id.trim().is_empty() {
        out.push(issue("bodyId", ValidationCode::EmptyBodyId, "Body ID must not be empty."));
    }
    positive(&mut out, "massKg", def.mass_kg);
    positive(&mut out, "meanRadiusM", def.mean_radius_m);
    positive(&mut out, "surfaceGravityMS2", def.surface_gravity_m_s2);
    if !def.rotation_period_seconds.is_finite() {
        out.push(issue("rotationPeriodSeconds", ValidationCode::NonFinite, "Rotation period must be finite."));
    } else if def.rotation_period_seconds == 0.0 {
        out.push(issue("rotationPeriodSeconds", ValidationCode::ZeroRotationPeriod, "Rotation period must be non-zero."));
    }
    bounded(&mut out, "axialTiltRadians", def.axial_tilt_radians, 0.0, std::f64::consts::PI);
    non_negative(&mut out, "meanStellarIrradianceWM2", def.mean_stellar_irradiance_w_m2);
    non_negative(&mut out, "geothermalHeatFluxWM2", def.geothermal_heat_flux_w_m2);
    if def.profile.region_scheme_version == 0 {
        out.push(issue("profile.regionSchemeVersion", ValidationCode::MustBePositive, "Region scheme version must be positive."));
    }
    if matches!(def.profile.class, PlanetClass::GasGiant | PlanetClass::IceGiant) {
        if !def.profile.has_atmosphere {
            out.push(issue("profile.hasAtmosphere", ValidationCode::UnsupportedProfile, "Gas and ice giants must declare an atmosphere."));
        }
        if def.profile.supports_surface_liquid || def.profile.supports_surface_ice {
            out.push(issue("profile", ValidationCode::UnsupportedProfile, "Gas and ice giants cannot declare solid-surface liquid or ice reservoirs."));
        }
    }
    out
}

pub fn validate_snapshot(snapshot: &PlanetarySnapshot, def: &PlanetDefinition, expected_model_version: u32) -> Vec<ValidationIssue> {
    let mut out = validate_definition(def);
    if snapshot.schema_version != PLANETARY_STATE_SCHEMA_VERSION {
        out.push(issue("schemaVersion", ValidationCode::UnsupportedSchemaVersion, "Snapshot schema version is unsupported."));
    }
    if snapshot.model_version != expected_model_version {
        out.push(issue("modelVersion", ValidationCode::UnsupportedModelVersion, "Snapshot model version differs from the active model."));
    }
    if snapshot.body_id.trim().is_empty() {
        out.push(issue("bodyId", ValidationCode::EmptyBodyId, "Body ID must not be empty."));
    } else if snapshot.body_id != def.body_id {
        out.push(issue("bodyId", ValidationCode::BodyIdMismatch, "Snapshot body ID does not match its definition."));
    }
    if snapshot.simulation_time_game_micros < 0 {
        out.push(issue("simulationTimeGameMicros", ValidationCode::NegativeGameTime, "Simulation time must not be negative."));
    }
    validate_global(&mut out, &snapshot.global, def);
    validate_water_ice_coverage(&mut out, "global", snapshot.global.surface_water_fraction, snapshot.global.surface_ice_fraction);
    let mut ids = HashSet::with_capacity(snapshot.regions.len());
    for (i, region) in snapshot.regions.iter().enumerate() {
        let base = format!("regions[{i}]");
        if !ids.insert(region.region_id) {
            out.push(issue(format!("{base}.regionId"), ValidationCode::DuplicateRegionId, "Region ID must be unique in a snapshot."));
        }
        if region.updated_at_game_micros < 0 {
            out.push(issue(format!("{base}.updatedAtGameMicros"), ValidationCode::NegativeGameTime, "Regional time must not be negative."));
        } else if region.updated_at_game_micros > snapshot.simulation_time_game_micros {
            out.push(issue(format!("{base}.updatedAtGameMicros"), ValidationCode::RegionTimeAfterSnapshot, "Regional time cannot exceed snapshot time."));
        }
        validate_region(&mut out, region, def, &base);
        validate_water_ice_coverage(&mut out, &base, region.surface_water_fraction, region.surface_ice_fraction);
    }
    out
}

fn validate_global(out: &mut Vec<ValidationIssue>, s: &GlobalState, def: &PlanetDefinition) {
    positive(out, "global.meanEnvironmentTemperatureK", s.mean_environment_temperature_k);
    optional_non_negative(out, "global.atmosphericPressurePa", s.atmospheric_pressure_pa);
    fraction(out, "global.cloudCoverFraction", s.cloud_cover_fraction);
    optional_fraction(out, "global.surfaceWaterFraction", s.surface_water_fraction);
    optional_fraction(out, "global.surfaceIceFraction", s.surface_ice_fraction);
    fraction(out, "global.geologicalActivityIndex", s.geological_activity_index);
    if !def.profile.has_atmosphere {
        if s.atmospheric_pressure_pa.is_some() {
            out.push(issue("global.atmosphericPressurePa", ValidationCode::UnsupportedField, "Pressure is unsupported without an atmosphere."));
        }
        if s.cloud_cover_fraction != 0.0 {
            out.push(issue("global.cloudCoverFraction", ValidationCode::UnsupportedField, "Cloud cover must be zero without an atmosphere."));
        }
    }
    if !def.profile.supports_surface_liquid && s.surface_water_fraction.is_some() {
        out.push(issue("global.surfaceWaterFraction", ValidationCode::UnsupportedField, "Surface water is unsupported by this profile."));
    }
    if !def.profile.supports_surface_ice && s.surface_ice_fraction.is_some() {
        out.push(issue("global.surfaceIceFraction", ValidationCode::UnsupportedField, "Surface ice is unsupported by this profile."));
    }
}

fn validate_region(out: &mut Vec<ValidationIssue>, s: &RegionalState, def: &PlanetDefinition, base: &str) {
    positive(out, &format!("{base}.meanEnvironmentTemperatureK"), s.mean_environment_temperature_k);
    fraction(out, &format!("{base}.cloudCoverFraction"), s.cloud_cover_fraction);
    optional_non_negative(out, &format!("{base}.precipitationMmPerDay"), s.precipitation_mm_per_day);
    optional_fraction(out, &format!("{base}.surfaceWaterFraction"), s.surface_water_fraction);
    optional_fraction(out, &format!("{base}.surfaceIceFraction"), s.surface_ice_fraction);
    optional_non_negative(out, &format!("{base}.erosionRateMPerYear"), s.erosion_rate_m_per_year);
    if !def.profile.has_atmosphere {
        if s.cloud_cover_fraction != 0.0 {
            out.push(issue(format!("{base}.cloudCoverFraction"), ValidationCode::UnsupportedField, "Regional cloud cover must be zero without an atmosphere."));
        }
        if s.precipitation_mm_per_day.is_some() {
            out.push(issue(format!("{base}.precipitationMmPerDay"), ValidationCode::UnsupportedField, "Precipitation is unsupported without an atmosphere."));
        }
    }
    if !def.profile.supports_surface_liquid && s.surface_water_fraction.is_some() {
        out.push(issue(format!("{base}.surfaceWaterFraction"), ValidationCode::UnsupportedField, "Surface water is unsupported by this profile."));
    }
    if !def.profile.supports_surface_ice && s.surface_ice_fraction.is_some() {
        out.push(issue(format!("{base}.surfaceIceFraction"), ValidationCode::UnsupportedField, "Surface ice is unsupported by this profile."));
    }
    if matches!(def.profile.class, PlanetClass::GasGiant | PlanetClass::IceGiant) && s.erosion_rate_m_per_year.is_some() {
        out.push(issue(format!("{base}.erosionRateMPerYear"), ValidationCode::UnsupportedField, "Solid-surface erosion is unsupported for gas and ice giants."));
    }
}

fn positive(out: &mut Vec<ValidationIssue>, path: &str, v: f64) {
    if !v.is_finite() { out.push(issue(path, ValidationCode::NonFinite, "Value must be finite.")); }
    else if v <= 0.0 { out.push(issue(path, ValidationCode::MustBePositive, "Value must be greater than zero.")); }
}
fn non_negative(out: &mut Vec<ValidationIssue>, path: &str, v: f64) {
    if !v.is_finite() { out.push(issue(path, ValidationCode::NonFinite, "Value must be finite.")); }
    else if v < 0.0 { out.push(issue(path, ValidationCode::MustBeNonNegative, "Value must not be negative.")); }
}
fn bounded(out: &mut Vec<ValidationIssue>, path: &str, v: f64, min: f64, max: f64) {
    if !v.is_finite() { out.push(issue(path, ValidationCode::NonFinite, "Value must be finite.")); }
    else if v < min || v > max { out.push(issue(path, ValidationCode::OutOfRange, "Value is outside the supported range.")); }
}
fn fraction(out: &mut Vec<ValidationIssue>, path: &str, v: f64) { bounded(out, path, v, 0.0, 1.0); }
fn optional_non_negative(out: &mut Vec<ValidationIssue>, path: &str, v: Option<f64>) {
    if let Some(v) = v { non_negative(out, path, v); }
}
fn optional_fraction(out: &mut Vec<ValidationIssue>, path: &str, v: Option<f64>) {
    if let Some(v) = v { fraction(out, path, v); }
}


/// Validate monotonic progression between two authoritative snapshots of one body.
/// Regions may be sparse: a region absent from the new snapshot is not treated as
/// deleted, and a newly appearing region starts its own event sequence.
pub fn validate_snapshot_transition(previous: &PlanetarySnapshot, current: &PlanetarySnapshot) -> Vec<ValidationIssue> {
    let mut out = Vec::new();

    if previous.body_id != current.body_id {
        out.push(issue("bodyId", ValidationCode::BodyIdMismatch, "A state transition cannot change the celestial body."));
    }
    if current.schema_version != previous.schema_version {
        out.push(issue("schemaVersion", ValidationCode::SchemaVersionChanged, "Schema changes require an explicit migration, not a normal state transition."));
    }
    if current.model_version != previous.model_version {
        out.push(issue("modelVersion", ValidationCode::ModelVersionChanged, "Model changes require an explicit migration or recomputation."));
    }
    if current.revision <= previous.revision {
        out.push(issue("revision", ValidationCode::RevisionNotIncreasing, "Snapshot revision must strictly increase."));
    }
    if current.simulation_time_game_micros < previous.simulation_time_game_micros {
        out.push(issue("simulationTimeGameMicros", ValidationCode::SimulationTimeRegression, "Simulation time cannot move backwards."));
    }

    for (index, current_region) in current.regions.iter().enumerate() {
        if let Some(previous_region) = previous.regions.iter().find(|r| r.region_id == current_region.region_id) {
            let base = format!("regions[{index}]");
            if current_region.event_sequence < previous_region.event_sequence {
                out.push(issue(
                    format!("{base}.eventSequence"),
                    ValidationCode::EventSequenceRegression,
                    "Regional event sequence cannot decrease across snapshots.",
                ));
            }
            if current_region.updated_at_game_micros < previous_region.updated_at_game_micros {
                out.push(issue(
                    format!("{base}.updatedAtGameMicros"),
                    ValidationCode::RegionalTimeRegression,
                    "A region update timestamp cannot move backwards.",
                ));
            }
        }
    }

    out
}

fn validate_water_ice_coverage(
    out: &mut Vec<ValidationIssue>,
    base: &str,
    water: Option<f64>,
    ice: Option<f64>,
) {
    // Fractions are normalized coverage over the same surface domain.
    // The epsilon only absorbs floating-point representation noise.
    const FLOAT_EPSILON: f64 = 1.0e-9;
    if let (Some(water), Some(ice)) = (water, ice) {
        if water.is_finite() && ice.is_finite() && water + ice > 1.0 + FLOAT_EPSILON {
            out.push(issue(
                format!("{base}.surfaceWaterFraction"),
                ValidationCode::WaterIceCoverageExceeded,
                "Surface water and surface ice coverage cannot exceed the full surface area combined.",
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::planetary::model::{PlanetEnvironmentProfile, RegionId};

    fn definition() -> PlanetDefinition {
        PlanetDefinition {
            body_id: "test-planet".into(), seed: 42, mass_kg: 5.97e24,
            mean_radius_m: 6.371e6, surface_gravity_m_s2: 9.81,
            rotation_period_seconds: 86_164.0, axial_tilt_radians: 0.41,
            mean_stellar_irradiance_w_m2: 1361.0, geothermal_heat_flux_w_m2: 0.08,
            profile: PlanetEnvironmentProfile {
                class: PlanetClass::Rocky, has_atmosphere: true,
                supports_surface_liquid: true, supports_surface_ice: true,
                region_scheme_version: 1,
            },
        }
    }

    fn snapshot() -> PlanetarySnapshot {
        PlanetarySnapshot {
            schema_version: PLANETARY_STATE_SCHEMA_VERSION, model_version: 1,
            body_id: "test-planet".into(), revision: 1, simulation_time_game_micros: 10_000_000,
            global: GlobalState {
                mean_environment_temperature_k: 288.0, atmospheric_pressure_pa: Some(101_325.0),
                cloud_cover_fraction: 0.4, surface_water_fraction: Some(0.71),
                surface_ice_fraction: Some(0.02), geological_activity_index: 0.3,
            },
            regions: vec![RegionalState {
                region_id: RegionId(7), updated_at_game_micros: 9_000_000,
                mean_environment_temperature_k: 286.0, cloud_cover_fraction: 0.5,
                precipitation_mm_per_day: Some(1.2), surface_water_fraction: Some(0.6),
                surface_ice_fraction: Some(0.0), erosion_rate_m_per_year: Some(0.0001),
                event_sequence: 3,
            }],
        }
    }

    #[test]
    fn accepts_valid_snapshot() { assert!(validate_snapshot(&snapshot(), &definition(), 1).is_empty()); }

    #[test]
    fn rejects_nan_zero_and_out_of_range_definition_values() {
        let mut d = definition();
        d.mass_kg = f64::NAN; d.rotation_period_seconds = 0.0; d.axial_tilt_radians = 4.0;
        let e = validate_definition(&d);
        assert!(e.iter().any(|x| x.path == "massKg" && x.code == ValidationCode::NonFinite));
        assert!(e.iter().any(|x| x.path == "rotationPeriodSeconds" && x.code == ValidationCode::ZeroRotationPeriod));
        assert!(e.iter().any(|x| x.path == "axialTiltRadians" && x.code == ValidationCode::OutOfRange));
    }

    #[test]
    fn rejects_duplicate_regions_and_future_timestamps() {
        let mut s = snapshot(); s.simulation_time_game_micros = 5;
        let mut duplicate = s.regions[0].clone(); duplicate.updated_at_game_micros = 6;
        s.regions.push(duplicate);
        let e = validate_snapshot(&s, &definition(), 1);
        assert!(e.iter().any(|x| x.code == ValidationCode::DuplicateRegionId));
        assert!(e.iter().any(|x| x.code == ValidationCode::RegionTimeAfterSnapshot));
    }

    #[test]
    fn rejects_profile_incompatible_fields() {
        let mut d = definition(); d.profile.supports_surface_liquid = false;
        let e = validate_snapshot(&snapshot(), &d, 1);
        assert!(e.iter().any(|x| x.code == ValidationCode::UnsupportedField && x.path.ends_with("surfaceWaterFraction")));
    }

    #[test]
    fn rejects_water_and_ice_coverage_above_one() {
        let mut s = snapshot();
        s.global.surface_water_fraction = Some(0.8);
        s.global.surface_ice_fraction = Some(0.3);
        s.regions[0].surface_water_fraction = Some(0.75);
        s.regions[0].surface_ice_fraction = Some(0.3);
        let e = validate_snapshot(&s, &definition(), 1);
        assert!(e.iter().filter(|x| x.code == ValidationCode::WaterIceCoverageExceeded).count() == 2);
    }

    #[test]
    fn accepts_monotonic_snapshot_transition() {
        let previous = snapshot();
        let mut current = snapshot();
        current.revision = 2;
        current.simulation_time_game_micros += 100;
        current.regions[0].event_sequence += 1;
        current.regions[0].updated_at_game_micros += 100;
        assert!(validate_snapshot_transition(&previous, &current).is_empty());
    }

    #[test]
    fn rejects_regressing_revision_time_and_event_cursor() {
        let previous = snapshot();
        let mut current = snapshot();
        current.simulation_time_game_micros -= 1;
        current.regions[0].event_sequence -= 1;
        current.regions[0].updated_at_game_micros -= 1;
        let e = validate_snapshot_transition(&previous, &current);
        assert!(e.iter().any(|x| x.code == ValidationCode::RevisionNotIncreasing));
        assert!(e.iter().any(|x| x.code == ValidationCode::SimulationTimeRegression));
        assert!(e.iter().any(|x| x.code == ValidationCode::EventSequenceRegression));
        assert!(e.iter().any(|x| x.code == ValidationCode::RegionalTimeRegression));
    }

    #[test]
    fn rejects_model_or_schema_change_without_migration() {
        let previous = snapshot();
        let mut current = snapshot();
        current.revision += 1;
        current.schema_version += 1;
        current.model_version += 1;
        let e = validate_snapshot_transition(&previous, &current);
        assert!(e.iter().any(|x| x.code == ValidationCode::SchemaVersionChanged));
        assert!(e.iter().any(|x| x.code == ValidationCode::ModelVersionChanged));
    }

    #[test]
    fn rejects_wrong_body_and_model_version() {
        let mut s = snapshot(); s.body_id = "other-body".into(); s.model_version = 2;
        let e = validate_snapshot(&s, &definition(), 1);
        assert!(e.iter().any(|x| x.code == ValidationCode::BodyIdMismatch));
        assert!(e.iter().any(|x| x.code == ValidationCode::UnsupportedModelVersion));
    }
}


/// Validate an absolute body-wide water inventory without mutating it.
pub fn validate_water_mass_ledger(ledger: &WaterMassLedger) -> Vec<ValidationIssue> {
    let mut out = Vec::new();
    if ledger.accounted_at_game_micros < 0 {
        out.push(issue(
            "accountedAtGameMicros",
            ValidationCode::NegativeGameTime,
            "Water inventory time must not be negative.",
        ));
    }

    let reservoirs = [
        ("reservoirs.surfaceLiquidKg", ledger.reservoirs.surface_liquid_kg),
        ("reservoirs.surfaceIceKg", ledger.reservoirs.surface_ice_kg),
        ("reservoirs.subsurfaceLiquidKg", ledger.reservoirs.subsurface_liquid_kg),
        ("reservoirs.subsurfaceIceKg", ledger.reservoirs.subsurface_ice_kg),
        ("reservoirs.atmosphericVaporKg", ledger.reservoirs.atmospheric_vapor_kg),
        ("reservoirs.atmosphericCondensateKg", ledger.reservoirs.atmospheric_condensate_kg),
    ];

    for (path, mass_kg) in reservoirs {
        if !mass_kg.is_finite() {
            out.push(issue(path, ValidationCode::WaterMassNonFinite, "Reservoir mass must be finite."));
        } else if mass_kg < 0.0 {
            out.push(issue(path, ValidationCode::WaterMassNegative, "Reservoir mass must not be negative."));
        }
    }

    if reservoirs.iter().all(|(_, mass)| mass.is_finite() && *mass >= 0.0)
        && ledger.total_mass_kg().is_none()
    {
        out.push(issue(
            "reservoirs",
            ValidationCode::WaterMassTotalOverflow,
            "Total water inventory mass must remain finite.",
        ));
    }
    out
}


#[cfg(test)]
mod water_mass_ledger_tests {
    use super::*;
    use crate::planetary::model::WaterReservoirMasses;

    fn ledger() -> WaterMassLedger {
        WaterMassLedger {
            accounted_at_game_micros: 42,
            reservoirs: WaterReservoirMasses {
                surface_liquid_kg: 1_000.0,
                surface_ice_kg: 500.0,
                subsurface_liquid_kg: 250.0,
                subsurface_ice_kg: 125.0,
                atmospheric_vapor_kg: 10.0,
                atmospheric_condensate_kg: 5.0,
            },
        }
    }

    #[test]
    fn accepts_valid_inventory_and_sums_absolute_mass() {
        let value = ledger();
        assert!(validate_water_mass_ledger(&value).is_empty());
        assert_eq!(value.total_mass_kg(), Some(1_890.0));
    }

    #[test]
    fn rejects_negative_non_finite_and_negative_time() {
        let mut value = ledger();
        value.accounted_at_game_micros = -1;
        value.reservoirs.surface_ice_kg = -0.5;
        value.reservoirs.atmospheric_vapor_kg = f64::NAN;
        let issues = validate_water_mass_ledger(&value);
        assert!(issues.iter().any(|x| x.code == ValidationCode::NegativeGameTime));
        assert!(issues.iter().any(|x| x.code == ValidationCode::WaterMassNegative));
        assert!(issues.iter().any(|x| x.code == ValidationCode::WaterMassNonFinite));
    }

    #[test]
    fn rejects_total_mass_overflow() {
        let mut value = ledger();
        value.reservoirs.surface_liquid_kg = f64::MAX;
        value.reservoirs.surface_ice_kg = f64::MAX;
        let issues = validate_water_mass_ledger(&value);
        assert!(issues.iter().any(|x| x.code == ValidationCode::WaterMassTotalOverflow));
    }
}


fn transfer_reservoir_index(reservoir: WaterReservoir) -> Option<usize> {
    match reservoir {
        WaterReservoir::SurfaceLiquid => Some(0),
        WaterReservoir::SurfaceIce => Some(1),
        WaterReservoir::SubsurfaceLiquid => Some(2),
        WaterReservoir::SubsurfaceIce => Some(3),
        WaterReservoir::AtmosphericVapor => Some(4),
        WaterReservoir::AtmosphericCondensate => Some(5),
        WaterReservoir::ExternalBoundary => None,
    }
}

fn ledger_masses(ledger: &WaterMassLedger) -> [f64; 6] {
    [
        ledger.reservoirs.surface_liquid_kg,
        ledger.reservoirs.surface_ice_kg,
        ledger.reservoirs.subsurface_liquid_kg,
        ledger.reservoirs.subsurface_ice_kg,
        ledger.reservoirs.atmospheric_vapor_kg,
        ledger.reservoirs.atmospheric_condensate_kg,
    ]
}

/// Validate and replay a complete body-wide water transfer interval.
///
/// The function is non-mutating. It checks journal ordering, boundary
/// semantics, source availability, and whether replay reaches the closing
/// inventory. Floating-point comparison uses relative tolerance 1e-9 with
/// a 1 kg absolute scale floor.
pub fn validate_water_transfer_batch(
    opening: &WaterMassLedger,
    closing: &WaterMassLedger,
    batch: &WaterTransferBatch,
) -> Vec<ValidationIssue> {
    let mut out = validate_water_mass_ledger(opening);
    out.extend(validate_water_mass_ledger(closing));

    if batch.interval_start_game_micros < 0
        || batch.interval_end_game_micros < batch.interval_start_game_micros
    {
        out.push(issue(
            "interval",
            ValidationCode::TransferIntervalInvalid,
            "Transfer interval must be non-negative and end at or after its start.",
        ));
    }
    if opening.accounted_at_game_micros != batch.interval_start_game_micros {
        out.push(issue(
            "opening.accountedAtGameMicros",
            ValidationCode::TransferIntervalInvalid,
            "Opening inventory time must equal the transfer interval start.",
        ));
    }
    if closing.accounted_at_game_micros != batch.interval_end_game_micros {
        out.push(issue(
            "closing.accountedAtGameMicros",
            ValidationCode::TransferIntervalInvalid,
            "Closing inventory time must equal the transfer interval end.",
        ));
    }

    let mut seen_ids = HashSet::new();
    let mut previous_sequence: Option<u64> = None;
    let mut replay = ledger_masses(opening);
    let mut replay_possible = validate_water_mass_ledger(opening).is_empty();
    let mut replay_safe = true;

    for (index, event) in batch.events.iter().enumerate() {
        let prefix = format!("events[{index}]");
        if event.event_id.trim().is_empty() {
            out.push(issue(format!("{prefix}.eventId"), ValidationCode::TransferEventIdInvalid, "Event ID must not be empty."));
        } else if !seen_ids.insert(event.event_id.as_str()) {
            out.push(issue(format!("{prefix}.eventId"), ValidationCode::DuplicateTransferEventId, "Event ID must be unique within the batch."));
        }

        if let Some(previous) = previous_sequence {
            if event.sequence <= previous {
                out.push(issue(format!("{prefix}.sequence"), ValidationCode::TransferSequenceNotIncreasing, "Transfer sequence must strictly increase."));
            }
        }
        previous_sequence = Some(event.sequence);

        if event.occurred_at_game_micros < batch.interval_start_game_micros
            || event.occurred_at_game_micros > batch.interval_end_game_micros
            || event.occurred_at_game_micros < 0
        {
            out.push(issue(format!("{prefix}.occurredAtGameMicros"), ValidationCode::TransferTimestampOutOfRange, "Event time must lie inside the non-negative batch interval."));
        }

        if !event.mass_kg.is_finite() || event.mass_kg <= 0.0 {
            out.push(issue(format!("{prefix}.massKg"), ValidationCode::TransferMassInvalid, "Transfer mass must be finite and strictly positive."));
            replay_possible = false;
            continue;
        }
        if event.source == event.destination {
            out.push(issue(format!("{prefix}.destination"), ValidationCode::TransferSameReservoir, "Transfer source and destination must differ."));
            replay_possible = false;
            continue;
        }

        let boundary_direction_valid = match event.kind {
            WaterTransferKind::ExternalInput => event.source == WaterReservoir::ExternalBoundary && event.destination != WaterReservoir::ExternalBoundary,
            WaterTransferKind::ExternalOutput => event.destination == WaterReservoir::ExternalBoundary && event.source != WaterReservoir::ExternalBoundary,
            _ => event.source != WaterReservoir::ExternalBoundary && event.destination != WaterReservoir::ExternalBoundary,
        };
        if !boundary_direction_valid {
            out.push(issue(format!("{prefix}.source"), ValidationCode::TransferBoundaryDirectionInvalid, "External boundary transfers must use ExternalInput or ExternalOutput with the matching direction."));
            replay_possible = false;
            continue;
        }

        if !replay_possible {
            continue;
        }

        if let Some(source_index) = transfer_reservoir_index(event.source) {
            if replay[source_index] < event.mass_kg {
                out.push(issue(format!("{prefix}.massKg"), ValidationCode::TransferSourceInsufficient, "Transfer withdraws more mass than the source reservoir contains."));
                replay_safe = false;
                continue;
            }
            replay[source_index] -= event.mass_kg;
        }
        if let Some(destination_index) = transfer_reservoir_index(event.destination) {
            replay[destination_index] += event.mass_kg;
            if !replay[destination_index].is_finite() {
                out.push(issue(format!("{prefix}.massKg"), ValidationCode::TransferReplayOverflow, "Transfer causes a reservoir mass overflow."));
                replay_safe = false;
            }
        }
    }

    if replay_possible && replay_safe && validate_water_mass_ledger(closing).is_empty() {
        let expected = ledger_masses(closing);
        let matches = replay.iter().zip(expected.iter()).all(|(actual, target)| {
            let tolerance = 1.0_f64.max(actual.abs()).max(target.abs()) * 1.0e-9;
            (actual - target).abs() <= tolerance
        });
        if !matches {
            out.push(issue(
                "closing.reservoirs",
                ValidationCode::TransferClosingInventoryMismatch,
                "Replaying the transfer journal does not reproduce the closing inventory.",
            ));
        }
    }

    out
}


#[cfg(test)]
mod water_transfer_tests {
    use super::*;
    use crate::planetary::model::{WaterReservoirMasses, WaterTransferEvent};

    fn inventory(time: i64, surface_liquid: f64, vapor: f64) -> WaterMassLedger {
        WaterMassLedger {
            accounted_at_game_micros: time,
            reservoirs: WaterReservoirMasses {
                surface_liquid_kg: surface_liquid,
                atmospheric_vapor_kg: vapor,
                ..WaterReservoirMasses::default()
            },
        }
    }

    fn event(
        id: &str,
        sequence: u64,
        time: i64,
        kind: WaterTransferKind,
        source: WaterReservoir,
        destination: WaterReservoir,
        mass_kg: f64,
    ) -> WaterTransferEvent {
        WaterTransferEvent {
            event_id: id.into(),
            sequence,
            occurred_at_game_micros: time,
            kind,
            source,
            destination,
            mass_kg,
        }
    }

    #[test]
    fn accepts_internal_transfer_and_replays_inventory() {
        let opening = inventory(100, 10.0, 0.0);
        let closing = inventory(200, 7.0, 3.0);
        let batch = WaterTransferBatch {
            interval_start_game_micros: 100,
            interval_end_game_micros: 200,
            events: vec![event(
                "evap-1", 1, 150, WaterTransferKind::Evaporation,
                WaterReservoir::SurfaceLiquid, WaterReservoir::AtmosphericVapor, 3.0,
            )],
        };
        assert!(validate_water_transfer_batch(&opening, &closing, &batch).is_empty());
    }

    #[test]
    fn accepts_explicit_external_input() {
        let opening = inventory(100, 10.0, 0.0);
        let closing = inventory(200, 12.0, 0.0);
        let batch = WaterTransferBatch {
            interval_start_game_micros: 100,
            interval_end_game_micros: 200,
            events: vec![event(
                "input-1", 1, 150, WaterTransferKind::ExternalInput,
                WaterReservoir::ExternalBoundary, WaterReservoir::SurfaceLiquid, 2.0,
            )],
        };
        assert!(validate_water_transfer_batch(&opening, &closing, &batch).is_empty());
    }

    #[test]
    fn rejects_overdraw_and_closing_inventory_mismatch() {
        let opening = inventory(100, 1.0, 0.0);
        let closing = inventory(200, 0.0, 2.0);
        let batch = WaterTransferBatch {
            interval_start_game_micros: 100,
            interval_end_game_micros: 200,
            events: vec![event(
                "evap-1", 1, 150, WaterTransferKind::Evaporation,
                WaterReservoir::SurfaceLiquid, WaterReservoir::AtmosphericVapor, 2.0,
            )],
        };
        let issues = validate_water_transfer_batch(&opening, &closing, &batch);
        assert!(issues.iter().any(|x| x.code == ValidationCode::TransferSourceInsufficient));
    }

    #[test]
    fn rejects_duplicate_ids_sequence_and_invalid_boundary_direction() {
        let opening = inventory(100, 10.0, 0.0);
        let closing = inventory(200, 10.0, 0.0);
        let batch = WaterTransferBatch {
            interval_start_game_micros: 100,
            interval_end_game_micros: 200,
            events: vec![
                event("same", 2, 150, WaterTransferKind::Other,
                    WaterReservoir::SurfaceLiquid, WaterReservoir::AtmosphericVapor, 1.0),
                event("same", 2, 160, WaterTransferKind::ExternalInput,
                    WaterReservoir::SurfaceLiquid, WaterReservoir::AtmosphericVapor, 1.0),
            ],
        };
        let issues = validate_water_transfer_batch(&opening, &closing, &batch);
        assert!(issues.iter().any(|x| x.code == ValidationCode::DuplicateTransferEventId));
        assert!(issues.iter().any(|x| x.code == ValidationCode::TransferSequenceNotIncreasing));
        assert!(issues.iter().any(|x| x.code == ValidationCode::TransferBoundaryDirectionInvalid));
    }
}
