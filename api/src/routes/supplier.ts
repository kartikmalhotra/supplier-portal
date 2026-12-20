import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import multer from 'multer';
import { scopeOf } from '../auth/context.js';
import type { AppContext } from '../context.js';
import { AppError, badRequest } from '../errors.js';
import { SUPPLIER, type AuthedRequest, type PolicyRouter } from '../http/policy.js';
import { idParam } from '../http/validate.js';
import { listOwnVersions, precheckUpload, submitQuote } from '../services/quotes.js';
import { getInvitation, listInvitations } from '../services/supplierPortal.js';

/**
 * Supplier workspace. No route here takes a supplier id: the supplier is the one on the caller's
 * account, read from the database when the request was authenticated.
 */
export function registerSupplierRoutes(r: PolicyRouter, ctx: AppContext): void {
  r.get('/supplier/invitations', SUPPLIER, 'RFQs this supplier was invited to', async (req, res) => {
    res.json(await listInvitations(ctx, scopeOf(req.auth)));
  });

  r.get('/supplier/invitations/:rfqId', SUPPLIER, 'One invitation', async (req, res) => {
    res.json(await getInvitation(ctx, scopeOf(req.auth), idParam(req.params.rfqId)));
  });

  r.get('/supplier/invitations/:rfqId/quotes', SUPPLIER, 'Own quote versions with extraction status', async (req, res) => {
    res.json(await listOwnVersions(ctx, scopeOf(req.auth), idParam(req.params.rfqId)));
  });

  /*
   * Upload. The order of the middleware matters:
   *   1. authenticate and authorise (PolicyRouter)       - no anonymous caller makes the server read a body
   *   2. precheck: invitation exists, RFQ open, stamp the arrival time - a closed RFQ is refused before the body is read
   *   3. multer streams the file to a temporary path on disk, enforcing the size limit
   *   4. the handler stores the file and inserts the new version; the answer is 202 because extraction runs later
   */
  const precheck: RequestHandler = async (req, res, next) => {
    res.locals.arrivedAt = await precheckUpload(ctx, (req as AuthedRequest).auth, idParam(req.params.rfqId));
    next();
  };

  const upload = multer({
    storage: multer.diskStorage({
      destination: ctx.files.tmpDir,
      filename: (_req, _file, done) => done(null, randomUUID()),
    }),
    limits: { fileSize: ctx.config.MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 4 },
    // Supplier file names are often not ASCII (the portal serves CJK users); read them as UTF-8.
    defParamCharset: 'utf8',
    fileFilter: (_req, file, done) => {
      if (/\.xlsx$/i.test(file.originalname)) done(null, true);
      else done(new AppError(400, 'UNSUPPORTED_FILE_TYPE', 'Upload the cost breakdown as an Excel workbook (.xlsx).'));
    },
  }).single('file');

  r.post(
    '/supplier/invitations/:rfqId/quotes',
    SUPPLIER,
    'Upload a cost breakdown workbook as a new quote version',
    async (req, res) => {
      if (!req.file) throw badRequest('FILE_REQUIRED', 'Attach the workbook in the "file" field.');
      const view = await submitQuote(ctx, req.auth, idParam(req.params.rfqId), {
        tmpPath: req.file.path,
        originalName: req.file.originalname,
        arrivedAt: res.locals.arrivedAt as Date,
      });
      res.status(202).json(view);
    },
    { after: [precheck, upload] },
  );
}
