import { Navigate, Route, Routes } from 'react-router';
import { homeOf, useAuth } from './auth';
import { Layout } from './Layout';
import { Approvals } from './pages/Approvals';
import { Audit } from './pages/Audit';
import { Bench } from './pages/Bench';
import { Login } from './pages/Login';
import { RfqList } from './pages/RfqList';
import { RfqPage } from './pages/RfqPage';
import { SupplierHome } from './pages/SupplierHome';
import { SupplierRfq } from './pages/SupplierRfq';
import { Suppliers } from './pages/Suppliers';
import { Empty, Loading, Toasts } from './ui';

/**
 * Which pages exist for which role. This only decides what is drawn: every request is authorised
 * again by the API, so typing a staff URL as a supplier shows "not found" and fetches nothing.
 */
export function App() {
  const { user, ready } = useAuth();
  if (!ready) return <Loading />;
  const staff = user && user.role !== 'supplier';
  return (
    <>
      <Routes>
        <Route path="/login" element={user ? <Navigate to={homeOf(user)} replace /> : <Login />} />
        <Route element={user ? <Layout /> : <Navigate to="/login" replace />}>
          {user && <Route index element={<Navigate to={homeOf(user)} replace />} />}
          {staff && (
            <>
              <Route path="rfqs" element={<RfqList />} />
              <Route path="rfqs/:id" element={<RfqPage />} />
              <Route path="approvals" element={<Approvals />} />
              <Route path="suppliers" element={<Suppliers />} />
              <Route path="bench" element={<Bench />} />
              {user.role === 'manager' && <Route path="audit" element={<Audit />} />}
            </>
          )}
          {user?.role === 'supplier' && (
            <>
              <Route path="supplier" element={<SupplierHome />} />
              <Route path="supplier/rfqs/:rfqId" element={<SupplierRfq />} />
            </>
          )}
          <Route path="*" element={<Empty>This page does not exist, or you do not have access to it.</Empty>} />
        </Route>
      </Routes>
      <Toasts />
    </>
  );
}
