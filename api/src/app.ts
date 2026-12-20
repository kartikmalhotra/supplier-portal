import { randomUUID } from 'node:crypto';
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from 'express';
import helmet from 'helmet';
import multer from 'multer';
import type { AppContext } from './context.js';
import { AppError, notFound } from './errors.js';
import { PolicyRouter, type AuthedRequest, type RouteEntry } from './http/policy.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerSharedRoutes } from './routes/shared.js';
import { registerStaffRoutes } from './routes/staff.js';
import { registerSupplierRoutes } from './routes/supplier.js';
import type { Scheduler } from './services/scheduler.js';

export interface App {
  app: Express;
  /** Every route with its access rule. The policy tests iterate over this table. */
  routes: RouteEntry[];
}

export function createApp(ctx: AppContext, scheduler: Scheduler): App {
  const app = express();
  app.disable('x-powered-by');
  // One reverse proxy (nginx) sits in front; take the client address from its header.
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(requestLog(ctx));
  app.use('/api', express.json({ limit: '100kb' }));

  const policy = new PolicyRouter(ctx);
  policy.public('get', '/health', 'Liveness and dependency check', async (_req, res) => {
    const [mongo, docsvc] = await Promise.all([
      ctx.database.db.command({ ping: 1 }).then(() => true, () => false),
      ctx.docsvc.healthy(),
    ]);
    // The document service being down is not an API outage: uploads are still accepted and queued.
    res.status(mongo ? 200 : 503).json({ status: mongo ? 'ok' : 'degraded', mongo, docsvc, time: ctx.clock.now() });
  });
  registerAuthRoutes(policy, ctx);
  registerStaffRoutes(policy, ctx);
  registerSupplierRoutes(policy, ctx);
  registerSharedRoutes(policy, ctx);
  registerAdminRoutes(policy, ctx, scheduler);

  app.use('/api', policy.router);
  app.use('/api', () => {
    throw notFound('Route');
  });
  app.use(errorHandler(ctx));
  return { app, routes: policy.entries };
}

function requestLog(ctx: AppContext): RequestHandler {
  return (req, res, next) => {
    const id = req.get('x-request-id')?.slice(0, 64) || randomUUID();
    const started = process.hrtime.bigint();
    res.set('x-request-id', id);
    res.locals.requestId = id;
    res.on('finish', () => {
      if (req.path === '/api/health') return;
      const auth = (req as Partial<AuthedRequest>).auth;
      ctx.log.info(
        {
          requestId: id,
          method: req.method,
          // The matched pattern, not the raw URL: ids stay out of aggregated logs.
          route: req.route ? `${req.baseUrl}${String(req.route.path)}` : req.path,
          status: res.statusCode,
          ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
          ...(auth ? { userId: auth.userId.toHexString(), role: auth.role, supplierId: auth.supplierId?.toHexString() } : {}),
        },
        'request',
      );
    });
    next();
  };
}

function errorHandler(ctx: AppContext): ErrorRequestHandler {
  return (err: unknown, _req, res, _next) => {
    const requestId = res.locals.requestId as string | undefined;
    if (res.headersSent) {
      res.end();
      return;
    }
    if (err instanceof AppError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
      return;
    }
    if (err instanceof multer.MulterError) {
      const tooLarge = err.code === 'LIMIT_FILE_SIZE';
      res.status(tooLarge ? 413 : 400).json({
        error: {
          code: tooLarge ? 'FILE_TOO_LARGE' : 'UPLOAD_REJECTED',
          message: tooLarge ? `The file is larger than ${ctx.config.MAX_UPLOAD_MB} MB.` : 'The upload could not be read.',
        },
      });
      return;
    }
    if (isBodyParserError(err)) {
      res.status(err.status).json({ error: { code: err.status === 413 ? 'BODY_TOO_LARGE' : 'INVALID_JSON', message: 'The request body could not be read.' } });
      return;
    }
    // Anything else is a bug. The client gets a reference, the log gets the stack.
    ctx.log.error({ err, requestId }, 'unhandled error');
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong on our side.', details: { requestId } } });
  };
}

function isBodyParserError(err: unknown): err is { status: number; type: string } {
  return typeof err === 'object' && err !== null && 'type' in err && 'status' in err && typeof (err as { status: unknown }).status === 'number';
}
