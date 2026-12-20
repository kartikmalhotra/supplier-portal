import type { Logger } from 'pino';
import { TokenService } from './auth/tokens.js';
import { Clock } from './clock.js';
import type { Config } from './config.js';
import type { Collections, Database } from './db.js';
import type { BusinessCalendar } from './domain/workingDays.js';
import { EventBus } from './events.js';
import { AuditLog } from './services/audit.js';
import type { DocumentService } from './services/documentService.js';
import { LocalFileStore } from './services/fileStore.js';

/**
 * Everything a service needs, passed explicitly. There are no module-level singletons, so a test
 * builds its own context against its own database and a stub document service.
 */
export interface AppContext {
  config: Config;
  log: Logger;
  database: Database;
  c: Collections;
  clock: Clock;
  events: EventBus;
  audit: AuditLog;
  tokens: TokenService;
  files: LocalFileStore;
  docsvc: DocumentService;
  calendar: BusinessCalendar;
  /** Wakes the extraction runner after an upload. Set by the scheduler; a no-op until then. */
  kickJobs: () => void;
}

export async function createContext(deps: {
  config: Config;
  log: Logger;
  database: Database;
  docsvc: DocumentService;
}): Promise<AppContext> {
  const { config, log, database, docsvc } = deps;
  const clock = new Clock(database.c.settings, config.ENABLE_SIM_CLOCK);
  await clock.load();
  const files = new LocalFileStore(config.FILES_DIR);
  await files.init();
  return {
    config,
    log,
    database,
    c: database.c,
    clock,
    events: new EventBus(),
    audit: new AuditLog(database, clock, (err) => log.error({ err }, 'after-commit hook failed')),
    tokens: new TokenService(config.TOKEN_SECRET, config.TOKEN_TTL_HOURS),
    files,
    docsvc,
    calendar: { zone: config.BUSINESS_TIMEZONE, holidays: config.BUSINESS_HOLIDAYS },
    kickJobs: () => undefined,
  };
}
