import React, { createContext, useContext, type ReactNode } from "react";

type SheetScope = "none" | "drawer" | "full-screen";

const BottomSheetScopeContext = createContext<SheetScope>("none");

export function BottomSheetScope({
  fullScreen = false,
  children,
}: {
  /** The sheet covers the whole phone screen instead of rising part of the way. */
  fullScreen?: boolean;
  children: ReactNode;
}) {
  return (
    <BottomSheetScopeContext.Provider value={fullScreen ? "full-screen" : "drawer"}>
      {children}
    </BottomSheetScopeContext.Provider>
  );
}

export function useIsInsideBottomSheet(): boolean {
  return useContext(BottomSheetScopeContext) !== "none";
}

/** True inside a sheet that covers the whole phone screen; false in a drawer or outside sheets. */
export function useIsInsideFullScreenSheet(): boolean {
  return useContext(BottomSheetScopeContext) === "full-screen";
}
