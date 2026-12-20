// From a raw glTF export to the two levels of detail the portal serves.
//
//   node fetch-source.mjs && node optimize.mjs
//
// Writes  ../api/assets/models/cv-100-a.full.glb      what the viewer settles on
//         ../api/assets/models/cv-100-a.preview.glb   a small stand-in shown first on slow links
//         ../api/assets/models/manifest.json          sizes, triangle counts, version hash, attribution
//         ./REPORT.md                                 before and after
//
// One rule shapes the whole pipeline: after the first step, the set of nodes never changes.
//
// Step 1 turns every node that carries geometry into a "part": a named node with no geometry of its
// own, plus one child (the "holder", named <part>_mesh) that carries the mesh. Later steps only ever
// touch the holder. Quantisation, for instance, stores vertices as small integers and compensates
// with a scale and offset on the node that carries the mesh; that scale differs per level of detail.
// Because it lands on the holder, the part node above it keeps the original coordinate frame in every
// level of detail.
//
// That frame is what a comment pin is stored in, and part nodes are what the exploded view moves. So
// a pin placed on the preview sits on the same spot of the full model, and follows its part when the
// assembly is exploded. It also rules out the join/flatten/instance steps of a generic "optimize"
// preset, which merge nodes to save draw calls.
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { cloneDocument, dedup, meshopt, prune, quantize, reorder, simplify, textureCompress, weld } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';
import sharp from 'sharp';
import { SOURCE_COMMIT, SOURCE_URL } from './fetch-source.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = process.argv[2] ?? path.join(here, 'source', 'CarConcept.glb');
const OUT = path.resolve(here, '..', 'api', 'assets', 'models');

await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready, MeshoptSimplifier.ready]);
const io = new NodeIO()
  .registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder });

/* ------------------------------------------------------------------ measuring */

function measure(doc) {
  const root = doc.getRoot();
  let triangles = 0;
  let vertices = 0;
  let meshNodes = 0;
  for (const node of root.listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    meshNodes += 1;
    for (const prim of mesh.listPrimitives()) {
      const position = prim.getAttribute('POSITION');
      triangles += (prim.getIndices()?.getCount() ?? position.getCount()) / 3;
      vertices += position.getCount();
    }
  }
  const textureBytes = root.listTextures().reduce((sum, t) => sum + (t.getImage()?.byteLength ?? 0), 0);
  return {
    triangles: Math.round(triangles),
    vertices,
    nodes: root.listNodes().length,
    meshNodes,
    drawCalls: root.listNodes().reduce((sum, n) => sum + (n.getMesh()?.listPrimitives().length ?? 0), 0),
    materials: root.listMaterials().length,
    textures: root.listTextures().length,
    textureBytes,
  };
}

/* ------------------------------------------------------------------ step 1: prepare */

/** Model-specific clean-up, done once, before any level of detail is derived. */
function prepare(doc) {
  const root = doc.getRoot();

  // Paint variants are a showroom feature. The viewer shows one finish, so the unused materials go.
  for (const extension of root.listExtensionsUsed()) {
    if (extension.extensionName === 'KHR_materials_variants') extension.dispose();
  }

  // The sample carries Khronos and 3D Commerce logos (licence plate, tyre sidewalls). They are trade
  // marks, excluded from the model's CC-BY licence, so they are removed rather than redistributed.
  const byName = (name) => root.listMaterials().find((m) => m.getName() === name);
  const logo = byName('License')?.getBaseColorTexture();
  if (!logo) throw new Error('Expected the "License" material to carry the logo texture');
  for (const material of root.listMaterials()) {
    if (material.getBaseColorTexture() === logo) material.setBaseColorTexture(null).setBaseColorFactor([0.85, 0.85, 0.82, 1]);
    if (material.getEmissiveTexture() === logo) material.setEmissiveTexture(null);
  }
  const tyre = byName('Tireside');
  if (!tyre?.getBaseColorTexture()) throw new Error('Expected the "Tireside" material to carry the sidewall texture');
  tyre.setBaseColorTexture(null).setBaseColorFactor([0.03, 0.03, 0.03, 1]);

  // Every node gets a unique name made of letters, digits and underscores only. three.js keeps such
  // names unchanged when it loads the file, so a pin's node path means the same thing in this script,
  // in the database and in the browser.
  const seen = new Set();
  for (const node of root.listNodes()) {
    const parent = node.getParentNode();
    let name = (node.getName() || `${parent?.getName() ?? 'Node'}Tyre`).replace(/[^A-Za-z0-9_]/g, '');
    for (let n = 2; seen.has(name); n += 1) name = `${name.replace(/_\d+$/, '')}_${n}`;
    seen.add(name);
    node.setName(name);
  }

  // Parts and holders (see the top of this file). `extras.part` reaches the browser as userData.part.
  for (const node of root.listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    const holder = doc.createNode(`${node.getName()}_mesh`).setMesh(mesh);
    node.setMesh(null).addChild(holder).setExtras({ ...node.getExtras(), part: true });
  }
}

const isHolder = (node) => node.getName().endsWith('_mesh');
const holderOf = (part) => part.listChildren().find((child) => child.getName() === `${part.getName()}_mesh`);

/* ------------------------------------------------------------------ pins for the seed data */

const mul = (m, [x, y, z], w) => [
  m[0] * x + m[4] * y + m[8] * z + m[12] * w,
  m[1] * x + m[5] * y + m[9] * z + m[13] * w,
  m[2] * x + m[6] * y + m[10] * z + m[14] * w,
];
const unit = (v) => {
  const length = Math.hypot(...v) || 1;
  return v.map((c) => c / length);
};
const round = (v) => v.map((c) => Math.round(c * 1e5) / 1e5);

export function nodePath(node) {
  const names = [];
  for (let n = node; n; n = n.getParentNode()) names.unshift(n.getName());
  return names.join('/');
}

/** A real point on a named node's surface: the vertex that best satisfies `score`, with its normal. */
function surfacePoint(doc, nodeName, score) {
  const node = doc.getRoot().listNodes().find((n) => n.getName() === nodeName);
  const mesh = node && holderOf(node)?.getMesh();
  if (!mesh) throw new Error(`Part ${nodeName} not found`);
  // The holder still has an identity transform here, so mesh coordinates are the part's own frame.
  const world = node.getWorldMatrix();
  let best = null;
  for (const prim of mesh.listPrimitives()) {
    const positions = prim.getAttribute('POSITION');
    const normals = prim.getAttribute('NORMAL');
    for (let i = 0; i < positions.getCount(); i += 1) {
      const local = positions.getElement(i, []);
      const localNormal = normals ? normals.getElement(i, []) : [0, 1, 0];
      const candidate = { local, localNormal, model: mul(world, local, 1), modelNormal: unit(mul(world, localNormal, 0)) };
      const value = score(candidate);
      if (value !== null && (!best || value < best.value)) best = { ...candidate, value };
    }
  }
  if (!best) throw new Error(`No vertex on ${nodeName} satisfied the criterion`);
  return {
    nodePath: nodePath(node),
    localPosition: round(best.local),
    localNormal: round(unit(best.localNormal)),
    modelPosition: round(best.model),
  };
}

/** Bounding box of a node's mesh, in the node's own space or in model space. */
function boundsOf(doc, nodeName, space) {
  const node = doc.getRoot().listNodes().find((n) => n.getName() === nodeName);
  const world = node.getWorldMatrix();
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const prim of holderOf(node).getMesh().listPrimitives()) {
    const positions = prim.getAttribute('POSITION');
    for (let i = 0; i < positions.getCount(); i += 1) {
      const local = positions.getElement(i, []);
      const p = space === 'model' ? mul(world, local, 1) : local;
      for (let a = 0; a < 3; a += 1) {
        min[a] = Math.min(min[a], p[a]);
        max[a] = Math.max(max[a], p[a]);
      }
    }
  }
  return { min, max, centre: min.map((v, a) => (v + max[a]) / 2), extent: max.map((v, a) => v - min[a]) };
}

function samplePins(doc) {
  const hood = boundsOf(doc, 'BodyHood', 'model');
  // The wheel is steered and cambered, so the disc is only axis-aligned in its own space.
  // A disc is thin along its axle: find that axis from the local bounding box.
  const disc = boundsOf(doc, 'WheelFrontLBrakeDisc', 'local');
  const axle = disc.extent.indexOf(Math.min(...disc.extent));
  const [u, w] = [0, 1, 2].filter((a) => a !== axle);
  const discRadius = Math.max(disc.extent[u], disc.extent[w]) / 2;
  return {
    // Top of the hood, close to its middle.
    hood: surfacePoint(doc, 'BodyHood', (v) => (v.modelNormal[1] > 0.8 ? Math.hypot(v.model[0] - hood.centre[0], v.model[2] - hood.centre[2]) : null)),
    // Outer friction face of the front-left brake disc, about two thirds of the way out from the hub.
    brakeDisc: surfacePoint(doc, 'WheelFrontLBrakeDisc', (v) => {
      if (Math.abs(v.localNormal[axle]) < 0.9) return null;
      const radius = Math.hypot(v.local[u] - disc.centre[u], v.local[w] - disc.centre[w]);
      return Math.abs(radius - discRadius * 0.66);
    }),
  };
}

/* ------------------------------------------------------------------ run */

const sourceBytes = (await stat(SOURCE)).size;
const original = await io.read(SOURCE);
const before = { bytes: sourceBytes, ...measure(original) };

const prepared = cloneDocument(original);
prepare(prepared);
await prepared.transform(dedup(), prune({ keepLeaves: true }));
const pins = samplePins(prepared);
const nodeNames = prepared.getRoot().listNodes().map((n) => n.getName());

// Full level of detail: lossless clean-up, a light simplification that stays under 0.05 % of the
// model's size in error, smaller textures, then quantisation and Meshopt compression.
const full = cloneDocument(prepared);
await full.transform(
  weld(),
  simplify({ simplifier: MeshoptSimplifier, ratio: 0.5, error: 0.0005 }),
  textureCompress({ encoder: sharp, targetFormat: 'webp', resize: [1024, 1024], quality: 88 }),
  prune({ keepLeaves: true }),
  reorder({ encoder: MeshoptEncoder }),
  quantize(),
  meshopt({ encoder: MeshoptEncoder, level: 'medium' }),
);

// Preview: no textures, about a twentieth of the triangles. Same nodes, so pins and the exploded view
// already work while the full model is still on its way.
const preview = cloneDocument(prepared);
for (const material of preview.getRoot().listMaterials()) {
  material.setBaseColorTexture(null).setNormalTexture(null).setOcclusionTexture(null).setMetallicRoughnessTexture(null).setEmissiveTexture(null);
  for (const extension of material.listExtensions()) extension.dispose?.();
}
await preview.transform(
  weld(),
  simplify({ simplifier: MeshoptSimplifier, ratio: 0.04, error: 0.02, lockBorder: false }),
  prune({ keepLeaves: true }),
  reorder({ encoder: MeshoptEncoder }),
  quantize({ quantizePosition: 12, quantizeNormal: 8 }),
  meshopt({ encoder: MeshoptEncoder, level: 'high' }),
);

// The guard behind the rule at the top of this file: both outputs expose exactly the prepared nodes.
const emptyHolders = {};
for (const [label, doc] of [['full', full], ['preview', preview]]) {
  const names = new Set(doc.getRoot().listNodes().map((n) => n.getName()));
  const lost = nodeNames.filter((n) => !names.has(n));
  const added = [...names].filter((n) => !nodeNames.includes(n));
  if (lost.length || added.length) {
    throw new Error(`The ${label} level of detail changed the node set. Lost: ${JSON.stringify(lost)}. Added: ${JSON.stringify(added)}.`);
  }
  // Heavy simplification may reduce a very small part to nothing. Acceptable in the preview, where the
  // part node stays (so pins still resolve); not acceptable in the full model.
  emptyHolders[label] = doc.getRoot().listNodes().filter((n) => isHolder(n) && !n.getMesh()?.listPrimitives().length).map((n) => n.getName());
  if (label === 'full' && emptyHolders.full.length) throw new Error(`The full level of detail lost geometry: ${emptyHolders.full.join(', ')}`);
}

await mkdir(OUT, { recursive: true });
const files = { full: 'cv-100-a.full.glb', preview: 'cv-100-a.preview.glb' };
const fullBinary = await io.writeBinary(full);
const previewBinary = await io.writeBinary(preview);
await writeFile(path.join(OUT, files.full), fullBinary);
await writeFile(path.join(OUT, files.preview), previewBinary);

const after = { bytes: fullBinary.byteLength, ...measure(full) };
const small = { bytes: previewBinary.byteLength, ...measure(preview) };
const version = createHash('sha256').update(fullBinary).digest('hex').slice(0, 12);

const manifest = {
  version,
  lods: {
    preview: { file: files.preview, bytes: small.bytes, triangles: small.triangles },
    full: { file: files.full, bytes: after.bytes, triangles: after.triangles },
  },
  source: {
    title: 'Car Concept (Khronos glTF Sample Assets)',
    author: 'Eric Chadwick, Darmstadt Graphics Group GmbH, 2024',
    licence: 'CC-BY-4.0',
    url: `https://github.com/KhronosGroup/glTF-Sample-Assets/tree/${SOURCE_COMMIT}/Models/CarConcept`,
    changes: 'Khronos and 3D Commerce logos removed, paint variants removed, nodes renamed, geometry simplified, textures re-encoded as WebP, Meshopt compression.',
  },
  samplePins: pins,
};
await writeFile(path.join(OUT, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

const mb = (bytes) => `${(bytes / 1e6).toFixed(2)} MB`;
const kb = (bytes) => `${(bytes / 1e3).toFixed(0)} kB`;
const pct = (now, was) => `${(100 - (now / was) * 100).toFixed(0)} % smaller`;
const row = (label, f) => `| ${label} | ${f(before)} | ${f(after)} | ${f(small)} |`;
const report = `# Model optimisation report

Generated by \`optimize.mjs\`. Do not edit by hand.

Source: [Car Concept](${manifest.source.url}), ${manifest.source.author}, ${manifest.source.licence}.
Downloaded from \`${SOURCE_URL}\`.

| | Source GLB | Full level of detail | Preview |
| --- | --- | --- | --- |
${row('File size', (m) => mb(m.bytes))}
${row('Triangles', (m) => m.triangles.toLocaleString('en'))}
${row('Vertices', (m) => m.vertices.toLocaleString('en'))}
${row('Named nodes', (m) => String(m.nodes))}
${row('Draw calls (primitives)', (m) => String(m.drawCalls))}
${row('Materials', (m) => String(m.materials))}
${row('Textures', (m) => `${m.textures} (${kb(m.textureBytes)})`)}

Full level of detail against the source: ${pct(after.bytes, before.bytes)}, ${pct(after.triangles, before.triangles).replace('smaller', 'fewer triangles')}.
Preview against the source: ${pct(small.bytes, before.bytes)}, ${pct(small.triangles, before.triangles).replace('smaller', 'fewer triangles')}.

Model version (first 12 hex digits of the SHA-256 of the full file): \`${version}\`.

## Steps

1. **Prepare** (once): remove paint variants and trade-mark logos, give every node a unique plain name, and split every node that carries geometry into a part node and a mesh holder.
2. **Full**: weld, simplify (ratio 0.5, error limit 0.05 % of model size), textures to WebP at 1024 px at most, quantise, Meshopt (medium).
3. **Preview**: drop textures and extended material properties, weld, simplify (ratio 0.04, error limit 2 %), quantise to 12 bits, Meshopt (high).

Both outputs keep the same ${after.nodes} nodes with the same names (${after.meshNodes} parts, each with one mesh holder). The script fails if they do not.\nParts reduced to nothing in the preview: ${emptyHolders.preview.length}.
`;
await writeFile(path.join(here, 'REPORT.md'), report);
console.log(report);
console.log('sample pins:', JSON.stringify(pins));
