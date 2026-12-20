import type { Collection } from 'mongodb';
import { badRequest, forbidden } from './errors.js';
import type { SettingDoc } from './types.js';

/**
 * Business time. Deadlines, reminders, time limits and audit timestamps read this clock.
 * Operational timing (retry backoff, token expiry) reads wall time instead.
 *
 * With ENABLE_SIM_CLOCK the clock can be moved forward so a reviewer can cross a deadline without
 * waiting. The offset lives in MongoDB so that every process shares it and it survives restarts.
 */
export class Clock {
  private offsetMs = 0;

  constructor(
    private readonly settings: Collection<SettingDoc>,
    readonly simulationEnabled: boolean,
  ) {}

  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }

  get offset(): number {
    return this.offsetMs;
  }

  /** Reloads the shared offset. Called at start and at each scheduler tick. */
  async load(): Promise<void> {
    if (!this.simulationEnabled) return;
    const doc = await this.settings.findOne({ _id: 'clock' });
    this.offsetMs = typeof doc?.value === 'number' ? doc.value : 0;
  }

  async advance(ms: number): Promise<Date> {
    this.assertEnabled();
    if (!Number.isFinite(ms) || ms <= 0) throw badRequest('CLOCK_FORWARD_ONLY', 'The simulated clock only moves forward.');
    await this.persist(this.offsetMs + ms);
    return this.now();
  }

  async reset(): Promise<Date> {
    this.assertEnabled();
    await this.persist(0);
    return this.now();
  }

  private async persist(offset: number): Promise<void> {
    await this.settings.updateOne({ _id: 'clock' }, { $set: { value: offset } }, { upsert: true });
    this.offsetMs = offset;
  }

  private assertEnabled(): void {
    if (!this.simulationEnabled) throw forbidden('SIM_CLOCK_DISABLED', 'The simulated clock is disabled on this deployment.');
  }
}
