# Geodesic Planet, Gas-Giant and Star Surface Generator

## Purpose and design rules

The generator must create visually distinct celestial bodies across different star systems. Earth is one possible procedural outcome, not the template for every terrestrial planet. A new body is generated from a deterministic seed and a physical/environmental profile; it must not be a recolored copy of Earth.

The generator is responsible for surface appearance and geological fields. Atmospheric rendering, volumetric clouds, star lighting and post-processing remain renderer systems and must not be confused with solid surface materials.

Core rules:

- Keep the geodesic icosphere topology, twenty root faces, tile gutters, deterministic direction-space sampling, worker generation and five-channel page contract intact.
- Do not regress the currently working surface coverage, seam behavior, LOD transitions, cache/residency or loading behavior.
- Every new procedural field must be evaluated in global normalized body-space directions, not tile-local UV space. Neighboring tiles must produce identical values at shared directions.
- Generation must be deterministic for the same body seed, physical profile, algorithm version and tile coordinates.
- Physical parameters influence the result, but artistic variation is allowed within explicitly defined plausible or fictional profile ranges.
- Earth-like oceans, continents and vegetation are optional combinations, never universal defaults.
- Do not claim scientific simulation where the system only uses visual heuristics.

## Current architecture

Planet surface hierarchy:

Planet → 20 icosahedron root faces → four children per face → recursive triangular patches.

The geodesic topology uses twelve normalized icosahedron vertices and twenty triangular faces. A tile is identified by its root face and child path. Spherical directions are derived from barycentric coordinates over the root triangle. There is no global equirectangular UV projection or cube-face projection in the geodesic page path.

The active surface pipeline is:

1. Celestial body data and optional explicit surface metadata.
2. Deterministic surface profile construction.
3. Worker request with body/profile/tile identity.
4. Rust/WASM surface tile generation in the worker.
5. Typed-array payload returned to the TypeScript worker client.
6. CPU cache and bounded GPU page residency.
7. WebGPU geodesic surface renderer samples the five page channels.

The TypeScript `surface-generator.ts` remains a reference/legacy generator and provides profile/sample helpers and cube-map utilities. The Rust core `crates/cosmo-core/src/surface.rs` is the active geodesic tile generator called by the worker. Changes to the generation contract must be kept consistent across the profile adapter, Rust generator, TypeScript reference where applicable, worker protocol, cache versioning and tests.

## Five-channel page contract

| Channel | Representation | Meaning |
|---|---|---|
| Albedo | RGBA8 | Base surface colour/material appearance |
| Normal | RGB8 | Encoded normal derived from displaced geometry |
| Height | Float32 | Physical elevation in metres |
| Roughness | R8 | Micro-surface roughness |
| Material ID | R8 | Stable material-family lookup identifier |

Height is converted from dimensionless procedural relief to metres using body radius and body-specific physical limits. Earth's existing asymmetric elevation range (−11 km to +9 km) must remain preserved. Other known bodies may have explicit bounds; unknown bodies use conservative radius-relative limits.

Gas and ice giants are not solid terrain. Their generated pages represent atmospheric/cloud appearance, have no solid terrain displacement, and use the cloud/atmosphere material path.

## Generation profile

The profile should describe physical inputs and procedural controls, not hard-code a finished image. Existing inputs include:

- body identity and deterministic surface seed;
- mass, mean radius and surface gravity;
- temperature and pressure;
- water, ice, iron, silicate, metal and volatile fractions;
- hydrocarbon and sulfur fractions where available;
- tectonic activity, volcanic activity, impact history/age, erosion and rotation;
- mineral/volatile composition metadata.

The current profile system has explicit Solar System presets and coarse heuristics for unknown bodies. These are visual classification heuristics, not a complete thermodynamic, atmospheric, geochemical or climate model. Explicit body metadata takes precedence over inferred values.

Future profile expansion should add normalized composition fractions, state/phase information and process parameters only when their meaning is clear. Do not infer that a gas is a solid surface material solely from its chemical name.

## Active derived geology controls — algorithm version 12

The active geodesic generator now derives additional deterministic controls from the existing physical profile. They reuse existing profile fields and noise samples; they do not add new FBM evaluations per texel:

- **Impact retention** — body age reduced by erosion and atmospheric weathering.
- **Crustal complexity** — tectonic activity weighted by silicate and iron composition.
- **Mineral diversity** — iron, sulfur, volatile and silicate fractions drive regional colour variation.
- **Wind activity** — erosion weighted by atmospheric weathering and reduced by ice coverage; it controls dune relief and roughness.
- **Cryovolcanic activity** — volcanic and tectonic activity weighted by ice and volatile content.
- **Shared material detail** — every non-Moon solid body receives stronger regional, mineral and grain-scale albedo/roughness variation from noise fields already sampled by the generator. It adds no FBM evaluations and does not add geometric spikes; the Moon's dedicated visual path remains unchanged.

The declared surface kind is authoritative for phase selection. A high bulk water fraction on an icy body must not route it into the liquid-ocean/continental biome: water ice belongs to the icy material family. Only profiles classified as `oceanic` use the liquid-ocean terrain branch.

Pan has no modeled liquid surface ocean. Its profile is ice-dominated, and a dedicated global-direction equatorial ridge represents ring material accreted around its equator. The Moon's dedicated impact-weathering and detail path is intentionally kept unchanged by these additional controls.

## 1. Palette system — planned expansion

Palettes are reusable colour families, independent from the physical material identity and independent from terrain shape. Add a data-driven palette catalogue rather than scattering RGB constants throughout sampling functions.

Each palette definition should support:

- stable palette ID and human-readable name;
- target body families (rocky, desert, icy, volcanic, oceanic, gas/ice giant, stellar);
- multiple colour ramps or stops, not just one base RGB value;
- dominant, secondary, accent, shadow and highlight colours;
- allowed saturation/value ranges and controlled contrast;
- optional temperature, pressure, composition and illumination response;
- deterministic per-body variation derived from the body seed;
- blending rules and masks for transitions between materials.

Palette families to support include, at minimum:

- silicate/rock: charcoal, basalt grey, warm grey, ochre, copper, rust, red oxide, pale mineral, dark volcanic rock;
- sand/desert: golden, cream, white, red, orange, copper, pink, purple, black/basaltic, salt-bright and mixed mineral sands;
- ice/frost: clean blue-white, cyan, turquoise, pale blue, grey ice, dirty ice, ammonia/volatile ice and dark fractured ice;
- ocean/liquid: deep navy, blue, cyan, turquoise, greenish, black hydrocarbon and other phase-appropriate liquid colours;
- volcanic: dark crust, glowing orange/yellow/red lava, sulfur yellow, sulfur-orange, cooled basalt and glassy obsidian;
- gas/ice giants: warm cream, ochre, amber, rust, rose, grey, cyan, blue, deep indigo and unusual but controlled atmospheric palettes;
- stars: temperature/spectral-class colour response from blue-white through white/yellow to orange/red, with emission kept separate from surface albedo.

Saturation and contrast must be increased enough that planets do not look like flat, muddy or uniformly desaturated texture patches. This is not a global saturation multiplier applied blindly to every pixel: retain physically plausible dark regions, polar frost, shadows and subtle materials while making the palette itself richer and giving regions enough chromatic separation. Avoid clipping channels to pure white or pure primary colours.

Palette variation must be deterministic and bounded. Two bodies with similar physical profiles may still receive different palettes through seed-driven palette selection and controlled parameter variation. The seed must not override explicit user/body palette metadata.

## 2. Material catalogue — planned expansion

Materials describe what a region is made of or what phase it is in. They must remain separate from palettes: one material can have many palettes, and one palette can be used by multiple materials.

### Mineral and rocky materials

- silicate rock, granite-like and feldspar-rich rock;
- basalt, volcanic basalt, anorthosite, olivine/pyroxene-rich rock;
- iron oxides (hematite/magnetite-like), metal-rich deposits;
- carbon/graphite-rich deposits;
- carbonate, sulfate, chloride and other salt deposits;
- metallic and sulfide-rich regions.

### Volcanic and magmatic materials

- molten lava flows and lava lakes;
- cooled lava, basaltic crust and obsidian/glassy crust;
- exposed magma only where the visual model intentionally represents an exposed molten reservoir or fissure;
- magma/lava fissures, vents, calderas and glowing fracture networks;
- sulfur and sulfur-dioxide frost/deposits;
- cryovolcanic deposits and icy volcanic extrusions.

Magma is subsurface molten rock; lava is molten material exposed at the surface. They must not be treated as interchangeable material labels. Emissive glow belongs to a renderer/material effect and must not be baked into albedo as the only source of light.

### Sand, dust and regolith

- yellow/golden, cream, white, red, orange, copper, pink, purple, black and dark mineral sand;
- basaltic/regolith dust, iron-rich dust, salt flats and mixed mineral sediment;
- dunes, ripples, wind streaks and yardang-like erosion forms as terrain/structure generators, not separate chemical materials.

### Ice and frozen volatiles

- water ice, dry ice (solid CO2), nitrogen ice, methane ice, ethane ice;
- ammonia ice/hydrates, carbon-monoxide ice and mixed volatile frost where environmental conditions permit;
- dirty/radiation-darkened ice, fractured ice, layered ice and high-albedo frost.

### Liquids and surface reservoirs

- liquid water and brines;
- liquid methane and ethane;
- ammonia-water mixtures and other plausible cryogenic liquids;
- hydrocarbon lakes and seas;
- molten silicate lava and sulfur-rich melts.

Liquid stability must be checked against the body's surface temperature and pressure range. Do not display liquid hydrogen, helium or another cryogen as a stable open surface ocean without a profile that supports the required extreme conditions. Such materials may be represented for theoretical/exotic bodies only with explicit conditions and clear fictional/scientific classification.

### Atmospheric gases and cloud condensates

Potential atmospheric constituents include molecular hydrogen (H2), helium (He), nitrogen (N2), oxygen (O2), carbon dioxide (CO2), carbon monoxide (CO), methane (CH4), ethane (C2H6), ammonia (NH3), water vapour (H2O), hydrogen sulfide (H2S), sulfur dioxide (SO2), phosphine (PH3), and trace hydrocarbons or photochemical haze compounds.

These are atmospheric composition inputs, not automatically solid surface materials. They influence cloud/haze colour, absorption, scattering, banding and condensate formation. Their visible colour is not determined by the pure gas name: it depends on pressure, temperature, phase, cloud particles, aerosols, optical depth, illumination and spectral response. For example, CO2 gas is not inherently a grey surface and molecular hydrogen is not inherently blue. Blue/cyan giant-planet appearance can arise from atmospheric absorption and scattering (including methane absorption), not from a simple blue hydrogen pigment.

Cloud condensates may include water, ammonia, ammonium hydrosulfide, methane and other phase-appropriate particles. Gas-giant bands, jets, vortices and storms are atmospheric field structures, not terrain height maps.

### Organic and exotic materials

- vegetation/biological cover where a body profile explicitly supports it;
- microbial mats, dark organic deposits and tholin-like photochemical organics;
- sulfur compounds, crystalline deposits, metallic crusts and unusual mineral mixtures;
- fictional/exotic materials only through explicitly marked procedural presets, without presenting them as confirmed real-world surface substances.

## 3. Terrain, biome and procedural variation catalogue — planned expansion

Terrain generators define shape and spatial arrangement. Biome generators define regional combinations of materials, palette, moisture/volatile state and terrain. They must be composable rather than a single mutually exclusive planet class.

### Biomes and broad regions

- oceans, seas, lakes and coast/shore transitions;
- forests, woodland, forest-steppe, grassland, plains and sparse vegetation;
- deserts and semi-arid regions;
- polar frost, glaciers and ice sheets;
- volcanic provinces, lava plains and sulfurous regions;
- rocky highlands, mineral plains and regolith-covered terrain;
- mixed and transitional biomes with gradual boundaries.

Vegetation must be optional and should not appear merely because a planet has liquid water. It requires an explicit life/biome profile or an artistic preset.

### Terrain families

- plains, basins, lowlands, plateaus and highlands;
- rolling hills, ridges, mountain ranges, peaks, summits and deep valleys;
- rocky hills, escarpments, cliffs, mesas and high mountain regions;
- dunes, sand seas, wind-carved ridges and desert plains;
- ice plains, ice ridges, fractured ice, ice mountains, crevasse fields and cryovolcanic domes;
- volcanic cones, shield volcanoes, calderas, fissures, lava channels and lava plains;
- tectonic rifts, trenches, folded terrain and uplifted plateaus.

### Impact craters and giant impact structures

Support a broad scale distribution:

- small simple craters;
- medium complex craters with rims, central peaks and ejecta;
- large multi-ring basins;
- overlapping and degraded crater fields;
- very large impact basins whose diameter is defined as a fraction of the body's radius/circumference and can occupy a substantial visible portion of a planet.

Crater dimensions must be specified in physical metres or normalized fractions of body radius, never arbitrary texture pixel sizes. Include rim uplift, bowl depth, central peak/ring structure, ejecta blanket, degradation/erosion and age-dependent visibility. Giant impacts may create basin-scale deformation and global/regional resurfacing, but should not be generated as an ordinary small crater scaled up without changing the structural model.

### Height and geological process variation

- broad low-frequency elevation fields;
- regional relief and mountain belts;
- local hills, ridges, valleys and fine detail;
- tectonic uplift, rifting, trenches and fault-like fracture networks;
- volcanic construction and resurfacing;
- impact excavation, ejecta and basin deformation;
- erosion, sediment transport, dune formation and weathering;
- ice loading, flow, fracture, ridges and cryovolcanism;
- layered deposits and material transitions.

Mixing must happen through spatial masks and physically/artistically meaningful process weights. Avoid random independent noise layers that look like television static or produce incoherent terrain. Large-scale structure should remain recognizable as LOD increases; higher LOD adds detail without changing the macro layout.

## Procedural composition model

The target model is a composition of independent, deterministic layers:

1. Body profile and environment constraints.
2. Palette selection and bounded colour variation.
3. Material composition and phase eligibility.
4. Macro geological provinces and biome masks.
5. Tectonic/volcanic/impact/erosion process fields.
6. Terrain shape and physical height.
7. Regional material transitions and deposits.
8. Microdetail for albedo, roughness and normal.
9. Optional emissive/material response metadata for renderer-side effects.

Each layer has a stable seed offset or named sub-seed. A change to one family should not reshuffle unrelated fields. Every layer must be evaluated in global normalized direction space to preserve cross-tile continuity.

## Gas giants and ice giants

Gas giants and ice giants use atmospheric surface fields rather than solid terrain:

- zonal bands and jet streams;
- latitude-dependent cloud decks;
- storms, vortices and turbulence;
- cloud/haze colour influenced by atmospheric composition and temperature/pressure profile;
- multiple cloud condensate layers where supported by the atmospheric renderer;
- controlled palette variation between bodies, not only fixed Jupiter/Saturn/Uranus/Neptune colours.

Their height channel remains zero for solid displacement. Atmospheric depth, cloud altitude, scattering and emissive/thermal effects belong to atmospheric/rendering systems.

## Stars

Stars are not rocky planets and must not use the terrestrial terrain generator. Their visual system should be a dedicated stellar surface/atmosphere model with:

- spectral class and effective temperature;
- temperature-driven photosphere palette;
- granulation/convection patterns;
- starspots and magnetic active regions;
- faculae and limb darkening;
- flares/prominence-like events as optional animated effects;
- physically separated emitted radiance from albedo/material colour.

The palette should cover blue/blue-white, white, yellow-white, yellow, orange and red stellar appearances, with appropriate spectral/temperature mapping. Compact objects and exotic stellar remnants require their own visual classes rather than being treated as ordinary photospheres.

## Earth and known Solar System bodies

Known bodies may use recognizable but not pixel-perfect procedural approximations. Earth should retain broad familiar structure (oceans, continents, polar ice and varied terrain) without reproducing the real-world elevation map 1:1. Other known bodies may use characteristic geological cues, but their deterministic seed and profile should still allow controlled variation.

The goal is plausible resemblance and recognizable planetary character, not exact cartographic duplication.

## Compatibility, determinism and cache versioning

Any change to profile fields, palette selection, material IDs, sampling algorithms, height scaling or channel interpretation must:

- update the generation/profile algorithm version;
- update cache keys so stale pages cannot be reused;
- keep TypeScript and Rust profile contracts aligned;
- preserve stable material ID meanings or version the material lookup table;
- add deterministic repeatability and channel-range tests;
- add cross-tile shared-direction continuity tests;
- validate finite heights, valid normals, roughness bounds and valid material IDs;
- test all supported body classes and representative physical extremes.

Do not invalidate caches for documentation-only changes.

## Current implementation versus planned work

The current implementation already has deterministic seeded profiles, broad body classes, a limited set of surface materials, procedural noise/tectonic/volcanic/impact fields, gas/ice-giant atmospheric banding, five output channels and physical height scaling.

The expanded palette catalogue, full material catalogue, composable biome system, physically constrained liquid/phase selection, multi-scale giant impact structures and dedicated stellar surface generator are design targets documented here. They must not be described as implemented until code, tests and renderer integration exist.

## Protected systems and non-goals

This work must not silently replace or destabilize:

- the twenty-face geodesic topology and its edge/gutter parameterization;
- the current working surface coverage guard;
- quadtree/LOD, stitching, morphing and crossfade behavior;
- worker scheduling, progressive page uploads and loading progress;
- CPU/GPU/IndexedDB cache residency and memory budgets;
- WebGPU-only active renderer integration.

No switch back to WebGL2 or UV/cube-map surface path as the final solution. Existing fallback/reference code may remain only where it is already required and documented.


## Implementation update — first graphics stage

Implemented in the active generator/renderer:

- A data-driven TypeScript catalogue now contains 20 named palette definitions covering rocky, desert, mineral, ice, ocean, volcanic, gas/ice-giant and stellar colour families.
- The reference procedural sampler applies deterministic, bounded palette saturation/contrast and seeded material accents.
- The active Rust/WASM geodesic tile generator now applies deterministic chromatic variation, coherent multi-scale terrain fields, crater/rim structures, rare seed-gated giant impact basins, dunes, fractures, volcanic deposits and phase-aware material variants.
- Stable appended geodesic material IDs are: 11 sulfur deposit, 12 hydrocarbon liquid, 13 volatile ice, 14 iron-rich deposit, 15 cryogenic frost, 16 fractured/impact terrain, 17 vegetation, 18 exposed magma and 19 cooled obsidian. Existing IDs 1–10 retain their previous meanings.
- Vegetation is explicitly opt-in through `lifeEnabled`; water or an Earth-like temperature alone never creates forests. The Rust field defaults to false for older serialized profiles.
- The WebGPU sphere shader now renders seeded stellar photosphere granulation, convective variation, starspots, faculae and limb darkening. The gas-giant shader palette has bounded saturation and seed-driven colour variation.
- The geodesic profile algorithm version is now 5 so prior generated page data is not treated as output from the updated generator.

Still intentionally not claimed as implemented: physically simulated atmospheric chemistry, real thermodynamic phase equilibria, volumetric magma reservoirs, full vegetation ecology, and photometrically calibrated stellar spectra. These remain visual/procedural approximations. The WebGPU renderer still requires runtime visual inspection on representative bodies.
