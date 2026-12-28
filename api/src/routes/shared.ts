import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { scopeOf } from '../auth/context.js';
import type { AppContext } from '../context.js';
import { notFound } from '../errors.js';
import { ANY_USER, STAFF, type PolicyRouter } from '../http/policy.js';
import { idParam, objectId, parse } from '../http/validate.js';
import { addComment, listThread, listThreads } from '../services/comments.js';
import { listNotifications } from '../services/notifications.js';
import { getFileForDownload } from '../services/quotes.js';
import { getPart, requirePart } from '../services/supplierPortal.js';

const vec3 = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);

const commentBody = z.object({
  partId: objectId,
  body: z.string().trim().min(1).max(2000),
  anchor: z
    .object({
      nodePath: z.string().min(1).max(500),
      localPosition: vec3,
      localNormal: vec3,
      modelPosition: vec3,
      modelVersion: z.string().min(1).max(100),
    })
    .optional(),
});

const modelQuery = z.object({ lod: z.enum(['preview', 'full']).default('full'), v: z.string().max(64).optional() });

/**
 * Routes both sides use. Each one resolves what the caller may see from its Scope, so the same URL
 * returns a supplier's own data to that supplier and 404 to any other.
 */
export function registerSharedRoutes(r: PolicyRouter, ctx: AppContext): void {
  /* ---- parts and 3D models ---- */
  r.get('/parts/:id', ANY_USER, 'Part requirement', async (req, res) => {
    res.json(await getPart(ctx, scopeOf(req.auth), idParam(req.params.id)));
  });

  r.get('/parts/:id/model', ANY_USER, 'Part model as GLB, by level of detail', async (req, res) => {
    const part = await requirePart(ctx, scopeOf(req.auth), idParam(req.params.id));
    const { lod, v } = parse(modelQuery, req.query);
    const entry = part.model.lods[lod] ?? part.model.lods.full;
    const file = path.join(ctx.config.ASSETS_DIR, 'models', path.basename(entry.file));
    const info = await stat(file).catch(() => null);
    if (!info) throw notFound('Model file');

    // A URL that names the current model version (?v=) always returns the same bytes, so the browser may keep
    // them for good. Any other URL (no version, or the version of an earlier revision) is checked with the
    // server every time, so nobody is shown an old model after a part is revised. Never cached by a proxy.
    const etag = `"${part.model.version}-${lod}"`;
    const pinned = v === part.model.version;
    res.set({ ETag: etag, 'Cache-Control': pinned ? 'private, max-age=31536000, immutable' : 'private, no-cache' });
    if (req.get('if-none-match') === etag) {
      res.status(304).end();
      return;
    }
    res.set({ 'Content-Type': 'model/gltf-binary', 'Content-Length': String(info.size) });
    await pipeline(createReadStream(file), res);
  });

  /* ---- pinned comments ---- */
  r.get('/rfqs/:rfqId/threads', STAFF, 'One comment thread per invited supplier', async (req, res) => {
    res.json(await listThreads(ctx, idParam(req.params.rfqId)));
  });

  r.get('/rfqs/:rfqId/threads/:supplierId/comments', ANY_USER, 'Comments of one supplier thread', async (req, res) => {
    res.json(await listThread(ctx, req.auth, idParam(req.params.rfqId), idParam(req.params.supplierId)));
  });

  r.post('/rfqs/:rfqId/threads/:supplierId/comments', ANY_USER, 'Add a comment, optionally pinned to the model', async (req, res) => {
    const comment = await addComment(ctx, req.auth, idParam(req.params.rfqId), idParam(req.params.supplierId), parse(commentBody, req.body));
    res.status(201).json(comment);
  });

  /* ---- files ---- */
  r.get('/files/:id/download', ANY_USER, 'Download an uploaded workbook', async (req, res) => {
    const file = await getFileForDownload(ctx, scopeOf(req.auth), idParam(req.params.id));
    res.set({
      'Content-Type': file.mime,
      'Content-Length': String(file.bytes),
      // RFC 5987 form keeps non-ASCII names intact; the plain form is the fallback.
      'Content-Disposition': `attachment; filename="quote.xlsx"; filename*=UTF-8''${encodeURIComponent(file.originalName)}`,
      'Cache-Control': 'private, no-store',
    });
    await pipeline(ctx.files.stream(file.storageKey), res);
  });

  r.get('/templates/cost-breakdown', ANY_USER, 'The cost breakdown template workbook', async (_req, res) => {
    const file = path.join(ctx.config.SAMPLES_DIR, 'cost-breakdown-template.xlsx');
    const info = await stat(file).catch(() => null);
    if (!info) throw notFound('Template');
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Length': String(info.size),
      'Content-Disposition': 'attachment; filename="cost-breakdown-template.xlsx"',
    });
    await pipeline(createReadStream(file), res);
  });

  /* ---- notifications and time ---- */
  r.get('/notifications', ANY_USER, 'Recent notifications for the caller', async (req, res) => {
    res.json(await listNotifications(ctx, req.auth));
  });

  r.get('/clock', ANY_USER, 'Business time as the server sees it', (_req, res) => {
    res.json({ now: ctx.clock.now(), offsetMs: ctx.clock.offset, simulationEnabled: ctx.clock.simulationEnabled });
  });
}
