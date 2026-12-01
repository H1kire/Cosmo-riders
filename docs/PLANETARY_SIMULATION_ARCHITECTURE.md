# Surface-Centric Planetary Simulation Architecture

Status: architecture baseline. Design only; this document does not claim runtime implementation.

## 1. Product scope

Cosmo-riders uses a surface-centric planetary model. Simulation exists to produce a coherent planetary environment and believable evolution of its visible surface or visible atmospheric envelope. It is not a full interior, geophysical, climate-CFD, ocean-CFD or chemistry simulator.

There are exactly two simulation scales:

- **Global** — compact whole-body state and low-resolution global fields.
- **Regional** — bounded fields and events for named surface/atmospheric regions.

There is **no Local simulation tier**. No player-proximity physical simulation, terrain interaction, voxel simulation or per-character environmental bubble is planned. Player actions are handled by game UI systems and are outside this subsystem.

### Explicit exclusions

The runtime does not continuously solve planetary core, mantle or crust-depth evolution; mantle convection; full tectonic plate mechanics; seismic wave propagation; full 3D atmospheric CFD; detailed atmospheric chemistry; full ocean circulation; deep-ocean dynamics; subsurface aquifers; or particle-level weather, erosion, sediment and fluid simulation.

Excluded processes may contribute derived parameters to a planet profile, but are not runtime simulation domains.

## 2. Two-scale model

### Global

One compact state per celestial body describes slow whole-body conditions:

- mean and representative surface temperatures;
- seasonal phase and insolation envelope;
- global atmospheric pressure/composition summary;
- global water, ice, snow and exposed-rock fractions;
- broad climate and geological activity indices;
- global reservoir totals and mass/energy budget summaries;
- deterministic event-rate parameters for regional processes.

Global fields are intentionally coarse. They are not a second high-resolution copy of the rendered surface.

### Regional

A planet is divided into stable deterministic region IDs. A region is a simulation domain, not a rendering tile.

Regional state may contain temperature and humidity summaries, precipitation and cloudiness statistics, snow/ice coverage, surface-water fraction, runoff/erosion/deposition summaries, geological activity, event history and material/biome transition summaries.

Regional fields use bounded resolution and update policies. Regions are not updated every rendered frame. A region is advanced when it becomes relevant, when a global change invalidates it, or during bounded catch-up.

Gas and ice giants have no solid terrain. Their regional domains represent visible atmospheric bands, storm belts and long-lived atmospheric features. They use the same global/regional architecture but different domain models.

### Rendering is not a simulation scale

The 20-face geodesic surface, Quadtree LOD, tile stitching, texture pages, material layers, atmosphere, clouds, lighting and post-processing remain rendering systems.

- LOD decides which geometry and texture detail to draw.
- Simulation regions decide which environmental state to calculate.
- A render tile may overlap one or more simulation regions; identities and resolutions must not be coupled.
- Increasing visual LOD must not silently increase physical simulation cost.

Large and medium landforms remain visually important. They are generated as stable procedural/geological fields, not dynamically re-simulated every frame.

## 3. Offline evolution: Background policy

Bodies outside the active gameplay context do not run continuous simulation loops. Their state is advanced lazily when needed.

Each body stores at least:

- last simulated game time;
- versioned global state;
- versioned regional checkpoints or regional summaries;
- deterministic seed and event-stream counters;
- model/configuration versions;
- integrity metadata.

When a body becomes relevant:

1. Read current game time and stored simulation time.
2. Calculate elapsed simulation time.
3. Advance global state using analytical or bounded-step models.
4. Determine which regional states need catch-up.
5. Advance those regions using deterministic, bounded work.
6. Validate mass, energy, reservoir constraints and state versions.
7. Publish the new state atomically.
8. Mark derived visual caches stale only where their input state changed.

No background worker wakes up just to tick every inactive planet.

### Predictable evolution, not arbitrary guessing

Use a combination of analytical functions for periodic or slowly varying processes; closed-form relaxation for stable trends; bounded numerical integration where analytical solutions are unsuitable; deterministic seeded event scheduling for discrete events; and statistical rates where exact timing is not important.

Mathematical expectation is useful for aggregate quantities, but must not replace discrete events when those events affect visible state. For example, expected crater count may be stored as a statistical summary, while a large impact is represented by a deterministic event generated from the body's seed and elapsed-time interval.

The same initial state, seed, model version and elapsed game time must produce the same result.

### Catch-up budgets

Offline catch-up has hard limits:

- maximum regional domains processed per activation;
- maximum numerical substeps per process;
- maximum event records materialized in one catch-up;
- maximum wall-clock budget per activation;
- deterministic fallback when a limit is reached.

For very large elapsed intervals, aggregate old low-impact events rather than replaying millions of tiny steps. Important events remain explicit; insignificant events are folded into statistical summaries.

A partially completed catch-up is resumable. The system records its cursor/checkpoint and never publishes a half-updated planet state.

### Accuracy contract

Offline evolution is an approximation with explicit model limits. It is not claimed to reproduce every unobserved physical event exactly. It must be deterministic for a given version and input, numerically stable over long intervals, bounded in CPU and memory cost, consistent with declared conservation budgets, and continuous enough to avoid arbitrary jumps when the player returns.

## 4. Data ownership and boundaries

### Static planet definition

Immutable or rarely changed inputs: body ID, family and seed; mass, mean radius, gravity and rotation; axial tilt and orbital/stellar forcing references; surface/atmosphere class; composition and material profile; initial global and regional conditions; generation and model versions.

### Dynamic simulation state

Owned by the planetary simulation core: global environmental state; regional environmental state; simulation timestamps; event summaries and deterministic event cursors; reservoir and conservation summaries; state/model versions.

### Derived presentation state

Not authoritative simulation data: generated surface texture pages; mesh and LOD caches; biome/material render masks; atmosphere/cloud render buffers; GPU resources and shader caches.

Presentation caches can be discarded and regenerated. Their loss must not erase planetary state.

### Boundary conditions

Interior and other excluded processes are represented only through compact inputs such as geothermal surface heat flux; volcanic/geological activity index; gravity and rotation; stellar irradiance and orbital season forcing; tidal heating estimate; atmospheric pressure/composition envelope; and magnetic/radiation exposure summaries where gameplay or appearance needs them.

These are parameters or slowly changing forcing functions, not hidden interior simulations.

## 5. Proposed repository layout

The existing orbital PhysicsWorld remains responsible for celestial motion and vessel dynamics. Planetary simulation is a separate domain and must not be inserted into the orbital integrator.

The following is the target module layout. Directories and implementation files are introduced incrementally as contracts are approved; this document does not claim they already exist.

### Rust numerical core

- crates/cosmo-core/src/planetary/mod.rs
- crates/cosmo-core/src/planetary/model/ — planet_definition.rs, planet_state.rs, region_id.rs, environment_profile.rs
- crates/cosmo-core/src/planetary/global/ — climate_state.rs, surface_balance.rs, seasonal_forcing.rs, global_evolution.rs
- crates/cosmo-core/src/planetary/regional/ — region_state.rs, regional_fields.rs, regional_evolution.rs, regional_events.rs
- crates/cosmo-core/src/planetary/offline/ — catch_up.rs, analytical.rs, event_scheduler.rs, catch_up_budget.rs
- crates/cosmo-core/src/planetary/validation/ — invariants.rs, conservation.rs
- crates/cosmo-core/src/planetary/persistence/ — snapshot.rs, journal.rs, migration.rs
- crates/cosmo-core/src/planetary/generation/ — initial_state.rs, profile_mapping.rs

### TypeScript orchestration

- src/planetary-simulation/contracts/ — planet-definition.ts, planetary-snapshot.ts, region-contract.ts, simulation-events.ts
- src/planetary-simulation/runtime/ — planetary-simulation-client.ts, planetary-simulation-bridge.ts, planetary-simulation-scheduler.ts, offline-catch-up-coordinator.ts
- src/planetary-simulation/cache/ — planetary-state-cache.ts, regional-state-cache.ts, derived-cache-invalidation.ts

### Worker and tests

- src/wasm/planetary/ — planetary-worker.ts, planetary-worker-protocol.ts
- tests/planetary/model/
- tests/planetary/global/
- tests/planetary/regional/
- tests/planetary/offline/
- tests/planetary/persistence/
- tests/planetary/integration/
- tests/planetary/fixtures/

### Rust responsibilities

Rust owns authoritative numerical state and deterministic evolution: global and regional state transitions; analytical and bounded numerical evolution; deterministic event scheduling; offline catch-up; conservation and invariant validation; serialization-ready snapshots.

Rust does not own DOM, UI, camera, GPU resources or render scheduling.

### TypeScript responsibilities

TypeScript coordinates the browser application: creates and owns the planetary Worker client; sends commands and receives typed snapshots; decides when a planet/region becomes relevant; applies activation and catch-up budgets; invalidates presentation caches; exposes state to game systems and UI.

TypeScript must not duplicate authoritative planetary calculations.

### Worker boundary

Planetary simulation uses a dedicated Worker, separate from the orbital PhysicsWorld Worker, the geodesic surface-generation Worker, and rendering/GPU submission.

The first implementation should use ordinary transferable messages and typed snapshots. SharedArrayBuffer and WASM threads are not architectural requirements.

## 6. Runtime lifecycle

A body has a simple lifecycle:

- Uninitialized — definition exists, initial state has not been generated.
- Ready — state is valid and current at its stored simulation time.
- Offline — not actively advanced; stored state and timestamp remain.
- CatchingUp — bounded offline update is in progress.
- Active — global state and selected relevant regions are available to gameplay/rendering.
- Degraded — optional regional data is unavailable, but a valid global fallback exists.
- Failed — state failed validation and must be recovered from a valid checkpoint.

Active does not introduce a Local scale. It only means global state and required regional domains are loaded and current enough for presentation/game systems.

## 7. Persistence and recovery

Persistence is hybrid: periodic full checkpoints; incremental state deltas; compact event journal; versioned model and schema identifiers.

Recovery uses checkpoint plus compatible journal replay. State publication is transactional: either the new state is fully validated and committed, or the previous valid state remains authoritative.

Do not persist GPU textures, mesh buffers or other regenerable presentation caches as authoritative planetary state.

## 8. Initial implementation phases

1. **Contracts and data model** — stable IDs, units, versioning, immutable definition, global state and regional state.
2. **Global model** — minimal climate/seasonal forcing and surface reservoir summaries.
3. **Regional model** — region identity, bounded fields and a small set of environmental transitions.
4. **Offline evolution** — deterministic elapsed-time catch-up, event aggregation and hard budgets.
5. **Persistence** — checkpoints, journal, atomic publication and recovery.
6. **Validation** — determinism, long-interval stability, conservation budgets, property tests and regression fixtures.
7. **Presentation integration** — expose validated snapshots to existing surface/material/atmosphere renderers without coupling render LOD to simulation resolution.

Each phase must be independently testable. No phase should require a full planetary simulation before the next one can be validated.

## 9. Non-negotiable invariants

- Exactly two simulation scales: Global and Regional.
- No Local simulation subsystem.
- Inactive planets do not run continuous update loops.
- Offline evolution is deterministic and budget-bounded.
- Rust is the single authority for numerical planetary state.
- Orbital mechanics, planetary environmental simulation and rendering remain separate domains.
- Render LOD does not control physical simulation resolution.
- Excluded interior processes are boundary parameters only.
- A failed catch-up never replaces the last valid state.
- No full 3D CFD, mantle model or particle simulation is introduced without a separately justified gameplay requirement.
