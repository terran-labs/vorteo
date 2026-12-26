/** Between two cells, and under each: the space between the rows of a list. */
export const SIDEBAR_PAGE_GUTTER = 2;
/** A cell's padding after its title. */
export const SIDEBAR_PAGE_CELL_END = 4;
/** A cell's inset, icon, the gap after it and its right padding, with a pixel to spare. */
const CELL_CHROME = 31 + SIDEBAR_PAGE_CELL_END;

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

/** A full row's two counts and the gaps before them: their icons and padding, then their digits. */
const COUNTS_CHROME = 55;
const COUNTS_DIGITS = 2.4;

interface PageLinks {
  /** The sidebar's own width. */
  width: number;
  /** The sidebar's padding on each side. */
  inset: number;
  /** The titles' text size. */
  fontSize: number;
  titles: readonly string[];
}

function longestTitle(titles: readonly string[]): number {
  return Math.max(
    0,
    ...titles.map((title) =>
      Array.from(title).reduce((sum, character) => sum + characterWidth(character), 0),
    ),
  );
}

/**
 * Whether a full row has room for its counts beside the longest title; the title comes first.
 * `titles` are those of the links that carry counts.
 */
export function sidebarPageCountsFit({ width, inset, fontSize, titles }: PageLinks): boolean {
  const text = (longestTitle(titles) + COUNTS_DIGITS) * fontSize;
  return CELL_CHROME + COUNTS_CHROME + text <= width - 2 * inset;
}

/**
 * Chrome for a collapsed Questions tile: left inset + icon + tight gap (28px at `inset: 2`) plus
 * the two full-height inline buttons (32px chevron + 32px expand-all on desktop) with zero right
 * padding (`paddingRight: 0`).
 */
const QUESTIONS_CELL_CHROME = 28;
const QUESTIONS_ACTIONS_DESKTOP = 64;
const QUESTIONS_ACTIONS_TOUCH = 88;

/**
 * Whether a collapsed Questions cell fits its title and both inline buttons inside one column of
 * `columns`. When false, Questions takes a full row in the grid so its title is never clipped.
 */
export function sidebarQuestionsFitsCell(input: {
  width: number;
  inset: number;
  fontSize: number;
  columns: 1 | 2 | 3;
  touch: boolean;
  title: string;
}): boolean {
  if (input.columns <= 1 || !Number.isFinite(input.width)) return false;
  const room = input.width - 2 * input.inset;
  const cellWidth = (room - (input.columns - 1) * SIDEBAR_PAGE_GUTTER) / input.columns;
  const titleWidth = longestTitle([input.title]) * input.fontSize;
  const actionsWidth = input.touch ? QUESTIONS_ACTIONS_TOUCH : QUESTIONS_ACTIONS_DESKTOP;
  return QUESTIONS_CELL_CHROME + titleWidth + actionsWidth <= cellWidth;
}

/**
 * How many columns the page links stand in: as many, up to three, as leave every title whole.
 * Every link's title decides, shown or not, and counts and states sit on the icons, so nothing
 * moves when a build starts or a Factory appears. An unmeasured sidebar keeps the list.
 */
export function sidebarPageColumns({ width, inset, fontSize, titles }: PageLinks): 1 | 2 | 3 {
  if (!Number.isFinite(width)) return 1;
  const cell = CELL_CHROME + longestTitle(titles) * fontSize;
  const room = width - 2 * inset;
  const fits = (columns: number) =>
    columns * (cell + SIDEBAR_PAGE_GUTTER) <= room + SIDEBAR_PAGE_GUTTER;
  if (fits(3)) return 3;
  return fits(2) ? 2 : 1;
}
