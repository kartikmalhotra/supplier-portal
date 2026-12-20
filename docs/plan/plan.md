# SDE-4 implementation plan: Supplier Portal

Kartik Malhotra · 20 December 2026

I will build Part C as three services that start with one `docker compose up`: an Express and MongoDB API, a Python document service, and a React front end with a 3D part viewer.

## Components and stack

- **API:** Node 24, Express 5, TypeScript, MongoDB driver, Zod, one route policy table.
- **Database:** MongoDB 7 replica set: state change and audit entry in one transaction.
- **Workflow:** transition tables in code, jobs polled from MongoDB on a simulated clock.
- **Isolation:** repositories scoped by the token’s supplier, plus a response guard.
- **Audit:** append-only, hash-chained collection with a verify endpoint.
- **Document service:** Python 3.13, FastAPI, openpyxl. Stateless, API-owned retry queue.
- **Front end:** React 19, TypeScript, Vite, TanStack Query. English and Japanese.
- **3D viewer:** React Three Fiber and drei, Meshopt GLB, pins in mesh-local coordinates.
- **Live updates:** WebSocket events carrying ids only, filtered per supplier.
- **Edge, files, tests:** nginx, a local volume behind the API, Vitest, Supertest, pytest.

## Build order and hours

1. Repository, docker compose, seed data, sign-in and roles (1.0 h)
2. Supplier state machine and audit log, with tests (1.0 h)
3. RFQ life cycle, bid list rule, approvals, quote versions, isolation tests (2.0 h)
4. Deadline job, 24-hour reminder, close at deadline, simulated clock (1.0 h)
5. Document service, cost breakdown template, three samples, tests (2.0 h)
6. Buyer and supplier workspaces, comparison grid, live status (1.5 h)
7. 3D viewer: load, fit, section and exploded view, pinned comments, focus (2.0 h)
8. Plus items: award, escalation, model optimisation (1.0 h)
9. README, click count, 3D measurements, full run from a clean clone (0.5 h)
10. Part B design document and architecture diagram (4.0 h)

Total: 16 hours, 12 for Part C and 4 for Part B. Plus items in scope: live updates, award, English and Japanese, escalation, model optimisation. Local AI extraction of scanned PDFs is designed in Part B but not built.

## AI tools

I use Claude (Anthropic) as a coding agent. It drafts the design, the documents and most of the code from the brief. I review each part, change what I disagree with, and own what I submit.

- **API:** routes, repositories and tests built around transition tables and one route policy table. Checked by a test over every state and event pair and by isolation tests on every supplier route.
- **Document service:** mapping and validation rules. Checked by pytest on the three samples with exact expected flags, and by hand against each workbook.
- **3D viewer:** scene, pin and camera code. Pin maths is unit-tested. I measure load time, triangles and frame rate myself on named hardware.
- **Design document:** section drafts. I check every number, model name and licence against its source.

Nothing is done until `docker compose up` runs from a clean clone and an end-to-end script passes. What I cannot explain and change gets rewritten or removed.

## Risks and cuts

- **Pins drift** under exploded view, section view or a level-of-detail swap. I anchor each pin to a named mesh in local coordinates, never to a face index.
- **Real workbooks vary** more than three samples show. Mapping is table-driven, and an uncertain value gets a flag, not a guess.
- **First run fails on a reviewer’s machine.** Health checks, automatic seeding and a smoke script run from a clean clone.

If time runs short I cut model optimisation first, then the second language, escalation and award. The path from upload to buyer confirmation and the three required test suites stay.

Assumptions I will state in the README: a manager can unblock a supplier back to its previous state, the upload time decides whether a quote met the deadline, and buyer corrections are not shown to suppliers.
