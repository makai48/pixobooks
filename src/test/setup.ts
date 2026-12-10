/**
 * Test environment setup (runs before every test file).
 *
 * jsdom implements `HTMLCanvasElement` but not its 2D context, so every canvas
 * call printed a "Not implemented" block. The app treats a missing context as
 * "measure with the fallback estimate", which is exactly what `null` produces.
 */
if (typeof HTMLCanvasElement !== "undefined") {
  HTMLCanvasElement.prototype.getContext = function getContext() {
    return null;
  } as unknown as HTMLCanvasElement["getContext"];
}

if (typeof window !== "undefined" && !window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}
