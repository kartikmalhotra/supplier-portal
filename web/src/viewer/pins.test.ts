import { BoxGeometry, Group, Matrix4, Mesh, MeshBasicMaterial, Object3D, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { applyExplode, indexModel } from './model';
import { anchorFromHit, nodePathOf, partOf, placePin, resolvePath } from './pins';

/**
 * A small stand-in for the pipeline's output: parts are named nodes marked userData.part, and each
 * part's geometry sits on a "<part>_mesh" child whose scale and offset differ between levels of detail
 * (that is where mesh quantisation puts its decode transform).
 */
function buildModel(holderScale: number, holderOffset: number): { root: Group; wheelMesh: Mesh; wheel: Object3D; body: Object3D } {
  const part = (name: string) => {
    const node = new Object3D();
    node.name = name;
    node.userData.part = true;
    return node;
  };
  const holder = (name: string, size: number) => {
    const mesh = new Mesh(new BoxGeometry(size / holderScale, size / holderScale, size / holderScale), new MeshBasicMaterial());
    mesh.name = `${name}_mesh`;
    mesh.scale.setScalar(holderScale);
    mesh.position.set(holderOffset, 0, 0);
    return mesh;
  };

  const root = new Group();
  const body = part('Body');
  body.rotation.x = -Math.PI / 2;
  const wheel = part('Wheel');
  wheel.position.set(0.9, 1.4, 0.3);
  wheel.rotation.z = 0.4;
  const wheelMesh = holder('Wheel', 0.6);
  wheel.add(wheelMesh);
  body.add(holder('Body', 2), wheel);
  root.add(body);
  root.updateMatrixWorld(true);
  return { root, wheelMesh, wheel, body };
}

const close = (a: Vector3, b: Vector3, digits = 4) => {
  expect(a.x).toBeCloseTo(b.x, digits);
  expect(a.y).toBeCloseTo(b.y, digits);
  expect(a.z).toBeCloseTo(b.z, digits);
};

/** A hit somewhere on the wheel, with the normal a renderer would report for it. */
function hitOnWheel(model: ReturnType<typeof buildModel>) {
  const point = model.wheel.localToWorld(new Vector3(0.1, 0.3, -0.05));
  const normal = new Vector3(0, 1, 0).transformDirection(model.wheel.matrixWorld);
  return { object: model.wheelMesh as Object3D, point, normal };
}

const restOf = (root: Object3D) => {
  const index = indexModel(root);
  return { index, rest: (part: Object3D) => index.restToModel.get(part) };
};

describe('node paths', () => {
  it('names the nearest part above the hit mesh, from the model root down', () => {
    const model = buildModel(0.01, 0);
    const part = partOf(model.wheelMesh, model.root);
    expect(part).toBe(model.wheel);
    expect(nodePathOf(part, model.root)).toBe('Body/Wheel');
  });

  it('resolves a path back to the same node, and an unknown path to null', () => {
    const model = buildModel(0.01, 0);
    expect(resolvePath(model.root, 'Body/Wheel')).toBe(model.wheel);
    expect(resolvePath(model.root, 'Body/Mirror')).toBeNull();
    expect(resolvePath(model.root, '')).toBeNull();
  });
});

describe('pin anchors', () => {
  it('puts a stored pin back exactly where the surface was clicked', () => {
    const model = buildModel(0.01, 0);
    const hit = hitOnWheel(model);
    const anchor = anchorFromHit(model.root, hit, 'v1', restOf(model.root).rest);
    const placed = placePin(model.root, anchor);
    expect(placed.node).toBe(model.wheel);
    close(placed.position, hit.point);
    close(placed.normal, hit.normal);
  });

  it('stores the position in the part frame, so it does not depend on how the mesh is encoded', () => {
    const model = buildModel(0.01, 0);
    const anchor = anchorFromHit(model.root, hitOnWheel(model), 'v1', restOf(model.root).rest);
    close(new Vector3(...anchor.localPosition), new Vector3(0.1, 0.3, -0.05));
  });

  it('keeps its place when the level of detail is swapped', () => {
    const full = buildModel(0.01, 0);
    const hit = hitOnWheel(full);
    const anchor = anchorFromHit(full.root, hit, 'v1', restOf(full.root).rest);
    // The preview has the same parts, but its mesh is quantised differently: another scale and offset on the holder.
    const preview = buildModel(0.25, 0.37);
    close(placePin(preview.root, anchor).position, hit.point);
  });

  it('moves with its part in exploded view and comes back with it', () => {
    const model = buildModel(0.01, 0);
    const { index, rest } = restOf(model.root);
    const hit = hitOnWheel(model);
    const anchor = anchorFromHit(model.root, hit, 'v1', rest);

    const before = model.wheel.getWorldPosition(new Vector3());
    applyExplode(index, 1);
    model.root.updateMatrixWorld(true);
    const moved = model.wheel.getWorldPosition(new Vector3()).sub(before);
    expect(moved.length()).toBeGreaterThan(0.1);
    close(placePin(model.root, anchor).position, hit.point.clone().add(moved));

    applyExplode(index, 0);
    model.root.updateMatrixWorld(true);
    close(placePin(model.root, anchor).position, hit.point);
  });

  it('records the rest-pose model position even when the pin is placed while exploded', () => {
    const model = buildModel(0.01, 0);
    const { index, rest } = restOf(model.root);
    const atRest = hitOnWheel(model).point.clone();
    applyExplode(index, 0.8);
    model.root.updateMatrixWorld(true);
    const anchor = anchorFromHit(model.root, hitOnWheel(model), 'v1', rest);
    close(new Vector3(...anchor.modelPosition), atRest);
  });

  it('falls back to the model position when the part no longer exists', () => {
    const model = buildModel(0.01, 0);
    const hit = hitOnWheel(model);
    const anchor = anchorFromHit(model.root, hit, 'v1', restOf(model.root).rest);
    const reExported = buildModel(0.01, 0);
    reExported.wheel.name = 'WheelRenamed';
    const placed = placePin(reExported.root, anchor);
    expect(placed.node).toBeNull();
    close(placed.position, hit.point);
  });

  it('follows a model root that is itself moved', () => {
    const model = buildModel(0.01, 0);
    const hit = hitOnWheel(model);
    const anchor = anchorFromHit(model.root, hit, 'v1', restOf(model.root).rest);
    model.root.applyMatrix4(new Matrix4().makeTranslation(5, 0, 0));
    model.root.updateMatrixWorld(true);
    close(placePin(model.root, anchor).position, hit.point.clone().add(new Vector3(5, 0, 0)));
  });
});

describe('exploded view', () => {
  it('places parts from their rest position every time, so repeated changes do not drift', () => {
    const model = buildModel(0.01, 0);
    const { index } = restOf(model.root);
    const rest = model.wheel.position.clone();
    for (const amount of [0.3, 1, 0.1, 0.7, 0]) applyExplode(index, amount);
    close(model.wheel.position, rest, 10);
  });
});
