/**
 * Resolve a theme token (`--reg-magenta`, `--warning`, …) into a colour string
 * an SVG presentation attribute accepts.
 *
 * SVG attributes do not take `var(...)`, and hardcoded hexes made chart lines
 * disagree with their legend swatch in every skin but one. Reading the active
 * value at render time keeps a line and its `bg-*` swatch in step; the fallback
 * covers tests and the first server-less paint.
 */
export function themeColor(token: string, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue(token)
    .trim();
  return value ? `hsl(${value})` : fallback;
}
