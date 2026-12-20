import { ObjectId } from 'mongodb';
import type { AuthContext } from '../auth/context.js';
import type { AppContext } from '../context.js';
import type { NotificationDoc, Role } from '../types.js';
import type { Tx } from './audit.js';
import { hex } from './common.js';

/**
 * Notifications are written in the same transaction as the change that causes them (an outbox).
 * Part C shows them in the portal and logs them; production adds a relay that sends each row
 * through the client's SMTP server and marks it delivered.
 */
type NewNotification = Pick<NotificationDoc, 'type' | 'params'> & { rfqId?: ObjectId } & (
    | { supplierId: ObjectId }
    | { role: Role }
  );

export async function notify(ctx: AppContext, tx: Tx, input: NewNotification): Promise<void> {
  const doc: NotificationDoc = { _id: new ObjectId(), createdAt: ctx.clock.now(), ...input };
  await ctx.c.notifications.insertOne(doc, { session: tx.session });
  tx.afterCommit(() => {
    ctx.log.info({ type: doc.type, to: 'supplierId' in input ? hex(input.supplierId) : input.role, params: doc.params }, 'notification queued');
    ctx.events.publish({
      type: 'notification.created',
      audience: 'supplierId' in input ? { staff: false, supplierIds: [hex(input.supplierId)] } : { staff: true, supplierIds: [] },
      ...(doc.rfqId ? { rfqId: hex(doc.rfqId) } : {}),
    });
  });
}

export async function listNotifications(ctx: AppContext, auth: AuthContext) {
  const filter = auth.supplierId ? { supplierId: auth.supplierId } : { role: auth.role };
  const docs = await ctx.c.notifications.find(filter).sort({ createdAt: -1 }).limit(30).toArray();
  return docs.map((n) => ({
    id: hex(n._id),
    type: n.type,
    rfqId: n.rfqId ? hex(n.rfqId) : null,
    params: n.params,
    createdAt: n.createdAt,
  }));
}
