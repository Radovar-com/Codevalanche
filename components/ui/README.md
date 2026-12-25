# Codevalanche shared controls

Start here when adding a page or section. Import the existing control instead of
copying its markup, drawing a second variant, or importing Radix at the call site.
Keep application data, filtering, permissions and persistence in the consumer.

**The library rule (owner, 2 Nov 2026).** Every new screen or section uses the
pieces in this folder. When a piece is missing, add it here first, show it in
Vitrina (`/vitrina` in the development server) in every state,
light and dark, RTL and reduced motion, and only then use it on a screen.
`npm run ui:guard` blocks new one-off colors, shadows, z-index values and
motion (see "Tokens and motion" below); `npm run verify:shared-ui` blocks new
native controls and Radix imports.

Rich domain radio rows may use `DropdownMenuRadioItem indicator="custom"` and
place `DropdownMenuItemIndicator` in their existing slot. This omits only the
default dot and32px start padding; the default variant is unchanged and Radix
still owns checked state, navigation and selection. The native permission picker
uses this variant while keeping its safety catalog and digit shortcuts.

| Need | Use |
| --- | --- |
| Action or icon action | `Button` from `button.tsx`; `size="icon-sm"`/`"icon"`, localized `aria-label` |
| On/off setting | `Switch` from `switch.tsx`; `checked`, `onCheckedChange`, localized name |
| Text / multiline field | `Input` / `Textarea`; preserve label, error and disabled states |
| Field inside a composite that draws its own chrome | `Input variant="bare"`; the container keeps the border and a visible `:focus-within` state |
| Search/filter | `SearchField` from `search-field.tsx`; `value`, `onValueChange`, localized `aria-label`, optional localized `clearLabel`; `size="sm"` for compact rows |
| Value from a list | `Select`, `SelectTrigger`, `SelectValue`, `SelectContent`, `SelectItem` from `select.tsx` |
| Action menu | `DropdownMenu*` from `dropdown-menu.tsx`; non-modal by default, Escape and outside click work |
| Context menu | `components/ui/context-menu`; shared `Content` and `SubContent`, no direct Radix import |
| 2–4 mutually exclusive choices | `SegmentedControl` from `segmented-control.tsx`; controlled `value`, `options`, `onValueChange`, localized `ariaLabel` |
| Compact view tabs | `SegmentedControl role="tablist"`; keyboard arrows/Home/End, RTL, disabled choices handled centrally |
| Link segments (existing consumers) | `PillSegmentControl` in `app/_components`; uses the same segment styles, keeps navigation semantics |
| Tooltip | `SimpleTooltip` / `Tooltip*`; use the provider already in the shell |
| Modal / confirmation | `Dialog*` / `AlertDialog*` / `ConfirmDialog`; preserve focus management |
| Known content loading | `SkeletonRegion` + shape-matched `Skeleton*`; one localized status label |
| Action loading | Existing `Spinner`, within the control's reserved geometry |
| File type glyph beside a path | `CodevalancheFileRowIcon` from `app/studio/_components`; uses the existing identity resolver and the fixed14px slot shared by the changed-files card and tree |

### Pieces added in November 2026

| Need | Use |
| --- | --- |
| Container | `Card` (a plain class list that cannot render a component, like `SETTINGS_CARD_CLASS`, uses `CARD_SURFACE_CLASS` / `CARD_INSET_CLASS` from `lib/ui/surface-styles.ts`); `Card` (`surface`, `inset`, `interactive` with `asChild` for a link) and `CardButton` for a card that is one action; `CardTitle`/`CardDescription` take `as="span"` inside a button |
| Section tabs with a sliding underline | `Tabs` from `tabs.tsx`; `options` with `count`, `id`, `controls` |
| Pick one place from a short list, with a way to every other place below it | `ChoiceList` + `ChoiceListItem` from `choice-list.tsx`; rows with icon, name, second line and a check; `footer` holds the menu (New task's "where the agent works") |
| Emoji under a chat message | `ReactionChips` (the ones given; `onRemove` on the reader's own) and `ReactionPicker` (a short row to choose from, inside an `AnchoredPopover`) from `reactions.tsx` |
| Filter chips | `ChipGroup` from `chip-group.tsx`; one choice, sliding fill, optional counts |
| Several lines of one kind folded into one ("5 agents reported"), opened in place | `EventGroup` from `event-group.tsx`; `icon`, `summary`, `time`; the open content is `EventLine`s. The Coordinator chat folds agents' reports with it |
| Line across a chat with a short label | `LabeledDivider` from `labeled-divider.tsx`; `label`, `tone="muted"` (handoff) or `"accent"` (the "New" line above unread answers) |
| Inline status | `StatusPill` (tones) and `AgentStatusDot` (`idle`, `working`, `waiting`, `done`, `error`) from `status.tsx` |
| Message across a page or panel | `Banner` from `banner.tsx`; `info`, `success`, `warning`, `danger`; optional `action` (below, or `actionPlacement="end"` for one short action on the message's line) and `onDismiss` |
| A page or board with nothing yet | `BlankSlate` from `blank-slate.tsx` (icon, title, sentence, one action). One quiet line inside a panel stays `EmptyState` from `screen-states.tsx` |
| Progress | `ProgressBar` (`value` 0..1, or `null` for unknown length) and `ProgressRing` from `progress.tsx` |
| Rows of things with a few measured numbers each, under column headings (processes: CPU, memory, uptime) | `MetricList` + `MetricRow` from `metric-list.tsx`; `columns` (name first), `metrics` per row, optional `detail`, `depth` (logical indent) and `action` (an absent action leaves the cell empty) |
| A number that changes | `AnimatedNumber` from `animated-number.tsx`; digits roll, screen readers hear the final value once |
| Keyboard shortcut | `Kbd` / `KeyCombo` from `kbd.tsx` |
| Coloured square holding one icon, in front of a row, a choice or a fact | `IconTile` from `icon-tile.tsx`; `tone` (`accent`, `success`, `warning`, `danger`, `info`, `merge`, `neutral`) names the kind of row, never a result; `size` `sm`/`md`/`lg`; decorative, the row text is the name |
| How far along a short fixed sequence (setup guide) | `StepProgress` from `step-progress.tsx`; one dash per step (`done`, `current`, `upcoming`), each with its own localized `label`; with `onSelect` the dashes are buttons, without it the row is one image named by `ariaLabel` |
| Thinking / streaming text | `TextShimmer` (while active) and `TextReveal` (words rise once) from `text-effects.tsx` |
| Copy | `CopyButton` from `copy-button.tsx`; the icon swaps to a check, a localized "Copied" is announced |
| Small destructive action | `ConfirmMorph` from `confirm-actions.tsx`: asks in place, then offers Undo |
| Deleted at once, with a way back | `showUndoToast` from `toast.ts` (message, Undo label, `onUndo`); stays 6 s. Other notices: `showToast` from the same file |
| Heavy destructive action | `HoldToConfirm` from `confirm-actions.tsx`: hold for a second (pointer, Space or Enter) |
| Menu with settings in it (microphone menu) | `DropdownMenuLabel` for a section title, `DropdownMenuRadioGroup`/`DropdownMenuRadioItem` for one choice, `DropdownMenuSub*` for a value with its own list, `DropdownMenuSwitchItem` for an on/off row (stays open; `description` adds one quieter line saying what it does), `DropdownMenuActionRow` + `DropdownMenuItemAction` for a small action at a row's end ("Listen"; stays open) |
| Agents at work | `ToolGroup`, `ToolRow` (opens in place to show input/output: the approved exception to "no accordions", chat only), `AgentPlan`, `ApprovalCard`, `ContextMeter`, `GrowIn` from `agent-activity.tsx` |
| The stream inside the reasoning-effort rail | `EffortFlow` from `effort-flow.tsx`; decorative canvas, `energy` 0..1 decides pace and density, `fast`, `endless` (Persistent); needs the colour stops of `.cv-effort-panel` (`app/studio-effort.css`); runs only on screen, one still picture under reduced motion |
| Spinner | `Spinner` from `spinner.tsx` (the same component as `app/_components/Spinner`) |

Every visible word comes from the caller, already localized. None of these
pieces decides anything: runs, permissions and data stay where they live.

`CenterSearchInput` and `CenterNativeSelect` are compatibility adapters for older
consumers. New code should import the corresponding shared control directly.

Supply localized action names at the caller. `DialogContent` accepts
`closeLabel?: string` (compatible default: `Close`); `CenterSearchInput` accepts
`clearLabel?: string` (compatible default: `Clear search`) and passes it to
`SearchField`. The primitives do not choose or import a page's translator.

For an existing native action whose approved layout must stay intact, use
`Button variant="native" size="unstyled"`. This shares keyboard focus and
interaction timing without adding flex layout, shrink, nowrap, gap, rounding,
typography or SVG dimensions. Keep specialized geometry, child hit targets,
disabled appearance and any `aria-disabled` activation guard at the caller.
Native `disabled` still suppresses activation and remains a pointer hit target,
so a disabled action can keep its tooltip. The older `unstyled` variant retains
its established Button layout; it is not the native presentation path.

`Switch variant="icon"` shares the controlled `checked`/`onCheckedChange`, root
ref, keyboard, ARIA and native disabled contract with the default track. Supply
the existing icon children and size/appearance classes at the caller (for
example `h-7 w-7`); this variant adds common focus/press timing and renders no
track or thumb. Model availability and permission gates stay in the consumer.
Omit `variant` (or use `variant="track"`) for the unchanged track presentation.

## Shared presentations

These are presentations of the same component family. Choose one for the
existing role; keep width, positioning, domain data and permission gates at the
caller. Add a missing family capability here rather than copy its skin into a
new page.

| Existing role | Common API | Preserved contract |
| --- | --- | --- |
| Standard action menu | `DropdownMenuContent` with default presentation | Standard rows and Radix navigation/presence |
| Dense organizer/composer action menu | `DropdownMenuContent presentation="compact"` | Context supplies compact items, labels and submenus; caption scales with appearance preferences |
| Destructive menu action | `DropdownMenuItem variant="destructive"` or `ContextMenuItem variant="destructive"` | Common danger treatment; confirmation/authority remains the caller's responsibility |
| Normal form/list choice | `SelectTrigger` with default presentation | Existing `size="default"` / `"sm"` API and shared dropdown |
| Fixed-line caption choice | `SelectTrigger presentation="caption"` | Appearance-scaled caption font with 16 px line height |
| Natural-line caption choice | `SelectTrigger presentation="caption-natural"` | Appearance-scaled caption font and proportional 1.5 line height |
| Fixed small code choice | `SelectTrigger presentation="small"` | Fixed 12 px / 16 px typography |
| Standard tooltip | `TooltipContent` / `SimpleTooltip` default | Existing common tooltip treatment |
| Composer surface tooltip | `TooltipContent variant="surface"` / `SimpleTooltip variant="surface"` | Shared alternate surface, preserving tooltip behavior |
| Rich detail anchored to its trigger | `AnchoredPopover` + `PropertyList` | Opens on hover and click above the trigger, never full-screen; name/value rows never wrap the name, values wrap between words |
| Indeterminate action loading | Existing `Spinner` | Caller retains dimensions and one announcement; decorative instances use `aria-hidden` |

`SimpleTooltip` takes `label`, not `content`. The alternate surface is an
explicit shared presentation, not a caller-owned copy of tooltip classes.
Compact menu context does not apply to unrelated rich domain controls.

## Icon library

Import product glyphs from the public entry point, `@/components/ui/icons`.
Use a named component for a fixed symbol or `AppIcon` with a typed name
for a data-driven symbol. Add new drawings and role metadata in
`components/ui/icons`. Vitrina › Icons renders the exact registered
components and their supported sizes on light and dark surfaces.

Use 16 px for ordinary UI, 20 px for roomy or stand-alone slots, and 14 px
where a 24 px control calls for it. The library supplies currentColor,
one contour weight, rounded caps and joins, and decorative ARIA by
default. Pass a localized `aria-label` when the drawing conveys meaning
on its own. Keep animation and focus tied to the appropriate shared control.

A warning uses `Warning`; a failed action uses `ErrorNotice`; a waiting
run uses `StatusPending`. Use the corresponding Banner tone for a notice
that belongs in a banner. Pass the content and action from the screen.
Use Checkbox and the shared radio control for selection indicators.

Project and mission identities share the icon renderer. Stored slugs
and aliases remain valid and Vitrina loads the full project catalog on
demand. The counter opens the list of product files that reference the icon. A zero shows that the current checkout has no product reference. Refresh the Vitrina file counts with `npm run icons:usage` after
adding, removing or moving a consumer.

`ui:guard` keeps vendor modules inside the icon library and blocks
inline UI SVG. The exact non-icon drawings and their reasons live in
`scripts/ui-icon-graphics.mjs`. An extra SVG in a file on that list
still fails. These rules have a zero baseline.

## Catalog and conformance

The live-source catalog extends the existing review tooling:

```powershell
node --experimental-strip-types tools/design-review/build.mjs --catalog
node --experimental-strip-types tools/design-review/server.mjs --catalog
node scripts/verify-codevalanche-shared-ui.mjs
```

Use the repository's pinned Node and existing dependencies. The build writes
to the separate `_audit/ui-library-conformance-20261003/catalog` directory by
default; the server prints its own free localhost port. `--output <directory>`
selects another catalog artifact directory. The 21 approved historical
Before/After snapshots and their decisions are never rebuilt by this mode.
Source hashes, real imports, local boundary declarations and the full static
inventory are linked from the catalog. Source changes become visible after a
catalog rebuild, not through an automatic product deployment.

An optional external viewer can embed this same Codevalanche catalog. Start
the product-owned server with the viewer's exact current loopback origin:

```powershell
node --experimental-strip-types tools/design-review/server.mjs --catalog --frame-origin http://127.0.0.1:<viewer-port>
```

Repeat `--frame-origin` for another approved HTTP(S) loopback origin. Origins
must have no credentials, path, trailing slash, query or wildcard. With no
flag, the catalog keeps its standalone `frame-ancestors 'self'` policy.
This adds no external viewer dependency to Desktop, Mobile or the controls.

The server publishes runtime discovery at
`scratchpad/ui-library/desktop.json` in the Git common main checkout. The
descriptor identifies the canonical source checkout, Git common directory,
HEAD, compiled candidate, source fingerprint, actual runtime URL and exact approved origins; no
port or run date is fixed. The product-owned
`tools/design-review/catalog-discovery.mjs` exports
`readCatalogDiscovery({ root, origin })` for a selected product checkout or
directory junction. It returns the owner/platform/schema and availability;
only a verified available result includes `url`, `candidateId`, existing
`source: { head, branch, dirty }` and real `families` metadata. It checks the
running server's finite GET `/discovery.json`, `/manifest.json` and document
CSP, rejects redirects, stale candidates/HEADs and mismatched roots, and
reports missing, offline or unapproved embedding without starting a process.
The fingerprint hashes HEAD, the tracked working diff and untracked source contents
for the catalog's finite product source/style inputs, scanner contract and build
configuration. Successive uncommitted edits to the same path revoke discovery;
documentation and runtime artifacts do not trigger a rebuild. Status checks
compare this small source fingerprint without rebuilding the browser bundle.
Another worktree can share the discovery location but cannot borrow a
catalog compiled from a different source checkout. Tests using
`serveCatalog({ session: false })` publish neither session nor discovery data.

`verify:shared-ui` blocks the existing quality CI lane before typechecking.
Add ordinary controls through this library. Native file/radio/checkbox fields,
code/address editors, domain composites and hidden/development controls are
finite reviewed semantic exceptions in
`scripts/codevalanche-shared-ui-contract.json`, not evidence that all native
elements should become one kind of text field or action. Exceptions require
an exact context and reason; no ordinary-action allowance or feature wildcard.
Keep mounted behavior and runtime/native QA separate from source reachability.

```tsx
<DialogContent closeLabel={settingsT("common.close")}>
  {/* Settings content */}
</DialogContent>
<CenterSearchInput
  value={query}
  onChange={setQuery}
  aria-label={searchLabel}
  clearLabel={settingsT("common.clearSearch")}
/>
```

`SegmentedControl` supports `role="group"` (pressed actions), `role="tablist"`
(tabs) and `role="radiogroup"` (exclusive settings). Tablists and radiogroups
keep only the selected option in the Tab sequence. Left/Right and Home/End
select enabled options; radiogroups also support Up/Down. Horizontal arrows
follow RTL and vertical arrows keep their direction. Options can supply
`id`, `controls` (rendered as `aria-controls`), `title`, and a React node `label`
for counts/badges. Tab callers link each tab to its `role="tabpanel"` using
the same stable IDs and `aria-labelledby`.

```tsx
<SegmentedControl
  role="tablist"
  ariaLabel={viewLabel}
  value={view}
  onValueChange={setView}
  options={[
    { value: "files", label: filesLabel, id: filesTabId, controls: filesPanelId },
    { value: "changes", label: changesLabel, id: changesTabId, controls: changesPanelId },
  ]}
/>
```

For Select form controls, put `name`, `required`, `disabled` and the controlled
value on `Select`; put the visible label on `SelectTrigger`. An empty root
value can show `SelectValue`'s placeholder; `SelectItem` requires a nonempty
value. Keep empty values in form state rather than sending a synthetic option
to persistence or backend handlers. A Select inside a custom popup may stop
the Escape event from bubbling so the first Escape closes only the list.

Use `Input variant="strong"` for ordinary settings fields that previously used
the strong border and page background. It preserves their resting contrast
while sharing focus, error and disabled treatments. The default variant keeps
the subtle border and surface background used by search controls.

## Tokens and motion

`app/styles/ui-tokens.css` names the shared values with a `--cv-*` prefix.
Color values follow the appearance theme. The shared stylesheet defines
the four shape values and interaction recipes. Use them in new code:

- color: `--cv-bg`, `--cv-surface`, `--cv-surface-raised`, `--cv-surface-hover`,
  `--cv-surface-selected`, `--cv-fg`, `--cv-fg-secondary`, `--cv-fg-muted`,
  `--cv-border-subtle|--cv-border|--cv-border-strong`, `--cv-accent` (+ `-hover`,
  `-contrast`, `-subtle`), `--cv-success|warning|danger|info` (+ `-subtle`), `--cv-focus-ring`
- shape: `rounded-cv-control` (6 px), `rounded-cv-panel` (10 px),
  `rounded-cv-surface` (14 px), `rounded-cv-pill` (9999 px)
- depth: `--cv-elevation-raised|floating|overlay`, `--cv-layer-*`
- time: `--cv-dur-press|fast|state|enter|exit|base|panel|slow|considered`,
  `--cv-stagger`, `--cv-ease-standard|enter|exit|panel|overshoot`
- springs: `--cv-spring-snappy|morph|bounce|smooth` with their `-dur`. They are
  CSS `linear()` curves sampled from a damped spring; no animation library.

Use `ui-hover-surface` for neutral actions and menu items, `ui-hover-card`
for borders on interactive cards and fields, `ui-hover-primary` for primary
actions and `ui-hover-destructive` for destructive actions. Shared controls
choose these recipes for their supported variants. `npm run verifica:schimbarea -- --suita check:design-system`
blocks new raw colors, off-scale radii and custom hover styles.

`app/styles/ui-library.css` holds the motion of the pieces above (sliding
indicators, breathing status dot, rolling digits, grow-in rows,
morphing confirmation, hold fill, drawn checks). Reduced motion turns every
one of them into an instant change; Vitrina's "Reduced motion" switch previews
that without changing the system setting.

`npm run ui:guard` (`scripts/ui-guard.mjs`, CI step "Verify UI library tokens
and motion") counts, per `.tsx` file, hex/rgb/hsl colors, Tailwind palette
classes (`bg-red-500`, `text-white`), `shadow-sm..2xl` and raw `shadow-[...]`,
`z-10`/`z-[60]`, `duration-200`, `ease-in-out`, `transition-all`, and
primitive imports (`@radix-ui/*`, `sonner`, `cmdk`, `vaul`, `framer-motion`)
outside the library. `scripts/ui-guard-baseline.json` freezes today's counts:
a new file must be clean and an old one may only get cleaner. After cleaning
a file run `node scripts/ui-guard.mjs --tighten`; the baseline is never raised.

## Motion

Editable Settings fields that need a persistent visible boundary use
`Input variant="strong"`. It keeps the shared focus, error, disabled and motion
behavior while restoring the strong border and page background.

Use `cv-interactive` for existing span/link actions that need the shared color,
background, border and focus-shadow timing. It introduces no press scaling or
layout change, and reduced motion disables its transition. `cv-surface-enter`
animates a newly mounted surface; add `cv-surface-positioned` when that element
already uses `translate` for positioning (for example a centered popup). This
modifier preserves the positioning translation and animates only opacity/scale.
`cv-value-proportional` keeps an existing label's digit metrics when adding
`cv-value` feedback would otherwise widen it with tabular numerals. These hooks
are defined in `app/motion.css`; do not copy their animation rules into a page.

Default Dialog and AlertDialog frame classes live together in
`lib/ui/dialog-styles.ts`. Use their shared primitives and keep specialized
geometry, transparent surfaces and shadows as caller `className` overrides.
The standard Dialog close action uses the shared 32 px icon Button while keeping
the 16 px X icon in its original position. Modal, light-dismiss and confirmation
controllers retain their distinct focus, cancellation and pending contracts.

ConfirmDialog centers its action label at the native button width. Only while
pending, a 12 px canonical Spinner appears in the existing start padding;
there is no empty idle slot or layout expansion. The localized pending name
is supplied through aria-label and aria-busy. Pending still disables
confirm/cancel and blocks dismissal. Use this shared confirmation instead of
copying a busy button.

Switch keeps its track/thumb colors and geometry. Enabled hover adds a subtle
halo; pressing the thumb uses the shared press timing. Native reduced motion
removes this spatial feedback as well as the existing loading decoration.

`app/motion.css` is the common language: press 90 ms, state 160 ms, enter 180 ms,
exit 120 ms. Existing large shell panels retain their 220 ms presence contract.
No animation library, per-frame React state, permanent `will-change`, or delayed
input. Reduced motion removes spatial animation and repeating decoration.

Shared controls adopt motion automatically. For a genuinely specialized popup,
use `cv-surface` with Radix `data-state`/`data-side`, or `cv-surface-enter` for a
conditionally mounted surface. Preserve positioning transforms. Custom popups
unmount immediately on close unless they already own a tested presence lifecycle;
do not add timers solely to keep decoration alive.

Common Radix surfaces compose their external ref with `useSurfaceMotionRef`.
It establishes the initial CSS endpoint once per mounted node; opacity, scale
and placement translate then use reversible transitions. Nonvisual presence
animations let Radix retain the closed node until exit ends. Keep these signals
and the shared timing tokens together; do not replace them with an immediate
conditional unmount. This supports the desktop's WebView2 110 minimum without
requiring `@starting-style`, a frame loop, or a timer on each consumer.

Radix Select switches its content to a fragment as soon as its root closes.
The shared Select keeps that root present until `cv-presence-close` completes,
while its content and trigger reflect the requested closed state immediately.
Reopening reverses the same node; value commits remain immediate. Missing CSS
releases the root immediately, and reduced motion keeps the zero-duration
completion signal so pointer and scroll locks are released.

Dialog controllers that fetch or subscribe belong inside the content presence
boundary. Pass actual `open` to the root, keep first-open lazy loading, and gate
effects while closing. Panel owners return only focus that belongs to their
closing subtree; use the surviving toggle/opener refs and the scoped composer
fallback, and honor a newer exterior focus.

Use `cv-control` for custom control chrome and `cv-press` only for actions. Do not
animate field dimensions or add motion to text selection. `cv-value` is a short
settle for an already committed statistic; key only the decorative value by the
displayed value. Never animate a counter through invented intermediate numbers.

Agent snapshots are displayed as received. Newly mounted markdown blocks settle
once; existing words do not reanimate. Do not implement a typewriter queue, blur
the whole answer, or split a long transcript into one DOM element per token.

## Intentional special cases

Model/source search retains its hierarchy and keyboard/typeahead logic. Browser
address bars and editor find/replace are commands, not ordinary filters. Color
swatches and theme/font preview cards remain selectable visual previews, not
text segments. Terminal/document tabs retain their close/reorder affordances.
These still reuse common motion where it does not change their behavior.

When a shared component needs a capability, extend it narrowly and migrate the
caller. Verify keyboard/focus, disabled/error states, light/dark, narrow layouts
and reduced motion with the real component. Mounted test harnesses with explicit
module maps must include any new shared import.

## Studio list and panel states

Use `LoadingState`, `EmptyState` and `ErrorState` from `components/ui/screen-states`.
`LoadingState` reserves its skeleton geometry immediately and exposes it after
150 ms. Supply `rows` or an existing named skeleton as `children`; the latter
keeps its shape and its single accessible status. Unmount it when the read ends.

`EmptyState` takes one localized `message`, an `actionLabel` and `onAction`.
`variant="inline"` is the one quiet line where nothing matches (a filter, a
menu, a section): no action, and it renders the caller's own element (`as`
`p` or `div`) and classes, so a screen keeps its look.
`BusyIndicator` is work under way that is not a list placeholder (a save, an
upload, a measurement): a spinner with a read-out `label` (`showLabel` writes
it too). Inside a button pass `decorative`; the button's text speaks.
`ErrorState` takes a localized `message`, `retryLabel` and `onRetry`. Keep data
and authorization in the caller. A refresh retains the last successful data for
the same scope, and its error renders beside that data. Clear retained data when
the workspace, conversation or signed-in subject changes. A failed read must
never imply an empty list. Retry a read; keep mutation permissions and busy gates
in their existing controls.

Run `npm run test:screen-states` for behavior and `npm run test:screen-states:guard`
for the AST guardian and protected-area hashes. The guardian rejects new manual
empty presentations and spinners in Studio, including aliases and conditional
classes. Existing action/progress glyphs and semantic metadata have exact,
counted exclusions; they do not permit new copies. Projects, AI Connections and
Local Models are protected by baseline hashes for ASTRA-77.
