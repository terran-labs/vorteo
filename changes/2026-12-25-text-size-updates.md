### Fixes

- Changing the interface text size now resizes every label straight away. Some sidebar labels, such as Dashboard and History, kept their old size, and other labels could take the size of a different one.

## Maintenance review

Web only, in the vendored `react-native-unistyles` 3.2.4 patch; no protocol, daemon, native or storage change. Two faults in the library, both seen on a text size change. `deepMergeObjects` joined two `uni__dependencies` lists by index into a plain object, so an element that combines two themed styles never subscribed to theme updates; the lists are now joined as a list. Classes were named by their values alone, so two styles that held equal numbers shared a class and one of them kept the wrong number after the change; a themed class is now also named by its source style (`getSource` in `web/shadowRegistry`, passed to `web/registry`). Both are patched in `src`, `lib/module` and `lib/commonjs`. 3.9.1 still has the first fault. One added case in `unistyles-web-batching.test.ts` covers both. The Unistyles guide and the interface inventory are updated; README overview and onboarding are unchanged.
