import type { ReactElement } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";

/** What a passive mark says when pointed at: its name and, optionally, one line about it. */
export interface MarkExplanation {
  label: string;
  description?: string;
}

/** Long enough that a pointer crossing a dense list does not flash a label on every mark. */
export const MARK_HINT_DELAY_MS = 300;

/**
 * Explains a passive mark (a status dot, a count, a small glyph) on hover. With `asChild` the
 * child must be a host view or pressable and becomes the hover target; otherwise the mark is
 * wrapped in a plain view. It adds no tab stop: the row a mark sits in already names it for
 * keyboard and screen-reader users.
 */
export function MarkHint({
  label,
  description,
  asChild = false,
  style,
  children,
}: MarkExplanation & {
  asChild?: boolean;
  style?: StyleProp<ViewStyle>;
  children: ReactElement;
}) {
  return (
    <Tooltip delayDuration={MARK_HINT_DELAY_MS}>
      <TooltipTrigger asChild passive>
        {asChild ? children : <View style={style}>{children}</View>}
      </TooltipTrigger>
      <TooltipContent>
        <TooltipText label={label} description={description} />
      </TooltipContent>
    </Tooltip>
  );
}
