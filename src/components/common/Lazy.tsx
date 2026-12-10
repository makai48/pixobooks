import { Suspense, type ReactNode } from "react";
import RouteErrorBoundary from "./RouteErrorBoundary";

/**
 * One wrapper for a lazy route: its Suspense fallback plus a boundary that
 * keeps a crash inside the page slot. Replaces the 20+ copies of
 * `<Suspense fallback={…}>` in the router.
 */
export function PageFallback() {
  return (
    <div className="min-h-[45vh] w-full flex items-center justify-center">
      <div className="flex items-center gap-3 text-ink-mute text-sm">
        <span className="w-2 h-2 rounded-full bg-magenta-reg animate-pulse-dot" />
        Loading…
      </div>
    </div>
  );
}

export default function Lazy({
  children,
  fallback,
}: {
  children: ReactNode;
  fallback?: ReactNode;
}) {
  return (
    <RouteErrorBoundary>
      <Suspense fallback={fallback ?? <PageFallback />}>{children}</Suspense>
    </RouteErrorBoundary>
  );
}
