import { AlertCircle, RefreshCw } from "lucide-react";
import { cn, toErrorMessage } from "@/lib/utils";

/**
 * The shared failed-fetch state for a list page.
 *
 * A list used to render its "nothing here yet" card when the query failed,
 * which told the shop its data was gone. This card says what actually happened
 * (the PostgREST message, details and code, not a generic "Failed") and offers
 * a retry, so the reader can tell an empty ledger from a broken one.
 */
export default function QueryErrorState({
  error,
  onRetry,
  title = "This list could not be loaded",
  className,
}: {
  error: unknown;
  onRetry?: () => void;
  title?: string;
  className?: string;
}) {
  return (
    <div
      role="alert"
      className={cn(
        "paper-card flex flex-col items-start gap-3 p-4 text-left",
        className,
      )}
    >
      <div className="flex items-start gap-2.5">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" strokeWidth={2} />
        <div className="min-w-0">
          <div className="text-sm font-semibold">{title}</div>
          <p className="mt-0.5 break-words text-[11.5px] leading-relaxed text-ink-mute">
            {toErrorMessage(error, "The server did not answer. Check the connection and try again.")}
          </p>
        </div>
      </div>
      {onRetry && (
        <button type="button" onClick={onRetry} className="btn btn-outline btn-sm">
          <RefreshCw className="h-3.5 w-3.5" />
          Try again
        </button>
      )}
    </div>
  );
}
