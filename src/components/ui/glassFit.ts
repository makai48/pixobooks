/**
 * Content-hugging dropdown width (GLOBAL RULE): the longest label plus a
 * bounded headroom allowance, floored at 64px so tiny labels like "All" or
 * "2026" still fit their text. Callers keep the allowance at or below 25%.
 *
 * Measurement is cached because every `GlassSelect` measures twice per render
 * and call sites pass freshly-built option arrays (an inline literal is a new
 * array identity every render). Without the cache each keystroke on a dense
 * page created dozens of canvas contexts. The cache is dropped once the web
 * font has loaded, so widths are re-measured against the real typeface.
 */
const CACHE_LIMIT = 500;
const cache = new Map<string, number>();
let context: CanvasRenderingContext2D | null | undefined;
let fontsHooked = false;

function measureContext(): CanvasRenderingContext2D | null {
  if (context !== undefined) return context;
  if (typeof document === "undefined") {
    context = null;
    return context;
  }
  context = document.createElement("canvas").getContext("2d");
  if (context) context.font = "14px Inter, ui-sans-serif, system-ui, sans-serif";
  if (!fontsHooked && typeof document.fonts !== "undefined") {
    fontsHooked = true;
    // A pre-load measurement uses the fallback face; re-measure afterwards.
    void document.fonts.ready.then(() => {
      cache.clear();
      context = undefined;
    });
  }
  return context;
}

export function glassFitWidth(
  labels: readonly string[],
  headroom = 0.15,
  chromePx = 0
): number | undefined {
  if (typeof document === "undefined") return undefined;
  const ctx = measureContext();
  const key = `${headroom}|${chromePx}|${labels.join("\u0001")}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  let longest = 0;
  for (const label of labels) {
    const measured = ctx ? ctx.measureText(label).width : label.length * 7.5;
    longest = Math.max(longest, measured);
  }
  // Headroom applies to the text itself; the control's own padding, chevron
  // and optional check icon are added separately so they never eat into it.
  const width = Math.max(64, Math.ceil(longest * (1 + headroom) + chromePx));
  if (cache.size >= CACHE_LIMIT) cache.clear();
  cache.set(key, width);
  return width;
}
