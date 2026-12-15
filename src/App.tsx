import { lazy } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { Toaster } from "sonner";
import { AlertCircle, Check, Info, TriangleAlert } from "lucide-react";
import AppLayout from "@/components/layout/AppLayout";
import { useAuth } from "@/hooks/useAuth";
import RegisterSkeleton from "@/components/auth/RegisterSkeleton";
import Lazy from "@/components/common/Lazy";
import "@/styles/toaster.css";
import "@/styles/auth.css";

const Login = lazy(() => import("@/pages/Login"));
const Register = lazy(() => import("@/pages/Register"));
const Dashboard = lazy(() => import("@/pages/Dashboard"));
const DashboardPosRedesign = lazy(() => import("@/pages/DashboardPosRedesign"));
const HeldTickets = lazy(() => import("@/pages/HeldTickets"));
const Inventory = lazy(() => import("@/pages/Inventory"));
const Customers = lazy(() => import("@/pages/Customers"));
const Employees = lazy(() => import("@/pages/Employees"));
const Statistics = lazy(() => import("@/pages/Statistics"));
const SalesReport = lazy(() => import("@/pages/SalesReport"));
const Expenses = lazy(() => import("@/pages/Expenses"));
const Quotes = lazy(() => import("@/pages/Quotes"));
const PurchaseOrders = lazy(() => import("@/pages/PurchaseOrders"));
const PurchaseHistory = lazy(() => import("@/pages/PurchaseHistory"));
const Suppliers = lazy(() => import("@/pages/Suppliers"));
const SettingsPage = lazy(() => import("@/pages/Settings"));
const AuditLogPage = lazy(() => import("@/pages/AuditLog"));
const PasswordResetsPage = lazy(() => import("@/pages/PasswordResets"));
const AccountApprovalsPage = lazy(() => import("@/pages/AccountApprovals"));
const ChangePassword = lazy(() => import("@/pages/ChangePassword"));
const PendingApproval = lazy(() => import("@/pages/PendingApproval"));
const PayrollHistoryPage = lazy(() => import("@/pages/PayrollHistory"));
const FinancialStatementsPage = lazy(() => import("@/pages/FinancialStatements"));
const StockTaking = lazy(() => import("@/pages/StockTaking"));
const StockSharing = lazy(() => import("@/pages/StockSharing"));
const Assets = lazy(() => import("@/pages/Assets"));
const ClientBilling = lazy(() => import("@/pages/ClientBilling"));
const Notifications = lazy(() => import("@/pages/Notifications"));
const NotFound = lazy(() => import("@/pages/NotFound"));

function BootFallback() {
  return (
    <div className="h-screen w-screen flex items-center justify-center bg-paper">
      <div className="flex items-center gap-3 text-ink-mute text-sm">
        <span className="w-2 h-2 rounded-full bg-magenta-reg animate-pulse-dot" />
        Loading workspace...
      </div>
    </div>
  );
}

function Protected({ children }: { children: React.ReactNode }) {
  const { user, profile, loading } = useAuth();
  if (loading) {
    return <BootFallback />;
  }
  if (!user) return <Navigate to="/login" replace />;
  if (profile?.mustChangePassword) {
    return <Navigate to="/change-password" replace />;
  }
  if (
    profile &&
    profile.approvalStatus &&
    profile.approvalStatus !== "approved"
  ) {
    return <Navigate to="/pending-approval" replace />;
  }
  return <>{children}</>;
}

const basename = import.meta.env.BASE_URL === "/" ? undefined : import.meta.env.BASE_URL.replace(/\/$/, "");

export default function App() {
  return (
    <BrowserRouter basename={basename}>
      <Toaster
        position="top-center"
        gap={10}
        icons={{
          success: <Check size={16} strokeWidth={2.5} aria-hidden="true" />,
          error: <AlertCircle size={16} strokeWidth={2} aria-hidden="true" />,
          info: <Info size={16} strokeWidth={2} aria-hidden="true" />,
          warning: <TriangleAlert size={16} strokeWidth={2} aria-hidden="true" />,
          loading: <Check size={16} strokeWidth={2} aria-hidden="true" />,
        }}
        toastOptions={{
          style: {
            background: "var(--toast-card, oklch(1 0 0 / 0.55))",
            color: "var(--toast-foreground, oklch(0.18 0 0))",
            border: "1px solid var(--toast-border, oklch(1 0 0 / 0.55))",
            borderRadius: "12px",
            fontFamily:
              "'DM Sans', ui-sans-serif, system-ui, sans-serif",
          },
        }}
      />
      <Routes>
        <Route path="/login" element={<Lazy><Login /></Lazy>} />
        <Route path="/register" element={<Lazy fallback={<RegisterSkeleton />}><Register /></Lazy>} />
        <Route path="/change-password" element={<Lazy><ChangePassword /></Lazy>} />
        <Route path="/pending-approval" element={<Lazy><PendingApproval /></Lazy>} />
        <Route
          path="/"
          element={
            <Protected>
              <AppLayout />
            </Protected>
          }
        >
          <Route index element={<Lazy><Dashboard /></Lazy>} />
          <Route path="pos-redesign" element={<Lazy><DashboardPosRedesign /></Lazy>} />
          <Route path="held" element={<Lazy><HeldTickets /></Lazy>} />
          <Route path="quotes" element={<Lazy><Quotes /></Lazy>} />
          <Route path="inventory" element={<Lazy><Inventory /></Lazy>} />
          <Route path="stock-taking" element={<Lazy><StockTaking /></Lazy>} />
          <Route path="stock-sharing" element={<Lazy><StockSharing /></Lazy>} />
          <Route path="assets" element={<Lazy><Assets /></Lazy>} />
          <Route path="purchase-orders" element={<Lazy><PurchaseOrders /></Lazy>} />
          <Route path="purchase-history" element={<Lazy><PurchaseHistory /></Lazy>} />
          <Route path="suppliers" element={<Lazy><Suppliers /></Lazy>} />
          <Route path="customers" element={<Lazy><Customers /></Lazy>} />
          <Route path="client-billing" element={<Lazy><ClientBilling /></Lazy>} />
          <Route path="sales-report" element={<Lazy><SalesReport /></Lazy>} />
          <Route path="expenses" element={<Lazy><Expenses /></Lazy>} />
          <Route path="financial-statements" element={<Lazy><FinancialStatementsPage /></Lazy>} />
          <Route path="statistics" element={<Lazy><Statistics /></Lazy>} />
          <Route path="employees" element={<Lazy><Employees /></Lazy>} />
          <Route path="payroll-history" element={<Lazy><PayrollHistoryPage /></Lazy>} />
          <Route path="audit-log" element={<Lazy><AuditLogPage /></Lazy>} />
          <Route path="password-resets" element={<Lazy><PasswordResetsPage /></Lazy>} />
          <Route path="account-approvals" element={<Lazy><AccountApprovalsPage /></Lazy>} />
          <Route path="settings" element={<Lazy><SettingsPage /></Lazy>} />
          <Route path="notifications" element={<Lazy><Notifications /></Lazy>} />
        </Route>
        <Route path="*" element={<Lazy><NotFound /></Lazy>} />
      </Routes>
    </BrowserRouter>
  );
}
