import { Matrix3, Matrix4, Vector3, type Object3D } from 'three';
import type { PinAnchor, Vec3 } from '../api';

/**
 * How a comment pin is tied to the model. No WebGL in this file: it is plain scene-graph maths,
 * so it runs under the unit tests in pins.test.ts.
 *
 * The model pipeline turns every part into a named node (extras.part, which three.js exposes as
 * userData.part) with its geometry on a child node. A pin is stored as
 *
 *   nodePath       names from the model root down to the part, joined with "/"
 *   localPosition  the clicked point in that part's own frame
 *   localNormal    the surface normal in that part's own frame
 *   modelPosition  the same point in model space with nothing exploded (fallback only)
 *
 * and is drawn as a child of the part node. Three consequences follow without further code:
 *   - exploded view moves part nodes, so the pin moves with its part;
 *   - both levels of detail have the same part nodes with the same frames, so the pin survives the swap;
 *   - no face or vertex index is stored, so re-simplifying the mesh cannot orphan a pin.
 */

export function isPart(node: Object3D): boolean {
  return node.userData.part === true;
}

/** The node a pin rides on: the nearest part at or above what was hit. */
export function partOf(hit: Object3D, root: Object3D): Object3D {
  for (let node: Object3D | null = hit; node && node !== root; node = node.parent) {
    if (isPart(node)) return node;
  }
  // A model without part marks (not from our pipeline). The parent of the mesh is the glTF node in most exports.
  return hit.parent && hit.parent !== root ? hit.parent : hit;
}

export function nodePathOf(node: Object3D, root: Object3D): string {
  const names: string[] = [];
  for (let n: Object3D | null = node; n && n !== root; n = n.parent) names.unshift(n.name);
  return names.join('/');
}

export function resolvePath(root: Object3D, path: string): Object3D | null {
  if (path === '') return null;
  let node: Object3D = root;
  for (const name of path.split('/')) {
    const next = node.children.find((child) => child.name === name);
    if (!next) return null;
    node = next;
  }
  return node;
}

const round5 = (v: Vector3): Vec3 => [Math.round(v.x * 1e5) / 1e5, Math.round(v.y * 1e5) / 1e5, Math.round(v.z * 1e5) / 1e5];

export interface SurfaceHit {
  /** The mesh that was hit. */
  object: Object3D;
  /** Hit point in world space. */
  point: Vector3;
  /** Surface normal in world space, pointing away from the surface. */
  normal: Vector3;
}

/**
 * Builds the anchor for a click on the surface.
 * `restToModel` gives a part's matrix relative to the model root with nothing exploded; it is recorded
 * when the model loads. Using it for `modelPosition` keeps that fallback right even if the click
 * happens while the view is exploded.
 */
export function anchorFromHit(root: Object3D, hit: SurfaceHit, modelVersion: string, restToModel: (part: Object3D) => Matrix4 | undefined): PinAnchor {
  const part = partOf(hit.object, root);
  part.updateWorldMatrix(true, false);
  const toLocal = new Matrix4().copy(part.matrixWorld).invert();
  const local = hit.point.clone().applyMatrix4(toLocal);
  // A normal maps into local space through the transpose of the part's matrix (the inverse of the
  // inverse-transpose that takes it out). For a part without skew or uneven scale this is a plain rotation.
  const normal = hit.normal.clone().applyMatrix3(new Matrix3().setFromMatrix4(part.matrixWorld).transpose()).normalize();
  const rest = restToModel(part);
  const model = rest ? local.clone().applyMatrix4(rest) : hit.point.clone().applyMatrix4(new Matrix4().copy(root.matrixWorld).invert());
  return {
    nodePath: nodePathOf(part, root),
    localPosition: round5(local),
    localNormal: round5(normal),
    modelPosition: round5(model),
    modelVersion,
  };
}

export interface PinPlacement {
  /** The part the pin rides on, or null when it is missing from this model and the fallback was used. */
  node: Object3D | null;
  /** World space. */
  position: Vector3;
  normal: Vector3;
}

/** Where a stored pin is right now, in world space. Used to aim the camera at it. */
export function placePin(root: Object3D, anchor: PinAnchor): PinPlacement {
  const node = resolvePath(root, anchor.nodePath);
  if (!node) {
    root.updateWorldMatrix(true, false);
    return { node: null, position: new Vector3(...anchor.modelPosition).applyMatrix4(root.matrixWorld), normal: new Vector3(0, 1, 0) };
  }
  node.updateWorldMatrix(true, false);
  return {
    node,
    position: new Vector3(...anchor.localPosition).applyMatrix4(node.matrixWorld),
    normal: new Vector3(...anchor.localNormal).applyNormalMatrix(new Matrix3().getNormalMatrix(node.matrixWorld)),
  };
}
