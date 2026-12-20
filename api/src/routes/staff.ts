import { z } from 'zod';
import type { AppContext } from '../context.js';
import { MONEY_FIELDS } from '../domain/quoteMath.js';
import { SUPPLIER_EVENTS } from '../domain/supplierStateMachine.js';
import { BUYER, MANAGER, STAFF, type PolicyRouter } from '../http/policy.js';
import { currencyCode, idParam, objectId, parse } from '../http/validate.js';
import { decideApproval, listApprovals } from '../services/approvals.js';
import { recommendAward } from '../services/awards.js';
import { confirmQuote, getComparison, listVersionsForStaff, reviewField } from '../services/quotes.js';
import { closeRfq, createRfq, getRfqDetail, listRfqs, reviseRfq, sendRfq, setBidList, submitBidList } from '../services/rfqs.js';
import { listParts } from '../services/supplierPortal.js';
import { listSuppliers, transitionSupplier } from '../services/suppliers.js';

const transitionBody = z.object({
  event: z.enum(SUPPLIER_EVENTS),
  reason: z.string().trim().max(500).optional(),
});

const createRfqBody = z.object({
  partId: objectId,
  title: z.string().trim().max(200).optional(),
  currency: currencyCode,
  quantity: z.number().int().positive().max(100_000_000).default(1),
  deadline: z.coerce.date().optional(),
  supplierIds: z.array(objectId).max(50),
  submit: z.boolean().default(false),
});

const bidListBody = z.object({ supplierIds: z.array(objectId).max(50) });

const decisionBody = z.object({
  decision: z.enum(['approve', 'reject']),
  comment: z.string().trim().max(1000).optional(),
});

const reviewBody = z.object({
  target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('currency') }),
    z.object({ kind: z.literal('money'), partNumber: z.string().min(1).max(100), field: z.enum(MONEY_FIELDS) }),
  ]),
  action: z.enum(['correct', 'accept', 'clear']),
  value: z.union([z.number(), z.string().max(10)]).optional(),
  note: z.string().trim().max(500).optional(),
});

const awardBody = z.object({
  allocations: z
    .array(z.object({ supplierId: objectId, sharePct: z.number().int().min(1).max(100) }))
    .min(1)
    .max(8),
  rationale: z.string().trim().min(1).max(2000),
});

const approvalsQuery = z.object({ status: z.enum(['pending', 'approved', 'rejected', 'withdrawn']).optional() });

/** Buyer and manager workspace. No supplier role appears in this file. */
export function registerStaffRoutes(r: PolicyRouter, ctx: AppContext): void {
  /* ---- suppliers ---- */
  r.get('/suppliers', STAFF, 'List suppliers with their state', async (req, res) => {
    res.json(await listSuppliers(ctx, req.auth.role));
  });

  r.post('/suppliers/:id/transitions', MANAGER, 'Fire a supplier state machine event', async (req, res) => {
    const body = parse(transitionBody, req.body);
    res.json(await transitionSupplier(ctx, req.auth, idParam(req.params.id), body.event, body.reason));
  });

  /* ---- parts ---- */
  r.get('/parts', STAFF, 'Part requirements available for an RFQ', async (_req, res) => {
    res.json(await listParts(ctx));
  });

  /* ---- RFQ life cycle ---- */
  r.get('/rfqs', STAFF, 'RFQ list', async (_req, res) => {
    res.json(await listRfqs(ctx));
  });

  r.post('/rfqs', BUYER, 'Create an RFQ, optionally requesting bid list approval in the same step', async (req, res) => {
    res.status(201).json(await createRfq(ctx, req.auth, parse(createRfqBody, req.body)));
  });

  r.get('/rfqs/:id', STAFF, 'RFQ with bid list, approvals and award', async (req, res) => {
    res.json(await getRfqDetail(ctx, idParam(req.params.id), req.auth.role));
  });

  r.put('/rfqs/:id/bid-list', BUYER, 'Replace the bid list of a draft RFQ', async (req, res) => {
    res.json(await setBidList(ctx, req.auth, idParam(req.params.id), parse(bidListBody, req.body).supplierIds));
  });

  r.post('/rfqs/:id/submit', BUYER, 'Request manager approval of the bid list', async (req, res) => {
    res.json(await submitBidList(ctx, req.auth, idParam(req.params.id)));
  });

  r.post('/rfqs/:id/revise', BUYER, 'Pull the RFQ back to draft', async (req, res) => {
    res.json(await reviseRfq(ctx, req.auth, idParam(req.params.id)));
  });

  r.post('/rfqs/:id/send', BUYER, 'Send an approved RFQ to the bid list', async (req, res) => {
    res.json(await sendRfq(ctx, req.auth, idParam(req.params.id)));
  });

  r.post('/rfqs/:id/close', BUYER, 'Close a sent RFQ before its deadline', async (req, res) => {
    const id = idParam(req.params.id);
    await closeRfq(ctx, id, { kind: 'buyer', auth: req.auth });
    res.json(await getRfqDetail(ctx, id, req.auth.role));
  });

  /* ---- quotes: comparison and buyer review ---- */
  r.get('/rfqs/:id/comparison', STAFF, 'Side-by-side quotes of the invited suppliers', async (req, res) => {
    res.json(await getComparison(ctx, idParam(req.params.id)));
  });

  r.get('/rfqs/:id/suppliers/:supplierId/quote-versions', STAFF, 'Every version one supplier submitted', async (req, res) => {
    res.json(await listVersionsForStaff(ctx, idParam(req.params.id), idParam(req.params.supplierId)));
  });

  r.patch('/quote-versions/:id/review', BUYER, 'Correct, accept or clear one extracted figure', async (req, res) => {
    res.json(await reviewField(ctx, req.auth, idParam(req.params.id), parse(reviewBody, req.body)));
  });

  r.post('/quote-versions/:id/confirm', BUYER, 'Confirm every figure of a quote', async (req, res) => {
    res.json(await confirmQuote(ctx, req.auth, idParam(req.params.id)));
  });

  /* ---- award ---- */
  r.post('/rfqs/:id/award', BUYER, 'Recommend a winner or a share-of-business split', async (req, res) => {
    const id = idParam(req.params.id);
    await recommendAward(ctx, req.auth, id, parse(awardBody, req.body));
    res.status(201).json(await getRfqDetail(ctx, id, req.auth.role));
  });

  /* ---- approvals ---- */
  r.get('/approvals', STAFF, 'Approval requests', async (req, res) => {
    res.json(await listApprovals(ctx, parse(approvalsQuery, req.query).status));
  });

  r.post('/approvals/:id/decision', MANAGER, 'Approve or reject', async (req, res) => {
    const body = parse(decisionBody, req.body);
    await decideApproval(ctx, req.auth, idParam(req.params.id), body.decision, body.comment);
    res.json({ ok: true });
  });
}
