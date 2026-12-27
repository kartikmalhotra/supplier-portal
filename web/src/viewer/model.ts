import { Box3, DoubleSide, Matrix4, PMREMGenerator, Vector3, type Material, type Mesh, type Object3D, type Plane, type Texture, type WebGLRenderer } from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { isPart } from './pins';

/** One part of the assembly and what exploded view needs to know about it. */
export interface PartEntry {
  node: Object3D;
  /** Position in its parent's frame with nothing exploded. */
  rest: Vector3;
  /** Direction and distance it moves at full explosion, in its parent's frame. */
  direction: Vector3;
}

export interface LoadedModel {
  /** The glTF scene. Its children are the top-level nodes of the file. */
  root: Object3D;
  parts: PartEntry[];
  /** Part matrix relative to `root` with nothing exploded. Pins use it for their fallback position. */
  restToModel: Map<Object3D, Matrix4>;
  box: Box3;
  center: Vector3;
  radius: number;
  materials: Material[];
  triangles: number;
}

/**
 * Decoders are bundled with the app. Nothing is fetched from a CDN: the portal runs on the client's
 * own network, which may have no route to the internet.
 */
const loader = new GLTFLoader();
loader.setMeshoptDecoder(MeshoptDecoder);

export async function parseModel(buffer: ArrayBuffer): Promise<LoadedModel> {
  const gltf = await loader.parseAsync(buffer, '');
  const model = indexModel(gltf.scene);
  simplifyMaterials(model.materials);
  return model;
}

/** How far parts travel at full explosion, as a multiple of their distance from the centre they move away from. */
const EXPLODE_GAIN = 0.9;

export function indexModel(root: Object3D): LoadedModel {
  root.updateMatrixWorld(true);
  const box = new Box3().setFromObject(root);
  const center = box.getCenter(new Vector3());
  const radius = Math.max(box.getSize(new Vector3()).length() / 2, 1e-6);
  const rootInverse = new Matrix4().copy(root.matrixWorld).invert();

  const materials = new Set<Material>();
  const partNodes: Object3D[] = [];
  let triangles = 0;
  root.traverse((node) => {
    const mesh = node as Mesh;
    if (mesh.isMesh) {
      const position = mesh.geometry.getAttribute('position');
      triangles += (mesh.geometry.index ? mesh.geometry.index.count : (position?.count ?? 0)) / 3;
      for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) materials.add(material);
    }
    if (isPart(node)) partNodes.push(node);
  });

  /** Centre of the geometry that belongs to this part itself, not to parts nested under it. */
  const ownCentre = (part: Object3D): Vector3 => {
    const own = new Box3();
    for (const child of part.children) if (!isPart(child)) own.expandByObject(child);
    return own.isEmpty() ? part.getWorldPosition(new Vector3()) : own.getCenter(new Vector3());
  };
  const parentPart = (part: Object3D): Object3D | null => {
    for (let node = part.parent; node && node !== root; node = node.parent) if (isPart(node)) return node;
    return null;
  };

  const restToModel = new Map<Object3D, Matrix4>();
  const topLevel = partNodes.filter((p) => parentPart(p) === null);
  const parts = partNodes.map((node): PartEntry => {
    restToModel.set(node, new Matrix4().multiplyMatrices(rootInverse, node.matrixWorld));
    const above = parentPart(node);
    // A part moves away from the part it is mounted on; a top-level part moves away from the middle of the
    // model. A single top-level part (the body everything hangs from) stays where it is.
    const from = above ? ownCentre(above) : center;
    const direction = new Vector3();
    if (node.parent && (above || topLevel.length > 1)) {
      // Expressed in the parent's frame, because that is the frame node.position lives in.
      direction.copy(node.parent.worldToLocal(ownCentre(node))).sub(node.parent.worldToLocal(from.clone()));
    }
    return { node, rest: node.position.clone(), direction };
  });

  return { root, parts, restToModel, box, center, radius, materials: [...materials], triangles: Math.round(triangles) };
}

/** amount 0 is assembled, 1 is fully exploded. Always computed from the rest position, never added to the last one. */
export function applyExplode(model: Pick<LoadedModel, 'parts'>, amount: number): void {
  for (const part of model.parts) part.node.position.copy(part.rest).addScaledVector(part.direction, amount * EXPLODE_GAIN);
}

/**
 * Section view: one clipping plane on the model's own materials. Pins are not clipped, so a comment
 * on a hidden surface can still be found. Moving the plane changes a uniform; only switching the
 * section on or off recompiles the materials.
 */
export function applySection(model: Pick<LoadedModel, 'materials'>, plane: Plane | null): void {
  for (const material of model.materials) {
    material.userData.sideAtRest ??= material.side;
    material.clippingPlanes = plane ? [plane] : null;
    // Cut surfaces show the inside of the shell, so both faces are drawn while the section is on.
    material.side = plane ? DoubleSide : material.userData.sideAtRest;
    material.needsUpdate = true;
  }
}

/**
 * Glass in the source model uses physically based transmission, which makes three.js draw the whole
 * scene a second time each frame. On integrated graphics that halves the frame rate for one
 * windscreen, so it is drawn as plain see-through material instead.
 */
function simplifyMaterials(materials: Material[]): void {
  for (const material of materials) {
    const physical = material as Material & { transmission?: number };
    if (physical.transmission && physical.transmission > 0) {
      physical.transmission = 0;
      material.transparent = true;
      material.opacity = 0.35;
      material.depthWrite = false;
    }
  }
}

/** Soft studio lighting generated in the browser. No image file is downloaded for it. */
export function makeEnvironment(renderer: WebGLRenderer): Texture {
  const pmrem = new PMREMGenerator(renderer);
  const texture = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();
  return texture;
}

/** Frees the GPU memory of a model that is no longer shown (the preview, once the full model is in). */
export function disposeModel(model: LoadedModel): void {
  model.root.traverse((node) => {
    const mesh = node as Mesh;
    if (mesh.isMesh) mesh.geometry.dispose();
  });
  for (const material of model.materials) {
    for (const value of Object.values(material)) {
      if (value && typeof value === 'object' && (value as Texture).isTexture) (value as Texture).dispose();
    }
    material.dispose();
  }
}
