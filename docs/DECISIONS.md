# Decisions

The reviewers asked for a short record of the decisions I made myself. This file keeps two kinds apart, because most of the design was proposed by the AI agent I worked with.

- **Part 1** lists decisions I made myself.
- **Part 2** lists the design decisions the agent (Claude) made while building, each with its reason and the alternative it set aside. Every entry carries a status. It starts as *proposed by Claude*. When I have gone through an entry it becomes *kept* or *changed*, with the date and, for a change, what I changed and why.

## Part 1: decisions I made

| Date | Decision |
| --- | --- |
| 20 Dec 2026 | Build the assignment end to end with an AI coding agent, and say so in the plan and the README. |
| 20 Dec 2026 | Send the implementation plan as a plain two-page PDF from my own mailbox. |
| 20 Dec 2026 | Stop building once the plan was sent and wait for the review, as the brief asks. Keep the work so far in a private repository. |
| 27 Dec 2026 | Resume the build after the reviewers' reply, following their four comments. |
| 28 Dec 2026 | Have the technology choices checked against current releases before submitting. The result is D22 to D24. |
| 28 Dec 2026 | Submit without a hosted copy. The brief asks for a repository the reviewers run themselves, and a link served from my laptop would die whenever it sleeps. I offer to show it running instead. |

## Part 2: design decisions made during the build

### Data and audit

**D1. One MongoDB transaction holds a state change and its audit entry.**
Why: there must be no state change without a record and no record without a change. A transaction makes that a property of the database, not of careful code. It is why MongoDB runs as a replica set even with one node.
Set aside: writing the audit entry after the change (a crash between the two loses the record), and deriving the audit log from change streams (it records what changed but not who asked or why).
Status: proposed by Claude.

**D2. The audit log is a hash chain with a head document, and the head is written in the same transaction.**
Why: each entry stores the hash of the one before it, so an edited, removed or reordered entry breaks every hash after it, and `GET /api/audit/verify` names the first broken link. The head document is also what orders simultaneous changes: two transactions that overlap both try to update it, the database aborts the later one, and the driver runs it again behind the first. Order is the sequence number, never the timestamp.
Set aside: ordering by timestamp (two changes can share a millisecond, and clocks differ between machines), and a separate audit service (a second system to keep consistent with the first).
Limit: inside one database this is tamper-evident, not tamper-proof. The design document anchors the head hash outside the database.
Status: proposed by Claude.

**D3. State machines are transition tables, with one function that applies a transition.**
Why: the legal moves can be read in one place, a test can try every state and event pair, and the screens get their buttons from the same table that rejects illegal moves. Every update is a compare-and-set on state and version, so two simultaneous changes cannot both win.
Set aside: a workflow engine. Two machines with a handful of states do not justify another service to run and learn. The design document says when that changes.
Status: proposed by Claude.

**D4. Quote versions are immutable, and the extraction job lives inside the version document.**
Why: "every version kept" becomes insert-only. Keeping the job state (queued, processing, attempts, next attempt) in the same document makes claiming a job one atomic update, and there is no queue that can disagree with the data.
Set aside: a message broker. At 50,000 documents a year the peak is a few per second for a day; a broker would be one more thing to operate on the client's servers.
Status: proposed by Claude.

**D5. A buyer's correction is stored next to the extracted value and never replaces it.**
Why: the audit question "what did the supplier send, and what did we change" must be answerable from the record. The total check is recomputed on the corrected values, with the same tolerance in both services.
Status: proposed by Claude.

### Isolation and security

**D6. Supplier isolation is enforced at three layers.**
(1) Every route declares who may call it, and a test fails if one does not. (2) Every query for a supplier is built from the supplier id on the caller's account, read from the database, never from the URL or the body. (3) A response guard scans what is about to be sent to a supplier for any other supplier's id and blocks it.
Why: a mistake in one layer should be caught by another. The third layer exists because the first two are written by the same people who write the bugs.
Status: proposed by Claude.

**D7. Another supplier's resource answers 404, not 403.**
Why: 403 confirms that the id exists. A supplier should not be able to learn which RFQs exist or who else was invited.
Status: proposed by Claude.

**D8. Live updates carry ids only.**
Why: a WebSocket message says "RFQ x changed". The browser then asks the REST API, which authorises the request like any other. No figure, name or comment text travels on the socket, so a mistake in who receives an event leaks an id, not data.
Set aside: pushing the changed data itself (faster by one request, but a second place where isolation has to be right).
Status: proposed by Claude.

**D9. The sign-in token is kept in sessionStorage and sent to the WebSocket in the first message.**
Why: it survives a reload and is gone when the tab closes; two tabs can hold two users, which is how a reviewer tests buyer and manager side by side. The token never appears in a URL, so it cannot land in a proxy log.
Limit: this is the demo sign-in. Production uses OIDC for staff with a server-side session; see the design document.
Status: proposed by Claude.

### Deadlines and time

**D10. Deadlines run on a business clock that can be moved; job retries run on wall time.**
Why: the brief asks for a way to move a simulated clock. Keeping the two apart means moving the clock closes RFQs and sends reminders, but does not make a failing extraction retry a thousand times.
Status: proposed by Claude.

**D11. A quote is on time if the upload request arrived before the deadline.**
Why: a 30 MB workbook on a slow line should be judged by when the supplier sent it, not by when the last byte landed or when it was read. The API stamps the arrival before reading the body, and nginx does not buffer uploads, so the stamp is early. A quote in flight when the deadline job closes the RFQ is still accepted.
Set aside: judging by completion time (penalises slow connections) and by client-reported time (cannot be trusted).
Status: proposed by Claude.

**D12. Approval time limits are counted in working days of the plant calendar.**
Why: "two days" over a weekend is not two days of anyone's attention.
Status: proposed by Claude.

### Documents

**D13. The document service is stateless and called synchronously by a worker the API owns.**
Why: the API holds the queue, the retries and the status, so there is one owner of job state. The document service can be restarted, scaled or replaced without losing anything. A permanent problem (the file is not a workbook) and a transient one (the service is down) are told apart by status code, and only the transient one is retried.
Status: proposed by Claude.

**D14. Workbooks are read with rules, not with a model.**
Why: an `.xlsx` file already has cells, types and headers. Header matching with a synonym table and a fuzzy fallback is exact, explainable and testable. Every doubt becomes a flag with a reason code, never a guess. Models are for scanned PDFs, where there is no structure to read; that pipeline is in the design document and not built.
Status: proposed by Claude.

### 3D viewer

**D15. A pin is anchored to a named part and a position in that part's frame.**
Why: face and vertex indices change whenever the mesh is simplified, so a pin stored that way dies with the next re-export. A named part with local coordinates survives level-of-detail swaps and moves with the part in exploded view. The model-space position is stored as a fallback for a part that disappears.
Status: proposed by Claude.

**D16. The model pipeline splits every part into a part node and a mesh holder.**
Why: mesh quantisation puts a decode transform on the node that carries the mesh, and it differs between levels of detail. With the transform on a child, the part node keeps the same frame in every file, which is what D15 relies on. The pipeline fails if the two files do not have the same node names.
Status: proposed by Claude.

**D17. Two levels of detail: a small preview first, then the full model.**
Why: on a slow link something useful is on screen in about two seconds. Meshopt compression and WebP textures took the file from 11.78 MB to 2.38 MB.
Set aside: Draco (smaller geometry, slower to decode, and no help for the node structure) and a continuous level-of-detail scheme (more machinery than one part needs).
Not done: KTX2 textures. No encoder was available where the model was built.
Status: proposed by Claude.

**D18. Frames are drawn on demand, and nothing ray-casts on pointer movement.**
Why: an idle viewer should cost nothing, and a comparison grid updating next to it should not make it stutter. A click is one ray cast. Viewer state is in its own store so that page re-renders do not reach the scene.
Status: proposed by Claude.

**D19. Glass is drawn as plain see-through material.**
Why: physically based transmission makes three.js draw the scene twice per frame. For a sourcing review the windscreen does not need refraction.
Status: proposed by Claude.

### Scope

**D20. The two plus items to finish are model optimisation and live updates.**
Why: the reviewers put model optimisation ahead of the second language. Live updates are on the required path already (the supplier's upload status), so finishing them strengthens required work. Japanese was dropped. Award and escalation were already in the API; the README says what I would change about them.
Status: proposed by Claude, 27 Dec 2026.

**D21. Demo conveniences are behind two switches.**
`DEMO_MODE` lists the seeded accounts on the sign-in page and allows the data reset. `ENABLE_SIM_CLOCK` allows moving the clock. Both are on in the compose file and off by default in the API's configuration.
Why: the reviewers need to switch roles and cross deadlines quickly; production must not have either.
Status: proposed by Claude.

### Technology

**D22. Runtimes follow the newest long-term release line that has been out for at least six months.**
On 28 December 2026 that is Node 26, Python 3.14, MongoDB 8.0 and nginx 1.30.
Why: a line in long-term support keeps getting fixes for years, and six months in the field means its first faults have been found by others. The first build used Node 24, Python 3.13, MongoDB 7.0 and nginx 1.28, taken from memory. Checked against the release pages, nginx 1.28 had stopped getting fixes in April 2026 and MongoDB 7.0 ends in August 2027. All tests pass on the new versions, and MongoDB 8.0 starts on data that 7.0 wrote.
Set aside: MongoDB 9.0 (September 2026) and Python 3.15 (October 2026), which are newer than six months.
Status: proposed by Claude, 28 Dec 2026.

**D23. Every dependency is pinned to an exact version, including what the Python packages pull in.**
Why: "starts on the first try" has to hold next month as well. Node has lock files. For Python, `requirements.txt` names what the service uses and `constraints.txt` pins the rest to the versions the tests ran with.
Set aside: version ranges, which let a build pick up a release nobody tested.
Status: proposed by Claude, 28 Dec 2026.

**D24. The design document names Ceph Object Gateway for file storage and the current releases of the two models.**
Why: the design needs versioning, object lock and encryption from its object storage. MinIO, the usual answer, archived its community edition in 2026 and no longer fixes it. Ceph Object Gateway is maintained and has all three. The models are PaddleOCR-VL-1.6 and Qwen3.5-9B, the current releases of the two families, both under Apache 2.0.
Set aside: MinIO's commercial edition; Garage, which lacks versioning and object lock; Qwen 4, which began on 4 December 2026 with a single 35B model.
Status: proposed by Claude, 28 Dec 2026.
