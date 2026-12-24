const OVERFLOW_TOLERANCE_PX = 1;

interface FadingLine {
  clip: HTMLElement;
  text: HTMLElement;
  fadeWidth: number;
  /** What the clip shows now; null before the first measurement. */
  fades: boolean | null;
}

const linesByElement = new Map<Element, FadingLine>();
let observer: ResizeObserver | null = null;

function showFade(line: FadingLine, fades: boolean): void {
  if (line.fades === fades) return;
  const first = line.fades === null;
  line.fades = fades;
  // A name that fits needs nothing written: the clip has no mask yet.
  if (first && !fades) return;
  const { style } = line.clip;
  if (!fades) {
    style.removeProperty("mask-image");
    style.removeProperty("-webkit-mask-image");
    return;
  }
  const mask = `linear-gradient(to right, black calc(100% - ${line.fadeWidth}px), transparent 100%)`;
  style.setProperty("mask-image", mask);
  style.setProperty("-webkit-mask-image", mask);
}

/**
 * Every width is read before any mask is written. Reading after a write makes the browser lay the
 * page out again, once per row when a folder unfolds.
 */
function updateFades(entries: readonly ResizeObserverEntry[]): void {
  const lines = new Set<FadingLine>();
  for (const { target } of entries) {
    const line = linesByElement.get(target);
    if (line) lines.add(line);
  }
  const measured = [...lines].map((line) => ({
    line,
    fades: line.text.scrollWidth > line.clip.clientWidth + OVERFLOW_TOLERANCE_PX,
  }));
  for (const { line, fades } of measured) showFade(line, fades);
}

/**
 * Fades the clip's right edge while its text is wider than the clip. The observer reports each new
 * line once before the browser paints it, so a long name never shows a hard edge first.
 */
export function fadeOverflowingEdge(input: {
  clip: HTMLElement;
  text: HTMLElement;
  fadeWidth: number;
}): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  observer ??= new ResizeObserver(updateFades);
  const line: FadingLine = { ...input, fades: null };
  linesByElement.set(line.clip, line);
  linesByElement.set(line.text, line);
  observer.observe(line.clip);
  observer.observe(line.text);
  return () => {
    observer?.unobserve(line.clip);
    observer?.unobserve(line.text);
    linesByElement.delete(line.clip);
    linesByElement.delete(line.text);
    showFade(line, false);
  };
}
