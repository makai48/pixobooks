// Lightweight observability: web-vitals (already a dep).
// Sentry is NOT wired: `@sentry/react` is not a dependency, and a dynamic
// import behind a variable specifier cannot fail the build, so it silently did
// nothing. Install it and import it statically before advertising a DSN.
export function initMonitoring(): void {
  try {
    void import("web-vitals").then((m) => {
      const report = (name: string, value: number) => {
        if (import.meta.env.DEV) {
          console.debug(`[web-vitals] ${name}:`, Math.round(value));
        }
      };
      m.onCLS((v) => report("CLS", v.value));
      m.onINP((v) => report("INP", v.value));
      m.onLCP((v) => report("LCP", v.value));
    }).catch(() => undefined);
  } catch {
    // never break boot
  }
}
