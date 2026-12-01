use super::thermal_reservoir::{ThermalReservoir, ThermalReservoirKind};
use super::thermal_transfer::ThermalTransferProcess;

#[derive(Clone, Debug, PartialEq)]
pub struct ThermalExchangeProposal {
    pub process: ThermalTransferProcess,
    pub source_reservoir_id: String,
    pub destination_reservoir_id: String,
    pub energy_j: f64,
    pub duration_seconds: f64,
}

/// Stable two-reservoir relaxation for a thermal conductance G (W/K).
/// The exact solution for constant conductance and heat capacities is used,
/// so the transfer approaches equilibrium without overshooting at large steps.
fn calculate_exchange(
    a: &ThermalReservoir,
    b: &ThermalReservoir,
    conductance_w_per_k: f64,
    duration_seconds: f64,
    process: ThermalTransferProcess,
) -> Option<ThermalExchangeProposal> {
    if a.reservoir_id.trim().is_empty() || b.reservoir_id.trim().is_empty()
        || a.reservoir_id == b.reservoir_id
        || !conductance_w_per_k.is_finite() || conductance_w_per_k <= 0.0
        || !duration_seconds.is_finite() || duration_seconds <= 0.0
        || !a.temperature_k.is_finite() || a.temperature_k <= 0.0
        || !b.temperature_k.is_finite() || b.temperature_k <= 0.0 {
        return None;
    }
    let ca = a.heat_capacity_j_per_k()?;
    let cb = b.heat_capacity_j_per_k()?;
    let delta_t = (a.temperature_k - b.temperature_k).abs();
    if delta_t == 0.0 { return None; }

    // Harmonic combination without multiplying large capacities.
    let smaller = ca.min(cb);
    let larger = ca.max(cb);
    let equivalent_capacity = smaller / (1.0 + smaller / larger);
    if !equivalent_capacity.is_finite() || equivalent_capacity <= 0.0 {
        return None;
    }

    let relaxation = (conductance_w_per_k / equivalent_capacity) * duration_seconds;
    if relaxation.is_nan() || relaxation < 0.0 { return None; }
    let transferred = delta_t * equivalent_capacity * (-(-relaxation).exp_m1());
    if !transferred.is_finite() || transferred <= 0.0 { return None; }

    let (source, destination) = if a.temperature_k > b.temperature_k { (a, b) } else { (b, a) };
    Some(ThermalExchangeProposal {
        process,
        source_reservoir_id: source.reservoir_id.clone(),
        destination_reservoir_id: destination.reservoir_id.clone(),
        energy_j: transferred,
        duration_seconds,
    })
}

/// Fourier conduction: G = k * A / L, with k in W/(m K), A in m², L in m.
pub fn calculate_conductive_exchange(
    a: &ThermalReservoir,
    b: &ThermalReservoir,
    conductivity_w_per_m_k: f64,
    contact_area_m2: f64,
    conduction_distance_m: f64,
    duration_seconds: f64,
) -> Option<ThermalExchangeProposal> {
    if !matches!(a.kind, ThermalReservoirKind::SurfaceSolid | ThermalReservoirKind::Subsurface)
        || !matches!(b.kind, ThermalReservoirKind::SurfaceSolid | ThermalReservoirKind::Subsurface)
        || !conductivity_w_per_m_k.is_finite() || conductivity_w_per_m_k <= 0.0
        || !contact_area_m2.is_finite() || contact_area_m2 <= 0.0
        || !conduction_distance_m.is_finite() || conduction_distance_m <= 0.0 {
        return None;
    }
    let conductance = conductivity_w_per_m_k * contact_area_m2 / conduction_distance_m;
    calculate_exchange(a, b, conductance, duration_seconds, ThermalTransferProcess::Conduction)
}

/// Newton cooling/heating: G = h * A, with h in W/(m² K).
pub fn calculate_surface_atmosphere_exchange(
    surface: &ThermalReservoir,
    atmosphere: &ThermalReservoir,
    heat_transfer_coefficient_w_per_m2_k: f64,
    exchange_area_m2: f64,
    duration_seconds: f64,
) -> Option<ThermalExchangeProposal> {
    let surface_kind = matches!(surface.kind,
        ThermalReservoirKind::SurfaceSolid | ThermalReservoirKind::SurfaceLiquid | ThermalReservoirKind::SurfaceIce);
    let atmosphere_kind = matches!(atmosphere.kind,
        ThermalReservoirKind::Atmosphere | ThermalReservoirKind::GasGiantAtmosphere | ThermalReservoirKind::IceGiantAtmosphere);
    if !surface_kind || !atmosphere_kind
        || !heat_transfer_coefficient_w_per_m2_k.is_finite() || heat_transfer_coefficient_w_per_m2_k <= 0.0
        || !exchange_area_m2.is_finite() || exchange_area_m2 <= 0.0 {
        return None;
    }
    let conductance = heat_transfer_coefficient_w_per_m2_k * exchange_area_m2;
    calculate_exchange(surface, atmosphere, conductance, duration_seconds, ThermalTransferProcess::SurfaceAtmosphereExchange)
}

/// Sensible heat exchange between distinct surface phases. Latent heat and
/// material mass changes are intentionally outside this model.
pub fn calculate_phase_sensible_exchange(
    a: &ThermalReservoir,
    b: &ThermalReservoir,
    effective_conductance_w_per_k: f64,
    duration_seconds: f64,
) -> Option<ThermalExchangeProposal> {
    let phase = |kind: &ThermalReservoirKind| matches!(kind,
        ThermalReservoirKind::SurfaceSolid | ThermalReservoirKind::SurfaceLiquid | ThermalReservoirKind::SurfaceIce);
    if !phase(&a.kind) || !phase(&b.kind) || a.kind == b.kind {
        return None;
    }
    calculate_exchange(a, b, effective_conductance_w_per_k, duration_seconds, ThermalTransferProcess::PhaseExchange)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reservoir(id: &str, kind: ThermalReservoirKind, mass: f64, cp: f64, temp: f64) -> ThermalReservoir {
        ThermalReservoir {
            reservoir_id: id.into(), kind, mass_kg: mass,
            specific_heat_capacity_j_per_kg_k: cp, temperature_k: temp,
            reference_temperature_k: 200.0,
        }
    }

    #[test]
    fn conduction_uses_fourier_conductance_and_hot_to_cold_direction() {
        let hot = reservoir("rock-hot", ThermalReservoirKind::SurfaceSolid, 10.0, 800.0, 400.0);
        let cold = reservoir("rock-cold", ThermalReservoirKind::Subsurface, 10.0, 800.0, 300.0);
        let proposal = calculate_conductive_exchange(&hot, &cold, 2.0, 5.0, 1.0, 10.0).unwrap();
        assert_eq!(proposal.source_reservoir_id, "rock-hot");
        assert_eq!(proposal.destination_reservoir_id, "rock-cold");
        assert!(proposal.energy_j > 0.0 && proposal.energy_j < 400_000.0);
    }

    #[test]
    fn surface_atmosphere_exchange_is_stable_for_large_time_steps() {
        let surface = reservoir("surface", ThermalReservoirKind::SurfaceLiquid, 1.0e6, 4_000.0, 350.0);
        let air = reservoir("air", ThermalReservoirKind::Atmosphere, 1.0e6, 1_000.0, 250.0);
        let proposal = calculate_surface_atmosphere_exchange(&surface, &air, 20.0, 100.0, 1.0e12).unwrap();
        let maximum = (350.0_f64 - 250.0).abs() * (1.0e9_f64.min(1.0e9) / 5.0);
        assert!(proposal.energy_j.is_finite());
        assert!(proposal.energy_j > 0.0);
        assert!(proposal.energy_j <= maximum);
    }

    #[test]
    fn phase_exchange_accepts_distinct_surface_phases_only() {
        let liquid = reservoir("liquid", ThermalReservoirKind::SurfaceLiquid, 100.0, 4_180.0, 280.0);
        let ice = reservoir("ice", ThermalReservoirKind::SurfaceIce, 100.0, 2_100.0, 260.0);
        let proposal = calculate_phase_sensible_exchange(&liquid, &ice, 500.0, 60.0).unwrap();
        assert_eq!(proposal.process, ThermalTransferProcess::PhaseExchange);
        assert_eq!(proposal.source_reservoir_id, "liquid");
        assert!(calculate_phase_sensible_exchange(&liquid, &liquid, 500.0, 60.0).is_none());
    }

    #[test]
    fn equal_temperatures_and_invalid_geometry_produce_no_proposal() {
        let a = reservoir("a", ThermalReservoirKind::SurfaceSolid, 1.0, 800.0, 300.0);
        let b = reservoir("b", ThermalReservoirKind::Subsurface, 1.0, 800.0, 300.0);
        assert!(calculate_conductive_exchange(&a, &b, 1.0, 1.0, 0.0, 1.0).is_none());
        assert!(calculate_conductive_exchange(&a, &b, 1.0, 1.0, 1.0, 1.0).is_none());
    }
}
