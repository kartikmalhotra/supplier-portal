import type { Response } from 'express';
import type { AppContext } from '../context.js';
import { actorOf } from '../auth/context.js';
import type { AuthedRequest } from './policy.js';

/**
 * Second line of supplier isolation, independent of the first.
 *
 * The first line is the scoped queries in the services. This guard assumes one of them is wrong:
 * before any JSON leaves for a supplier user it scans the payload, and if it finds another
 * supplier's id it blocks the response, logs it and records a security event.
 *
 * It works because supplier-facing payloads never need a foreign supplier id. If a future feature
 * does, the guard fails loudly in tests instead of leaking quietly in production.
 */
const SINGLE_KEYS = new Set(['supplierId']);
const LIST_KEYS = new Set(['supplierIds']);

/** Returns the first supplier id in `payload` that is not `own`, or null. */
export function findForeignSupplierId(payload: unknown, own: string): string | null {
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const found = findForeignSupplierId(item, own);
      if (found) return found;
    }
    return null;
  }
  if (payload === null || typeof payload !== 'object') return null;
  for (const [key, value] of Object.entries(payload)) {
    if (SINGLE_KEYS.has(key) && typeof value === 'string' && value !== own) return value;
    if (LIST_KEYS.has(key) && Array.isArray(value)) {
      const foreign = value.find((v) => typeof v === 'string' && v !== own);
      if (typeof foreign === 'string') return foreign;
    }
    const found = findForeignSupplierId(value, own);
    if (found) return found;
  }
  return null;
}

export function installEgressGuard(ctx: AppContext, req: AuthedRequest, res: Response): void {
  const own = req.auth.supplierId?.toHexString();
  if (!own) return;
  const send = res.json.bind(res);
  res.json = (body?: unknown) => {
    // Normalise first so that ObjectIds and dates are scanned in the form they are sent.
    const plain: unknown = body === undefined ? body : JSON.parse(JSON.stringify(body));
    const foreign = findForeignSupplierId(plain, own);
    if (!foreign) return send(plain);

    ctx.log.error({ path: req.path, supplierId: own, foreign }, 'egress guard blocked a response');
    void ctx.audit
      .transaction(async (tx) => {
        tx.audit({
          actor: actorOf(req.auth),
          action: 'security.egress_blocked',
          entity: { type: 'route', id: `${req.method} ${req.route?.path ?? req.path}` },
          supplierId: own,
          data: { foreignSupplierId: foreign },
        });
      })
      .catch((err) => ctx.log.error({ err }, 'could not record egress block'));
    res.status(500);
    return send({ error: { code: 'ISOLATION_GUARD', message: 'The response was blocked by the supplier isolation guard.' } });
  };
}
