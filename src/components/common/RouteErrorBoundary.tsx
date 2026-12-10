import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";

/**
 * Keeps a crashed route inside the shell.
 *
 * The boot boundary in `main.tsx` replaces the whole document, so one broken
 * page (a render error after a failed query, say) used to take the sidebar and
 * the unsaved work around it down with it. This boundary renders a card in the
 * page slot instead and offers a reload of the current route.
 */
export default class RouteErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    if (import.meta.env.DEV) {
      console.error("Route crashed:", error, info.componentStack);
    }
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div role="alert" className="paper-card m-3 flex flex-col items-start gap-3 p-4 md:m-4">
        <div className="flex items-start gap-2.5">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" strokeWidth={2} />
          <div className="min-w-0">
            <div className="text-sm font-semibold">This screen ran into a problem</div>
            <p className="mt-0.5 break-words text-[11.5px] leading-relaxed text-ink-mute">
              {this.state.error.message || "The page could not be rendered."}
            </p>
          </div>
        </div>
        <button
          type="button"
          className="btn btn-outline btn-sm"
          onClick={() => window.location.reload()}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Reload this screen
        </button>
      </div>
    );
  }
}
