/** Native clips a long line; only the web fades it. See single-line-fade.web.ts. */
export function fadeOverflowingEdge(_input: {
  clip: HTMLElement;
  text: HTMLElement;
  fadeWidth: number;
}): () => void {
  return () => {};
}
