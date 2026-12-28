#!/usr/bin/env node
/**
 * End-to-end check against a running stack. Needs Node 22 or newer and nothing else.
 *
 *   docker compose up --build -d     (-d runs it in the background and gives the terminal back)
 *   node scripts/smoke.mjs           (add --keep to leave the data it created in place)
 *
 * It walks the whole path through the same edge the browser uses: create an RFQ, approve, send,
 * upload workbooks that the real document service reads, correct and confirm as the buyer, try to
 * cross from one supplier to another, move the clock past the deadline, and verify the audit chain.
 * It resets the demo data and the simulated clock before it starts, so anything entered by hand is lost,
 * and puts both back at the end unless --keep is given.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = (process.env.BASE_URL ?? 'http://localhost:8080').replace(/\/$/, '');
const KEEP = process.argv.includes('--keep');
const SAMPLES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'samples');
const PASSWORD = 'demo-portal';

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures += 1;
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? `  (${detail})` : ''}`);
}
const section = (title) => console.log(`\n${title}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Returns { status, body } and never throws on an HTTP error: refusals are part of what is checked. */
async function call(token, method, url, body) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}/api${url}`, { method, headers, body: payload });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed, code: parsed?.error?.code ?? null };
}

async function signIn(email) {
  const res = await call(null, 'POST', '/auth/login', { email, password: PASSWORD });
  if (res.status !== 200) throw new Error(`Cannot sign in as ${email}: ${res.status}. Is the stack running in demo mode at ${BASE}?`);
  return { token: res.body.token, user: res.body.user };
}

async function upload(token, rfqId, file) {
  const form = new FormData();
  form.append('file', new Blob([await readFile(path.join(SAMPLES, file))]), file);
  return call(token, 'POST', `/supplier/invitations/${rfqId}/quotes`, form);
}

/** Waits until the supplier's newest version has been read (or refused) by the document service. */
async function waitForReading(token, rfqId, version) {
  for (let i = 0; i < 60; i += 1) {
    const res = await call(token, 'GET', `/supplier/invitations/${rfqId}/quotes`);
    const found = res.body?.find?.((q) => q.version === version);
    if (found && (found.status === 'extracted' || found.status === 'failed')) return found;
    await sleep(500);
  }
  throw new Error(`Version ${version} was not read within 30 seconds. Is the document service running?`);
}

const reasonCodes = (field) => field.reasons.map((r) => r.code);

/** Waits up to a minute for the stack, so the script can be started while the containers are still coming up. */
async function waitForStack() {
  const giveUpAt = Date.now() + Number(process.env.SMOKE_WAIT_SECONDS ?? 60) * 1000;
  let last = '';
  let announced = false;
  for (;;) {
    try {
      const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(5000) });
      const text = await res.text();
      let body = null;
      try {
        body = JSON.parse(text);
      } catch {
        // Not JSON: the web server answering while the API behind it is still starting.
      }
      if (res.ok && body?.status === 'ok' && body.docsvc === true) return body;
      last = body ? `the health check answered ${JSON.stringify(body)}` : `the health check answered HTTP ${res.status}`;
    } catch (err) {
      last = err.cause?.code === 'ECONNREFUSED' ? 'the connection was refused' : (err.cause?.code ?? err.message);
    }
    if (Date.now() >= giveUpAt) {
      throw new Error(
        `nothing healthy is answering at ${BASE} (${last}).\n` +
          '  Start the stack with "docker compose up --build -d" and check that "docker compose ps" shows every service as healthy.\n' +
          '  Pressing Ctrl+C in a terminal where "docker compose up" is running stops the stack.\n' +
          '  If the web port is not 8080, run this with BASE_URL=http://localhost:<port>.',
      );
    }
    if (!announced) console.log('Waiting for the stack to answer (up to a minute)...');
    announced = true;
    await sleep(2000);
  }
}

async function main() {
  console.log(`Checking ${BASE}`);
  const health = await waitForStack();
  check('API, database and document service are up', health.status === 'ok' && health.docsvc === true, JSON.stringify(health));

  // Start from the seeded state, so the checks do not depend on what was clicked by hand before.
  // A reset ends every session, so everyone signs in after it.
  const first = await signIn('buyer@oem.example');
  await call(first.token, 'POST', '/dev/clock/reset');
  await call(first.token, 'POST', '/dev/reset');
  console.log('Clock and demo data set to their starting state.');

  const buyer = await signIn('buyer@oem.example');
  const manager = await signIn('manager@oem.example');
  const kestrel = await signIn('sales@kestrel-castings.example');
  const nagara = await signIn('quotes@nagara-precision.example');
  const solvik = await signIn('info@solvik-gears.example');
  const harrow = await signIn('office@harrow-forge.example');

  section('Seed data');
  const suppliers = (await call(buyer.token, 'GET', '/suppliers')).body;
  const byName = (start) => suppliers.find((s) => s.name.startsWith(start));
  check('four suppliers, one in each state', ['active', 'approved', 'blocked', 'candidate'].every((state) => suppliers.some((s) => s.state === state)), suppliers.map((s) => `${s.name}: ${s.state}`).join(', '));
  const parts = (await call(buyer.token, 'GET', '/parts')).body;
  check('one part with a 3D model in two levels of detail', parts.length >= 1 && parts[0].model.lods.preview !== null, `${parts[0]?.partNumber}, ${parts[0]?.model.lods.full.triangles} triangles`);
  const model = await fetch(`${BASE}/api/parts/${parts[0].id}/model?lod=preview`, { headers: { authorization: `Bearer ${buyer.token}` } });
  check('the model downloads as GLB', model.status === 200 && new TextDecoder().decode((await model.arrayBuffer()).slice(0, 4)) === 'glTF');

  section('Supplier state machine');
  const illegal = await call(manager.token, 'POST', `/suppliers/${byName('Kestrel').id}/transitions`, { event: 'approve' });
  check('approving an Active supplier is refused with a clear error', illegal.status === 409 && illegal.code === 'ILLEGAL_TRANSITION', illegal.body?.error?.message);
  const notManager = await call(buyer.token, 'POST', `/suppliers/${byName('Solvik').id}/transitions`, { event: 'approve' });
  check('a buyer cannot change a supplier state', notManager.status === 403, `${notManager.status} ${notManager.code}`);
  const blocked = await call(manager.token, 'POST', `/suppliers/${byName('Nagara').id}/transitions`, { event: 'block', reason: 'smoke test' });
  const unblocked = await call(manager.token, 'POST', `/suppliers/${byName('Nagara').id}/transitions`, { event: 'unblock' });
  check('block, then unblock, returns the supplier to its previous state', blocked.body?.state === 'blocked' && unblocked.body?.state === 'approved', `${blocked.body?.state} -> ${unblocked.body?.state}`);

  section('RFQ life cycle');
  const eligible = suppliers.filter((s) => s.bidListEligible).map((s) => s.id);
  const refused = await call(buyer.token, 'POST', '/rfqs', { partId: parts[0].id, currency: 'EUR', quantity: 1000, supplierIds: [...eligible, byName('Solvik').id], submit: true });
  check('a Candidate supplier cannot be put on a bid list', refused.status === 422 && refused.code === 'BID_LIST_INELIGIBLE', refused.body?.error?.message);
  const created = await call(buyer.token, 'POST', '/rfqs', { partId: parts[0].id, currency: 'EUR', quantity: 1000, supplierIds: eligible, submit: true });
  const rfq = created.body;
  check('RFQ created and waiting for approval', created.status === 201 && rfq.status === 'pending_approval', rfq.number);
  const early = await call(buyer.token, 'POST', `/rfqs/${rfq.id}/send`);
  check('it cannot be sent before the manager approves', early.status === 409, `${early.status} ${early.code}`);
  const ownApproval = await call(buyer.token, 'POST', `/approvals/${rfq.approvals[0].id}/decision`, { decision: 'approve' });
  check('the buyer cannot approve their own bid list', ownApproval.status === 403, `${ownApproval.status} ${ownApproval.code}`);
  const approved = await call(manager.token, 'POST', `/approvals/${rfq.approvals[0].id}/decision`, { decision: 'approve' });
  const sent = await call(buyer.token, 'POST', `/rfqs/${rfq.id}/send`);
  check('manager approves, buyer sends', approved.status === 200 && sent.body?.status === 'sent', `invited ${sent.body?.invited}`);

  section('Documents: upload, reading, flags');
  const up1 = await upload(kestrel.token, rfq.id, 'sample-2-reordered-renamed.xlsx');
  check('upload is accepted at once (202) and queued', up1.status === 202 && up1.body?.status === 'queued', `version ${up1.body?.version}`);
  const read1 = await waitForReading(kestrel.token, rfq.id, 1);
  check('re-ordered, renamed columns are mapped and read without flags', read1.status === 'extracted' && read1.flagged === 0 && read1.lines[0].fields.total.value === 39.25, `total ${read1.lines[0]?.fields.total.value} ${read1.currency?.value}`);

  await upload(nagara.token, rfq.id, 'sample-3-missing-inconsistent.xlsx');
  const read3 = await waitForReading(nagara.token, rfq.id, 1);
  const f3 = read3.lines[0].fields;
  check(
    'the inconsistent workbook is flagged: bad overhead, missing logistics, total mismatch, wrong currency',
    reasonCodes(f3.overhead).includes('NOT_A_NUMBER') && reasonCodes(f3.logistics).includes('MISSING_VALUE') && reasonCodes(f3.total).includes('TOTAL_MISMATCH') && reasonCodes(read3.currency).includes('CURRENCY_MISMATCH'),
    `${read3.flagged} flagged`,
  );

  const notWorkbook = await upload(kestrel.token, rfq.id, 'broken-not-a-workbook.xlsx');
  check('a file that only has the .xlsx name is refused at upload', notWorkbook.status === 400 && notWorkbook.code === 'FILE_NOT_A_WORKBOOK', notWorkbook.body?.error?.message);
  const upBroken = await upload(kestrel.token, rfq.id, 'broken-truncated.xlsx');
  const readBroken = await waitForReading(kestrel.token, rfq.id, upBroken.body.version);
  check('a damaged workbook is stored, fails with a reason, and the earlier version stays', readBroken.status === 'failed' && Boolean(readBroken.failure?.message), readBroken.failure?.message);
  const versions = (await call(kestrel.token, 'GET', `/supplier/invitations/${rfq.id}/quotes`)).body;
  check('every version is kept', versions.length === 2 && versions.some((v) => v.version === 1 && v.status === 'extracted'), versions.map((v) => `v${v.version} ${v.status}`).join(', '));
  const notXlsx = await call(kestrel.token, 'POST', `/supplier/invitations/${rfq.id}/quotes`, (() => {
    const form = new FormData();
    form.append('file', new Blob(['hello']), 'notes.txt');
    return form;
  })());
  check('a file that is not .xlsx is refused before it is stored', notXlsx.status === 400 && notXlsx.code === 'UNSUPPORTED_FILE_TYPE');

  section('Buyer review: correct in place, originals kept');
  const comparison = (await call(buyer.token, 'GET', `/rfqs/${rfq.id}/comparison`)).body;
  const column = comparison.suppliers.find((s) => s.supplierId === nagara.user.supplier.id);
  const quoteId = column.current.id;
  check('flagged figures reach the buyer', column.current.openFlags === 4, `${column.current.openFlags} open`);
  const tooEarly = await call(buyer.token, 'POST', `/quote-versions/${quoteId}/confirm`);
  check('a quote with open flags cannot be confirmed', tooEarly.status === 409 && tooEarly.code === 'OPEN_FLAGS');
  const money = (field, value) => call(buyer.token, 'PATCH', `/quote-versions/${quoteId}/review`, { target: { kind: 'money', partNumber: column.current.lines[0].partNumber, field }, action: 'correct', value });
  await money('overhead', 3.1);
  const afterTwo = (await money('logistics', 2.1)).body;
  const total = afterTwo.lines[0].fields.total;
  check('the total check is redone on the corrected figures', total.needsReview && afterTwo.lines[0].consistency.sum === 34.3, `sum ${afterTwo.lines[0].consistency.sum} against total ${total.value}`);
  await money('total', 34.3);
  const decided = (await call(buyer.token, 'PATCH', `/quote-versions/${quoteId}/review`, { target: { kind: 'currency' }, action: 'accept', note: 'USD agreed for this supplier' })).body;
  const overhead = decided.lines[0].fields.overhead;
  check('the correction is stored next to what was read', overhead.value === 3.1 && overhead.extracted.value === null && overhead.extracted.raw === 'TBD' && overhead.review.action === 'corrected', `read "${overhead.extracted.raw}", corrected to ${overhead.value} by ${overhead.review.byName}`);
  const confirmed = await call(buyer.token, 'POST', `/quote-versions/${quoteId}/confirm`);
  check('the buyer confirms the quote', confirmed.status === 200 && confirmed.body.confirmed !== null);
  const supplierView = (await call(nagara.token, 'GET', `/supplier/invitations/${rfq.id}/quotes`)).body[0];
  check('the supplier does not see the buyer’s corrections', supplierView.lines[0].fields.overhead.value === null && !JSON.stringify(supplierView).includes('review'));

  section('Supplier isolation');
  const kestrelFile = versions.find((v) => v.version === 1).file.id;
  const crossFile = await call(nagara.token, 'GET', `/files/${kestrelFile}/download`);
  check('another supplier’s workbook: not found', crossFile.status === 404, `${crossFile.status}`);
  const crossThread = await call(nagara.token, 'GET', `/rfqs/${rfq.id}/threads/${kestrel.user.supplier.id}/comments`);
  check('another supplier’s comment thread: not found', crossThread.status === 404, `${crossThread.status}`);
  const crossPost = await call(nagara.token, 'POST', `/rfqs/${rfq.id}/threads/${kestrel.user.supplier.id}/comments`, { partId: parts[0].id, body: 'hello' });
  check('writing into another supplier’s thread: not found', crossPost.status === 404, `${crossPost.status}`);
  const staffRoutes = await Promise.all([
    call(nagara.token, 'GET', `/rfqs/${rfq.id}/comparison`),
    call(nagara.token, 'GET', `/rfqs/${rfq.id}/suppliers/${kestrel.user.supplier.id}/quote-versions`),
    call(nagara.token, 'GET', '/rfqs'),
    call(nagara.token, 'GET', '/suppliers'),
    call(nagara.token, 'GET', '/audit'),
    call(nagara.token, 'PATCH', `/quote-versions/${quoteId}/review`, { target: { kind: 'currency' }, action: 'accept' }),
  ]);
  check('buyer routes (comparison, other quotes, lists, audit, review) are refused to a supplier', staffRoutes.every((r) => r.status === 403), staffRoutes.map((r) => r.status).join(' '));
  const own = (await call(nagara.token, 'GET', `/supplier/invitations/${rfq.id}/quotes`)).body;
  check('a supplier’s own list holds only its own quotes', own.length === 1 && !JSON.stringify(own).includes(kestrel.user.supplier.id));
  const uninvited = await call(solvik.token, 'GET', `/supplier/invitations/${rfq.id}`);
  const uninvitedPart = await call(solvik.token, 'GET', `/parts/${parts[0].id}/model?lod=preview`);
  check('a supplier that was not invited cannot see the RFQ or the part model', uninvited.status === 404 && uninvitedPart.status === 404, `${uninvited.status} ${uninvitedPart.status}`);
  const anonymous = await call(null, 'GET', `/rfqs/${rfq.id}`);
  check('without a sign-in: refused', anonymous.status === 401);
  const blockedWrite = await call(harrow.token, 'POST', `/rfqs/${rfq.id}/threads/${harrow.user.supplier.id}/comments`, { partId: parts[0].id, body: 'hello' });
  check('a blocked supplier can sign in but cannot write', blockedWrite.status === 403 || blockedWrite.status === 404, `${blockedWrite.status} ${blockedWrite.code}`);

  section('Deadline, reminder and the simulated clock');
  const deadline = new Date(rfq.deadline).getTime();
  const before = await call(buyer.token, 'POST', '/dev/clock/advance', { to: new Date(deadline - 23 * 3_600_000).toISOString() });
  check('23 hours before the deadline, the reminder job has run', before.status === 200 && before.body.jobs.remindersSent >= 1, JSON.stringify(before.body?.jobs));
  const notices = (await call(nagara.token, 'GET', '/notifications')).body;
  check('the supplier has the reminder', notices.some((n) => n.type === 'rfq_reminder' && n.rfqId === rfq.id));
  const stillOpen = await upload(nagara.token, rfq.id, 'sample-1-clean.xlsx');
  check('before the deadline a revised quote is still accepted', stillOpen.status === 202, `version ${stillOpen.body?.version}`);
  const after = await call(buyer.token, 'POST', '/dev/clock/advance', { to: new Date(deadline + 60_000).toISOString() });
  check('one minute after the deadline, the RFQ has been closed by the job', after.body?.jobs.rfqsClosed >= 1, JSON.stringify(after.body?.jobs));
  const closed = (await call(buyer.token, 'GET', `/rfqs/${rfq.id}`)).body;
  check('the RFQ is closed, by the deadline', closed.status === 'closed' && closed.closedBy === 'deadline');
  const late = await upload(nagara.token, rfq.id, 'sample-1-clean.xlsx');
  check('a late upload is refused with a clear error', late.status === 409 && late.code === 'RFQ_CLOSED', late.body?.error?.message);
  const lateRead = await waitForReading(nagara.token, rfq.id, stillOpen.body.version);
  check('the quote uploaded before the deadline was still read after it', lateRead.status === 'extracted', `version ${lateRead.version} ${lateRead.status}`);

  section('Audit log');
  const verify = (await call(manager.token, 'GET', '/audit/verify')).body;
  check('the hash chain verifies', verify.ok === true, `${verify.entries} entries`);
  const entries = (await call(manager.token, 'GET', `/audit?rfqId=${rfq.id}&limit=500`)).body.entries;
  const actions = new Set(entries.map((e) => e.action));
  const wanted = ['rfq.created', 'approval.requested', 'rfq.status_changed', 'invitation.created', 'quote.submitted', 'quote.field_corrected', 'quote.confirmed', 'rfq.reminder_sent'];
  check('state changes and approvals of this RFQ are in the log', wanted.every((a) => actions.has(a)), wanted.filter((a) => !actions.has(a)).join(', ') || `${entries.length} entries`);
  const seqs = entries.map((e) => e.seq);
  check('entries are numbered in order, with no duplicates', seqs.every((s, i) => i === 0 || s < seqs[i - 1]) && new Set(seqs).size === seqs.length);
  const buyerAudit = await call(buyer.token, 'GET', '/audit');
  check('only a manager can read the log', buyerAudit.status === 403);

  if (!KEEP) {
    await call(buyer.token, 'POST', '/dev/clock/reset');
    await call(buyer.token, 'POST', '/dev/reset');
    console.log('\nClock and demo data are back to their starting state. Use --keep to leave them as tested.');
  }
  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) FAILED.`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(`\nStopped: ${err.message}`);
  process.exitCode = 1;
});
