import { OrbitControls } from '@react-three/drei';
import { createPortal, useFrame, useThree } from '@react-three/fiber';
import { memo, useEffect, useMemo, useRef, type ComponentRef } from 'react';
import { BackSide, Box3, MathUtils, Matrix3, Plane, Raycaster, Vector2, Vector3, type PerspectiveCamera } from 'three';
import type { PinAnchor } from '../api';
import { applyExplode, applySection, makeEnvironment, type LoadedModel } from './model';
import { anchorFromHit, placePin, resolvePath } from './pins';
import { useViewer, viewer, type Lod } from './store';

export interface PinView {
  id: string;
  anchor: PinAnchor;
}

interface SceneProps {
  model: LoadedModel | null;
  lod: Lod | null;
  pins: PinView[];
  modelVersion: string;
  /** performance.now() when the viewer was opened; load times are measured from it. */
  startedAt: number;
  canPlacePins: boolean;
}

const UP = new Vector3(0, 1, 0);
/** Pin radius as a share of the model's bounding radius. */
const PIN_SIZE = 0.011;

/**
 * Everything inside the canvas. Rules that keep it responsive:
 *  - frames are drawn on demand: when the camera, a slider, the pins or the model change, not 60 times a second;
 *  - nothing listens for pointer moves on the model; a click is one ray cast, a drag is the camera's;
 *  - explode and section change transforms and one uniform, never geometry;
 *  - swapping the preview for the full model replaces one object; pins find their part again by name.
 */
export const Scene = memo(function Scene({ model, lod, pins, modelVersion, startedAt, canPlacePins }: SceneProps) {
  const gl = useThree((s) => s.gl);
  const scene = useThree((s) => s.scene);
  const camera = useThree((s) => s.camera) as PerspectiveCamera;
  const invalidate = useThree((s) => s.invalidate);
  const setDpr = useThree((s) => s.setDpr);
  const controls = useRef<ComponentRef<typeof OrbitControls>>(null);

  const explode = useViewer((s) => s.explode);
  const sectionOn = useViewer((s) => s.sectionOn);
  const sectionAxis = useViewer((s) => s.sectionAxis);
  const sectionAt = useViewer((s) => s.sectionAt);
  const selectedId = useViewer((s) => s.selectedId);
  const draft = useViewer((s) => s.draft);
  const focusTick = useViewer((s) => s.focusTick);
  const fitTick = useViewer((s) => s.fitTick);
  const benchTick = useViewer((s) => s.benchTick);

  /* ---- lighting: generated once, no download ---- */
  useEffect(() => {
    const environment = makeEnvironment(gl);
    scene.environment = environment;
    const info = gl.getContext().getExtension('WEBGL_debug_renderer_info');
    useViewer.setState({
      renderer: info ? String(gl.getContext().getParameter(info.UNMASKED_RENDERER_WEBGL)) : 'not reported by the browser',
      pixelRatio: gl.getPixelRatio(),
    });
    invalidate();
    return () => {
      scene.environment = null;
      environment.dispose();
    };
  }, [gl, scene, invalidate]);

  /* ---- fit to view ---- */
  const fitted = useRef(false);
  const fit = (): void => {
    const orbit = controls.current;
    if (!model || !orbit) return;
    // Measured now, not at load, so "fit" also frames an exploded assembly.
    const box = new Box3().setFromObject(model.root);
    const centre = box.getCenter(new Vector3());
    const radius = box.getSize(new Vector3()).length() / 2;
    const vertical = MathUtils.degToRad(camera.fov);
    const horizontal = 2 * Math.atan(Math.tan(vertical / 2) * camera.aspect);
    const distance = (radius / Math.sin(Math.min(vertical, horizontal) / 2)) * 1.02;
    const direction = fitted.current ? camera.position.clone().sub(orbit.target).normalize() : new Vector3(0.8, 0.45, 1).normalize();
    orbit.target.copy(centre);
    camera.position.copy(centre).addScaledVector(direction, distance);
    camera.near = model.radius / 200;
    camera.far = model.radius * 60;
    camera.updateProjectionMatrix();
    orbit.minDistance = model.radius * 0.05;
    orbit.maxDistance = model.radius * 10;
    orbit.update();
    fitted.current = true;
    invalidate();
  };
  // The first model to arrive is framed once. The swap to full detail keeps the user's camera.
  useEffect(() => {
    if (model && !fitted.current) fit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model]);
  const handledFit = useRef(0);
  useEffect(() => {
    if (fitTick !== handledFit.current) {
      handledFit.current = fitTick;
      fit();
    }
  });

  /* ---- exploded view ---- */
  useEffect(() => {
    if (!model) return;
    applyExplode(model, explode);
    invalidate();
  }, [model, explode, invalidate]);

  /* ---- section view ---- */
  const plane = useMemo(() => new Plane(new Vector3(-1, 0, 0), 0), []);
  useEffect(() => {
    if (!model) return;
    applySection(model, sectionOn ? plane : null);
    invalidate();
  }, [model, sectionOn, plane, invalidate]);
  useEffect(() => {
    if (!model) return;
    const axis = { x: 0, y: 1, z: 2 }[sectionAxis];
    const min = model.box.min.getComponent(axis);
    const max = model.box.max.getComponent(axis);
    // Keeps the side below the cut: a point p is drawn while normal·p + constant >= 0.
    plane.normal.set(0, 0, 0).setComponent(axis, -1);
    plane.constant = min + (max - min) * sectionAt;
    invalidate();
  }, [model, sectionAxis, sectionAt, plane, invalidate]);

  /* ---- clicks: select a pin, or place one ---- */
  useEffect(() => {
    if (!model) return undefined;
    const el = gl.domElement;
    const raycaster = new Raycaster();
    const ndc = new Vector2();
    let down: { x: number; y: number; at: number } | null = null;

    const onDown = (e: PointerEvent) => {
      down = e.button === 0 ? { x: e.clientX, y: e.clientY, at: performance.now() } : null;
    };
    const onUp = (e: PointerEvent) => {
      const start = down;
      down = null;
      // Moving the pointer while the button is down is an orbit, not a click.
      if (!start || Math.hypot(e.clientX - start.x, e.clientY - start.y) > 5 || performance.now() - start.at > 700) return;
      const rect = el.getBoundingClientRect();
      ndc.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
      raycaster.setFromCamera(ndc, camera);
      const state = useViewer.getState();
      // Pins are children of the parts, so one ray cast finds whichever is in front: a pin or the surface.
      const hit = raycaster
        .intersectObject(model.root, true)
        .find((h) => h.object.userData.pinId !== undefined || !state.sectionOn || plane.distanceToPoint(h.point) >= 0);
      if (!hit) {
        if (!state.adding) viewer.select(null);
        return;
      }
      const pinId = hit.object.userData.pinId as string | undefined;
      if (pinId !== undefined) {
        if (pinId !== 'draft') viewer.select(pinId);
        return;
      }
      if (!state.adding || !canPlacePins) return;
      const normal = hit.face
        ? hit.face.normal.clone().applyNormalMatrix(new Matrix3().getNormalMatrix(hit.object.matrixWorld))
        : raycaster.ray.direction.clone().negate();
      // On a double-sided or cut surface the stored normal may point away from the viewer. Face it towards the camera.
      if (normal.dot(raycaster.ray.direction) > 0) normal.negate();
      viewer.setDraft(anchorFromHit(model.root, { object: hit.object, point: hit.point, normal }, modelVersion, (part) => model.restToModel.get(part)));
    };

    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointerup', onUp);
    return () => {
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointerup', onUp);
    };
  }, [gl, camera, model, modelVersion, plane, canPlacePins]);

  /* ---- move the camera to a comment's pin ---- */
  const flight = useRef<{ from: Vector3; to: Vector3; targetFrom: Vector3; targetTo: Vector3; startedAt: number } | null>(null);
  const handledFocus = useRef(0);
  useEffect(() => {
    if (focusTick === handledFocus.current) return;
    handledFocus.current = focusTick;
    const orbit = controls.current;
    const pin = pins.find((p) => p.id === useViewer.getState().selectedId);
    if (!model || !orbit || !pin) return;
    model.root.updateMatrixWorld(true);
    const placed = placePin(model.root, pin.anchor);
    flight.current = {
      from: camera.position.clone(),
      // Look at the pin along its surface normal, from a distance that keeps the surrounding part in view.
      to: placed.position.clone().addScaledVector(placed.normal, model.radius * 0.9),
      targetFrom: orbit.target.clone(),
      targetTo: placed.position,
      startedAt: performance.now(),
    };
    orbit.enabled = false;
    invalidate();
  });

  /* ---- per-frame work: the camera flight, first-frame timing, and the frame-rate guard ---- */
  const shownLod = useRef<Lod | null>(null);
  const pace = useRef({ last: 0, frames: 0, slow: 0 });
  const lastStats = useRef(0);
  useFrame(() => {
    const orbit = controls.current;
    const fly = flight.current;
    if (fly && orbit) {
      const t = Math.min(1, (performance.now() - fly.startedAt) / 450);
      const k = t * t * (3 - 2 * t);
      camera.position.lerpVectors(fly.from, fly.to, k);
      orbit.target.lerpVectors(fly.targetFrom, fly.targetTo, k);
      camera.lookAt(orbit.target);
      if (t >= 1) {
        flight.current = null;
        orbit.enabled = true;
        orbit.update();
      }
      invalidate();
    }

    if (model && lod && shownLod.current !== lod) {
      shownLod.current = lod;
      // This callback runs just before the frame is drawn; the next animation frame is the first moment it is on screen.
      requestAnimationFrame(() => viewer.noteShown(lod, performance.now() - startedAt));
    }

    const now = performance.now();
    const state = useViewer.getState();
    if (state.showStats && now - lastStats.current > 400) {
      lastStats.current = now;
      const size = gl.getDrawingBufferSize(new Vector2());
      useViewer.setState({ frame: { triangles: gl.info.render.triangles, calls: gl.info.render.calls, width: size.x, height: size.y } });
    }

    // Frame-rate guard. If an interaction keeps running below about 35 frames a second, draw fewer pixels:
    // 1.5 -> 1 -> 0.75 of CSS resolution. Geometry stays sharp enough to read, and the camera stays in hand.
    if (state.benchRunning) return;
    const gap = now - pace.current.last;
    pace.current.last = now;
    if (gap > 120) {
      pace.current.frames = 0;
      pace.current.slow = 0;
      return;
    }
    pace.current.frames += 1;
    if (gap > 28) pace.current.slow += 1;
    if (pace.current.frames >= 30) {
      const ratio = gl.getPixelRatio();
      if (pace.current.slow >= 20 && ratio > 0.75) {
        const next = ratio > 1 ? 1 : 0.75;
        setDpr(next);
        useViewer.setState({ pixelRatio: next });
      }
      pace.current.frames = 0;
      pace.current.slow = 0;
    }
  });

  /* ---- benchmark: one full turn of the camera, every frame timed ---- */
  const handledBench = useRef(0);
  useEffect(() => {
    if (benchTick === handledBench.current) return undefined;
    handledBench.current = benchTick;
    const orbit = controls.current;
    if (!model || !orbit || !lod) return undefined;
    const FRAMES = 180;
    const target = orbit.target.clone();
    const startPosition = camera.position.clone();
    const offset = startPosition.clone().sub(target);
    const stamps: number[] = [];
    let frame = 0;
    let raf = 0;
    orbit.enabled = false;
    useViewer.setState({ benchRunning: true });

    const finish = () => {
      camera.position.copy(startPosition);
      camera.lookAt(target);
      orbit.enabled = true;
      orbit.update();
      invalidate();
      // The first few intervals include shader compilation for new view angles; they are left out.
      const gaps = stamps.slice(1).map((t, i) => t - (stamps[i] ?? t)).slice(10);
      const sorted = [...gaps].sort((a, b) => a - b);
      const avg = gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length);
      const size = gl.getDrawingBufferSize(new Vector2());
      useViewer.setState((s) => ({
        benchRunning: false,
        bench: [
          ...s.bench.filter((b) => b.lod !== lod),
          {
            lod,
            frames: gaps.length,
            avgMs: avg,
            p95Ms: sorted[Math.floor(sorted.length * 0.95)] ?? avg,
            fps: 1000 / avg,
            triangles: gl.info.render.triangles,
            calls: gl.info.render.calls,
            width: size.x,
            height: size.y,
            pixelRatio: gl.getPixelRatio(),
          },
        ],
      }));
    };
    const step = (now: number) => {
      stamps.push(now);
      if (frame >= FRAMES) {
        finish();
        return;
      }
      camera.position.copy(offset).applyAxisAngle(UP, (frame / FRAMES) * Math.PI * 2).add(target);
      camera.lookAt(target);
      frame += 1;
      invalidate();
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(raf);
      orbit.enabled = true;
      useViewer.setState({ benchRunning: false });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [benchTick]);

  return (
    <>
      <directionalLight position={[3, 6, 4]} intensity={0.6} />
      <OrbitControls ref={controls} makeDefault enableDamping dampingFactor={0.12} />
      {model && <primitive object={model.root} />}
      {model &&
        pins.map((pin) => (
          <Pin key={`${pin.id}:${model.root.uuid}`} model={model} id={pin.id} anchor={pin.anchor} modelVersion={modelVersion} state={pin.id === selectedId ? 'selected' : 'idle'} />
        ))}
      {model && draft && <Pin key={`draft:${model.root.uuid}`} model={model} id="draft" anchor={draft} modelVersion={modelVersion} state="draft" />}
    </>
  );
});

const PIN_COLOR = { idle: '#1d4ed8', selected: '#e11d48', draft: '#d97706' };

/**
 * A pin is drawn as a child of the part it is anchored to, at the stored position in that part's frame.
 * It needs no update code for exploded view or a level-of-detail swap: the scene graph does the work.
 * If the part is missing from this model version, the pin falls back to its model-space position.
 */
function Pin({ model, id, anchor, modelVersion, state }: { model: LoadedModel; id: string; anchor: PinAnchor; modelVersion: string; state: 'idle' | 'selected' | 'draft' }) {
  const part = useMemo(() => resolvePath(model.root, anchor.nodePath), [model, anchor.nodePath]);
  const parent = part ?? model.root;

  // Self-check. For a pin placed on this model version, the part-frame position and the stored
  // model-space position must be the same point. If they are not, a part frame differs between
  // model files, and the pipeline's guarantee has been broken: say so loudly.
  useEffect(() => {
    const rest = part ? model.restToModel.get(part) : undefined;
    if (!rest || anchor.modelVersion !== modelVersion) return;
    const drift = new Vector3(...anchor.localPosition).applyMatrix4(rest).distanceTo(new Vector3(...anchor.modelPosition));
    if (drift > model.radius * 0.002) console.warn(`[pin-check] pin ${id} on ${anchor.nodePath} is ${drift.toFixed(4)} model units from where it was placed`);
  }, [part, model, anchor, modelVersion, id]);

  const scale = useMemo(() => {
    parent.updateWorldMatrix(true, false);
    return ((model.radius * PIN_SIZE) / parent.getWorldScale(new Vector3()).x) * (state === 'idle' ? 1 : 1.5);
  }, [parent, model, state]);
  return createPortal(
    <group position={part ? anchor.localPosition : anchor.modelPosition} scale={scale}>
      <mesh userData={{ pinId: id }} renderOrder={2}>
        <sphereGeometry args={[1, 20, 14]} />
        <meshBasicMaterial color={PIN_COLOR[state]} toneMapped={false} />
      </mesh>
      {/* A white rim, so the pin reads against paint of any colour. */}
      <mesh scale={1.3} userData={{ pinId: id }} renderOrder={1}>
        <sphereGeometry args={[1, 20, 14]} />
        <meshBasicMaterial color="#ffffff" side={BackSide} toneMapped={false} />
      </mesh>
    </group>,
    parent,
  );
}
