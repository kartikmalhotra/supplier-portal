import { Canvas } from '@react-three/fiber';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Component, memo, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { get, getBinary, keys, messageOf, readWithProgress, send, type CommentView, type Part } from '../api';
import { fmtBytes, fmtDateTime, fmtInt } from '../format';
import { toast } from '../ui';
import { disposeModel, parseModel, type LoadedModel } from './model';
import { Scene, type PinView } from './Scene';
import { useViewer, viewer, type Axis, type Lod } from './store';

interface Props {
  partId: string;
  rfqId: string;
  /** The supplier whose comment thread is shown, or null for a model without comments. */
  threadId: string | null;
  threadLabel: string;
  canComment: boolean;
  /** Measurement page only: load this file instead of the optimised model from the API. */
  sourceUrl?: string | undefined;
  /** Measurement page only: no comment panel. */
  bare?: boolean;
}

/**
 * The 3D part viewer with its comment thread.
 *
 * Loading on a slow link: a small preview (no textures, a fraction of the triangles) is fetched and
 * shown first; the full model follows and replaces it in place. Both come from the API with the
 * sign-in token and are cached by the browser under a URL that changes only when the model does.
 */
function PartViewer({ partId, rfqId, threadId, threadLabel, canComment, sourceUrl, bare }: Props) {
  const [startedAt] = useState(() => performance.now());
  const part = useQuery({ queryKey: keys.part(partId), queryFn: () => get<Part>(`/parts/${partId}`), staleTime: 300_000 });
  const comments = useQuery({
    queryKey: keys.thread(rfqId, threadId ?? 'none'),
    queryFn: () => get<CommentView[]>(`/rfqs/${rfqId}/threads/${threadId}/comments`),
    enabled: threadId !== null,
  });
  const { model, lod } = useModel(part.data, sourceUrl);

  useEffect(() => viewer.resetThread(), [threadId]);
  useEffect(() => () => viewer.reset(), []);

  // Query results keep their identity when a refetch brings nothing new, so the pins are not rebuilt.
  const pins = useMemo<PinView[]>(() => (comments.data ?? []).flatMap((c) => (c.anchor ? [{ id: c.id, anchor: c.anchor }] : [])), [comments.data]);
  const adding = useViewer((s) => s.adding);
  const showStats = useViewer((s) => s.showStats);
  const modelVersion = part.data?.model.version ?? '';

  return (
    <div className={bare ? 'viewer viewer-bare' : 'viewer'}>
      <div className={adding ? 'viewer-stage viewer-adding' : 'viewer-stage'}>
        <Toolbar />
        <CanvasBoundary>
          <Canvas
            frameloop="demand"
            dpr={[1, 1.5]}
            camera={{ fov: 40, near: 0.05, far: 500, position: [4, 2.5, 5] }}
            gl={{ antialias: true, powerPreference: 'high-performance' }}
            onCreated={(state) => {
              state.gl.localClippingEnabled = true;
            }}
            aria-label="3D model. Drag to orbit, scroll to zoom, right-drag to pan."
          >
            <Scene model={model} lod={lod} pins={pins} modelVersion={modelVersion} startedAt={startedAt} canPlacePins={canComment && threadId !== null} />
          </Canvas>
        </CanvasBoundary>
        <StageStatus hasModel={model !== null} />
        {showStats && <StatsPanel />}
        {part.data && (
          <p className="viewer-credit">
            Model: {part.data.model.source.title}, {part.data.model.source.author}, {part.data.model.source.licence}
          </p>
        )}
      </div>
      {!bare && <CommentsPanel
        rfqId={rfqId}
        partId={partId}
        threadId={threadId}
        threadLabel={threadLabel}
        canComment={canComment}
        comments={comments.data ?? []}
        loading={comments.isPending && threadId !== null}
        error={comments.error}
        modelVersion={modelVersion}
      />}
    </div>
  );
}

export default memo(PartViewer);

/* ------------------------------------------------------------------ loading */

const GLB_MAGIC = 0x46546c67; // "glTF"

function useModel(part: Part | undefined, sourceUrl: string | undefined): { model: LoadedModel | null; lod: Lod | null } {
  const [current, setCurrent] = useState<{ model: LoadedModel; lod: Lod } | null>(null);
  const partId = part?.id;
  const version = part?.model.version;

  useEffect(() => {
    if (!part) return undefined;
    const abort = new AbortController();
    let cancelled = false;
    let shown: LoadedModel | null = null;
    // The address names the model version. The server lets the browser keep such a file for good, and a new
    // revision of the part gets a new address, so an old model can never be shown from the cache.
    const modelUrl = (lod: 'preview' | 'full') => `/parts/${part.id}/model?lod=${lod}&v=${encodeURIComponent(part.model.version)}`;
    const steps: { lod: Lod; bytes: number; fetch: (onProgress: (loaded: number) => void) => Promise<ArrayBuffer> }[] = sourceUrl
      ? [{ lod: 'source', bytes: 0, fetch: async (p) => readWithProgress(await fetch(sourceUrl, { signal: abort.signal }), p) }]
      : [
          ...(part.model.lods.preview
            ? [{ lod: 'preview' as const, bytes: part.model.lods.preview.bytes, fetch: (p: (n: number) => void) => getBinary(modelUrl('preview'), p, abort.signal) }]
            : []),
          { lod: 'full' as const, bytes: part.model.lods.full.bytes, fetch: (p: (n: number) => void) => getBinary(modelUrl('full'), p, abort.signal) },
        ];
    useViewer.setState((s) => ({ shown: null, error: null, loads: s.loads.filter((l) => !steps.some((step) => step.lod === l.lod)) }));

    void (async () => {
      for (const step of steps) {
        useViewer.setState({ loading: step.lod, progress: 0 });
        const t0 = performance.now();
        const buffer = await step.fetch((loaded) => useViewer.setState({ progress: step.bytes > 0 ? Math.min(1, loaded / step.bytes) : 0 }));
        if (buffer.byteLength < 12 || new DataView(buffer).getUint32(0, true) !== GLB_MAGIC) {
          throw new Error(sourceUrl ? 'The unoptimised source model is not part of this build. The README explains how to add it.' : 'The model file is not a GLB.');
        }
        const t1 = performance.now();
        const next = await parseModel(buffer);
        const t2 = performance.now();
        if (cancelled) {
          disposeModel(next);
          return;
        }
        const previous = shown;
        shown = next;
        setCurrent({ model: next, lod: step.lod });
        useViewer.setState((s) => ({
          shown: step.lod,
          loads: [...s.loads, { lod: step.lod, bytes: buffer.byteLength, downloadMs: t1 - t0, parseMs: t2 - t1, triangles: next.triangles, shownAtMs: null }],
        }));
        // Free the preview only after the frame that replaced it.
        if (previous) setTimeout(() => disposeModel(previous), 500);
      }
      useViewer.setState({ loading: null });
    })().catch((err: unknown) => {
      if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) return;
      // If the preview is already up, it stays: a failed upgrade must not blank the view.
      useViewer.setState({ loading: null, error: messageOf(err) });
    });

    return () => {
      cancelled = true;
      abort.abort();
      const last = shown;
      setCurrent(null);
      if (last) setTimeout(() => disposeModel(last), 500);
    };
    // The part object is a fresh copy after every refetch; only its identity and model version matter here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [partId, version, sourceUrl]);

  return { model: current?.model ?? null, lod: current?.lod ?? null };
}

/** WebGL can be unavailable (blocked by policy, or a remote desktop without a GPU). The comments must still work. */
class CanvasBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  override render(): ReactNode {
    if (this.state.failed) return <p className="viewer-message">This browser cannot show the 3D model (WebGL is not available). Comments still work.</p>;
    return this.props.children;
  }
}

const LOD_LABEL: Record<Lod, string> = { preview: 'preview', full: 'full model', source: 'unoptimised source' };

function StageStatus({ hasModel }: { hasModel: boolean }) {
  const loading = useViewer((s) => s.loading);
  const progress = useViewer((s) => s.progress);
  const error = useViewer((s) => s.error);
  const shown = useViewer((s) => s.shown);
  if (error) {
    return (
      <p className="viewer-message viewer-message-bad" role="alert">
        {hasModel ? `Showing the ${shown ? LOD_LABEL[shown] : 'preview'}. The full model could not be loaded: ${error}` : error}
      </p>
    );
  }
  if (!loading) return null;
  const percent = progress > 0 ? ` ${Math.round(progress * 100)} %` : '';
  return (
    <p className={hasModel ? 'viewer-pill' : 'viewer-message'} role="status">
      {hasModel ? `Preview shown · loading the ${LOD_LABEL[loading]}${percent}` : `Loading the ${LOD_LABEL[loading]}${percent}`}
    </p>
  );
}

/* ------------------------------------------------------------------ toolbar */

function Toolbar() {
  const explode = useViewer((s) => s.explode);
  const sectionOn = useViewer((s) => s.sectionOn);
  const sectionAxis = useViewer((s) => s.sectionAxis);
  const sectionAt = useViewer((s) => s.sectionAt);
  const showStats = useViewer((s) => s.showStats);
  return (
    <div className="viewer-toolbar" role="toolbar" aria-label="3D view">
      <button type="button" className="button button-small" onClick={viewer.fit}>
        Fit to view
      </button>
      <label className="tool">
        Explode
        <input type="range" min={0} max={1} step={0.01} value={explode} onChange={(e) => useViewer.setState({ explode: Number(e.target.value) })} />
      </label>
      <label className="tool">
        <input type="checkbox" checked={sectionOn} onChange={(e) => useViewer.setState({ sectionOn: e.target.checked })} />
        Section
      </label>
      {sectionOn && (
        <>
          <select aria-label="Section axis" value={sectionAxis} onChange={(e) => useViewer.setState({ sectionAxis: e.target.value as Axis })}>
            <option value="x">across</option>
            <option value="y">height</option>
            <option value="z">length</option>
          </select>
          <input aria-label="Section position" type="range" min={0} max={1} step={0.005} value={sectionAt} onChange={(e) => useViewer.setState({ sectionAt: Number(e.target.value) })} />
        </>
      )}
      <label className="tool tool-right">
        <input type="checkbox" checked={showStats} onChange={(e) => useViewer.setState({ showStats: e.target.checked })} />
        Measurements
      </label>
    </div>
  );
}

/* ------------------------------------------------------------------ measurements */

/** What the README numbers are read from: load times, triangle counts, and a timed turn of the camera. */
export function StatsPanel() {
  const { loads, bench, frame, renderer, pixelRatio, benchRunning, shown } = useViewer();
  const ms = (n: number | null) => (n === null ? '' : `${Math.round(n)} ms`);
  const lines = [
    `Graphics: ${renderer}`,
    ...loads.map((l) => {
      const b = bench.find((r) => r.lod === l.lod);
      return `${LOD_LABEL[l.lod]}: ${fmtBytes(l.bytes)}, ${fmtInt(l.triangles)} triangles, download ${ms(l.downloadMs)}, decode ${ms(l.parseMs)}, on screen after ${ms(l.shownAtMs)}${
        b ? `, ${b.fps.toFixed(1)} frames/s (average ${b.avgMs.toFixed(1)} ms, 95th percentile ${b.p95Ms.toFixed(1)} ms, ${b.calls} draw calls, ${b.width}×${b.height} px)` : ''
      }`;
    }),
  ];
  return (
    <div className="viewer-stats" aria-label="Measurements">
      <table>
        <thead>
          <tr>
            <th>Model</th>
            <th>Size</th>
            <th>Triangles</th>
            <th>Download</th>
            <th>Decode</th>
            <th>On screen after</th>
            <th>Frame time</th>
          </tr>
        </thead>
        <tbody>
          {loads.map((l) => {
            const b = bench.find((r) => r.lod === l.lod);
            return (
              <tr key={l.lod}>
                <td>{LOD_LABEL[l.lod]}</td>
                <td>{fmtBytes(l.bytes)}</td>
                <td>{fmtInt(l.triangles)}</td>
                <td>{ms(l.downloadMs)}</td>
                <td>{ms(l.parseMs)}</td>
                <td>{ms(l.shownAtMs)}</td>
                <td>{b ? `${b.avgMs.toFixed(1)} ms (${b.fps.toFixed(1)} fps), p95 ${b.p95Ms.toFixed(1)} ms` : 'not measured'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p>
        {renderer || 'Graphics adapter not reported'} · pixel ratio {pixelRatio}
        {frame ? ` · last frame ${fmtInt(frame.triangles)} triangles in ${frame.calls} draw calls at ${frame.width}×${frame.height} px` : ''}
      </p>
      <div className="button-row">
        <button type="button" className="button button-small" disabled={benchRunning || shown === null} onClick={viewer.runBench}>
          {benchRunning ? 'Measuring…' : 'Measure frame time (one camera turn)'}
        </button>
        <button type="button" className="button button-small" onClick={() => void navigator.clipboard.writeText(lines.join('\n')).then(() => toast.ok('Copied.'), toast.error)}>
          Copy as text
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ comments */

interface CommentsProps {
  rfqId: string;
  partId: string;
  threadId: string | null;
  threadLabel: string;
  canComment: boolean;
  comments: CommentView[];
  loading: boolean;
  error: unknown;
  modelVersion: string;
}

const ROLE_LABEL = { buyer: 'Buyer', manager: 'Manager', supplier: 'Supplier' };
const partName = (nodePath: string) => nodePath.split('/').pop() ?? nodePath;

function CommentsPanel({ rfqId, partId, threadId, threadLabel, canComment, comments, loading, error, modelVersion }: CommentsProps) {
  const qc = useQueryClient();
  const selectedId = useViewer((s) => s.selectedId);
  const draft = useViewer((s) => s.draft);
  const adding = useViewer((s) => s.adding);
  const [body, setBody] = useState('');
  const list = useRef<HTMLOListElement>(null);

  // Selecting a pin in the model brings its comment into view in the list.
  useEffect(() => {
    if (selectedId) list.current?.querySelector(`[data-comment="${selectedId}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [selectedId]);

  const post = useMutation({
    mutationFn: () => send<CommentView>('POST', `/rfqs/${rfqId}/threads/${threadId}/comments`, { partId, body: body.trim(), ...(draft ? { anchor: draft } : {}) }),
    onSuccess: (created) => {
      qc.setQueryData<CommentView[]>(keys.thread(rfqId, threadId ?? 'none'), (old) => [...(old ?? []).filter((c) => c.id !== created.id), created]);
      void qc.invalidateQueries({ queryKey: keys.threads(rfqId) });
      setBody('');
      viewer.setDraft(null);
      if (created.anchor) viewer.select(created.id);
    },
    onError: toast.error,
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (body.trim() !== '') post.mutate();
  };

  let pinNumber = 0;
  return (
    <aside className="viewer-side" aria-label="Comments">
      <h3>{threadId ? `Comments with ${threadLabel}` : 'Comments'}</h3>
      {threadId === null && <p className="muted small">Comments open when the RFQ has been sent.</p>}
      {loading && <p className="muted small">Loading comments…</p>}
      {error ? <p className="note note-bad small">{messageOf(error)}</p> : null}
      {threadId !== null && !loading && comments.length === 0 && <p className="muted small">No comments yet.</p>}
      <ol className="comment-list" ref={list}>
        {comments.map((c) => {
          const number = c.anchor ? ++pinNumber : null;
          return (
            <li key={c.id} data-comment={c.id} className={c.id === selectedId ? 'comment comment-selected' : 'comment'}>
              <button type="button" className="comment-button" aria-pressed={c.id === selectedId} onClick={() => (c.anchor ? viewer.focus(c.id) : viewer.select(c.id))}>
                <span className="comment-meta">
                  {number !== null && <span className="pin-number">{number}</span>}
                  <strong>{c.author.isMe ? 'You' : c.author.name}</strong>
                  <span className="muted small">
                    {ROLE_LABEL[c.author.role]} · {fmtDateTime(c.createdAt)}
                  </span>
                </span>
                <span className="comment-body">{c.body}</span>
                {c.anchor && (
                  <span className="muted small">
                    Pinned to {partName(c.anchor.nodePath)}
                    {c.anchor.modelVersion !== modelVersion && modelVersion !== '' ? ' · placed on an earlier version of the model' : ''}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ol>
      {canComment && threadId !== null && (
        <form className="composer" onSubmit={submit}>
          <textarea aria-label="New comment" placeholder="Write a comment" rows={3} maxLength={2000} value={body} onChange={(e) => setBody(e.target.value)} />
          <div className="button-row">
            {draft ? (
              <span className="pin-draft">
                Pin on {partName(draft.nodePath)}
                <button type="button" className="link" onClick={() => viewer.setDraft(null)}>
                  Remove
                </button>
              </span>
            ) : (
              <button type="button" className={adding ? 'button button-small button-active' : 'button button-small'} aria-pressed={adding} onClick={() => viewer.setAdding(!adding)}>
                {adding ? 'Click the model to place the pin' : 'Pin to the model'}
              </button>
            )}
            <button type="submit" className="button button-small button-primary" disabled={post.isPending || body.trim() === ''}>
              Send
            </button>
          </div>
        </form>
      )}
    </aside>
  );
}
