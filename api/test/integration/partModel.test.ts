import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorld, id, type World } from '../helpers.js';

/**
 * How long a browser may keep a 3D model. A model is megabytes, so it should be fetched once; but a part
 * gets new revisions, and a browser must never go on showing the old geometry from its cache.
 */
describe('3D model download: caching', () => {
  let world: World;
  let url: string;
  beforeAll(async () => {
    world = await createWorld();
    url = `/api/parts/${id(world.part)}/model`;
  });
  afterAll(() => world.close());

  it('may be kept for good under an address that names the current model version', async () => {
    const res = await world.as('buyer').get(`${url}?lod=preview&v=${world.part.model.version}`).expect(200);
    expect(res.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(res.headers.etag).toBe(`"${world.part.model.version}-preview"`);
  });

  it('is checked with the server every time under an address without a version, or with an earlier one', async () => {
    for (const address of [`${url}?lod=full`, `${url}?lod=full&v=an-earlier-revision`]) {
      const res = await world.as('buyer').get(address).expect(200);
      expect(res.headers['cache-control']).toBe('private, no-cache');
      // Unchanged since the browser last asked: no bytes are sent again.
      const again = await world.as('buyer').get(address).set('If-None-Match', String(res.headers.etag)).expect(304);
      expect(again.headers['cache-control']).toBe('private, no-cache');
    }
  });

  it('a new revision of the model is served at once to a browser that still asks for the old one', async () => {
    const before = await world.as('buyer').get(`${url}?lod=full`).expect(200);
    await world.ctx.c.parts.updateOne({ _id: world.part._id }, { $set: { 'model.version': 'testmodel2' } });
    try {
      // The address the browser used before the revision no longer counts as permanent...
      const stale = await world.as('buyer').get(`${url}?lod=full&v=${world.part.model.version}`).set('If-None-Match', String(before.headers.etag)).expect(200);
      expect(stale.headers['cache-control']).toBe('private, no-cache');
      expect(stale.headers.etag).toBe('"testmodel2-full"');
      // ...and the new one does.
      const current = await world.as('buyer').get(`${url}?lod=full&v=testmodel2`).expect(200);
      expect(current.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    } finally {
      await world.ctx.c.parts.updateOne({ _id: world.part._id }, { $set: { 'model.version': world.part.model.version } });
    }
  });
});
