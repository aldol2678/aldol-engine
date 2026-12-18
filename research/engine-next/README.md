# ALDOL ENGINE NEXT — isolated research baseline

WORKING / NON-CANONICAL. Import from original research archives, not a product integration or release. Existing main and prior draft PRs remain untouched. All prior HOLDs, M0.2 and Gate B remain HOLD; no official adoption, deployment, or paid execution.

Tracks: renderer (M0.1D), geometry (M1.0), verification (M0.1E / M1.0A plus prior renderer independent regression). Each work branch begins at the same pinned baseline; modify only the assigned track. ARK owns independent verification, Athena implements renderer and geometry candidates. Preserve failing adversarial tests; do not edit expected results without explicit documented rationale. Keep reports, private source archives and raw logs in the existing private evidence store, not this public repo. No automatic CI changes; run locally first. No PR to main, merge or deployment under this research approval.

Commands from repo root (Node >=20; no dependency installation required):
- `cd research/engine-next/renderer && npm test`
- `cd research/engine-next/geometry && npm test`
- `node --test research/engine-next/verification/renderer/*.mjs research/engine-next/verification/geometry/new-geometry.test.mjs` (baseline expected 60/64 with E01/E02/E03/E08 failures; these are not waived)
- `node --test research/engine-next/verification/geometry/survivor.test.mjs` (baseline reference only; variant source trees are private evidence)

The original all-in-one archive runners require original archives and evidence files and are not migrated. M0.1F must fix transaction boundaries without touching independent tests; no claim of native GPU validation. Large generation is optional only after memory preflight. Never conflate CPU triangle counts with GPU throughput.
