//! Canonical data contracts for planetary simulation.

pub mod decimal_string;
pub mod energy_budget;
pub mod environment_profile;
pub mod planet_definition;
pub mod planet_state;
pub mod region_id;
pub mod thermal_reservoir;
pub mod thermal_exchange;
pub mod thermal_integration;
pub mod thermal_scheduler;
pub mod thermal_transfer;
pub mod water_mass_ledger;
pub mod water_transfer;

pub use energy_budget::SurfaceEnergyBudget;
pub use environment_profile::{PlanetClass, PlanetEnvironmentProfile};
pub use planet_definition::PlanetDefinition;
pub use planet_state::{GlobalState, PlanetarySnapshot, RegionalState, PLANETARY_STATE_SCHEMA_VERSION};
pub use region_id::RegionId;
pub use thermal_reservoir::{ThermalReservoir, ThermalReservoirKind, ThermalReservoirSnapshot, ThermalScope};
pub use thermal_exchange::{calculate_conductive_exchange, calculate_phase_sensible_exchange, calculate_surface_atmosphere_exchange, ThermalExchangeProposal};
pub use thermal_integration::{apply_thermal_transfer_batch, apply_thermal_transfer_batch_with_budget, proposal_to_event, ThermalIntegrationBudget, ThermalIntegrationError};
pub use thermal_scheduler::{build_thermal_schedule, ThermalSchedulePlan, ThermalScheduledJob, ThermalSchedulerError, ThermalSchedulerPolicy};
pub use thermal_transfer::{temperature_from_sensible_energy_k, ThermalBoundaryAccounting, ThermalBoundaryDirection, ThermalBoundaryTransferBatch, ThermalBoundaryTransferEvent, ThermalTransferBatch, ThermalTransferEvent, ThermalTransferProcess};
pub use water_mass_ledger::{WaterMassLedger, WaterReservoirMasses};
pub use water_transfer::{apply_water_transfer, reservoir_mass_kg, set_reservoir_mass_kg, WaterReservoir, WaterTransferBatch, WaterTransferEvent, WaterTransferKind};
