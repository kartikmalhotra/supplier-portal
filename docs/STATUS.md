# Status

A working note for picking the build back up. It is not part of the submission: delete it, or
move what still matters into the README, before the repository is shared with the reviewers.

Last updated: 20 December 2026.

## Where things stand

**The build is paused.** The implementation plan (Part A) was emailed to Cloudworx on
20 December 2026. Nothing more gets built until they reply. The brief says they reply to the plan
with comments within one working day. The design document and the repository link are due within
7 days of receiving the assessment, so check that date in the original email.

Reviewer comments on the plan: none received yet.

| Piece | State |
| --- | --- |
| Part A, implementation plan | Sent. Copy in `docs/plan/`. |
| C1, API (`api/`) | Built. 164 tests pass. |
| C2, document service (`docsvc/`, `samples/`, `contracts/`) | Built. 137 tests pass. |
| 3D model pipeline (`model-pipeline/`, `api/assets/models/`) | Built and run. Load time and frame rate not measured. |
| Docker (`docker-compose.yml`, two Dockerfiles) | Backend half works. There is no `web/Dockerfile`, so a plain `docker compose up` fails. |
| C3, front end and 3D viewer (`web/`) | Not started. |
| README | Not started. |
| Part B, design document | Not started. |
| Part D, design review | Live session, after submission. |

The assessment brief is confidential and is deliberately not in this repository.

## What was checked, and what was not

Checked on 20 December 2026:

- `npm run typecheck` in `api/`: clean.
- `npm test` in `api/`, against MongoDB 7.0 as a single-node replica set: 164 tests in 11 files
  pass (4 unit files, 7 integration files).
- `pytest` in `docsvc/`: 137 tests pass.
- `docker compose build docsvc api`: both images build.
- `docker compose up -d mongo docsvc api`: all three containers reported healthy. The API seeds
  the demo data before it starts listening.

Not checked yet:

- The seeded data itself, and whether the two seeded quotes were extracted by the real document
  service. The API has only ever called the document service through a stub in its tests, plus
  the shared files in `contracts/` that both test suites read.
- The `api-test` and `docsvc-test` compose profiles.
- WebSocket events from a real client.
- Anything in a browser.

## Run what exists

Backend in Docker:

```sh
docker compose up --build mongo docsvc api
curl localhost:4000/api/health
```

API tests on the host (they need a MongoDB replica set on `localhost:27017`, or set `MONGO_URL`):

```sh
docker run -d --name portal-test-mongo -p 27017:27017 mongo:7.0 --replSet rs0 --bind_ip_all
docker exec portal-test-mongo mongosh --quiet --eval \
  "rs.initiate({_id:'rs0',members:[{_id:0,host:'localhost:27017'}]})"
cd api && npm ci && npm run typecheck && npm test
```

Document service tests on the host:

```sh
cd docsvc && python -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m pytest
```

Regenerate the sample workbooks (LibreOffice recalculates the formula in sample 1 if installed):
`python samples/make_samples.py`. Regenerate the contract files after a change to the extraction
output: `UPDATE_CONTRACTS=1 pytest` in `docsvc/`, then run the API unit tests.

Rebuild the 3D model (the 11.78 MB source file is not committed):

```sh
cd model-pipeline && npm ci && npm run fetch && npm run optimize
```

Seeded sign-ins, all with the password `demo-portal`:

- `buyer@oem.example`, `manager@oem.example`
- `sales@kestrel-castings.example` (Active), `quotes@nagara-precision.example` (Approved),
  `info@solvik-gears.example` (Candidate), `office@harrow-forge.example` (Blocked)

## Next steps, in order

1. `web/`: Vite, React and TypeScript skeleton, with an nginx image on port 8080 that serves the
   build and proxies `/api` and `/ws` to the API. After this, `docker compose up` starts everything.
2. `scripts/smoke.mjs`: sign in as each seeded user, upload a sample as a supplier, wait for the
   real document service to extract it, correct a flagged field as the buyer and confirm. Run it
   against the compose stack. This closes the "not checked yet" list above.
3. Buyer workspace: RFQ list, new RFQ dialog, RFQ page with bid list and approval status,
   comparison grid with flagged cells editable in place, confirm, award split.
4. Manager: approvals inbox, suppliers page with state changes, audit page with chain verification.
5. Supplier workspace: invitations, upload with live status, quote versions.
6. 3D viewer and pinned comments (rules below).
7. Measure the model in the viewer: load time, triangles, frame rate, before and after
   optimisation, on named hardware.
8. README.
9. Part B design document and architecture diagram.
10. Run from a clean clone, then remove this file and the other working files listed at the end.

## Decisions already made for the remaining pieces

Front end:

- Versions checked on 20 December 2026: React 19.2.7, react-router 8.3.0,
  @tanstack/react-query 5.100.5, zustand 5.0.14, three 0.186.0, @react-three/fiber 9.6.3,
  @react-three/drei 10.7.11, Vite 8.1.3, @vitejs/plugin-react 6.0.4, nginx 1.28.
- Server state lives in TanStack Query. The WebSocket only invalidates queries: its events carry
  ids, never data.
- The sign-in page lists the seeded accounts from `GET /api/auth/demo-accounts`, which exists only
  in demo mode.
- Sending an RFQ in six clicks or fewer, from the RFQ list: New RFQ (1), Create and request
  approval (2), manager clicks Approve in the approvals inbox (3), buyer clicks Send RFQ (4),
  Confirm (5). The dialog preselects the seeded part and every eligible supplier. The count does
  not include switching between the buyer and manager accounts; the README has to say so.
- Comparison grid: one column per supplier, one row per cost field. A flagged cell shows its
  reason and is edited in place (`PATCH /api/quote-versions/:id/review`). The extracted value is
  never overwritten. The total check is recomputed on the corrected values.
- English and Japanese from one build, with locale number and date formats.
- Demo tools in the UI: move the simulated clock, reset the demo data.

3D viewer:

- The model is fetched with the Authorization header from
  `/api/parts/:id/model?lod=preview|full`: the 0.42 MB preview first, then the 2.38 MB full model
  swapped in.
- No fetches from a CDN. The Meshopt decoder is bundled, and no drei environment presets are used.
- `frameloop="demand"`. Comment and live-status updates must not re-render the scene, so viewer
  state lives in its own store.
- Every part in the model is a named node with `extras.part = true` (`userData.part` in three.js)
  and no geometry. Its mesh sits on a child node named `<part>_mesh`. Both levels of detail have
  the same 198 nodes with the same names.
- Pin anchor: `{nodePath, localPosition, localNormal, modelPosition, modelVersion}`, where
  `nodePath` is the slash-joined node names from the scene root to the part, and the position and
  normal are in the part node's frame. Never a face index.
- Placing a pin: from the hit mesh, walk up to the nearest ancestor with `userData.part` (if none,
  the parent of the nearest glTF node), convert the hit point and normal into that node's frame,
  and add the pin as a child of that node. It then follows the exploded view and the swap between
  levels of detail without extra code.
- Exploded view moves part nodes, placed from the top of the tree down because parts are nested.
  Section view is one clipping plane.
- Selecting a comment moves the camera to look at its pin along the pin's normal.
- `api/assets/models/manifest.json` has two sample pins (`hood`, `brakeDisc`) for tests.
- The viewer needs an overlay showing load time, triangle count and frame time, so that the
  README numbers are measured on real hardware. Numbers from a cloud VM with software rendering
  must be labelled as that, or left out.

## For the README

- Run instructions, seeded accounts, the click count, the 3D measurements and the hardware.
- Assumptions: a manager can unblock a supplier back to its previous state; the time an upload
  arrives decides whether it met the deadline; buyer corrections are not shown to suppliers.
- AI tools used and how the output was checked, as the brief asks.
- Plan against actual. Known differences so far: the API and the document service were built
  before the plan was sent; pins are anchored to a part node above the mesh, not to the mesh
  itself; textures are WebP because no KTX2 encoder was available.
- Model credit: Car Concept, Eric Chadwick, Darmstadt Graphics Group GmbH, 2024, CC-BY-4.0, from
  the Khronos glTF Sample Assets. Changes are listed in `api/assets/models/manifest.json`.
- Things added beyond the brief: a response guard on supplier routes, a hash chain on the audit
  log with a verify endpoint, a limit on sign-in attempts, a demo reset endpoint, and a
  pre-loaded RFQ with quotes and comments.

## Loose ends

- `model-pipeline/REPORT.md` is one wording change behind `optimize.mjs`. It is rewritten on the
  next run.
- `scripts/` and `web/` are empty, so git does not track them yet.

## Notes for Claude's cloud workspace only

None of this belongs in the shipped Dockerfiles or the README.

- Docker Hub pulls are rate-limited there. Pull `mirror.gcr.io/library/<image>` and tag it with
  the plain name.
- Containers being built do not trust the workspace's TLS proxy. Build local copies of
  `python:3.13-slim` and `node:24-alpine` that add the proxy's CA bundle and the matching
  environment variables, and tag them over the plain names.
- The Docker daemon stops between turns. Start it again before using Docker.

## Working files to remove before sharing the repository

- `docs/STATUS.md` (this file)
- `docs/plan/make_plan_pdf.py`, which typesets `plan.md` as the PDF that was sent:
  `python docs/plan/make_plan_pdf.py docs/plan/plan.md out.pdf "Kartik Malhotra"` (needs reportlab)
