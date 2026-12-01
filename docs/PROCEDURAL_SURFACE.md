# Procedural Surface Generation

## Scope

This document defines the procedural generation contract for solid planetary surfaces and the atmospheric appearance fields used by gas/ice giants. It also records the planned expansion of palettes, materials and terrain/biome variation for procedurally generated star systems.

The generator must create distinct worlds from deterministic seeds and body profiles. Earth is one optional outcome, not a universal template. Known Solar System bodies should be recognizable approximations, not exact 1:1 copies of real elevation maps.

## Active data path

The active geodesic tile generation path is implemented in Rust in `crates/cosmo-core/src/surface.rs` and invoked by the existing worker. The TypeScript `src/rendering/procedural-surface/surface-generator.ts` remains a reference/legacy implementation and contains profile inference, sampling helpers and cube-map utilities.

The profile contract is passed as compact JSON metadata; generated page/geometry payloads are returned as typed arrays. Keep Rust, TypeScript profile adapters, worker protocol, cache identity and tests aligned when the contract changes.

## Output channels

| Channel | CPU representation | Meaning |
|---|---|---|
| Albedo | Uint8Array / RGBA8 | Base surface colour |
| Normal | Uint8Array / RGB8 | Encoded normal derived from displaced geometry |
| Height | Float32Array | Physical height in metres |
| Roughness | Uint8Array / R8 | Surface micro-roughness |
| Material ID | Uint8Array / R8 | Stable material-family identifier |

Height is scaled by mean body radius and explicit physical bounds. Earth's asymmetric −11 km/+9 km clamp is preserved. The same seed, body profile, tile identity, resolution, gutter and algorithm version are deterministic inputs.

Gas/ice giants have atmospheric fields and zero solid terrain displacement. Their bands, storms and clouds must not be misrepresented as a solid ground height field.

## Generation invariants

- Evaluate all spatial fields in global normalized body-space direction coordinates.
- Adjacent tiles must return identical field values at the same shared direction, including gutters.
- Keep macro terrain stable across LOD; higher LOD adds finer detail rather than changing continent, basin, crater or mountain placement.
- Derive independent deterministic sub-seeds for palette, material, biome, terrain and microdetail so changing one layer does not reshuffle all others.
- Keep all height values finite and within body-specific physical bounds.
- Derive normals from the same displaced height field that is written to the Height channel.
- Keep roughness in [0, 1] and material IDs within the versioned material table.
- Use physical SI units for dimensions and heights. Crater scale must be expressed in metres or normalized body-radius units, not arbitrary texture pixels.
- Do not synchronously generate large page sets on the UI thread. Preserve worker execution, bounded queues and progressive uploads.

## 1. Palette catalogue — expansion target

A palette is a colour scheme, not a chemical material or a terrain type. Materials may select among several palettes, and one palette may be reused by multiple compatible materials.

Build a data-driven palette registry with stable IDs and named colour ramps. Each palette should provide dominant/secondary/accent/shadow/highlight colours, saturation and contrast bounds, optional temperature/composition response, and deterministic seeded variation.

Required palette families:

- **Rock/mineral:** charcoal, dark basalt, grey, warm grey, ochre, copper, rust, iron-red, pale mineral, metallic and carbon-darkened.
- **Sand/desert:** golden, yellow, cream, white, red, orange, copper, pink, purple, black basaltic, salt-bright and mixed mineral.
- **Ice/frost:** white, blue-white, cyan, turquoise, pale blue, grey, dirty/radiation-darkened, nitrogen/methane/CO2-ice-inspired.
- **Ocean/liquid:** navy, blue, cyan, turquoise, greenish, dark brine, black hydrocarbon and other environment-compatible liquid palettes.
- **Volcanic:** black crust, basalt, obsidian, red/orange/yellow molten flows, sulfur yellow/orange and cooled deposits.
- **Gas/ice giant:** cream, amber, ochre, orange, rust, rose, grey, cyan, blue, indigo and composition-dependent cloud/haze palettes.
- **Stellar:** blue-white, white, yellow-white, yellow, orange and red, mapped to stellar effective temperature/spectral class.

The current visual issue to avoid is a dull, low-contrast, muddy planet that reads as a flat patch of texture. Increase colour richness and regional contrast through palette design and material separation, not by applying an uncontrolled global saturation multiplier. Preserve plausible dark regions, frost, shadows and subtle materials; avoid channel clipping and neon-like uniform colour.

## 2. Material catalogue — expansion target

Material identity is separate from palette selection and terrain shape.

### Solid minerals and rocks
- silicate rock, granite-like rock, feldspar-rich rock;
- basalt, anorthosite, olivine/pyroxene-rich rock;
- iron oxides, metal-rich deposits, carbon/graphite;
- carbonates, sulfates, chlorides, salts and sulfides.

### Volcanic/magmatic
- exposed molten lava, lava lakes and flows;
- cooled basaltic lava, obsidian/glassy crust;
- magma-exposing fissures/reservoirs as a special visual case;
- glowing lava/magma cracks, vents, calderas and volcanic deposits;
- sulfur and sulfur-dioxide frost;
- cryovolcanic extrusions and deposits.

Magma is molten rock below the surface; lava is molten material at the surface. Keep the distinction in IDs and metadata. Emission/glow is renderer-side radiance, not simply a bright albedo colour.

### Sand, dust and regolith
- golden/yellow, cream, white, red, orange, copper, pink, purple, black and dark mineral sands;
- basaltic regolith, iron-rich dust, salt flats and mixed sediment.

### Ice and frozen volatiles
- water ice, dry ice (solid CO2), nitrogen ice, methane ice and ethane ice;
- ammonia ice/hydrates, carbon-monoxide ice and mixed volatile frost where conditions permit;
- dirty, fractured, layered, darkened and high-albedo ice.

### Liquids
- water and brines;
- methane and ethane;
- ammonia-water mixtures and other plausible cryogenic liquids;
- hydrocarbon lakes/seas;
- molten silicate and sulfur-rich liquids.

A liquid material is eligible only when the profile's temperature and pressure support its phase, or when an explicitly marked theoretical/fantasy preset is used. Liquid hydrogen and helium require extreme conditions and must not appear as ordinary stable surface oceans by default.

### Atmospheric gases and condensates
The atmospheric composition catalogue may include H2, He, N2, O2, CO2, CO, CH4, C2H6, NH3, H2O vapour, H2S, SO2, PH3 and trace hydrocarbons/photochemical haze constituents.

Gases are atmospheric composition inputs, not automatically solid surface materials. Their rendered colour depends on phase, pressure, temperature, aerosols, cloud condensates, optical depth, illumination and wavelength-dependent absorption/scattering. CO2 is not inherently a grey solid surface; hydrogen gas is not inherently blue. Methane absorption and atmospheric scattering can contribute to blue/cyan ice-giant appearance.

Cloud condensates may include water, ammonia, ammonium hydrosulfide, methane and other phase-compatible particles. Bands, jets, vortices and storms are atmospheric structures.

### Organic and exotic
- vegetation, forests, microbial mats and biological coatings only when explicitly enabled by the body profile;
- tholin-like organics, hydrocarbon deposits and dark organic material;
- sulfur compounds, crystals, metallic crusts and mixed exotic mineral deposits;
- fictional materials only in explicitly identified artistic presets.

## 3. Biomes and terrain variation — expansion target

Biomes and terrain must be composable layers, not one exclusive planet type.

### Biomes and regional coverage
- oceans, seas, lakes and coast transitions;
- forests, woodland, forest-steppe, grasslands and plains;
- deserts, semi-arid regions and salt flats;
- polar frost, glaciers and ice sheets;
- volcanic provinces, lava plains and sulfur regions;
- rocky highlands, mineral plains and regolith;
- mixed biomes and gradual transitional belts.

Vegetation must not be inferred from water alone. It requires an explicit life/biome flag or an artistic preset.

### Terrain shapes
- plains, basins, lowlands, plateaus and highlands;
- rolling hills, ridges, mountains, peaks, summits and valleys;
- rocky hills, escarpments, cliffs, mesas and high mountain regions;
- dunes, sand seas, wind-carved ridges and desert plains;
- ice plains, ridges, fractured ice, ice mountains and crevasses;
- volcanic cones, shield volcanoes, calderas, fissures, lava channels and lava plains;
- tectonic rifts, trenches, faults and uplifted plateaus.

### Impact craters
Support small simple craters, medium complex craters with central peaks, large multi-ring basins, overlapping/degraded fields and giant impact basins.

Crater diameter is a physical or body-relative parameter. Giant basins may occupy a substantial fraction of a planet's visible surface and must use a basin-scale deformation model rather than merely enlarging a small crater mask. Include rim uplift, bowl depth, central peak/rings, ejecta, age and erosion/degradation.

### Height and geological processes
Compose broad elevation, regional relief, local detail, tectonic uplift/rifting/trenches, volcanic construction/resurfacing, impact excavation/ejecta, erosion/sediment transport, dunes, ice flow/fracture/ridges, cryovolcanism and layered deposits.

Use coherent spatial masks and process weights. Avoid independent random noise overlays that create static-like texture. Large-scale geological layout must remain stable at every LOD.

## 4. Planet-family generation

### Rocky and terrestrial bodies
Combine mineral composition, tectonic activity, impact history, erosion, atmosphere, liquid stability and optional biomes. Possible outcomes include dry rocky worlds, iron-rich worlds, ocean worlds, desert worlds, volcanic worlds, fractured crusts, salt worlds and biologically active worlds.

### Ice worlds and icy moons
Support water/volatile ice, darkened ice, fractures, ridges, impact craters, subsurface ocean indicators as optional surface cues, cryovolcanic deposits and mixed rock/ice terrain.

### Gas giants and ice giants
Generate atmospheric bands, jets, vortices, storms, cloud decks, haze and composition-dependent palettes. Do not generate solid terrain heights. Atmosphere and cloud rendering remain separate systems; this document describes the surface/atmospheric field inputs.

### Stars
Stars require a dedicated stellar surface generator, not the rocky-planet material/terrain catalogue. Inputs should include effective temperature and spectral class. Planned features include photosphere granulation, convection cells, starspots, faculae, limb darkening and optional flares/prominences. Keep emitted radiance separate from albedo. Compact objects and stellar remnants need dedicated visual classes.

## 5. Earth and known bodies

Earth should be approximately recognizable through broad oceans, continents, polar ice and varied terrain, but it must not reproduce real topography pixel-for-pixel. The same rule applies to other known planets: preserve recognizable broad geological character while allowing deterministic procedural differences.

## 6. Profile, versioning and validation

The current profile includes body identity/seed, mass, radius, gravity, temperature, pressure, water/ice/iron/silicate/metal/volatile/hydrocarbon/sulfur fractions, tectonic/volcanic activity, impact history, erosion, rotation and mineral composition flags. Known Solar System presets and heuristic classification exist; these heuristics are visual approximations, not complete physical simulations.

When expanding the profile or generator:

1. Update the Rust and TypeScript data contracts together.
2. Give new palette/material/biome fields stable IDs and explicit defaults.
3. Add named deterministic sub-seeds for independent layers.
4. Increment the generation algorithm/cache version whenever generated output semantics change.
5. Preserve material ID meanings or version the material lookup table.
6. Add tests for determinism, channel sizes, finite physical heights, normal validity, roughness bounds, valid material IDs and shared-edge continuity.
7. Test representative rocky, oceanic, desert, icy, volcanic, dense-atmosphere, gas-giant and ice-giant profiles, including extreme temperatures and pressures.
8. Verify that increasing LOD adds detail without moving macro features or creating tile seams.

## Implementation status

Already present in the current implementation: deterministic profile generation, several broad body classes, a limited material set, seeded noise, tectonic/volcanic/impact fields, gas/ice-giant atmospheric bands, five typed-array channels, physical height scaling and worker-based generation.

Planned rather than completed: expanded data-driven palette registry, full material catalogue, phase-aware liquid selection, composable biome masks, vegetation/life presets, large multi-ring/giant impact structures, richer terrain families and dedicated stellar photosphere generation.

Documentation changes do not change the generator, invalidate caches or claim these planned features are already implemented.

## Protected systems

Preserve the currently working geodesic coverage, twenty-face root topology, tile gutters, LOD/stitching/morph/crossfade, worker queue, progressive uploads, loading progress, cache residency and memory budgets. The active renderer remains WebGPU. Do not replace the geodesic page path with UV/cube-map mapping or reintroduce WebGL2 as the final renderer.


## Implementation update — first graphics stage

The first code pass adds a reusable 20-palette registry and an expanded material catalogue (mineral, volcanic, sand, ice, liquid, atmospheric, organic and exotic families). The active Rust/WASM tile generator adds richer deterministic colour separation and multi-scale geological variation. The WebGPU sphere shader adds photosphere granulation, spots, faculae and limb darkening for stars, plus richer seeded gas-giant band colours.

The active geodesic material IDs 11–19 are documented in `GEODESIC_SURFACE_GENERATOR.md`. Vegetation requires the explicit `lifeEnabled` profile flag and suitable environmental bounds. The geodesic profile algorithm version is 14.

These are visual heuristics rather than a full climate/geochemistry simulator. In particular, atmospheric gas names do not map directly to pigment colours, and cryogenic liquids are only selected by bounded temperature/pressure heuristics or explicit future profiles.


## Implementation update — named Solar-System geology signatures

The active Rust/WASM geodesic sampler now applies deterministic body-space geology signatures after the shared family-level generator. The first named set covers Mercury (impact ejecta and hollows), Venus (tesserae/coronae and basaltic flow provinces), Earth (ocean/land/vegetation/arid regional separation), Mars (iron-oxide desert, basalt and polar frost), Io (sulfur provinces and hot volcanic regions), Europa (lineae, chaos terrain and hydrated-salt accents), Ganymede (grooved and ancient dark terrain), Callisto (old cratered ice and basin-scale variation), Titan (tholin-rich terrain, dunes and hydrocarbon lake masks), Enceladus (bright ice and tiger-stripe fractures), Iapetus (two-tone leading hemisphere and equatorial ridge), Miranda (corona-like terrain), and Triton (nitrogen-frost regions and cantaloupe-like terrain).

Earth's known-body profile now enables the explicit life/vegetation layer by default, while the generator still checks environmental bounds before assigning vegetation material. This avoids treating every wet world as biologically active.

These are deterministic visual signatures, not literal geological maps or claims of confirmed local composition. Their spatial fields are sampled in normalized body-space directions and therefore remain consistent across geodesic faces and LOD. The existing five output channels and worker/cache pipeline are unchanged. The profile/cache algorithm version was incremented to 14 so previously generated pages are not reused under the new appearance rules.

**Still separate work:** the four giant planets continue to use the atmospheric sphere renderer rather than the solid geodesic geology path. Their cloud decks, storms, jet streams, haze and gas-condensate layering need their own body-specific atmospheric pass. Smaller irregular moons not listed above still rely mainly on their existing per-body physical profiles plus the shared family generator; they are not yet all individually sculpted. No claim of final all-body visual parity is made until the remaining moon signatures and the gas/ice-giant atmospheric path are completed and checked in a real WebGPU browser.
