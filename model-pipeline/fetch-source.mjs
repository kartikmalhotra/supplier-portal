// Downloads the unmodified source model from the Khronos sample repository, at a pinned commit.
// The source is not committed: only the optimised output is (api/assets/models).
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SOURCE_COMMIT = '6927e3f720516e33929f0361d564a2c075f4b3d2';
export const SOURCE_URL = `https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/${SOURCE_COMMIT}/Models/CarConcept/glTF-Binary/CarConcept.glb`;
const target = path.join(path.dirname(fileURLToPath(import.meta.url)), 'source', 'CarConcept.glb');

if (import.meta.url === `file://${process.argv[1]}`) {
  const response = await fetch(SOURCE_URL);
  if (!response.ok) throw new Error(`Download failed: ${response.status} ${SOURCE_URL}`);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, Buffer.from(await response.arrayBuffer()));
  console.log(`saved ${target}`);
}
