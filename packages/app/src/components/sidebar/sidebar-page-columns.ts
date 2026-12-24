/** Between two cells, and under each: the space between the rows of a list. */
export const SIDEBAR_PAGE_GUTTER = 2;
/** A cell's inset, icon, the gap after it and its right padding. */
const CELL_CHROME = 38;
/** The least space between a title and the count after it. */
const COUNT_GAP = 4;
/** "99+" at the count's text size, as a share of the title's. */
const COUNT_WIDTH = 1.65;

/**
 * About how wide a character of the interface font is, as a share of the text size. It sits a
 * little above the real width: too wide drops a column early, too narrow would cut a title.
 */
function characterWidth(character: string): number {
  // Chinese, Japanese and Korean characters fill a square.
  if (character >= "\u2e80") return 1;
  if ("ijl .,'’|·-".includes(character)) return 0.25;
  if ("frtI".includes(character)) return 0.36;
  if ("mwMW".includes(character)) return 0.87;
  if (character !== character.toLowerCase()) return 0.68;
  // Letters of other alphabets, such as Cyrillic, run a little wider than Latin ones.
  return character >= "\u0370" ? 0.6 : 0.58;
}

/**
 * How many columns the page links stand in: as many, up to three, as leave every title whole
 * beside a count. Every link's title decides, shown or not, and every cell keeps room for a count,
 * so nothing moves when a build starts or a Factory appears. An unmeasured sidebar keeps the list.
 */
export function sidebarPageColumns({
  width,
  inset,
  fontSize,
  titles,
}: {
  /** The sidebar's own width. */
  width: number;
  /** The sidebar's padding on each side. */
  inset: number;
  /** The titles' text size. */
  fontSize: number;
  titles: readonly string[];
}): 1 | 2 | 3 {
  if (!Number.isFinite(width)) return 1;
  const titleWidth = Math.max(
    0,
    ...titles.map((title) =>
      Array.from(title).reduce((sum, character) => sum + characterWidth(character), 0),
    ),
  );
  const cell = CELL_CHROME + COUNT_GAP + (titleWidth + COUNT_WIDTH) * fontSize;
  const room = width - 2 * inset;
  const fits = (columns: number) =>
    columns * (cell + SIDEBAR_PAGE_GUTTER) <= room + SIDEBAR_PAGE_GUTTER;
  if (fits(3)) return 3;
  return fits(2) ? 2 : 1;
}
