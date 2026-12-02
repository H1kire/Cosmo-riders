# Planetary Thermal Recovery Failure Policy

## Purpose

The recovery policy is a pure decision layer between read-only checkpoint/journal/Head diagnostics and lifecycle side effects. It does not read or mutate IndexedDB, create evidence bundles, write quarantine records, or repair authoritative state.

## Decisions

| Diagnostic condition | Global | Regional |
| --- | --- | --- |
| Healthy chain and no existing quarantine | Allow activation | Allow activation |
| Deterministic checkpoint/journal/Head corruption | Block activation | Quarantine scope |
| Storage or inspection failure | Block activation | Block activation |
| Existing quarantine | Not applicable to the Regional registry | Remain quarantined |

## Safety rules

- The simulation has exactly two scopes: Global and Regional. No Local scope is introduced.
- The quarantine registry is Regional-only. A Global failure must never be converted into a fabricated Regional quarantine record.
- Storage/inspection failures do not prove that the persisted records are corrupt; they block activation and require evidence rather than triggering quarantine.
- Existing quarantine state takes precedence over a later healthy diagnostic. Only the separate controlled repair/verification workflow may clear it.
- Every non-healthy decision requires diagnostic evidence.
- The policy is intentionally side-effect free. Lifecycle integration is a separate step so the decision matrix can be exhaustively tested before writes are connected.

## API

The decideThermalRecoveryPolicy function returns an action, a stable reason code, the inspected scope, and whether evidence is required.
