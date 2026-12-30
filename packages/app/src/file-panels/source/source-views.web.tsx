import { lazyPanelBody } from "@/panels/lazy-body";
import { loadCodeRuntime } from "@/utils/highlight-loader.web";
import { FilePanelLoading } from "../loading";

// CodeMirror, Vim, the find bar, and language parsers share one lazy chunk via
// loadCodeRuntime() so Metro never hoists @codemirror/* or @getpaseo/highlight into __common.
export const FileEditorView = lazyPanelBody({
  load: () => loadCodeRuntime().then((module) => module.FileEditorView),
  // `SourceEditor` shows Loading until the editor is ready.
  fallback: null,
});
export const FileSourceView = lazyPanelBody({
  load: () => loadCodeRuntime().then((module) => module.FileSourceView),
  fallback: <FilePanelLoading />,
});
