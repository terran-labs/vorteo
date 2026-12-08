import { createContext, useContext } from "react";
import { VORTON_SHAPE, type ThemeShape } from "@/styles/theme";

export const ThemeShapeContext = createContext<ThemeShape>(VORTON_SHAPE);

/**
 * The active appearance's shape tokens, for layout math that cannot live in a stylesheet. The
 * value changes only when the appearance or the touch layout does. Styles read `theme.shape`.
 */
export function useThemeShape(): ThemeShape {
  return useContext(ThemeShapeContext);
}
