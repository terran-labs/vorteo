# Design

Vorteo has no focus mode. Sidebar visibility and split-pane maximize controls remain explicit; the former focus-mode shortcut and palette command are removed. Upgrades discard its saved state without resetting other panel preferences.

Tokens — every color, font size, weight, spacing step, radius, icon size — live in `packages/app/src/styles/theme.ts`.

---

## 1. Character

Vorteo uses the six Vorton appearances: Starship, Dark Star, Scriptorium, Midas,
Ember and Neon. Dark Star is the default. All six use Dark Star typography: Barlow for interface and body text,
Barlow Condensed for headings, and the shared monospace stack for code.
Theme identity includes surfaces and shell textures. The appearance catalog records reference provenance;
semantic adapters in `packages/app/src/styles/theme.ts` keep working text,
status signals and terminal output readable.

Token groups beyond the palette describe how the chrome looks, so an appearance can change it
without a mode switch: every component renders the same tree and reads tokens.

- **Shape tokens** (`theme.shape`): panel and control radii, sidebar control, header, split-button
  and tab heights, tab padding and the gap inside a tab. Each field in `ThemeShape` names exactly
  what it moves. Every built-in appearance uses `VORTON_SHAPE`; a plugin theme may author a more
  compact set for pointer layouts. Touch and compact layouts always use `VORTON_SHAPE`, so primary
  targets stay 44px, and compact heights grow with the interface text size up to the default.
  Layout math that cannot live in a stylesheet reads active values with `useThemeDimension()`.
  Toolbar fit uses the same button size as the rendered controls, including the fixed touch target.
- **Frame, control style and depth** (`theme.chrome`, `theme.affordance`, `theme.depth`): whether
  panels float or dock flush with 1px lines, whether clickable controls show a resting hairline
  frame, and whether the theme declared five depth shades. Every built-in appearance floats, uses
  stock controls and declares no depth; a plugin theme may set each. Code asks
  `useIsDockedChrome()`, `useIsHairlineAffordance()` and `useIsDepthDeclared()`, never which theme
  is on, and the answer changes paint and spacing only: the same controls exist in the same order.
  Docked sizes are the `DOCKED_*` constants beside `FLOATING_PANEL_INSET`; header heights still
  come from `theme.shape`.
- **Signal tokens** (`footnote*`, `glyph*`, `artworkFilter`): how loudly diff stats, CI and
  service footnotes, the merged pull-request glyph, the context meter and project icons speak.
  Built-in appearances keep them in the text tones and show project icons in grayscale; a
  [plugin theme](plugins.md#contribute-a-theme) may map them to its status family and show project
  icons in color. Agent-state marks are not signal tokens: they keep the built-in status mark colours (`statusDot*`); a plugin theme can set only the held mark (`statusDotHeld`, through `status.held`), which defaults to the warning mark.
- **Selection and panel surfaces** (`surfaceSidebarSelected`, `surfaceSelectedTab`,
  `surfacePanel`): the selected sidebar row, the active workspace tab and the cards in the card
  column. Built-in appearances paint the tab with `surface2` and the cards with `surfaceSidebar`; a
  plugin theme may tint selection with its accent or lift the cards onto their own surface.

Native builds embed the licensed Barlow, Barlow Condensed, Manrope and Space
Grotesk faces through Expo's font plugin. See the [native font assets](../packages/app/assets/appearance-fonts/README.md)
for provenance, weight registration and native rebuild requirements. Keep
authored fallback order when selecting platform fonts.

Theme swatches are graphics, not button text. Keep their surfaces outside the
shared Button text wrapper so native layout preserves the compact pill dimensions.
Web uses the catalog's CSS gradients; native uses the matching SVG artwork.

Use Freed's floating panel treatment for navigation and its theme preview and
tooltip presentation. Keep decorative texture outside dense reading surfaces.
Honor explicit font overrides and reduced-motion preferences. Code stays
monospace across themes.

When Freed and Vorton differ in an interaction pattern, follow Freed. Vorton
supplies the appearance catalog; Vorteo shares Dark Star typography across it. The left sidebar and individual
right-hand cards share the floating panel surface. Files and Changes belong in
designated cards with the other right-hand cards. The right group has no outer
frame; its toolbar stands on the canvas, with the first card aligned to the
bottom of the left toolbar. The canvas behind every floating panel uses the same flat
`surface0` color. In Starship light, floating cards and navigation use the lighter
`surface2` tone through their shared `surfaceSidebar` token. Journal marker frames
are transparent; timeline segments stop at their edges instead of relying on a
background mask. The desktop left collapse control and keyboard shortcut retain
a minimal project rail, including after reload. Put the right collapse control
at the far right of the shared upper toolbar in either state. Desktop workspace tabs are the only central header, directly above the conversation scroller and its boundary fades. Tabs are 44px tall, grow to 420px for long labels and shrink toward 120px as more tabs open. The foreground tab shares the Latest button’s fully rounded floating surface, border and soft shadow; other tabs use muted text without a persistent fill. Settings and question tab strips retain `styles/tab-shape.ts`.
The sidebar overflow menu contains the compact Freed theme swatches. The overflow trigger
sits after Settings at the right end of the left toolbar. All three desktop
columns use the same 48px top toolbar, aligned to the floating panel inset.
In Electron, reserve window-control clearance once above all three columns.
The minimal project rail stays 64px wide because window controls sit above it.
The upper toolbar spans the central content and right-hand card regions. Its vertical workspace/split menu stays at the left, followed by action controls, with the explorer toggle at the far right. Environment context leads the second line of each tab tooltip, before agent ID and activity. It borrows space from the central tab row when the card column is narrow; tabs reserve that space rather than overlapping. At very small desktop widths, middle controls can scroll horizontally while the edge menu and toggle remain accessible. Collapsing the cards hides their normal actions but keeps the menu and toggle in this shared region.

The isolated demo uses the real file editor against a simulated file store.
Sample-file saves carry revisions, reject stale writes and notify subscribed
editors, Changes views and workspace totals. Web edits persist across reloads
in tab-local session storage; Reset restores the fixtures and preserves unrelated
browser data. Storage failures reject the save without changing the current file.
Simulated checklist edits use the shared checklist model, including dependency and
stale-editor checks, and update subscribed task cards and sidebar progress. Checklist
edits also persist in tab-local storage and Reset restores the sample catalog.
The server retains its native ID generation and equality adapter.

The demo composer accepts text and returns explicitly labeled scripted replies
about current tasks, changed files or appearance controls. Messages stay in
tab-local storage across reloads, retries do not duplicate them, and Reset clears
them. Attachments and real execution remain unavailable. Replies never claim
that a model or command ran.

As the viewport narrows, hide the supporting cards before reducing left navigation to its 64px project rail. Below the compact breakpoint, hide navigation behind its menu. Restore the left sidebar before the right when space returns. Treat responsive changes as presentation constraints, preserving saved widths and manual collapse choices. Explicit opens override the constraint until the next width change.

Supporting card disclosure preferences live in the device-local panel store and apply across every workspace, with separate maps for the right-hand stack and inline cards in the primary content view. Select by actual card placement before rendering; resizing restores that layout's choices without copying over the other map. Existing saved choices seed both maps once on upgrade. Keep Goal, Tasks, Journal, managed subagents, provider subagents, Files and Changes independent. The message queue always stays at the bottom of the primary conversation, outside the details sidebar, and uses its inline disclosure preference. Workspace selection must not reopen a folded card; explicit navigation or review commands may reveal it. Preserve height-only animation and reduced-motion behavior.

Both sidebar resizers use `SidebarResizeHandle` and the same pointer lifecycle.
Match Freed's centered 2px neutral gap indicator, transparent at rest, with
matching hover and drag opacity. Touch targets stay within panel bounds so
native hit testing can reach them. Keep the document, app root and theme-color
metadata synchronized with the central canvas. Safari owns its final toolbar
tint; inspect it in Safari during owner acceptance.

Coordinator recovery and repair setup use the existing status rows at the bottom of
the left sidebar, with accessible review buttons in the collapsed rail and compact
sidebar. They never float over the conversation composer.

Installation approvals, coordinator maintenance and Host/Dev updates use one
persistent floating toast stack in the lower right, outside both sidebars. Keep
the stack available across navigation and sidebar states, respect mobile safe
areas, and bound its height with scrolling. Pending requests and running updates
do not expire automatically. Review opens the exact tracked request in
Installation controls; relocating a notice never changes approval or
cancellation rules. Omit all operational notices on the welcome screen and its
connection sheets at every viewport size. Restore them after entering the application.
On compact workspace screens, place notices above the measured active composer
and keyboard. Release that clearance when the composer becomes inactive or
unmounts; retained background tabs must not move the notice stack.

Consistency comes from component reuse, not from hand-matching styles across surfaces. A row in the projects list, a row in settings, and a row in a modal are the same component, not three implementations that happen to look alike. When two surfaces do the same semantic thing in two different ways, one of them is wrong.

---

## 2. Component reuse

Loading indicators use `LoadingSpinner` with shared `LOADING_INDICATOR` geometry. Large page loaders use a 48px diameter and 1.5px stroke. Small loaders keep their 20px footprint with a 1px stroke; explicitly smaller icons scale the stroke down. Keep status-ring frames stable when thinning their outlines.

A semantic element used in three or more places is a primitive. One of a kind is a screen.

Primitives live in `packages/app/src/components/ui/` and `packages/app/src/components/headers/`. Card and row layout live in `packages/app/src/styles/settings.ts`. Section structure lives in `packages/app/src/screens/settings/settings-section.tsx`.

A pressable styled to look like a button is wrong; the button is `<Button>` (`packages/app/src/components/ui/button.tsx`). A pressable wrapping an icon is wrong; the icon action is `<ToolbarButton>` (`packages/app/src/components/ui/pane-content-toolbar.tsx`), which owns the hitbox, the rounded `interactionHighlight` fill on hover and press, the compact size, and the tooltip. Rows on a menu surface are `<MenuItem>`, or `<ComposerTrackRow>` in a track panel; other rows are `<PressHighlight>` (`packages/app/src/components/ui/press-highlight.tsx`), which flashes on native the moment a finger lands. A bare `<Text>` styled to look like a section header is wrong; the section header is `<SettingsSection>` (`packages/app/src/components/settings/headings/settings-section.tsx`). A docs link in its header is its `link` prop, which renders `Label ↗` on the title's rail; a ghost button with an arrow is wrong. A custom `Modal` for a confirmation is wrong; the confirmation is `confirmDialog` (`packages/app/src/utils/confirm-dialog.ts`). A hand-rolled overflow menu is wrong; the menu is `<DropdownMenu>` (`packages/app/src/components/ui/dropdown-menu.tsx`). A hand-rolled status pill is wrong; the pill is `<StatusBadge>` (`packages/app/src/components/ui/status-badge.tsx`). A circle pinned over a scrolling surface is wrong; the floating action is `<FloatingActionButton>` (`packages/app/src/components/ui/floating-action-button.tsx`), one per surface, and the surface reserves `FLOATING_ACTION_BUTTON_CLEARANCE` below its content so the button never traps the last row.

Before adding a new component, read `components/ui/`. The primitive usually exists.

---

## 3. Hierarchy

Hierarchy is conveyed through weight and color, not size. Most interface text is `fontSize.base`; compact metadata and hints use `fontSize.sm`. The distinction between a row's primary line and its secondary line is `foreground` versus `foregroundMuted`.

The authored interface ramp uses a 14px base. New native installs default to 15px; web and desktop default to 14px. The Appearance **Interface size** setting is the rendered `fontSize.base` value and scales the rest of the UI ramp proportionally. Primary readable content has its own `fontSize.content`, which defaults to 16px on native and 15px on web and desktop. It owns message bodies, composer input, Markdown, and PR prose. Controls, navigation, metadata, tool chrome, code, diffs, editors, and terminals stay on their interface or code tokens. **Code size** remains independent.

Weight has three tiers, applied by role:

- **Screen titles** — the title in app chrome — use `<ScreenTitle>` (`packages/app/src/components/headers/screen-title.tsx`), which renders `fontSize.base` at weight `400` on compact and `300` on desktop. The New workspace hero is the only larger product title; it uses `fontSize["2xl"]` (`packages/app/src/screens/new-workspace-screen.tsx`).
- **Structural labels** use `fontWeight.medium`. This applies to section labels above a stack of rows (`packages/app/src/components/agent-list.tsx:519-523`, `packages/app/src/components/keyboard-shortcuts-dialog.tsx:63-67`), form field labels above an input inside a modal (`packages/app/src/hosts/add-host/internal/add-host-modal.tsx:19-23`, `packages/app/src/hosts/add-host/internal/pair-link-modal.tsx:24-28`), the title at the top of a modal/sheet/dialog (`packages/app/src/components/adaptive-modal-sheet.tsx:90-94`, `packages/app/src/components/ui/combobox.tsx:1607-1611`, `packages/app/src/components/welcome-screen.tsx:48-53`), action button labels in tight components such as the sidebar callout actions (`packages/app/src/components/sidebar-callout.tsx:218-221`), and inline data emphasis on dense metadata rows (`packages/app/src/components/git-diff-pane.tsx:2322-2327`, `packages/app/src/components/file-explorer-pane.tsx:1115-1122`).
- **Content** uses `fontWeight.normal`. This applies to settings rows (`packages/app/src/styles/settings.ts`), sidebar primary list-item titles (`packages/app/src/components/sidebar-workspace-list.tsx:2680-2686`, `packages/app/src/components/agent-list.tsx:572-578`), `<StatusBadge>` text (`packages/app/src/components/ui/status-badge.tsx:56-60`), and `<SidebarCallout>` titles (`packages/app/src/components/sidebar-callout.tsx:175-180`).

The rule, condensed: text that _names_ a surface or a group is `medium`. Text that lives _inside_ a surface or a group is `normal`. Top-of-screen titles are `<ScreenTitle>`, which is lighter still.

Foreground is for the thing being acted on: row titles, section headings, the selected sidebar item. `foregroundMuted` is for context: hints, descriptions, secondary metadata, idle sidebar items, placeholders, status text.

`foregroundExtraMuted` is reserved for passive chrome that must sit behind muted text, such as an always-visible window control. Use the solid token instead of lowering SVG opacity; per-path opacity makes overlapping icon strokes render unevenly. Interactive hover and pressed states return to `foreground`.

Accent is the one CTA per surface. A `<Button variant="default">` filled with `accent` appears at most once on a page. Most pages have zero — settings is mostly toggles and text, the workspace pane is mostly content, the chat composer is the input itself.

Destructive is a color, not a click. Restart-daemon and remove-host are `<Button variant="outline">` in the row trailing slot; the destructive surface only appears inside the `confirmDialog` (`packages/app/src/screens/settings/host-page.tsx:541-547`). Workspace archive opens a confirm dialog before any red appears (`packages/app/src/components/sidebar-workspace-list.tsx`). Red appears after the user has indicated intent.

---

## 4. Buttons

The button is `<Button>` (`packages/app/src/components/ui/button.tsx`). It has five variants. Each has one job.

`default` is the one primary action on a surface — a solid borderless `accent` fill (`accentHover` on hover, which follows `accentBright` unless a plugin theme sets it). At most one per page. The primary slot inside an `<AdaptiveModalSheet>` and the highlighted action on the welcome screen are the canonical uses.

`secondary` is the paired action when two actions carry equal weight — a solid borderless `surface3` fill (`surface4` on hover), keeping visual noise low without bold contrast outlines. The component default is `secondary`, which matches its frequency in the codebase.

`outline` is the quieter low-frequency action that lives on a row — a solid borderless `surface2` fill (`surface3` on hover) rather than a hard-bordered transparent outline. Restart, Remove, Update on host detail (`packages/app/src/screens/settings/host-page.tsx:585-594`).

`ghost` is structural and non-committal — no border, no fill. Back arrows, header toggles, "Load more" footers (`packages/app/src/screens/sessions-screen.tsx:54-63`), more-affordances. Ghost is used when the affordance is part of the chrome, not a decision.

Header and toolbar controls use `interactionHighlight` for hovered, pressed, open, and selected
backgrounds. It is a translucent semantic fill so the same control works over the main surface and
the sidebar. Apply it as `backgroundColor`; setting `opacity` on the control also fades its content.

`destructive` is filled with `destructive`. Delete buttons use this red treatment, including buttons that open a confirmation. Keep confirmation behavior for destructive operations.

Modal and card bottom actions use `ActionFooter`: leave space above the row and right-align normal actions at their natural width. In editor modals with a secondary delete action alongside Save/Close, place the delete action first inside `ActionFooterLeading` at the far left. In confirmation or consequential-action modals (such as delete, remove, clear, switch, handoff, move, approve, or spend-credit dialogs) with a Cancel or Back button, place Cancel/Back inside `ActionFooterLeading` on the far left and keep the consequential action on the far right. On narrow layouts, actions may wrap while retaining their left or right alignment. Field choices, header controls and toolbars are not footers.

Controls come in two sizes, defined once in `control-geometry.ts`. The default is the right size almost everywhere — pages, dialogs, forms, settings rows, the setup flow — so don't pass a size. It is 32px tall where a pointer drives it and 44px in the compact layout, so every phone control is a full touch target; the breakpoint, not the caller, makes that choice. `sm` is 28px with `fontSize.sm` labels and is for tight chrome only: toolbars, nested settings rows, dense inline row actions. A `size="sm"` on an ordinary page or dialog is wrong, and so is choosing a size from `useIsCompactFormFactor()`.

Buttons are pills (`borderRadius.full`) with medium-weight labels; an icon-only button is a circle. `<Switch>` follows the same two sizes: a 34×20 track by default and in `sm`, 44×26 in the compact layout, and it reserves its size's control height so a row holding one lines up with a row holding a button. Buttons, text fields, dropdown triggers, and `<SegmentedControl>` (`packages/app/src/components/ui/segmented-control.tsx`) share the size contract — the same size name means the same height and label size on every control kind, so controls in one row line up. Segments run tighter than a button, because the gap between segments already reads as padding. The selected segment is a `surface3` fill with `foreground` text, not an inverted one — inverting it inside thin chrome puts a white slab in the toolbar. A settings row sizes the controls in its trailing slot itself, default in a card and `sm` when nested (`packages/app/src/components/ui/control-size.tsx`), so don't pass a size to a button, dropdown or field placed in a row. Code that computes with a control's height outside a stylesheet uses `controlHeightForLayout`. Never shrink a control's font or padding locally to fit a context — if the context needs a smaller control, the size tier is missing or the wrong one is in use.

A `<Pressable>` wrapping a `<Text>` is a sixth variant. It is wrong. `<Button>` accepts `style`, `textStyle`, `leftIcon`, `disabled`, `size`, and `variant`.

### Honest chevrons and split buttons

A down chevron (`⌄`) inside a control promises a second, separate action. When the whole control opens one menu and has no primary action of its own, such as a Scripts button with several scripts, draw one button with no chevron. Use a split button (`Commit | ⌄`, `Open | ⌄`) only when the left half runs a distinct primary action and the chevron opens a separate menu.

Chevron direction means one thing everywhere:

- A down chevron (`⌄`) opens a separate dropdown menu, such as the menu half of a split button.
- A side chevron (`▸`, turning down when open) folds a whole row or control open and closed in place.

### One control grammar per surface

Use one toggle mechanism per kind of surface, and never mix two on the same bar. A segmented switch on one side of a header and an on/off icon button on the other read as two different kinds of choice.

- Compact headers and toolbars: icon toggle buttons of one size, with the same active fill for On.
- Settings and preference forms: `<Switch>`.
- An explicit choice between three or more options: `<SegmentedControl>`.

### Settings controls

**What we use in one place, we use everywhere.** Start with the job a person wants to do. Use the platform standard that already solves it. Reuse the same control, wording and behavior wherever that job appears in Settings. Screen size changes where the detail opens. It does not change what a row does.

| Job                          | iOS and macOS                    | Android and Material                 | Vorteo Settings                                                                                                                                                                         |
| ---------------------------- | -------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browse a list                | Grouped list, sidebar and detail | Preference category, list and detail | Group related rows under one heading. Show the current value or a short summary. Keep the selection visible when both panes fit.                                                        |
| Open an item                 | Navigation link, split view      | Preference screen, list detail       | Tap or click the row. A trailing right chevron opens a page. On a wide screen select the row and update the adjacent detail.                                                            |
| Show more in place           | Disclosure group                 | Expandable list                      | Use the shared disclosure. Down and up carets only open and close the group.                                                                                                            |
| Add an item                  | Add row or plus control          | Add action, list item                | Put **Add** and the item name in the last row. Open one focused task. For a model, choose provider, choose model, adjust its settings and select **Done**. Return to the new row.       |
| Edit a list                  | Edit and Done, table editing     | Contextual action mode               | Open a row to edit its details. Keep the drag handle and Delete visible on lists that support those actions. Do not require an extra Edit step.                                         |
| Change order                 | Reorder handle, drag in a table  | Drag handle and drag to move         | Put the drag handle on the far left of every row. Tap the handle or press Enter for **Move up** and **Move down**. Announce the new position. Keep selection and default with the item. |
| Delete an item               | Delete control, swipe actions    | Delete action, swipe gesture         | Put **Delete** on the far right. Every delete asks first by name and offers **Cancel**. There is no Undo. A swipe alone never deletes. Explain restrictions at the row.                 |
| Confirm a destructive change | Alert, confirmation dialog       | Alert dialog                         | For every delete, name the item and explain the consequences first. Offer **Cancel** and the named destructive action. Cancel keeps the item and restores focus. There is no Undo.      |
| Turn a preference on or off  | Toggle                           | Switch preference                    | Use one labeled switch. Tapping its label also toggles it. Keep navigation separate.                                                                                                    |
| Pick one                     | Picker, checked menu             | Radio list                           | Open a list from the value row. Mark one selection. Return on selection unless the next step is configuration.                                                                          |
| Pick several                 | Multiple selection, checkmarks   | Checkbox list                        | Toggle each row independently. **Done** returns to the summary with all choices intact.                                                                                                 |
| Enter text or a number       | Text field, text editor          | Text field with supporting text      | Keep the label visible. Use the appropriate keyboard and show validation beside the field.                                                                                              |
| Adjust a range               | Slider, stepper                  | Slider                               | Show the value and unit. Provide a way to change it without dragging.                                                                                                                   |
| Find a setting               | Search field                     | Search bar                           | Search all sections, then open the matching page and focus the result.                                                                                                                  |
| Return or cancel             | Back, Cancel                     | Navigate up, system Back, Cancel     | Back goes one level and retains the draft. Cancel abandons the current task. Confirm before losing edits. Restore focus to the originating row.                                         |
| Finish and save              | Done, Save                       | Confirmation action, Save            | Done finishes the current task. When a parent form has a draft, show the pending change and use its single Save action. Otherwise persist on completion and report failures in place.   |

Apply the same list rules to profiles and to the models inside each profile. Profile order changes the display order. Model order changes which model is tried first. Only a deliberate default selection or deletion of the default changes the default. When a list is read-only or its order is fixed, omit unavailable editing actions.

Use the [iPhone keyboard list](https://support.apple.com/guide/iphone/add-or-change-keyboards-iph73b71eb/ios) and [Mac language list](https://support.apple.com/guide/mac-help/change-the-language-your-mac-uses-mh26684/mac) as examples of editing ordered lists. Android provides [preference controls](https://developer.android.com/develop/ui/views/components/settings/components-and-attributes), [drag and swipe](https://developer.android.com/reference/androidx/recyclerview/widget/ItemTouchHelper) and [swipe actions](https://developer.android.com/develop/ui/compose/touch-input/user-interactions/swipe-to-dismiss). The visible controls and grip menu give [a single-pointer alternative to dragging](https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html).

---

## 5. Borders

Borders group, separate, or rarely emphasize.

A logical block of related rows lives inside a card — one border around the whole group. The card primitive is `settingsStyles.card`; the keyboard-shortcuts dialog uses the same shape inline (`packages/app/src/components/keyboard-shortcuts-dialog.tsx:68-73`). The border defines what belongs together.

Rows after the first inside a card carry `settingsStyles.rowBorder` — a single top border. The first row never has one. The same divider pattern appears in the keyboard-shortcuts dialog rows (`packages/app/src/components/keyboard-shortcuts-dialog.tsx:74-83`). Rows do not need their own background to feel separated.

A list that is itself the page content — sidebar items in `sidebar-workspace-list.tsx`, the workspace list, the agent list (`packages/app/src/components/agent-list.tsx`) — uses spacing and surface, not borders, to separate items. Rows-in-a-card is an interior pattern; lists-as-pages are not.

Pane chrome — the workspace pane header, the file-explorer header, the diff pane header — uses a single bottom border to separate the header from the content (`packages/app/src/components/git-diff-pane.tsx:2328-2331`). One border, no shadow.

`borderAccent` is reserved for the outline button. Inputs use `border`. Single-thing borders are wrong; a single bordered element is either a card with one row (use the card) or it does not need a border.

---

Settings tab rows have a bottom border spanning the full content column. Tabs meet that line with square bottom corners and rounded top corners. Keep the border outside horizontal scrolling so it spans the column even when there are only a few tabs.

## 6. Pickers

Five primitives. The pick is determined by option count, the need to search, and how the picker is anchored.

`<DropdownMenu>` is for a small fixed set anchored to a trigger. Theme picker, kebab menus on workspace and project rows (`packages/app/src/components/sidebar-workspace-list.tsx:684-770`), row "more" menus. Items can be async (`status: "pending"`) and can include destructive entries. Under ~10 options where the user knows what they're looking for.

`<Combobox>` is for a large or searchable list. Host switcher in the sidebar footer, model selector in the composer, branch switcher in the workspace header (`packages/app/src/components/branch-switcher.tsx`). The user types to find the option, or the list is long enough to scroll.

`<ContextMenu>` is for right-click and long-press on a target. The row is the trigger; there is no visible affordance. Used for incidental actions on workspace rows in the sidebar (`packages/app/src/components/sidebar-workspace-list.tsx`).

`<AdaptiveModalSheet>` is for a focused task. Multi-field forms (`packages/app/src/hosts/add-host/internal/add-host-modal.tsx`, `packages/app/src/components/project-picker-modal.tsx`), confirmations with detail, anything that earns a backdrop. Bottom sheet on compact, centered card on desktop. Editors whose changes the user compares against the page behind them, such as the profile editor, pass `desktopPlacement="end"` to dock a full-height panel at the trailing edge instead. Both use `surface0`, the same base as a screen, so settings cards and inputs inside a modal match the Settings screen. Raw `Modal` is wrong for any of these.

`<AdaptiveModalSheet>` owns the presentation. Its content inset — the gutter that puts sheet content on the same rails as the sheet header — and compact bottom safe-area padding are the sheet's, not the caller's. A caller declares layout intent through `contentStyle` and never branches on form factor to add its own margins. If a sheet's first snap point is shorter than its header, content, and safe-area clearance, raise that snap point rather than moving the sheet container.

Pass `compactFullScreen` when a sheet's content wants the whole phone screen: a form, a long or searchable list, a log, a picture, several steps. It covers the screen with no handle, and closes from the X in its header, Escape or Android Back. Leave it off for a short confirm, a single field or a few choices, where the page behind is useful context. Desktop does not change. The Strata themes keep the drawer, and so does a narrow window whose own buttons sit in a top corner.

`confirmDialog` is for destructive yes/no and imperative confirmation. Promise-based: `await confirmDialog({ destructive: true, ... })`. Anything where a wrong click loses work.

Three themes is `DropdownMenu`. Thirty hosts is `Combobox`. A label and a value is `AdaptiveModalSheet`. "Are you sure?" is `confirmDialog`.

---

## 7. Density and rhythm

Settings detail pages, the projects detail page, and any list+detail content sit inside a centered, max-width 720 column (`packages/app/src/screens/settings-screen.tsx`, `packages/app/src/screens/projects-screen.tsx`). Lines stay readable, the eye does not have to track wide horizontal distances. Form modals carry their own narrower content frame (`packages/app/src/hosts/add-host/internal/add-host-modal.tsx`).

Workspace and chat surfaces use the full width — these are working surfaces, not reading surfaces. The composer carries `MAX_CONTENT_WIDTH` from `packages/app/src/constants/layout.ts` to keep lines readable while letting the workspace pane fill the rest.

Sections sit apart. `<SettingsSection>` owns its own bottom margin; the next thing is wrapped in another `<SettingsSection>`. The agent-list `sectionHeading` carries the same `marginTop`/`marginBottom` rhythm (`packages/app/src/components/agent-list.tsx:511-517`). Adding `marginBottom` to a section is wrong.

A section or group explains itself through the `info` prop on `<SettingsSection>` or `<SettingsGroup>` — an info icon beside the header that opens a tooltip (`packages/app/src/components/settings/headings/settings-info-tip.tsx`). A muted paragraph between the header and the card is wrong: it sits in the section's own gap, so it reads as a second heading rather than as prose belonging to the header. Explanatory copy that describes one row belongs to that row, as `settingsStyles.rowHint` inside the card.

Cards inside a section sit closer than sections. Rows inside a card touch — only the divider separates them. The rhythm is page → spacious; section → spacious; card → tight.

Settings rows retain their established content padding. Sidebar rows use the shared density with a 32px desktop or 44px touch minimum. Details rows preserve fixed 44px actions without additional vertical padding around those actions.

Conversation cards use `taskCardStyles` for their shared frame and header geometry. Heading clearance is equal on all edges, using the shared 2px, 3px and 4px width tiers. Headers and row controls are 44px on desktop and touch, without extra row padding. Accordion headings use `accordionTrigger` and `touchAccordionTrigger`, including future goal or question accordions. Their hover fill matches the adjacent action button at 44px on every input mode, centered within the header row. Hover changes the fill without changing the header height.

Rows revealed under a `<SettingsCollapsibleRow>` are nested rows, one step smaller than card rows: 8px of vertical padding, `fontSize.sm` text, `sm` controls, and one fixed height so rows with and without a trailing button line up. The collapsible row sets this for everything under it (`packages/app/src/components/settings/row-density.tsx`). Never pass a density to a row, and never pad or resize a nested row by hand.

The whitespace is the design.

---

## 8. Alignment

Things align to their glyphs, not to their boxes. A row's leading icon, its title, and the label of the button in its trailing slot sit on the same rails — the ink lines up, not the padding, not the touch target, not the hover background.

Pick the rails from the content, then hold them. A settings card establishes a leading rail at the icon's left edge and a trailing rail at the last glyph's right edge; every row in that card uses the same two. A row whose icon is absent still starts its title on the leading rail. Indentation is a new rail, not an arbitrary offset.

The pressable is bigger than the glyph, and that is fine. Hit areas grow outward from the aligned content — they never move it. A button that looks two pixels off because its padding is asymmetric is misaligned even though its box is correct.

Optical alignment beats arithmetic when a glyph disagrees with its bounding box. Icons with visual weight on one side, chevrons, and single-character labels usually need a small nudge to look centered. Trust the eye, then leave a comment saying the offset is optical.

One row off the rail makes the whole card look unconsidered.

---

## 9. Responsiveness

Compact-first. The small case is designed; the large case adds chrome around it.

Use `md: 600` for both the compact/wide layout boundary and responsive density, in logical points on native and CSS pixels on web. Do not add a separate density breakpoint. Measured content constraints remain independent: composer controls use `COMPACT_CONTENT_WIDTH` (500), so a narrow pane can keep compact controls inside a wide window.

The settings shell (`packages/app/src/screens/settings-screen.tsx`) and the projects screen (`packages/app/src/screens/projects-screen.tsx`) share the canonical list+detail navigation pattern:

- On compact: full-screen list with `<BackHeader>` at the top. Tapping a row pushes a full-screen detail with its own `<BackHeader>` that returns to the list.
- On wide layouts: a sidebar on the left holds the list with `surfaceSidebar` background. The content pane on the right holds the selected detail with `<ScreenHeader>`, `<HeaderIconBadge>`, and `<ScreenTitle>`.

The branching is one `useIsCompactFormFactor()` check at the top of the screen component. The list and the detail are the same components in both layouts; only the framing changes.

The workspace screen (`packages/app/src/screens/workspace/workspace-screen.tsx`) follows a different but parallel rule: tabs collapse on compact, panes split on desktop. The sidebar (`packages/app/src/components/left-sidebar.tsx`) is overlaid on compact and pinned on desktop.

On a narrow window using the wide layout, app navigation yields when the remaining width cannot accommodate the content topology. Settings prefers a 720px split (320px list + 400px detail); its list shrinks first to keep forms readable without reducing the detail below 400px. Explorer reserves at least 240px plus a 360px workspace. These are local space budgets, not compact breakpoints. The app sidebar shrinks from its preferred 320px toward a 200px minimum to leave a 400px center target; its preferred width fits at 720px. Temporary width clamps are render-only; widening restores the user's saved sidebar widths.

Electron window controls are top-corner obstructions, not a compact-layout condition. Rendered surfaces declare which top corners they physically occupy; only those corners receive clearance. Full-window overlays redeclare both corners. A focused split pane owns both corners; if focus restoration temporarily exposes the full split tree, the split boundary reserves one top strip instead of assigning a control rectangle to an arbitrarily narrow leaf.

Windows and Linux controls are fixed window chrome, outside scrolling header content. A tab rail that reaches them ends at their obstruction and shows the shared overflow fade. On macOS, the Explorer toggle occupies a fixed top-right window slot so opening and closing Explorer does not move the pointer target.

A new list+detail feature copies the settings shell. A new workspace-shaped feature copies the workspace shell. Inventing a third shape happens in design review, not in a PR.

---

## 10. Copy and voice

Sentence case. "Pair a device", "Danger zone", "Restart daemon", "Inject Vorteo tools", "No sessions yet", "Load more". Proper nouns retain casing — Vorteo, Beta, Stable, Local. Title case is wrong.

No trailing periods on row titles, labels, or buttons. No trailing period on a single-clause hint: "What happens when you press Enter while the agent is running" (`packages/app/src/screens/settings-screen.tsx:271-272`). Periods exist inside multi-sentence prose: "Restarts the daemon process. The app will reconnect automatically."

Empty-state strings are short noun phrases or short sentences: "No projects yet", "Select a project", "No sessions yet" (`packages/app/src/screens/sessions-screen.tsx:74-76`), "Host not found".

Buttons are imperative: Save, Cancel, Restart, Remove, Update, Install update, Add host, Load more. In-flight labels are present-participle with a literal three-dot ellipsis: "Saving...", "Restarting...", "Removing...", "Loading...".

Error copy is direct. "Unable to remove host" (`packages/app/src/screens/settings/host-page.tsx:697`), not "Sorry, we couldn't remove the host." Recovery instructions are concrete: "Wait for it to come online before restarting." Errors describe state; they do not editorialize.

Terminology:

- Workspace, never "checkout".
- Host, except where the user-facing concept is the daemon process itself ("Restart daemon").
- Project, not "repo" or "repository".
- Provider, not "model provider".
- Session and agent are distinct: a session is a historical entry in `sessions-screen.tsx`; an agent is a live entity in the workspace.

---

## 11. States

Loading is inline by default. `<LoadingSpinner size={14} color={foregroundMuted} />` sits next to the thing it relates to (`packages/app/src/screens/settings/providers-section.tsx:227-231`). Page-level loading is a centered `<LoadingSpinner size="large">` (`packages/app/src/screens/sessions-screen.tsx:69-72`). Card-level loading is a single short line, not a spinner. In-row dropdown items use `<DropdownMenuItem status="pending" pendingLabel="Removing...">`; the menu item handles its own pending state.

Screen-level empty states use a centered, muted noun phrase and at most one ghost button (`packages/app/src/screens/sessions-screen.tsx`). Sidebar list empty states use a quiet bordered card with a left-aligned `sm` title, a muted `sm` description, and `sm` `<Button>` actions. Use `secondary` for the primary action and `outline` for a secondary action (`packages/app/src/components/sidebar/empty-states.tsx`). Keep both forms short and free of illustrations.

Inline errors are a single sentence in `palette.red[300]` `xs`, sitting under the field or inside the card it relates to (`packages/app/src/screens/settings/providers-section.tsx:115-119`).

Page-level alerts — informational notices, success confirmations, warnings, or recoverable errors that need a small visible block on the page — use `<Alert>` (`packages/app/src/components/ui/alert.tsx`). Variants: `default`, `info`, `success`, `warning`, `error`. The chrome is quiet by design: a 1px tinted border, transparent background, a small variant-tinted icon, the title in the variant accent, the description in `foregroundMuted`. Actions go in the `children` slot as `<Button variant="outline">` — recovery actions are low-frequency and outline keeps them quiet alongside the alert's accent (`packages/app/src/screens/project-settings-screen.tsx`). One `<Alert>` at a time per region.

Sidebar callouts — cross-cutting alerts that apply across the whole app, such as Rosetta installation and available desktop updates — register through `useSidebarCallouts()` and render in the left sidebar via `<SidebarCallout>` (`packages/app/src/components/sidebar-callout.tsx`). The chrome uses a top border in the narrow sidebar column; bottom actions use the shared right-aligned footer and may wrap. Canonical sources: `packages/app/src/desktop/updates/rosetta-callout-source.tsx`, `packages/app/src/desktop/updates/update-callout-source.tsx`. Never import `<SidebarCallout>` into a page — that's what `<Alert>` is for.

Imperative errors are `Alert.alert("Error", "Unable to ...")` (the React Native `Alert` API, not this component) for failures that interrupt the flow and have no place on the page.

Disabled state is `opacity: theme.opacity[50]` on the outer pressable. Color changes for disabled state are wrong; a disabled button is the same button, dimmer.

Partial failure (a list mostly fine but one source errored) is a bordered banner above the list, listing each failure in red-300 `xs` (`packages/app/src/screens/projects-screen.tsx:151-159`). The list still renders.

State surfaces at the smallest scope it affects. Field error stays under the field; page error is a banner; flow-stopping error is an `Alert`.

Changing state must not move the layout. A row that grows when its badge arrives, a card that reflows when a count resolves, a list that jumps as data streams in — all wrong. Reserve the space the loaded state will need, so the skeleton, the spinner, and the content occupy the same box. A surface that shifts under the user stops feeling calm.

---

## 12. List rows

The row anatomy is a content column with an optional trailing slot. Inside a card the row is `settingsStyles.row`. Inside a sidebar list the row carries its own padding and `borderRadius.lg` per item (`packages/app/src/components/sidebar-workspace-list.tsx:2614-2625`).

Rows that drill into a detail lead with a chevron in the trailing slot (`ChevronRight`, `iconSize.sm`, `foregroundMuted`). The whole row is the `<Pressable>`. Pair-device row (`packages/app/src/screens/settings/host-page.tsx:644-668`), provider row (`packages/app/src/screens/settings/providers-section.tsx:92-132`), project row in the projects list. A fixed right chevron means navigation. Settings disclosures show a down caret beside their subject while closed and an up caret while open. Use `SettingsDisclosure` for the header and attached body. Keep independent commands outside the trigger. Follow this convention inside plugin settings screens as well.

Kebab menus (`<DropdownMenu>` with `<MoreVertical size={14} />` trigger) are for actions on the row, not navigation. Trigger style: `padding: 2`, `borderRadius: 4`, hover background `surface2`. Menu position: `align="end"`. Items use `<DropdownMenuItem leading={<Icon size={14} color={foregroundMuted} />} ...>`. Visibility is `isHovered || isTouchPlatform` — hover-revealed on web, always visible on native (`packages/app/src/components/sidebar-workspace-list.tsx:684-770`).

A row may carry both a chevron and a kebab when both navigation and row-level actions apply. Chevron sits at the end; kebab sits before it.

Switches and segmented controls also sit in the trailing slot. A row that both navigates and toggles is a `<Pressable>` with a `<Switch>` in the trailing slot — the switch calls `event.stopPropagation()` so the row press does not fire (`packages/app/src/screens/settings/providers-section.tsx:92-132`). Sidebar items that hold a status dot, a count, and a kebab follow the same rule (`packages/app/src/components/sidebar-workspace-list.tsx`).

Selected state on rows in a desktop list+detail uses `surfaceSidebarHover` as the background (`packages/app/src/screens/projects-screen.tsx`). Selected state on rows in the sidebar list uses `surface2` (`packages/app/src/components/agent-list.tsx:563-571`).

Every sidebar bottom (`LeftSidebar` desktop/mobile, `SettingsSidebar` desktop/mobile, and any future sidebar) must render the single canonical `<SidebarBottomFooter>` (`packages/app/src/components/sidebar/sidebar-bottom-footer.tsx`), which owns shared `spacingInset` bottom/horizontal padding, `SidebarInsetContext`, scroll-cut-line-only rules, status rows, and the identity/quota footer so sidebar bottoms cannot diverge.

---

## 13. Status pills and badges

There is exactly one token per status signal — `statusSuccess`, `statusDanger`, `statusWarning`, `statusMerged` — and every status surface uses it: PR state icons, CI check icons and pies, diff stats, file-change icons, status pills, usage bars. A surface does not get a quieter or louder variant because of where it sits. If a dense list feels loud, that is a density or weight problem; fix the density, not the color. The tokens are generated, not hand-picked — see the rule in `packages/app/src/styles/theme.ts` and regenerate rather than nudging one value. The level is set by the densest consumer, the sidebar workspace list.

Status **marks** are the one exception, and they are a family of their own — `statusDotSuccess`, `statusDotDanger`, `statusDotWarning`, `statusDotRunning`. Agent state marks read the first three only through `statusMarkColor` (`packages/app/src/utils/status-mark-color.ts`); the host page's connection dot and the Factory overview's stage track still read the tokens directly. `statusDotRunning` is no longer an agent state colour; it survives as the Factory track's active stage and a chart and meter accent. Same hues and the same generation rule, but their own band: 90% of gamut chroma against the status family's 55–60%. A mark is a few points of solid color with no label attached, so at the status band's chroma the marks read dimmer than the metadata beside them — backwards, since the mark is the row's state. Lightness is set by hue separation rather than by distance from the surface: at 6pt four dark hues on a light surface all read as one dark blob no matter how much contrast they have. So the light band runs as bright as the contrast floor allows at L=0.62, the last step where all four clear 3:1 against the sidebar's `surface2`; the dark band sits at L=0.72, where danger turns pink above. All four move together; regenerate the set, never one hue.

Status pills use the status token for text on the shared `surface3` and `border` shell. The neutral shell keeps the signal legible without manufacturing translucent colors outside the theme. The `<StatusBadge>` primitive (`packages/app/src/components/ui/status-badge.tsx`) is canonical; a pill never reaches into `palette`.

Status marks say how a thread, a workspace, a sub-agent or a Factory role is doing, and each state has exactly one. `agentStateMark` (`packages/app/src/utils/sidebar-agent-state.ts`) gives each state its mark beside the word `agentStateWord` gives it, and `<StatusMark>` (`packages/app/src/components/status-mark.tsx`) draws it. Sidebar rows (including the review-wait hourglass) and status headings, the compact sidebar strip, tabs, the tab switcher, the command palette, sub-agent rows and the sub-agent pill, project icons, Factory role chips and the Factory card's Needs you row, the workspace hover card and the hover key all render `<StatusMark>` rather than drawing their own.

In the project list, a workspace with two or more threads shows its thread count with a caret just before the row's trailing area. Pressing it folds the workspace's own threads out under the row, one sidebar level in: each line draws `<StatusMark>`, the thread's title, its open-question badge and its state word, most urgent first in the hover key's order and the newest first within a state, and pressing a line opens that thread. Lines are 28px on desktop and 44px on touch. Workspaces start folded and the choice is remembered on the device. Each line's tooltip explains its mark with the same mark, and the workspace hover card explains the count (`packages/app/src/components/sidebar/workspace-thread-rows.tsx`).

| State           | Mark                         |
| --------------- | ---------------------------- |
| Needs input     | Amber filled circle with a ! |
| Failed          | Red filled circle with a ×   |
| Ready to review | Green dot                    |
| Working         | Grey turning ring            |
| Waiting         | Grey hourglass, draining     |
| Unfinished      | Grey short list              |
| Idle            | Faint grey dot               |

- **Colour reports an outcome or a request.** Green went well, amber needs the owner or soon will, red failed. Working, Waiting, Unfinished and Idle ask nothing of the owner, so they are grey. The accent is never a status: it means selected, the primary action or a link.
- **A turning ring means live work right now, and nothing else.** A ring that stands still shows an amount, such as quota left or checklist progress. No ring stands for a state by itself.
- **Shape tells the states that want the owner apart**, so Failed and Ready to review never differ by colour alone.
- **Idle on an icon's corner draws nothing** (`cornerStateMark`), because the icon already holds the place. Where a mark has a slot of its own, such as a sidebar row, Idle keeps the faint dot so the rail has an edge.

Marks sit in the leading slot of a sidebar row, on an icon's bottom-right corner, or as a leading marker on a pill or chip. Pointing at a sidebar mark shows the key: every state's mark and word, drawn by the same component. Runs that end, such as a command, a check or an update, keep their own words; follow the same colour rule when giving them a mark.

Identity badges — the project icon, the sidebar host badge, and the PR-panel participant avatar — do not use the theme palette. They draw from the fixed ten-color identity table in `packages/app/src/styles/identity-colors.ts`, whose hexes are held to one contrast band so a color identifies rather than ranks. Project icons and PR avatars use it as a fill with a white letter — that is `identityColor`, one theme-independent hex per identity. Host badges use it as a _foreground_ on both the glyph and the label, which is a different contrast problem that the fill table cannot solve: no single hex clears 4.5:1 against both a near-white and a dark sidebar. Foregrounds therefore come from `identityForeground(name, colorScheme)`, one set per scheme, hue unchanged. That set is generated on the **status family's** lightness and chroma fraction, because a meta row puts a host badge beside a CI check and a diff stat, and two families at different lightness make the brighter one shout. Change the status band and this one changes with it. A host with no color assigned falls back to `foregroundMuted`. The table is theme-independent by design; do not fork it per theme, and do not add hexes to it without recomputing the band.

New status pills use `<StatusBadge>`. Identity, shortcut, and interactive link badges remain separate because color does not encode status there.

Every icon or compact status badge rendered on a sidebar row (leading status marks, trailing lifecycle/environment/activity badges such as Paused, Scheduled, Protected, Factory, Pinned, open questions, queued messages, active subagents, checklist progress flower, or running service globe) must also appear with the **exact same icon** and a plain-language explanation row in that row's hover card or tooltip (`WorkspaceHoverCard` / `WorkspaceHoverIconRows`, aligned on one shared 16px leading icon rail). Suppress redundant nested per-icon tooltip bubbles while inside an active desktop row hover card so two tooltips never collide. Installed execution environments always use `ExecutionEnvironmentIcon` (`packages/app/src/execution-installation/environment-icon.tsx`: `Monitor` + `KeyRound` for Host: full account access; `Box` for Dev container), never a generic `Server` icon (reserved for non-installation remote hosts or multi-host filters).

---

## 14. Forbidden

- `fontWeight.medium` on row titles, body text, badge text, or `<SidebarCallout>` titles. Medium is reserved for the structural-label tier described in §3 — section labels, modal/sheet titles, dense metadata emphasis, and tight action labels. Anything else is `normal`. `<ScreenTitle>` is responsive `400/300` and is never overridden.
- `<Pressable>` wrapping `<Text>` to make a button. `<Button>` exists.
- Importing `Pressable` or a `Touchable*` outside `components/ui/`. A raw pressable has no standard press or hover feedback, so every one drifts. `paseo/no-raw-pressable` reports it; the files on its burn-down list in `.oxlintrc.json` may only leave it.
- Importing a raw `ScrollView`, `FlatList`, `SectionList`, gorhom bottom-sheet scroller, or `Animated.ScrollView`. A raw scroller skips the scroll edge fade (§16). `paseo/no-raw-scroller` reports it; the files on its exemption list in `.oxlintrc.json` name their reason.
- Bare `<Text>` for a section header inside settings. `<SettingsSection>` exists.
- A muted paragraph between a section header and its card. Section-level explanation is the header's `info` tooltip (§7).
- A "Settings" CTA on a detail page. Detail pages are settings; settings is reached from the sidebar, the host entry, or a row's kebab menu.
- The word "checkout" in UI strings or identifiers. The term is "workspace".
- New color tokens or hardcoded hex outside the palette. The identity color table is the documented exception (§13), not a license.
- Placeholder text dimmed beyond `foregroundMuted`. No extra opacity, no italics, no ghost-text.
- `onPointerEnter` and `onPointerLeave`. They do not fire on native iOS. Hover uses Pressable's `onHoverIn`/`onHoverOut` gated with `isHovered || isCompact || isNative`.
- Raw DOM APIs without an `isWeb` guard.
- Spacing values outside the scale. `padding: 20` and `gap: 10` are wrong.
- Color changes for disabled state. Opacity only.
- Destructive actions without `confirmDialog`. Restart, remove, and future destructive actions are confirmed. Archive workspace is confirmed only when its worktree backing reports uncommitted changes or unpushed commits, or when archiving would delete something that exists nowhere else, such as a `.env` file that Git ignores; otherwise it archives immediately. The dialog names the files.
- Bespoke status pills. `<StatusBadge>` is the pill primitive.
- Raw `Modal` for a focused task. `<AdaptiveModalSheet>` is the modal primitive.
- Importing `ActivityIndicator` directly. `<LoadingSpinner>` is the loading primitive.
- Assembling `SidebarFooterBlock`, `SidebarStatusRows`, and `SidebarIdentityFooter` separately instead of rendering `<SidebarBottomFooter>`.
- Sidebar row icons omitted from the row's hover card / tooltip, or substituting a different icon (such as a generic `Server` icon instead of `ExecutionEnvironmentIcon`'s monitor-with-key for Host full account access).

---

## 15. Canonical surfaces by pattern

| Pattern                                             | Reference                                                                                                                                                                                                                               |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| List+detail (compact stack, desktop sidebar+pane)   | `packages/app/src/screens/settings-screen.tsx`, `packages/app/src/screens/projects-screen.tsx`                                                                                                                                          |
| Detail card+row                                     | `packages/app/src/screens/settings/host-page.tsx`, `packages/app/src/screens/settings/providers-section.tsx`                                                                                                                            |
| Section grouping inside a card list                 | `packages/app/src/screens/settings/settings-section.tsx`                                                                                                                                                                                |
| Form modal (label + input fields, primary + cancel) | `packages/app/src/hosts/add-host/internal/add-host-modal.tsx`, `packages/app/src/hosts/add-host/internal/pair-link-modal.tsx`, `packages/app/src/components/project-picker-modal.tsx`                                                   |
| Destructive confirmation                            | `confirmDialog` invoked from `packages/app/src/screens/settings/host-page.tsx:541-547`                                                                                                                                                  |
| Centered hero / first-run                           | `packages/app/src/components/welcome-screen.tsx`                                                                                                                                                                                        |
| Sidebar list (workspaces, hosts)                    | `packages/app/src/components/sidebar-workspace-list.tsx`, `packages/app/src/components/left-sidebar.tsx`                                                                                                                                |
| Live list of items with sections (agents)           | `packages/app/src/components/agent-list.tsx`                                                                                                                                                                                            |
| Historical list (sessions)                          | `packages/app/src/screens/sessions-screen.tsx`                                                                                                                                                                                          |
| Workspace pane (multi-tab, split)                   | `packages/app/src/screens/workspace/workspace-screen.tsx`                                                                                                                                                                               |
| Composer / message input                            | `packages/app/src/components/composer.tsx`, `packages/app/src/components/message-input.tsx`                                                                                                                                             |
| Pane chrome with single bottom border               | `packages/app/src/components/git-diff-pane.tsx`, `packages/app/src/components/file-explorer-pane.tsx`, `packages/app/src/components/terminal-pane.tsx`                                                                                  |
| Page-level alert (info / success / warning / error) | `packages/app/src/components/ui/alert.tsx`, `packages/app/src/screens/project-settings-screen.tsx`                                                                                                                                      |
| Sidebar callout (cross-cutting alert)               | `packages/app/src/components/sidebar-callout.tsx`, `packages/app/src/contexts/sidebar-callout-context.tsx`, `packages/app/src/desktop/updates/rosetta-callout-source.tsx`, `packages/app/src/desktop/updates/update-callout-source.tsx` |
| Searchable picker                                   | `packages/app/src/components/ui/combobox.tsx`, `packages/app/src/components/branch-switcher.tsx`                                                                                                                                        |
| Trigger-anchored menu                               | `packages/app/src/components/ui/dropdown-menu.tsx` (used in `sidebar-workspace-list.tsx`, theme picker)                                                                                                                                 |
| Right-click / long-press menu                       | `packages/app/src/components/ui/context-menu.tsx` (used in `sidebar-workspace-list.tsx`)                                                                                                                                                |
| Headers (back, screen, menu)                        | `packages/app/src/components/headers/back-header.tsx`, `screen-header.tsx`, `menu-header.tsx`                                                                                                                                           |

## 16. Scroll edges

Every scroll area fades its content at an edge that has more content past it, and only there. The fade grows with the distance scrolled, up to 24px, so a list at rest has a crisp top and a scroller that fits paints no fade at all. In standard floating themes the fade alone marks the scrolling edge (no heading-base divider rule is drawn); in docked themes content dissolves just inside the bounding rule and the rule itself and the scroller's background are never faded. The conversation uses the same mask at 64px. Horizontal strips (settings tabs, attachment strips, the compact project rail) fade sideways the same way.

The fade is part of the shared scrollers: `ScrollView`, `FlatList`, `BottomSheetScrollView` and `BottomSheetFlatList` from `@/components/ui/scroll-view` apply it by default, so a new scroll area inherits it by using them. A plain DOM scroller uses `useElementEdgeFade` from `@/components/ui/scroll-edge-fade`. A sticky header inside a scroller carries `dataSet={SCROLL_EDGE_STICKY_DATASET}`, and the fade starts below it. `edgeFade={false}` is for code, diff and terminal surfaces, where a faded line hurts reading and selection; tool call output fades vertically but never sideways. The workspace tab rail draws its own `HorizontalScrollBoundaryShades`, which also work on native.

The fade is a CSS mask, so it is web only. Native scrollers render unfaded.

## Brand icon

Vorteo uses the centered hidden-turn V signature. The approved color and white raster masters live in `packages/app/assets/brand/`. Keep their contours and loop shading intact. The dark treatment preserves the silhouette for light surfaces. Vorteo uses one product interface and the same signature across supported platforms.

Run `node scripts/generate-vorteo-icons.mjs` with ImageMagick and Potrace installed to regenerate app, browser status, website, Apple touch, PWA, Android and desktop assets. On macOS, the script also uses the system `iconutil` to package the desktop icon. Desktop backgrounds have rounded corners; mobile and web app backgrounds let the operating system apply its mask.

Installed web app icons and the manifest use content-addressed filenames. Keep older public assets for open clients and the guarded publisher. The HTML template owns the initial favicon and Apple touch icon; Expo's asset pipeline owns the status favicons. A source update requires a rebuilt installation before its icon changes. Existing Safari web apps may need their icon refreshed or the web app added again.

### Transient card status

Brief progress messages belong at the right edge of the heading, immediately before its action buttons. Use `CardHeaderStatus` as a mounted single-line slot, including while idle, so status changes cannot add a row or change card height. Truncate long text visually while preserving its accessible label. Keep persistent errors and recovery controls in the body where users can read and act on them. Settings sections expose the same slot through `status`.

### Card list order

Lists in conversation cards share one order. Need decides the group, in the sidebar's status order (`STATUS_BUCKET_ORDER`): needs input, failed, ready to review, working, then done. Inside a group the newest is first, by when the row entered its state, so a row moves only when its state changes; use `orderCardRows` (`packages/app/src/card-list/order.ts`). When a record's time also moves for changes that are not a state change, such as a rename, keep the first time seen while the row stays in its state. A row that moves to another group while the list is on screen is tinted for 1.6 seconds, in its new state's status colour or the row hover fill for grey states, then fades over 0.4 seconds; nothing is tinted on first render or for a move made while the list was hidden, a second move restarts the tint, and reduced motion keeps the hold and drops only the fade (`useBandChangeTints`, `CardRowTint`). While anything above them is live, more than three ended rows fold behind one line that names the most recent of them (`foldsEndedRows`). Background work follows the order: failed and lost work first, then running work, then what ended. Where this guide already gives a card its own order, that order stands: the journal and the conversation keep the order they were written, and the message queue keeps its sending order.

### Conversation card disclosures

Tasks, Messages, Goals and sub-agent cards use `CardDisclosure`. The title comes first, followed by the collapse arrow and then any count badge. Header actions and transient status remain available while collapsed. Keep local draft state mounted when folding Messages or Goals; collapsing changes visibility, not queue delivery or goal execution.

### Reorder persistence

A dropped row stays at its destination while the order saves. Asynchronous `DraggableList` handlers return the save promise so the shared web/native handoff can preserve the order until authoritative data changes. Keep row content current during that interval, retire the preview on rejection, and show the existing error/recovery controls. Synchronous store owners update their data in the drop event. Tasks and Messages do not show routine reorder progress text or spinners.

### Bounded card bodies

Conversation cards stop growing at half the viewport height, including their heading and padding. Put the heading and its controls in `TaskCardHeader`, a direct child of `TaskCard`; only the remaining content scrolls. Preserve the heading when scrolling to the last row. Use `bodyVisible` when collapsed so hidden bodies keep their state without leaving a gap. Managed and provider sub-agent groups each own a card and fixed heading.

### Shared heading geometry

`TaskCard` owns 12px base horizontal body insets and fixed 2px vertical body insets. Shared panel spacing adds horizontal body clearance and equal heading clearance on every edge: 2px below 340px of panel width, 3px from 340px to below 400px, and 4px at 400px or wider, including cards in the central column. Adjacent cards and the composer use an 8px gap on desktop and compact layouts. Transitions animate for 180ms and settle exactly at the target tier; initial measurement and reduced-motion mode settle immediately. Send transient padding through the inline style lane rather than generating a CSS rule for every animation frame. List cards use the shared flush-body option so their row actions align with header controls; prose bodies retain their horizontal inset. `TaskCardHeader` owns a single centered row, 44px high on desktop and touch. A 20px icon footprint precedes the title by 8px. `CardDisclosure` keeps the title and arrow on one line, with the optional count or elapsed-time chip aligned to the right inside the same hover target; `TaskCardTitle` gives noncollapsible headings the same typography. Disclosure and action buttons use ghost hover states and the same radius as the card. All four disclosure and action corners retain the fixed 16px card radius, whether expanded or collapsed, including corners adjoining header divider lines. Edge buttons gain the same shared outer inset as body rows on spacious cards. In docked themes only, a divider lighter than the outer border appears below the header while the body is open or scrolled away from the top (using an overlay or a transparent reserved border so this never changes layout); standard floating themes omit heading-base and scroll-start dividers and rely on the scroll edge fade. Right-side buttons share the heading centerline. Do not add per-card inset, heading-height or action-margin overrides.

Question cards are content-sized at every viewport width. Use `scrollBody={false}` so prompts, navigation, answers and submission controls scroll together with the conversation instead of creating a nested scroll area. Other cards retain their bounded bodies. Plan disclosures follow the same title, arrow order. Sub-agent rows have no dividers. Order and colour them by what they need: needs-you rows (failed, or waiting on a permission) first in `foreground`, working rows in `foregroundMuted`, finished rows last in `foregroundExtraMuted`. Fold more than three finished rows behind one disclosure row while anything is live; the fold is a row on the same rail, never a divider. Browser geometry checks compare icon and title columns, heading and action centers, disclosure order, equal button clearance, overflow and collapsed behavior at desktop and compact widths. Keep those checks and screenshot review part of any card change.

### Journal cards

Thread journals use the shared `TaskCard`, `TaskCardHeader`, `TaskCardIcon` and `CardDisclosure`. Show a narrow, muted timestamp column on the left and selectable entry text in the remaining width. Keep entries in server append order, oldest first, even if timestamps repeat or the clock moves backward. Do not add edit, delete, drag or clear controls. The card appears after its first entry; its fixed heading and bounded scrolling body follow the conversation card layout contract.

### Open questions cards

Open questions sit above Tasks in the thread details. Each open question shows its text, why it matters, linked blocked tasks, when it was asked, and a highlighted recommended default with a primary Yes button to its right; a text field answers differently. Answered questions collapse into an Answered (n) disclosure below, newest first; withdrawn questions are hidden. The card disappears when nothing is open or answered. The sidebar shows a static warm question badge with the open count; it never pulses because it stays until the owner answers.

Maintenance that is awaiting dispatch or running belongs in compact two-line status rows at the bottom of the left sidebar. Keep a spinner on the left and Review on the right. Approval and recovery notices remain floating and dismissible; dismissing a notice does not cancel its request. Queued messages stays last in the supporting card group, after Files and Changes.
