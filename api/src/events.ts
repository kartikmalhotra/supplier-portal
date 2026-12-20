import { EventEmitter } from 'node:events';

/**
 * In-process change notifications that feed the WebSocket hub.
 *
 * An event carries ids and an audience, never business figures. Clients react by refetching
 * through the REST API, which applies the same authorisation as any other read.
 * With more than one API replica this bus is replaced by MongoDB change streams (see the design document).
 */
export type PortalEventType =
  | 'rfq.updated'
  | 'quote.updated'
  | 'comment.created'
  | 'approval.updated'
  | 'supplier.updated'
  | 'notification.created'
  | 'clock.changed'
  | 'data.reset';

export interface Audience {
  /** Buyers and managers. */
  staff: boolean;
  /** Supplier companies whose users may learn that this happened. */
  supplierIds: string[];
}

export interface PortalEvent {
  type: PortalEventType;
  audience: Audience;
  rfqId?: string;
  supplierId?: string;
  approvalId?: string;
  quoteVersionId?: string;
}

export class EventBus {
  private readonly emitter = new EventEmitter();

  publish(event: PortalEvent): void {
    this.emitter.emit('event', event);
  }

  /** For events with no tenant data at all, such as a clock change. */
  publishToAll(type: PortalEventType): void {
    this.emitter.emit('broadcast', type);
  }

  onEvent(listener: (event: PortalEvent) => void): () => void {
    this.emitter.on('event', listener);
    return () => this.emitter.off('event', listener);
  }

  onBroadcast(listener: (type: PortalEventType) => void): () => void {
    this.emitter.on('broadcast', listener);
    return () => this.emitter.off('broadcast', listener);
  }
}
