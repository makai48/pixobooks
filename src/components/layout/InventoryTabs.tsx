import { lazy, Suspense, useState } from "react";
import { useLocation } from "react-router-dom";
import {
  ArrowRightLeft,
  Landmark,
  Boxes,
  ClipboardList,
  History,
  ShoppingBag,
  Truck,
  Ruler,
} from "lucide-react";
import SubNav, { type SubNavItem } from "./SubNav";
import { useAuth } from "@/hooks/useAuth";

const UomManagerModal = lazy(
  () => import("@/components/features/uom/UomManagerModal"),
);
const ROUTES = [
  "/inventory",
  "/stock-taking",
  "/stock-sharing",
  "/purchase-orders",
  "/purchase-history",
  "/assets",
  "/suppliers",
];

export default function InventoryTabs() {
  const { pathname } = useLocation();
  const { can } = useAuth();
  const [unitsOpen, setUnitsOpen] = useState(false);

  if (!ROUTES.includes(pathname)) return null;

  // Each tab uses its own grant; the older umbrella keys stay accepted so
  // stored permission arrays keep working.
  const canUnits =
    can("inventory.units") || can("settings.units") || can("settings.manage");
  const canShare =
    can("stocksharing.view") || can("stocksharing.manage") ||
    can("inventory.edit") || can("settings.manage");

  const items: SubNavItem[] = [
    { to: "/inventory", label: "Stock", icon: Boxes },
    { to: "/stock-taking", label: "Stock Take", icon: ClipboardList },
    { to: "/purchase-orders", label: "PO", icon: ShoppingBag },
    { to: "/purchase-history", label: "Purchase History", icon: History },
    ...((can("assets.view") || can("inventory.view") || can("settings.manage"))
      ? [{ to: "/assets", label: "Assets", icon: Landmark }]
      : []),
    ...(can("suppliers.view") || can("suppliers.manage")
      ? [{ to: "/suppliers", label: "Suppliers", icon: Truck }]
      : []),
  ];

  if (canUnits) {
    items.push({
      label: "Units",
      icon: Ruler,
      onClick: () => setUnitsOpen(true),
      active: unitsOpen,
    });
  }
  if (canShare) {
    items.push({
      to: "/stock-sharing",
      label: "Sharing",
      icon: ArrowRightLeft,
    });
  }

  return (
    <>
      <div className="shrink-0 border-b bg-card/80 backdrop-blur px-3 md:px-6 py-2">
        <SubNav items={items} className="!bg-transparent !border-0 !shadow-none !p-0" />
      </div>
      {unitsOpen && (
        <Suspense fallback={null}>
          <UomManagerModal onClose={() => setUnitsOpen(false)} />
        </Suspense>
      )}
    </>
  );
}
