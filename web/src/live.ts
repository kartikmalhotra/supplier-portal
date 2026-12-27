import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { create } from 'zustand';
import { keys, tokenStore } from './api';

/**
 * Live updates. The socket is a doorbell: a message says "RFQ x changed", never what changed.
 * The handler below marks the matching cached reads as stale, and they are fetched again through
 * the REST API, where authorisation lives. So a supplier's socket can never carry another
 * supplier's figures, and a missed message costs a stale screen, not wrong data.
 */
export type LiveStatus = 'connecting' | 'live' | 'offline';

export const useLiveStatus = create<{ status: LiveStatus }>(() => ({ status: 'connecting' }));

interface LiveMessage {
  type: string;
  rfqId?: string | null;
  supplierId?: string | null;
}

export function applyEvent(qc: QueryClient, msg: LiveMessage): void {
  const stale = (queryKey: readonly unknown[]) => void qc.invalidateQueries({ queryKey });
  const rfqId = msg.rfqId ?? null;
  switch (msg.type) {
    case 'rfq.updated':
      stale(keys.rfqs);
      stale(keys.invitations);
      stale(keys.approvals);
      if (rfqId) {
        stale(keys.rfq(rfqId));
        stale(keys.invitation(rfqId));
        stale(keys.comparison(rfqId));
        stale(keys.threads(rfqId));
      }
      break;
    case 'quote.updated':
      stale(keys.rfqs);
      stale(keys.invitations);
      if (rfqId) {
        stale(keys.comparison(rfqId));
        stale(keys.ownQuotes(rfqId));
        stale(keys.rfq(rfqId));
        stale(keys.invitation(rfqId));
      }
      break;
    case 'comment.created':
      if (rfqId) {
        stale(keys.threads(rfqId));
        if (msg.supplierId) stale(keys.thread(rfqId, msg.supplierId));
      }
      break;
    case 'approval.updated':
      stale(keys.approvals);
      stale(keys.rfqs);
      if (rfqId) stale(keys.rfq(rfqId));
      break;
    case 'supplier.updated':
      stale(keys.suppliers);
      stale(keys.me);
      stale(['rfq']);
      break;
    case 'notification.created':
      stale(['notifications']);
      break;
    case 'clock.changed':
    case 'data.reset':
      void qc.invalidateQueries();
      break;
    default:
      break;
  }
}

/** Opens the socket for the signed-in user and keeps it open, backing off from 2 s to 15 s between attempts. */
export function useLiveUpdates(enabled: boolean): void {
  const qc = useQueryClient();
  useEffect(() => {
    if (!enabled) return undefined;
    let socket: WebSocket | null = null;
    let failures = 0;
    let timer: number | undefined;
    let stopped = false;

    const connect = (): void => {
      const token = tokenStore.get();
      if (!token || stopped) return;
      useLiveStatus.setState({ status: failures === 0 ? 'connecting' : 'offline' });
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
      socket = ws;
      // The token goes in the first message, not in the URL, so it never lands in a proxy log.
      ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token }));
      ws.onmessage = (event) => {
        let msg: LiveMessage;
        try {
          msg = JSON.parse(String(event.data)) as LiveMessage;
        } catch {
          return;
        }
        if (msg.type === 'ready') {
          // Anything may have changed while the socket was down: refresh whatever is on screen.
          if (failures > 0) void qc.invalidateQueries();
          failures = 0;
          useLiveStatus.setState({ status: 'live' });
          return;
        }
        applyEvent(qc, msg);
      };
      ws.onerror = () => ws.close();
      ws.onclose = () => {
        if (stopped) return;
        failures += 1;
        useLiveStatus.setState({ status: 'offline' });
        timer = window.setTimeout(connect, Math.min(15_000, 1_000 * 2 ** Math.min(failures, 4)));
      };
    };

    connect();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      socket?.close();
      useLiveStatus.setState({ status: 'connecting' });
    };
  }, [enabled, qc]);
}

/**
 * While the socket is down, screens that show something in motion (an upload being read) fall back
 * to asking every few seconds. With the socket up they do not poll at all.
 */
export function usePollWhenOffline(active: boolean, ms = 3_000): number | false {
  const status = useLiveStatus((s) => s.status);
  return active && status !== 'live' ? ms : false;
}
