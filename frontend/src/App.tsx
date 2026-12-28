import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { RequireAuth } from './components/RequireAuth';
import { Layout } from './components/Layout';
import { PageLoader } from './components/ui';

// Route-level code splitting: each page lives in its own chunk and is fetched
// on first visit, keeping the main bundle (shell + shared UI components) small.
const Login = lazy(() => import('./pages/Login'));
const Dashboard = lazy(() => import('./pages/Dashboard'));
const Users = lazy(() => import('./pages/Users'));
const Departments = lazy(() => import('./pages/Departments'));
const Employees = lazy(() => import('./pages/Employees'));
const AuditLogs = lazy(() => import('./pages/AuditLogs'));
const Profile = lazy(() => import('./pages/Profile'));
const MyRequests = lazy(() => import('./pages/MyRequests'));
const Approvals = lazy(() => import('./pages/Approvals'));
const RequestDetail = lazy(() => import('./pages/RequestDetail'));
const Delegations = lazy(() => import('./pages/Delegations'));
const Fleet = lazy(() => import('./pages/Fleet'));
const CarRequests = lazy(() => import('./pages/CarRequests'));
const MeetingRooms = lazy(() => import('./pages/MeetingRooms'));
const Inventory = lazy(() => import('./pages/Inventory'));
const Announcements = lazy(() => import('./pages/Announcements'));
const Manual = lazy(() => import('./pages/Manual'));
const ManualManage = lazy(() => import('./pages/ManualManage'));
const Messages = lazy(() => import('./pages/Messages'));
const Notifications = lazy(() => import('./pages/Notifications'));
const Suppliers = lazy(() => import('./pages/Suppliers'));
const Licenses = lazy(() => import('./pages/Licenses'));
const Procurement = lazy(() => import('./pages/Procurement'));
const PurchaseOrders = lazy(() => import('./pages/PurchaseOrders'));
const Rfqs = lazy(() => import('./pages/Rfqs'));
const Invoices = lazy(() => import('./pages/Invoices'));
const Reports = lazy(() => import('./pages/Reports'));
const Assets = lazy(() => import('./pages/Assets'));
const AssetReports = lazy(() => import('./pages/AssetReports'));
const Maintenance = lazy(() => import('./pages/Maintenance'));
const PettyCash = lazy(() => import('./pages/PettyCash'));
const Spending = lazy(() => import('./pages/Spending'));
const Payments = lazy(() => import('./pages/Payments'));
const RbacMatrix = lazy(() => import('./pages/RbacMatrix'));
const Settings = lazy(() => import('./pages/Settings'));
const ForcePasswordChange = lazy(() => import('./pages/ForcePasswordChange'));
const BackupNas = lazy(() => import('./pages/BackupNas'));

export default function App() {
  return (
    // outer boundary covers /login; Layout's inner boundary keeps the sidebar
    // and chrome stable while an authenticated page chunk loads
    <Suspense fallback={<PageLoader />}>
      <Routes>
        <Route path="/login" element={<Login />} />
        {/* held outside Layout until an administrator-issued password is replaced */}
        <Route
          path="/change-password"
          element={
            <RequireAuth>
              <ForcePasswordChange />
            </RequireAuth>
          }
        />
        <Route
          path="/"
          element={
            <RequireAuth>
              <Layout />
            </RequireAuth>
          }
        >
          <Route index element={<Dashboard />} />
          <Route path="requests" element={<MyRequests />} />
          <Route path="requests/:id" element={<RequestDetail />} />
          <Route path="approvals" element={<Approvals />} />
          <Route path="delegations" element={<Delegations />} />
          <Route path="fleet" element={<Fleet />} />
          <Route path="car-requests" element={<CarRequests />} />
          {/* the fleet desk's doc numbers open the same detail page inside its own nav */}
          <Route path="car-requests/:id" element={<RequestDetail />} />
          {/* odometer training lives in Settings now — keep the old link working */}
          <Route path="odometer-training" element={<Navigate to="/settings?tab=odometer" replace />} />
          <Route path="meeting-rooms" element={<MeetingRooms />} />
          <Route path="inventory" element={<Inventory />} />
          <Route path="announcements" element={<Announcements />} />
          {/* User Manual — every signed-in user reads; no permission gate */}
          <Route path="manual" element={<Manual />} />
          <Route path="manual/manage" element={<ManualManage />} />
          <Route path="manual/:slug" element={<Manual />} />
          <Route path="messages" element={<Messages />} />
          <Route path="notifications" element={<Notifications />} />
          <Route path="suppliers" element={<Suppliers />} />
          <Route path="licenses" element={<Licenses />} />
          <Route path="procurement" element={<Procurement />} />
          <Route path="purchase-orders" element={<PurchaseOrders />} />
          <Route path="rfqs" element={<Rfqs />} />
          <Route path="invoices" element={<Invoices />} />
          <Route path="purchase-reports" element={<Reports />} />
          <Route path="asset-register" element={<Assets />} />
          <Route path="asset-reports" element={<AssetReports />} />
          <Route path="maintenance" element={<Maintenance />} />
          <Route path="petty-cash" element={<PettyCash />} />
          <Route path="spend" element={<Spending />} />
          <Route path="payments" element={<Payments />} />
          <Route path="users" element={<Users />} />
          <Route path="departments" element={<Departments />} />
          <Route path="employees" element={<Employees />} />
          <Route path="audit-logs" element={<AuditLogs />} />
          <Route path="rbac" element={<RbacMatrix />} />
          <Route path="settings" element={<Settings />} />
          <Route path="profile" element={<Profile />} />
          <Route path="backup-nas" element={<BackupNas />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </Suspense>
  );
}
