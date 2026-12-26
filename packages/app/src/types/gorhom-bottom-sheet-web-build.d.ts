// The sheet library ships types for its entry point only. A browser test that needs the real sheet
// loads the build the web page uses, which exports the same things.
declare module "@gorhom/bottom-sheet/lib/module/index.js" {
  export * from "@gorhom/bottom-sheet";
}
