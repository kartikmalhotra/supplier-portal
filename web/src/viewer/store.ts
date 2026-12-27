import { create } from 'zustand';
import type { PinAnchor } from '../api';

/**
 * Viewer state lives here, outside React Query and outside the page.
 *
 * A live update (a quote finished reading, a comment arrived) re-renders the page around the viewer,
 * but nothing in this store changes, so the 3D scene is not touched. The scene itself renders a frame
 * only when something here, the camera, or the pins change ("demand" frame loop).
 */
export type Axis = 'x' | 'y' | 'z';
export type Lod = 'preview' | 'full' | 'source';

export interface LoadInfo {
  lod: Lod;
  bytes: number;
  downloadMs: number;
  parseMs: number;
  triangles: number;
  /** Milliseconds from opening the viewer until this model was on screen. */
  shownAtMs: number | null;
}

export interface BenchResult {
  lod: Lod;
  frames: number;
  avgMs: number;
  p95Ms: number;
  fps: number;
  triangles: number;
  calls: number;
  width: number;
  height: number;
  pixelRatio: number;
}

interface ViewerState {
  /** What is on screen. */
  shown: Lod | null;
  /** What is being downloaded, and how far it is (0 to 1). */
  loading: Lod | null;
  progress: number;
  error: string | null;
  loads: LoadInfo[];

  explode: number;
  sectionOn: boolean;
  sectionAxis: Axis;
  sectionAt: number;

  /** True while the next click on the model places a pin. */
  adding: boolean;
  draft: PinAnchor | null;
  selectedId: string | null;
  /** Each increment asks the scene to do the thing once. */
  focusTick: number;
  fitTick: number;
  benchTick: number;

  showStats: boolean;
  frame: { triangles: number; calls: number; width: number; height: number } | null;
  pixelRatio: number;
  renderer: string;
  benchRunning: boolean;
  bench: BenchResult[];
}

const initial: ViewerState = {
  shown: null,
  loading: null,
  progress: 0,
  error: null,
  loads: [],
  explode: 0,
  sectionOn: false,
  sectionAxis: 'x',
  sectionAt: 0.5,
  adding: false,
  draft: null,
  selectedId: null,
  focusTick: 0,
  fitTick: 0,
  benchTick: 0,
  showStats: false,
  frame: null,
  pixelRatio: 1,
  renderer: '',
  benchRunning: false,
  bench: [],
};

export const useViewer = create<ViewerState>(() => ({ ...initial }));

const set = useViewer.setState;

export const viewer = {
  reset: () => set({ ...initial }),
  /** Selection and the unsent pin belong to one comment thread. */
  resetThread: () => set({ adding: false, draft: null, selectedId: null }),
  select: (id: string | null) => set({ selectedId: id }),
  /** Select a comment and move the camera to its pin. */
  focus: (id: string) => set((s) => ({ selectedId: id, focusTick: s.focusTick + 1 })),
  fit: () => set((s) => ({ fitTick: s.fitTick + 1 })),
  runBench: () => set((s) => ({ benchTick: s.benchTick + 1 })),
  setAdding: (adding: boolean) => set({ adding }),
  setDraft: (draft: PinAnchor | null) => set({ draft, adding: false }),
  noteShown: (lod: Lod, atMs: number) =>
    set((s) => ({ loads: s.loads.map((l) => (l.lod === lod && l.shownAtMs === null ? { ...l, shownAtMs: atMs } : l)) })),
};
