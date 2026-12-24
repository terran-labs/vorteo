import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FadingSingleLineText } from "./fading-single-line-text";

const LONG = "A made-up name that is far too long for the narrow place it is given";
const NARROW = { width: 80 };
const PLACES = ["first", "second", "third"] as const;
/**
 * As a thread's title: its box fills its place, so a new name does not change the box. The test
 * styles leave out what stands under `_web`, so the line is kept from wrapping here.
 */
const FILLS_ITS_PLACE = { flex: 1, minWidth: 0, whiteSpace: "nowrap" };

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

function draw(names: readonly string[], style?: typeof FILLS_ITS_PLACE) {
  flushSync(() =>
    root.render(
      names.map((name, index) => (
        <FadingSingleLineText
          key={PLACES[index]}
          style={style}
          containerStyle={NARROW}
          testID={PLACES[index]}
        >
          {name}
        </FadingSingleLineText>
      )),
    ),
  );
}

const fades = () =>
  [...container.querySelectorAll('[data-testid$="-clip"]')].map(
    (clip) => getComputedStyle(clip).maskImage !== "none",
  );

it.each([
  ["grows with the name", undefined],
  ["fills its place", FILLS_ITS_PLACE],
])("fades a name only while it is too wide, when its box %s", async (_box, style) => {
  draw([LONG, "Short"], style);
  await expect.poll(fades).toEqual([true, false]);

  draw(["Short", LONG], style);
  await expect.poll(fades).toEqual([false, true]);
});

it("measures every new name before it changes one, so a long list is laid out once", async () => {
  const steps: string[] = [];
  const width = Object.getOwnPropertyDescriptor(Element.prototype, "scrollWidth")!;
  vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) {
    steps.push("read");
    return width.get!.call(this) as number;
  });
  const setProperty = CSSStyleDeclaration.prototype.setProperty;
  vi.spyOn(CSSStyleDeclaration.prototype, "setProperty").mockImplementation(function (
    this: CSSStyleDeclaration,
    ...args
  ) {
    if (args[0] === "mask-image") steps.push("write");
    setProperty.apply(this, args);
  });

  draw([LONG, LONG, LONG]);
  await expect.poll(fades).toEqual([true, true, true]);

  expect(steps.lastIndexOf("read")).toBeLessThan(steps.indexOf("write"));
});
