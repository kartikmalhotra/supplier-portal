import { createServer } from 'node:http';
import { pino } from 'pino';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createContext } from './context.js';
import { connectDatabase, ensureSchema } from './db.js';
import { isSeeded, seedDemoData } from './seed/seed.js';
import { HttpDocumentService } from './services/documentService.js';
import { Scheduler } from './services/scheduler.js';
import { attachWebSocket } from './ws.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const log = pino({ level: config.LOG_LEVEL, base: { service: 'api' } });

  const database = await connectDatabase(config.MONGO_URL, config.MONGO_DB);
  await ensureSchema(database);
  const ctx = await createContext({
    config,
    log,
    database,
    docsvc: new HttpDocumentService(config.DOCSVC_URL, config.DOCSVC_TOKEN, config.DOCSVC_TIMEOUT_MS),
  });

  if (config.DEMO_MODE && !(await isSeeded(ctx))) await seedDemoData(ctx);

  const scheduler = new Scheduler(ctx);
  const { app, routes } = createApp(ctx, scheduler);
  const server = createServer(app);
  const sockets = attachWebSocket(server, ctx);

  server.listen(config.PORT, () => {
    log.info({ port: config.PORT, routes: routes.length, demo: config.DEMO_MODE, jobs: config.RUN_JOBS }, 'api listening');
    if (config.RUN_JOBS) {
      scheduler.start();
      void scheduler.tick().catch((err) => log.error({ err }, 'first scheduler tick failed'));
    }
  });

  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, 'shutting down');
    sockets.close();
    server.close(() => {
      void scheduler
        .stop()
        .then(() => database.close())
        .finally(() => process.exit(0));
    });
    // Do not hang forever on a stuck connection.
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  // Configuration and start-up failures must be loud and fatal.
  console.error(err);
  process.exit(1);
});
