---
name: vorteo-drawing
description: Make clear orientation drawings, Before/After comparisons, mockups and explainer slides for the owner, with realistic example data inside every mocked screen. Use for option pictures, Before/After decks and UI diagrams.
user-invocable: true
---

# Vorteo Drawing

Every drawing, Before/After picture, option picture (`media` on a question's option) and slide for the owner must show what changed within five seconds, on a desktop and on a phone, and must never label the parts of a mocked screen inside that screen.

## Rule 1: only real content inside a mocked screen

Everything inside a mocked app frame (tabs, sidebar rows, top bar, cards, badges, composer, messages, settings rows) looks like a real screen with realistic everyday data. Never name a part by what kind of part it is.

| Part of the screen         | Never write                              | Write instead                                                   |
| -------------------------- | ---------------------------------------- | --------------------------------------------------------------- |
| Thread or tab title        | `Tab`, `Active Tab`, `Tab 1`             | `Cabinet measurements`, `Tile grout colors`                     |
| Sidebar project, workspace | `Project`, `Sidebar Header`, `Row`       | `Redwood Homes`, `Oak St Kitchen`, `Elm Ave Bathroom`           |
| Card and badge             | `Card Title`, `NEW CARD`, `Status Badge` | `Delivery checklist`, `4 active`, `Site Planner`                |
| Settings and profile rows  | `Option A`, `Profile 1`, `Extra gate`    | `Site Planner`, `Estimator`, `Permit Helper`                    |
| Message or question        | `Example Question`, `Owner Prompt`       | `"Which oak stain should we order for the island cabinets?"`    |
| Attached files             | `settings.tsx`, `config.json`            | `north-wall-plan.pdf`, `cabinet-quote.xlsx`, `tile-samples.jpg` |

## Rule 2: comments stay outside the frame

1. **Inside the frame:** only what the app would really show. No `Added`, `Option 1` or explanation dressed up as a badge.
2. **Outside the frame, in a margin or strip:** numbered callouts (`① ② ③`), a plain **What changed** note, and an honest **Pros / Cons** box.
3. **Before next to After:** show **Today** beside **After**, or mark the changed area, so nobody has to hunt for the difference.
4. **One picture per option**, including "keep it as it is", also when a live preview exists.

## Rule 3: one set of example data

Use these names everywhere, so every drawing tells one story. Never use software, billing or code names, Vorteo's own feature names, or real people, paths and accounts.

- **Projects:** `Redwood Homes` (main), `Cedar Creek Bakery`, `Maple St Duplex`
- **Workspaces:**
  - In `Redwood Homes`: `Oak St Kitchen`, `Elm Ave Bathroom`, `Birch Deck & Patio`
  - In `Cedar Creek Bakery`: `Main Counter & Pastry Case`, `Espresso Bar Plumbing`
- **Threads:** `Cabinet measurements`, `Tile grout colors`, `Appliance delivery schedule`, `Permit sign-off`, `Island lighting layout`
- **Subagents:** `Check drawer clearance`, `Verify corner filler width`, `Compare oak finish samples`, `Measure fridge opening`, `Confirm toe-kick height`
- **Files:** `north-wall-plan.pdf`, `cabinet-quote.xlsx`, `tile-samples.jpg`, `city-permit-checklist.pdf`
- **Owner question:** `"Which oak stain should we order for the island cabinets?"` with `Natural white oak`, `Warm honey oak`, `Smoked walnut`
- **Schedules:** `Monday supplier check-in`, `Friday site photo roundup`
- **Previews:** `Oak St Kitchen 3D Walkthrough`, `Tile & Grout Board`
- **Profiles:** `Site Planner`, `Estimator`, `Permit Helper`

## Rule 4: draw it cleanly, then look at it

1. **Follow the project's design rules inside the frame.** For Vorteo's own screens, copy the current app: its type sizes, spacing, row heights and chevrons, in the theme the owner uses.
2. **Render sharp pictures.**
   - Render with a Chrome or Chromium already installed on the machine, at twice the size (`--headless=new --force-device-scale-factor=2`), with the page at `100vw` by `100vh` so bottom borders are not cut off. If there is none, say so; do not install a browser or send the page to an outside rendering service.
   - Use inline `<svg>` icons, not emoji. A headless browser on Linux may draw emoji as empty boxes.
   - Keep text large enough to read on a phone.
3. **Look at every picture before you share it.** Open each PNG and check it before you attach it to a question or publish it with `publish_artifact`: no part names inside the frame, no overlapping text, no cut-off borders or badges, no empty boxes, no private paths or code terms, and the change is obvious within five seconds.
