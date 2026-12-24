import { useWindowDimensions } from "react-native";

/** The widths Unistyles divides `{ xs, md }` style values at. */
export const BREAKPOINTS = {
  xs: 0,
  sm: 576,
  md: 600,
  lg: 992,
  xl: 1200,
};

/**
 * Whether a `{ xs, md }` style value would take its `xs` side. For styles that cannot use such a
 * value, because it becomes an `@media` rule on the web. Like that rule it reads the window's own
 * width: `useIsCompactFormFactor` divides at 500 and takes the interface zoom into account.
 */
export function useIsBelowMd(): boolean {
  return useWindowDimensions().width < BREAKPOINTS.md;
}
