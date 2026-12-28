# Supplier Portal

Part C of the SDE-4 assessment: a supplier portal for a vehicle manufacturer, built as a thin slice that works end to end. A buyer creates an RFQ for a part, a manager approves the bid list, suppliers upload cost breakdown workbooks, a document service reads them and flags what it is unsure of, and the buyer corrects and confirms the figures side by side. Buyer and suppliers discuss the part on a 3D model with pinned comments.

Three services and a database:

| Service | What it is |
| --- | --- |
| `web` | React and TypeScript front end with a React Three Fiber viewer, served by nginx, which also proxies `/api` and `/ws` |
| `api` | Node, Express and TypeScript. MongoDB is the system of record. Owns workflow, isolation, deadlines, audit and the extraction queue |
| `docsvc` | Python and FastAPI. Reads a cost breakdown workbook and returns figures with a confidence and a reason for every doubt. Stateless |
| `mongo` | MongoDB 8.0 as a single-node replica set, so a state change and its audit entry commit in one transaction |

## Technology

The brief fixes the main choices: React with TypeScript, three.js through React Three Fiber, a Node and Express API with MongoDB as the system of record, a separate Python service for documents, glTF models, and one `docker compose up`. The rest was chosen. Versions were checked against each project's release pages on 28 December 2026.

| Layer | Used | Why |
| --- | --- | --- |
| Runtimes | Node 26, Python 3.14, MongoDB 8.0, nginx 1.30 | The newest release line of each that has long-term support and has been out for at least six months. MongoDB 9.0 (September 2026) and Python 3.15 (October 2026) are newer and left for later |
| API | Express 5, TypeScript 7, the MongoDB driver without an object mapper, Zod, jose, ws, pino | The driver gives direct control of transactions and conditional updates, which the state and audit rules rest on. Zod validates every request |
| Document service | FastAPI, Pydantic, openpyxl, defusedxml | openpyxl reads `.xlsx` without Excel. With defusedxml installed it refuses XML built to exhaust memory; a test uploads such a file |
| Front end | React 19, Vite 8, TanStack Query, zustand, React Router | TanStack Query holds server state, and live events invalidate it. zustand holds the viewer's state outside React rendering |
| 3D | three.js, React Three Fiber, drei; glTF Transform and meshoptimizer in the model pipeline | Fixed by the brief. In the pipeline, glTF Transform rewrites the model and meshoptimizer simplifies and compresses it |
| Tests | Vitest and supertest, pytest | |

Every dependency is pinned to an exact version: lock files for Node, and `docsvc/constraints.txt` for everything the Python packages pull in. `npm audit` and `pip-audit` reported no known vulnerabilities on 28 December 2026.

## Run it

```sh
docker compose up --build
```

Then open <http://localhost:8080>. It needs Docker with Compose v2 and ports 8080 and 4000 free (`WEB_PORT=9080 API_PORT=4100 docker compose up --build` uses others). The first start creates the demo data. `docker compose down -v` throws it away.

Add `-d` to run it in the background and keep the terminal: `docker compose up --build -d`, then `docker compose logs -f` for the logs and `docker compose down` to stop. Without `-d`, Ctrl+C in that terminal stops the stack.

If Docker answers `unknown flag: --build`, its Compose plugin is missing. That is common with Colima or a Docker installed from Homebrew alone. Run `brew install docker-compose docker-buildx`, then do what Homebrew prints after the install so that Docker finds the two plugins. `docker compose version` should then print a version.

Run so far on Linux (x86-64) and on macOS with Apple silicon: build, start and the 44 checks of `scripts/smoke.mjs` on both.

The sign-in page lists the seeded accounts; one click signs in. The password for all of them is `demo-portal`.

| Account | Role |
| --- | --- |
| `buyer@oem.example` | Buyer |
| `manager@oem.example` | Manager |
| `sales@kestrel-castings.example` | Supplier, Kestrel Castings GmbH, **Active** |
| `quotes@nagara-precision.example` | Supplier, Nagara Precision Co., Ltd., **Approved** |
| `info@solvik-gears.example` | Supplier, Solvik Gears AS, **Candidate** |
| `office@harrow-forge.example` | Supplier, Harrow Forge Ltd, **Blocked** |

Each browser tab keeps its own sign-in, so a buyer tab and a manager tab can sit side by side. The account menu at the top right also switches account.

The seed also creates `RFQ-2026-0001` for part `CV-100-A`, sent to Kestrel and Nagara, with a clean quote from one, a flagged quote from the other, and pinned comments in both threads. It is created through the same services the screens use, so its audit trail is real.

## What to try

1. **Send an RFQ.** As the buyer: *New RFQ*, then *Create and request approval*. As the manager, in a second tab: *Approve*. The buyer's page updates by itself; *Send RFQ*, then confirm.
2. **Upload a quote.** As Nagara, open the invitation and upload `samples/sample-3-missing-inconsistent.xlsx`. The status moves from received to read without a reload, and the supplier sees what was read and what looked wrong.
3. **Correct flagged figures.** As the buyer, open *Compare quotes*. Flagged figures are highlighted with the reason. Click one to correct it, accept it as read, or undo. The value that was read stays visible next to the correction, the total check is redone on the corrected figures, and *Confirm quote* unlocks when nothing is left undecided.
4. **3D model and comments.** On the same RFQ, *3D model and comments*. Orbit, zoom, *Fit to view*, *Explode*, *Section*. Click a comment and the camera moves to its pin. *Pin to the model*, click the surface, write, *Send*. Switch between the suppliers' threads: each has its own pins. As a supplier, only its own thread exists.
5. **Cross the supplier boundary.** Sign in as Nagara and request another supplier's data, for example `GET /api/rfqs/<rfq id>/threads/<Kestrel's id>/comments` with Nagara's token. The answer is 404, the same as for an id that does not exist.
6. **Move the clock past the deadline.** On a sent RFQ, staff see *Simulated clock: jump to 23 hours before the deadline* (the reminder goes out) and *jump to 1 minute after the deadline* (the RFQ closes, uploads are refused). The clock in the top bar moves it by hours and days and resets the demo.
7. **Upload a broken workbook.** `samples/broken-not-a-workbook.xlsx` is refused at upload. `samples/broken-truncated.xlsx` is stored, fails with a reason, and the previous version stays in force.
8. **Audit log.** As the manager, *Audit log*, then *Verify chain*.

`node scripts/smoke.mjs` does all of this from the command line against the running stack: 44 checks, Node 22 or newer, no dependencies. Run it in a second terminal, or start the stack with `-d` first. It waits up to a minute for the stack to answer. It sets the clock and the demo data back to their starting state before it starts and again when it is done, so anything entered by hand is lost.

## Click count: from the RFQ list to a sent RFQ

| # | Who | Click | What happens |
| --- | --- | --- | --- |
| 1 | Buyer | *New RFQ* on the RFQ list | The dialog opens already valid: the part is chosen and every Approved and Active supplier is ticked |
| 2 | Buyer | *Create and request approval* | The RFQ exists, the approval request is in the manager's inbox, the buyer is on the RFQ page |
| 3 | Manager | *Approve* in the approvals inbox | The bid list is approved. The inbox is the manager's landing page |
| 4 | Buyer | *Send RFQ* | A confirmation lists the suppliers and the deadline |
| 5 | Buyer | *Send to 2 suppliers* | The RFQ is sent and the invitations exist |

**Five clicks.** An automated browser run counted them: four by the buyer, one by the manager. Signing in is not counted, and neither is switching account, because buyer and manager are two people. Changing the quantity, currency or bid list in the dialog costs extra clicks and is optional.

## The 3D model

The part is [Car Concept](https://github.com/KhronosGroup/glTF-Sample-Assets/tree/6927e3f720516e33929f0361d564a2c075f4b3d2/Models/CarConcept) from the Khronos glTF Sample Assets, by Eric Chadwick, Darmstadt Graphics Group GmbH, 2024, licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Changes made: Khronos and 3D Commerce logos removed, paint variants removed, nodes renamed, geometry simplified, textures re-encoded as WebP, Meshopt compression. The pipeline is in `model-pipeline/` and its report in `model-pipeline/REPORT.md`.

| | Source file | Full model | Preview |
| --- | --- | --- | --- |
| File size | 11.78 MB | 2.38 MB | 0.42 MB |
| Triangles | 213,347 | 123,154 | 26,717 |
| Textures | 14, 2.92 MB | 11 as WebP, 0.36 MB | none |

The viewer fetches the preview, shows it, then fetches the full model and swaps it in place. Both levels of detail have the same 97 named parts, which is what lets a pin survive the swap.

### Measured load time and frame time

Measured in the viewer itself, with its *Measurements* panel, on two machines.

**A laptop with Apple M5 graphics, 28 December 2026.** MacBook Air, Chrome 159, WebGL through ANGLE on Metal, on a 1920 × 1080 display at 120 Hz. Canvas 1107 × 597 pixels, pixel ratio 1. The stack ran on the same laptop, so there is no network in these numbers.

| | Optimised model |
| --- | --- |
| Model on screen, first load | preview 0.76 s, full 2.04 s |
| Model on screen, second load, with the files in the browser cache | preview 0.39 s, full 0.44 s |
| Frame time over a 180-frame camera turn, full model, three runs | 8.3 ms average in each run, 8.9 to 9.1 ms at the 95th percentile (120 frames a second) |
| Triangles drawn per frame, draw calls | 130,177 in 118 |

**A cloud virtual machine with 2 virtual CPUs and no graphics adapter, 27 December 2026.** Headless Chrome 158, WebGL through ANGLE on Mesa llvmpipe, which draws on the CPU. Canvas 1398 × 678 pixels, pixel ratio 1, cold cache.

| | Unoptimised source | Optimised |
| --- | --- | --- |
| Model on screen, local network | 3.75 s | preview 1.97 s, full 2.98 s |
| Model on screen, 5 Mbit/s link (simulated by the browser, 40 ms latency) | 20.50 s | preview 2.02 s, full 6.60 s |
| Decode time after download | 0.12 to 0.14 s | preview 0.04 to 0.05 s, full 0.09 s |
| Frame time over a 180-frame camera turn | 580 ms average, 750 ms at the 95th percentile (1.7 frames a second) | 441 ms average, 550 ms at the 95th percentile (2.3 frames a second) |
| Triangles drawn per frame, draw calls | 223,235 in 114 | 128,097 in 114 |

What these numbers show and what they do not:

- On the laptop the frame rate is the refresh rate of the display. The model is not what limits it there, and the numbers do not show how much is to spare.
- **I have not measured on Intel-class integrated graphics**, the kind the design document sets its frame-rate target for. An Apple M5 is much faster than that. To measure on another machine: open the 3D tab, tick *Measurements*, press *Measure frame time*, then *Copy as text*. The copied lines name the graphics adapter the browser reports.
- The slow-link row is limited by the network, so it carries over to real machines: something is on screen after 2 seconds instead of 20, and full detail after under 7.
- The frame times of the virtual machine come from drawing on its CPU. They show that the optimised model costs about a quarter less to draw, and nothing about a laptop.
- On a fast network, download is the small part of a first load. On the laptop the two files arrived in under 0.03 seconds. Decoding the full model took 0.71 seconds on the first load and 0.06 on the second. The remainder is WebGL start-up, lighting set-up and the first frame.
- The viewer code is a separate 1.03 MB chunk (276 kB gzipped) that is fetched only when a 3D tab is opened.

To repeat the before and after comparison, the unoptimised file has to be added, because it is not committed: `cd model-pipeline && npm ci && npm run fetch`, copy `source/CarConcept.glb` to `web/public/bench-models/`, run `npm run dev` in `web/` with the stack up, and open <http://localhost:5173/bench>.

### How the viewer is put together

- **Pins.** A pin stores the name path of a part, a position and a normal in that part's own frame, and the model-space position as a fallback. It is drawn as a child of the part node. It never stores a face or vertex index. Exploded view moves part nodes, so pins move with their parts; both levels of detail share part names and frames, so pins survive the swap; if a later model version lacks the part, the pin falls back to its model-space position and the comment says it was placed on an earlier version. `web/src/viewer/pins.ts`, tested in `pins.test.ts`.
- **Staying responsive.** Frames are drawn on demand, not continuously. Nothing listens for pointer movement over the model: a click is one ray cast, a drag belongs to the camera. Viewer state lives in its own store, so a live update that re-renders the page (a quote finished reading, a comment arrived) does not touch the scene; a new comment adds one pin and draws one frame. If an interaction stays below about 35 frames a second, the viewer lowers the pixel ratio from 1.5 to 1 to 0.75.
- **Slow connections.** Preview first, then the full model. Download progress is shown. The address of a model file contains the model version: the browser keeps such a file and does not ask for it again, and a revised part gets a new address. An address without the current version is checked with the server every time. The mesh decoder is bundled; nothing comes from a CDN, and the page's content security policy allows only its own origin.
- **Glass.** The source model's windscreen uses physically based transmission, which makes three.js draw the scene twice per frame. The viewer draws it as plain see-through material instead.

## Tests

```sh
docker compose --profile test run --rm api-test      # 168 tests
docker compose --profile test run --rm docsvc-test   # 137 tests
docker compose --profile test run --rm web-test      # 10 tests
node scripts/smoke.mjs                               # 44 checks against the running stack
```

| The brief asks for tests of | Where |
| --- | --- |
| The supplier state machine | `api/test/unit/supplierStateMachine.test.ts` tries every state and event pair. `api/test/integration/supplierStates.test.ts` covers the HTTP side, including two simultaneous changes and a state the database itself refuses |
| The bid list rule | `api/test/integration/rfqLifecycle.test.ts` |
| Supplier isolation | `api/test/integration/isolation.test.ts` walks every supplier-reachable route as the wrong supplier, including ids in the URL and in the body, files, threads and the WebSocket. `policy.test.ts` checks that every registered route declares who may call it |
| The three sample workbooks, with their expected flags | `docsvc/tests/test_samples.py` |

Also covered: the RFQ life cycle and quote versions, deadlines and the simulated clock, buyer review and confirmation, the audit chain (including the order of simultaneous changes), award, escalation, how long a browser may keep a model file, and the pin maths.

The files in `contracts/` are the document service's output for the three samples. Both test suites read them, so the API and the document service cannot drift apart without a test failing.

## Layout

```text
api/             Express API: src/domain (pure rules), src/services, src/routes, src/http (policy, guards), test/
docsvc/          FastAPI document service: app/ (reading, mapping, validation), tests/
web/             React front end: src/pages, src/viewer (3D), nginx/ (edge configuration)
samples/         Cost breakdown template, three filled samples, two broken files, and the script that makes them
contracts/       Extraction output for the samples, shared by both test suites
model-pipeline/  Script that turns the source model into the two files in api/assets/models
scripts/         smoke.mjs
docs/            DECISIONS.md, and the implementation plan as sent
```

## Assumptions

The brief says to state assumptions and proceed. These are the ones that shaped the code:

- A manager can unblock a supplier, and it returns to the state it had before the block.
- A quote meets the deadline if its upload request **arrived** before the deadline. The API stamps the arrival time before it reads the file, and nginx is set not to buffer uploads, so a large workbook on a slow line is judged by when it was sent. Reading may finish after the deadline.
- An RFQ closes for every supplier at the same instant. The deadline is set in the plant's time zone (`Asia/Tokyo` in the demo) and shown to each user in that zone and in their own.
- The buyer's corrections are internal. A supplier sees what was read from its own workbook and what looked doubtful, never the buyer's corrections, the confirmation, or anything about another supplier.
- A request for something that belongs to another supplier gets 404, not 403, so ids cannot be confirmed by probing.
- A blocked supplier can still sign in and read its own data, but cannot submit or comment.
- An RFQ has one part in this build. The data model and the grid handle several.
- Approval time limits are counted in working days of the plant calendar (two days in the demo).

## The plan and what was built

The plan as sent on 20 December is in `docs/plan/`. The reviewers replied on 27 December with four comments.

| Plan step | State |
| --- | --- |
| 1 to 4. Repository, sign-in and roles, supplier states, audit, RFQ life cycle, isolation, deadlines, simulated clock | Built as planned |
| 5. Document service, template, three samples, tests | Built as planned |
| 6. Buyer and supplier workspaces, comparison grid, live status | Built. Got more of the time than planned, as the review asked |
| 7. 3D viewer, section and exploded view, pinned comments, focus | Built as planned |
| 8. Plus items | Two finished: model optimisation and live updates. See below |
| 9. README, click count, 3D measurements, clean-clone run | Done. The frame rate is measured on a laptop with Apple M5 graphics, not on Intel-class integrated graphics |
| 10. Part B design document | Separate PDF |

**What the review comments changed**

- *"Choose two plus items and finish them; model optimisation ahead of the second language."* The two are **model optimisation** (pipeline, two levels of detail, before and after numbers above) and **live updates over WebSocket** (the supplier's upload status, the buyer's grid, approvals and comments all update without a reload; with the socket down, screens that show something in motion poll every three seconds). Japanese is not built.
- *"Move about an hour to step 6."* The comparison grid is the part of the front end with the most work in it: correct, accept as read and undo in the cell; the read value, its source cell and its reason shown; the total check redone on corrected figures; confirm locked until nothing is open; covered by the smoke script.
- *"Explain how two state changes at the same moment are ordered."* In the design document, section 1, and proven by a test: `api/test/integration/auditAwardEscalation.test.ts`, the last test of the audit block.
- *"Keep a record of your decisions."* `docs/DECISIONS.md`.

**Built before the comments arrived, and what I would change**

The API and the document service were built before the plan was reviewed. Two plus items were already in the API by then:

- **Award with a share-of-business split** (`api/src/services/awards.ts`, 5 tests): recommendation, manager approval, winners move to Active. It has no screen. With the comment in hand I would not have started it. I left it in because it is tested and isolated in one service and removing it late risks more than keeping it; the cost is a status the screens only display. The first thing I would do with more time is decide between giving it a screen and deleting it.
- **Escalation of an untouched approval** (`api/src/services/approvals.ts`, 4 tests): after two working days the request is escalated once and written to the audit log. It needs no screen of its own, so it is complete: the approvals list and the audit log show it.

**Other differences from the plan**

- Pins are anchored to a part node that sits above the mesh, not to the mesh itself. Mesh compression puts a decode transform on the mesh node, and that transform differs between levels of detail; the part node's frame does not.
- Textures are WebP, not KTX2. No KTX2 encoder was available where the model was built. KTX2 stays compressed in graphics memory, which matters for the 80 MB models of the real system; the design document covers it.
- The plan's cut order put model optimisation first to go and the second language after it. The review reversed that.
- The plan named Node 24, MongoDB 7 and Python 3.13, and the first build used them with nginx 1.28. A check against the release pages on 28 December moved all four: Node 26 has been the long-term release since October 2026, nginx 1.28 stopped getting fixes in April 2026, and MongoDB 7.0 ends in August 2027. The versions had been taken from memory, not looked up.

## Decisions

`docs/DECISIONS.md` lists the design decisions with the reason for each and the alternative that was set aside, and says who made each one.

## AI tools

The brief asks which tools were used and how.

I used **Claude** (Anthropic; model Claude Fable 5.2, in the Claude app with a cloud workspace) as a coding agent for the whole assignment. Claude read the brief, drafted the implementation plan, and wrote the code, the tests, the sample workbooks, the model pipeline, this README and the draft of the design document. I gave the direction at each step: to build end to end, to send the plan and hold the build until it was reviewed, and to resume after the reply. The chat sessions are saved and I will open them in the review.

How the output was checked:

- **Rules as tables, tested exhaustively.** The supplier and RFQ state machines are transition tables; a test tries every state and event pair.
- **Isolation by enumeration.** Every route registers who may call it, and a test fails if a route has no policy. The isolation suite calls every supplier-reachable route as the wrong supplier.
- **Document service against known files.** The three samples have exact expected flags. The same expectations are checked from the API's side through the contract files.
- **The real path, not only units.** `scripts/smoke.mjs` runs the whole flow through nginx, the API, MongoDB and the document service. Browser runs with headless Chrome exercised the screens, counted the clicks and took the 3D measurements on the virtual machine. The measurements on the laptop were taken by Claude in my own Chrome, through the Claude in Chrome extension, with the stack running on the laptop.
- **Measurements are measured.** Every number in this README came out of a run, on the hardware named next to it.

## Limits of this build

This is the demo slice of Part C. The design document says what production needs. In short:

- Sign-in is a local token for the seeded accounts. Staff single sign-on through OIDC and supplier account management are designed, not built.
- Files are on a Docker volume behind the API. There is no malware scanning step.
- One API process. The event bus and the audit queue are in-process; the audit chain itself is ordered by the database and stays correct with more than one process (see the test named above).
- The document service reads `.xlsx` with rules. Scanned PDFs and the self-hosted models for them are in the design document only.
- English only.
- `DEMO_MODE` lists the accounts on the sign-in page and allows the data reset; `ENABLE_SIM_CLOCK` allows moving the clock. Both are on in `docker-compose.yml` and must be off in production, where the demo secrets in that file are replaced as well.
