import { useContext, useEffect, type RefObject } from "react";
import { getInterfaceScale } from "@/appearance/interface-zoom";
import { StreamRegionContext } from "./column-width";

const WHEEL_LINE_PX = 16;

function wheelDistance(event: WheelEvent, scroller: HTMLElement): number {
  if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) return event.deltaY * WHEEL_LINE_PX;
  if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) return event.deltaY * scroller.clientHeight;
  return event.deltaY / getInterfaceScale();
}

/**
 * The scroller is only as wide as the text column, so the space beside it has nothing to scroll.
 * This passes wheel input from there to the conversation. Parts of the region with their own
 * wheel input, such as the composer and the cards column, opt out with `OWN_WHEEL_DATASET`.
 */
export function useMarginWheelScroll(
  scrollerRef: RefObject<HTMLElement | null>,
  enabled: boolean,
): void {
  const regionRef = useContext(StreamRegionContext);
  useEffect(() => {
    const region = regionRef?.current as unknown as HTMLElement | null | undefined;
    if (!enabled || !region) return;
    const handleWheel = (event: WheelEvent) => {
      const scroller = scrollerRef.current;
      const target = event.target;
      if (!scroller || !(target instanceof Element) || scroller.contains(target)) return;
      // Pinch zoom and sideways swipes are not vertical scrolling.
      if (event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      if (target.closest("[data-own-wheel]")) return;
      // The stream and its jumps watch the scroller for wheel input to tell reading from layout.
      const { deltaX, deltaY, deltaMode } = event;
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaX, deltaY, deltaMode }));
      scroller.scrollTop += wheelDistance(event, scroller);
    };
    region.addEventListener("wheel", handleWheel, { passive: true });
    return () => region.removeEventListener("wheel", handleWheel);
  }, [enabled, regionRef, scrollerRef]);
}
