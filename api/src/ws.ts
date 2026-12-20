import type { Server } from 'node:http';
import { ObjectId } from 'mongodb';
import { WebSocket, WebSocketServer } from 'ws';
import type { AppContext } from './context.js';
import type { PortalEvent } from './events.js';

/**
 * Live updates. The socket is a doorbell, not a data channel: it says "RFQ x changed" and the browser
 * refetches through the REST API, where authorisation already lives. No figure, name or comment text
 * ever travels over it.
 *
 * Isolation still applies to the doorbell itself. Knowing that a competitor just uploaded is
 * information, so every event names its audience and the hub delivers to nobody else.
 */
interface Client {
  socket: WebSocket;
  staff: boolean;
  supplierId: string | null;
  alive: boolean;
}

const AUTH_TIMEOUT_MS = 5_000;
const HEARTBEAT_MS = 30_000;

export function attachWebSocket(server: Server, ctx: AppContext): { close: () => void; clientCount: () => number } {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4_096 });
  const clients = new Set<Client>();

  wss.on('connection', (socket) => {
    let client: Client | null = null;
    // Browsers cannot set headers on a WebSocket, and a token in the URL would end up in access logs.
    // So the first message authenticates the connection, and a connection that stays silent is dropped.
    const authTimer = setTimeout(() => socket.close(4401, 'authentication timeout'), AUTH_TIMEOUT_MS);

    socket.on('message', (raw) => {
      if (client) return;
      void authenticate(ctx, raw.toString())
        .then((identity) => {
          clearTimeout(authTimer);
          client = { socket, alive: true, ...identity };
          clients.add(client);
          socket.send(JSON.stringify({ type: 'ready' }));
        })
        .catch(() => socket.close(4401, 'unauthorized'));
    });
    socket.on('pong', () => {
      if (client) client.alive = true;
    });
    socket.on('close', () => {
      clearTimeout(authTimer);
      if (client) clients.delete(client);
    });
    socket.on('error', () => undefined);
  });

  const deliver = (event: PortalEvent): void => {
    const message = JSON.stringify({
      type: event.type,
      rfqId: event.rfqId ?? null,
      supplierId: event.supplierId ?? null,
      approvalId: event.approvalId ?? null,
      quoteVersionId: event.quoteVersionId ?? null,
    });
    for (const client of clients) {
      if (client.socket.readyState === WebSocket.OPEN && mayReceive(client, event)) client.socket.send(message);
    }
  };
  const stopEvents = ctx.events.onEvent(deliver);
  const stopBroadcasts = ctx.events.onBroadcast((type) => {
    const message = JSON.stringify({ type });
    for (const client of clients) if (client.socket.readyState === WebSocket.OPEN) client.socket.send(message);
  });

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.alive) {
        client.socket.terminate();
        clients.delete(client);
        continue;
      }
      client.alive = false;
      client.socket.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  return {
    clientCount: () => clients.size,
    close: () => {
      clearInterval(heartbeat);
      stopEvents();
      stopBroadcasts();
      for (const client of clients) client.socket.terminate();
      wss.close();
    },
  };
}

/** Exported for the isolation tests. */
export function mayReceive(client: Pick<Client, 'staff' | 'supplierId'>, event: PortalEvent): boolean {
  if (client.staff) return event.audience.staff;
  if (!client.supplierId || !event.audience.supplierIds.includes(client.supplierId)) return false;
  // Belt and braces: an event about one supplier never reaches another, whatever its audience says.
  return !event.supplierId || event.supplierId === client.supplierId;
}

async function authenticate(ctx: AppContext, raw: string): Promise<{ staff: boolean; supplierId: string | null }> {
  const message: unknown = JSON.parse(raw);
  if (typeof message !== 'object' || message === null) throw new Error('bad message');
  const { type, token } = message as { type?: unknown; token?: unknown };
  if (type !== 'auth' || typeof token !== 'string') throw new Error('bad message');
  const userId = await ctx.tokens.verify(token);
  const user = ObjectId.isValid(userId) ? await ctx.c.users.findOne({ _id: new ObjectId(userId), active: true }) : null;
  if (!user) throw new Error('unknown user');
  if (user.role === 'supplier' && !user.supplierId) throw new Error('supplier user without supplier');
  return { staff: user.role !== 'supplier', supplierId: user.supplierId?.toHexString() ?? null };
}
