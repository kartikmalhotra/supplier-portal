import { useQuery } from '@tanstack/react-query';
import { lazy, Suspense, useEffect, useState } from 'react';
import { get, keys, type Part } from '../api';
import { ErrorNote, Loading } from '../ui';
import { useViewer } from '../viewer/store';

const PartViewer = lazy(() => import('../viewer/PartViewer'));

/** Where the unoptimised model is served from when it has been added to the build. It is not committed. */
const SOURCE_URL = '/bench-models/CarConcept.glb';

/**
 * Before-and-after measurements for the model optimisation, taken in the same viewer the users get.
 * The page is reachable at /bench for staff. It is a measuring tool, not part of a workflow.
 */
export function Bench() {
  const parts = useQuery({ queryKey: keys.parts, queryFn: () => get<Part[]>('/parts') });
  const [source, setSource] = useState(false);
  useEffect(() => {
    useViewer.setState({ showStats: true });
  }, []);
  const part = parts.data?.[0];

  return (
    <>
      <div className="page-head">
        <h1>Model measurements</h1>
      </div>
      <p className="muted">
        Load a model, wait until it is on screen, then press “Measure frame time”. The table keeps one row per model, so the optimised and the unoptimised file can be compared on the same machine. The numbers
        depend on this computer’s graphics adapter, which is shown under the table.
      </p>
      <div className="button-row pad">
        <label className="check">
          <input type="radio" name="bench-model" checked={!source} onChange={() => setSource(false)} /> Optimised, as users get it (preview, then full model)
        </label>
        <label className="check">
          <input type="radio" name="bench-model" checked={source} onChange={() => setSource(true)} /> Unoptimised source file
        </label>
      </div>
      {parts.isPending && <Loading />}
      {parts.error && <ErrorNote error={parts.error} />}
      {part && (
        <Suspense fallback={<Loading label="Loading the 3D viewer" />}>
          <PartViewer bare partId={part.id} rfqId="" threadId={null} threadLabel="" canComment={false} sourceUrl={source ? SOURCE_URL : undefined} />
        </Suspense>
      )}
    </>
  );
}
