# Writing a *Real* Nodes Dashboard

[writing-a-dashboard.md](writing-a-dashboard.md) walks the happy path: a `Scorer` plus a durable snapshot, a `Service_CI_Node` command that reads it, a JS view node, a `useBatchedPoll` + `addSliceFetcher` poll hook, a thin React view, the build, the enqueue, the run. By the end you have **Publisher Insights** rendering live in wp-admin. If you haven't done that walkthrough, do it first — this guide assumes its vocabulary (`fill`/`sink`/`target`, `useNodeField`, `node_schema`, the `_http` boundary) and never re-explains it.

This is the companion that picks up where the toy stops: the **production realities** you hit shipping a dashboard *for real*. A standalone admin page is the easy case — the moment your nodes show up in the **Topology Console** and the **debug overlay**, the moment you `npm run release:archive`, the moment a designer asks for an icon, you're past the tutorial. Seven shared surfaces impose a contract each.

> **The one thing to hold onto:** the toy guide's lesson is "compose primitives, don't build a framework." The production lesson is its mirror image — **the substrate's shared surfaces have contracts you didn't sign up for.** Your Service CI lands in a palette you didn't write. Your floating REPL lives inside a tab bar you didn't measure. Your `@wordpress/*` import becomes a WP enqueue handle that has to exist. Honoring those contracts is most of the difference between "works on my page" and "works everywhere the substrate puts it."

---

## 0. What a real dashboard touches

The toy dashboard is a closed loop: your page, your bundle, your one command. A real dashboard leaks into surfaces the substrate owns:

![Four things you ship, each landing in surfaces the substrate owns, tagged with the section that spells out each contract. Your Service CI appears in the class catalog, whose one array feeds both the Palette and the Inspector (§1, §2). Your console surface lives inside TabHost and the tab registry, which feed the debug overlay and the station, both handing ReplFooter a measured ceiling (§3, §5). Your bundle externalizes through WP_EXTERNALS to WordPress enqueue handles and ships through release:archive (§4, §7). Your API credentials go in the Vault station tab (§6). The shipped dashboards' load bounds (§8) sit beside them.](img/wrd-shared-surfaces.png)

Each is a seam where the toy's assumptions stop holding. The sections below take them one at a time, and close on what the shipped dashboards do to stay fast under load.

---

## 1. Two surfaces, one catalog — the palette/inspector split

The toy's `Insights_CI` declares `'category' => 'Service'` and you move on. Here is what that one string does.

![The catalog gate as two decision rails. Classes_CI_Node::cmd_dump asks two questions of every concrete *_Node under a registered namespace — category empty (no node_schema() at all, as SSE_Out_Node), or 'hidden' => true (a real category opted out, as SSE_In_Node under I/O) — and a yes on either drops the class from the catalog entirely, which leaves the Inspector's catalog.find() undefined and its Commands section empty. CatalogProvider publishes the one array to the Palette, which keeps Service, Remote and Hidden off as NON_DRAGGABLE_CATEGORIES, and to the Inspector, which renders commands as signed command buttons and requests as LOCAL request buttons. Beside them sits the browser's second catalog, built by useJsCatalog() from includeNodes and read once at first render. Beneath: what to declare (Transform or Source for a tile and commands, Service or Hidden for commands without a tile, the hidden flag or no schema for neither), and the per-command flags hidden, multiple and action.](img/wrd-catalog-gate.png)

`Classes_CI_Node::cmd_dump` builds the catalog every worker-facing surface reads. It scans every registered composer classmap for concrete `*_Node` classes under a registered namespace, inlines the serializable half of each `node_schema()`, and — the line that matters — **drops a class on either of two conditions** ([`includes/rest/class-classes-ci-node.php`](../includes/rest/class-classes-ci-node.php)):

```php
$cat    = $schema['category'] ?? '';
// (d) skip a class with no category, or a hidden one.
if ( '' === $cat || Node::hidden( $schema ) ) {
	continue;
}
```

Either one removes the class from the catalog **entirely**. A `'Hidden'` category stays: the palette leaves it out, and the Inspector reads its commands and arguments, which a sidecar such as a broker's `Remote_Consumer` needs. `SSE_Out_Node`, a pure HTTP response writer, never overrides `node_schema()`, so it inherits `Node::node_schema()`'s empty category; `SSE_In_Node` declares `'category' => 'I/O'` with `'hidden' => true`, because a patron node configures it programmatically.

"Entirely" is the gotcha, because that *same array* reaches two surfaces. `CatalogProvider` publishes it once as `classes`, and each surface reads it from context rather than down a prop chain ([`src/topology-console/CatalogContext.js`](../src/topology-console/CatalogContext.js)):

```js
// In Palette.js — the draggable tiles.
const { classes, topologies } = useCatalog();
// In Inspector.js — the selected node's command buttons.
const { classes: catalog, formatters, vaults, composeTargets } = useCatalog();
```

`CatalogProvider` carries six catalogs in all: `classes` and `topologies` for the palette's two kinds of tile, `formatters` and `vaults` behind the argument pickers below, `composeTargets` for the Compose modal's "To" list — left `undefined` rather than empty, so the Inspector can tell an unsupplied list from a supplied empty one and fall back to the ids of the graph on screen — and `classCatalog`, the shell-name-keyed schema map the canvas reads its port flags out of. Both real hosts do supply it, and both build it with `buildComposeTargets` ([`src/topology-console/utils/composeTargets.js`](../src/topology-console/utils/composeTargets.js)) from that same viewed graph — the console passes `parsed.nodes`, the overlay's Console tab `graph.nodes` — never from `Core.nodes`, which at a remote worker cwd holds the browser's own scaffolding, `SseIn` and `HttpOut` and the rest, rather than the worker's nodes. `_command_interpreter` leads the list, because the Compose modal preselects the first entry and `parseMetadata` hides the backbone from every rendered graph, so nothing else would ever offer it as a destination. Each remaining node contributes its own id, plus its `<id>:config` interpreter only where the node reports `has_config`; a node with no id is skipped, and the rest are deduplicated and sorted. Synthesizing that address for every node would fill the list with addresses that have no `:config` sibling registered at them. `useCatalog()` throws outside a provider instead of serving empty ones, because an empty `classes` reads as a broken topology rather than as a missing `CatalogProvider`.

The Palette renders draggable class tiles from it. The Inspector renders a selected node's command buttons by looking the node's class up in it ([`src/topology-console/components/Inspector.js`](../src/topology-console/components/Inspector.js), where `type` is `node.class`):

```jsx
const schema = catalog.find( ( c ) => c.shell_name === type );
const commands = ( schema && schema.commands ? schema.commands : [] ).filter(
	( spec ) => ! spec.hidden
);
const requests = schema && schema.requests ? schema.requests : [];
```

One array, two consumers: **`'hidden' => true`, or no category, hides your class from the palette AND blanks its inspector command buttons**, which for a Service CI is exactly backwards; `'Service'` and `'Hidden'` cost the tile alone.

### Why a Service CI shouldn't be draggable

A Service CI like `Insights_CI` is **mounted** into every request graph (`make_node( 'Insights_CI', 'insights-demo' )` on `request_graph_ready` — [toy guide §2](writing-a-dashboard.md#2-serve-the-data--three-small-slice-commands-not-one-god-command)) and never `make_node`'d from the canvas. You want it off the palette, where a drag would mint a stray second `insights-demo` that is never routed to, and its `counts` / `top` / `accumulated` buttons still on the inspector. Dropping it from the catalog kills both.

The substrate's answer is a **palette-only** filter, not a catalog drop. [`Palette`](../src/topology-console/components/Palette.js) keeps a `NON_DRAGGABLE_CATEGORIES` denylist — "categories the catalog carries that the palette must never offer", as its docblock puts it:

```js
const NON_DRAGGABLE_CATEGORIES = new Set( [ 'Service', 'Remote' ] );
…
const draggable = classes.filter(
	( c ) => ! NON_DRAGGABLE_CATEGORIES.has( c.category )
);
```

`'Remote'` sits beside it under the same rule. None of the classes declares that category, so the entry refuses nothing — it records the principle: a node the topology wires in rather than the canvas mints belongs in the catalog and off the palette.

### The browser keeps a second catalog

The gate governs the PHP catalog, which is the right one wherever `make_node` runs in a worker — a topology being edited, a remote graph driven over SSE. Where `make_node` runs in the BROWSER, the sheet's right-hand panel applies: the browser can instantiate nothing outside `CommandInterpreterNode.includeNodes`, so [`useJsCatalog()`](../src/topology-console/hooks/useJsCatalog.js) builds the same `{ shell_name, category, description, accepts_fill, has_target, fans_out, is_interpreter, arguments }` entries out of that table, derives `fans_out` and `is_interpreter` from the class the same way, and sorts on the same `[category, shell_name]` pair. Every rule above therefore has to be satisfied twice, independently, and a registration landing after first render stays invisible until the surface remounts.

### The per-command flags, one level down

The class-level gate is coarse. Inside a class that made the catalog, `strip_entries()` projects each `commands[]` entry down to `{ name, description, args }` — dropping the non-serializable `handler` and the `capability` the base gate enforces server-side — and carries forward the three flags the sheet's lower right lists: `hidden`, `multiple` and `action`. Ticking a command in the editor writes a `command_node` line into the `.tsl`, which runs on every worker boot. Where that line addresses is `commandUsesConfig`'s decision ([`src/topology-console/utils/editorLines.js`](../src/topology-console/utils/editorLines.js)), and the file wins: a form the `.tsl` already recorded stands, because the operator wrote it, so editing an existing invocation never flips a bare address to `:config` or back. Only a command the Inspector has just added falls to the class rule — an interpreter takes its commands bare, every other class through its auto-wired `:config` sibling, the same split §2's dispatch table draws for a live send.

Seven more catalog fields drive the console's own editors. A class declares five of them in its schema, inheriting `Node::node_schema()`'s defaults where it declares none; `Classes_CI` derives the other two from the class itself, so a schema can never misstate them:

| Field | Where it comes from | What it decides |
|---|---|---|
| `arguments` | the schema, default `[]` | Which constructor tokens the node takes; the palette drop modal builds its form from them, and the inspector renders its read-only Constructor row against them. |
| `accepts_fill` | the schema, default `true` | Whether the node takes an inbound message; the palette tile and the canvas both draw the IN port from it. |
| `has_target` | the schema, default `true` | Whether the node routes outbound at all; the inspector hides the Routing row without it, and the canvas gates its OUT port on the same answer. |
| `registrations` | the schema, default `[]` | Which register events the class accepts; the inspector offers exactly those in its "Register a listener" modal, and hides the button entirely for a class declaring none. |
| `owns` | the schema, default `[]` | The siblings the analyzer must know a class builds, suffix to class — a Crawler names its `seen` Table and not the Curl it also builds; `topologies get` lists them as `owned`, named `{owner}:{suffix}`. The schematic never draws them: like every owned node they open in the Inspector, from the owner's "…" or by a press of one on the force canvas. Only a palette class may declare it, and a class owning a `Table` (or a subclass) must override `owned_table( $suffix, $owner, $arguments )` to give the analyzer that Table's namespace, TTL and backend from its own `make_node` arguments. |
| `is_interpreter` | derived: the class extends `Command_Interpreter_Node` | Where §2's command buttons address — the node itself rather than its `:config` sibling. |
| `fans_out` | derived: the class uses the `Fanout_Targets` trait | Whether the target is a LIST, which makes the inspector render target chips instead of a single field. |

`arguments` and the port pair carry more than a table cell can hold.

An `arguments` entry's `type` picks a widget, and the enumeration is short. `bool`, `int` and `float` narrow the on-screen keyboard or supply a placeholder on what stays a text input — every widget is text, because any argument may hold a `<config:...>` or `{partition}` token that a checkbox or a number input would reject, and the TSL loader coerces the token to the declared type when the node is constructed. `formatter_name`, `vault_id` and `vault_group` render a `<select>` over the console's own registries — `vault_group` offering each group the Vault's entries name, once — each falling back to free text when its list is empty so an install with nothing registered can still type the value. `node_name` renders `NodePathInput` ([`src/topology-console/components/NodePathInput.js`](../src/topology-console/components/NodePathInput.js)), a shared `CommitInput` whose `<datalist>` suggests the graph's own nodes, because the value is a path the Router resolves and may name a node in another process, such as `url:shell/_http/performance`. The Inspector's Routing target and its fan-out "+ add target…" field are the same input; each refuses a value holding a space, which a TSL token cannot carry unquoted. Every other string — including one your plugin invents — falls through to a plain text input, silently: a custom type is not an error, it is a no-op. `node_name` carries one more consequence, because `augmentWithVirtualEdges` ([`src/topology-console/utils/virtualEdges.js`](../src/topology-console/utils/virtualEdges.js)) reads that type off the class schema and synthesizes a dashed "virtual" edge from the node to whatever a command invocation names there. The canvas refuses to delete one — a `disconnect_node` would not remove the command line that made it — and `autoLayout` needs it, since a node reached only through a config command has no inbound edge and would otherwise be laid out as a source, seated by what it feeds rather than downstream of its producer.

Those same widgets serve the palette drop, through `NewNodeModal` ([`src/topology-console/components/Modal.js`](../src/topology-console/components/Modal.js)), which renders one `CtorField` per declared argument above the auto-generated node name and hands its caller `{ name, args }`. The `args` half is the field values serialized positionally by `serializeCtorArgs` (`src/topology-console/utils/tslArgs.js`): schema defaults fill the empty slots, trailing empties drop off, and interior holes survive because positions are indexed. Writing the defaults out is not tidiness — PHP's `parse_schema_args` tests `isset()`, so an empty token reads as SUPPLIED, skips the declared default and coerces an `int` argument to `0`. A node dropped from the palette therefore reads exactly like one the editor rewrites through `set_arguments`.

`accepts_fill` and `has_target` resolve in three tiers on the canvas, which the palette tile cannot show: a live node's own reported flag wins, then its class's catalog entry, then `true`. Two instances of one class can draw different ports, because a node reporting a per-instance value through its metadata overrides the class default — the ports describe the node in front of you, not its class.

---

## 2. `node_schema['requests']` → the inspector's request buttons

The toy's `Insights_CI` declares a `commands` array and gets command buttons. A real pipeline also has **runtime triggers** — the fire-and-forget `TM_REQUEST` messages that drive the graph (the [toy's §8](writing-a-dashboard.md#8-run-it--drive-the-pipeline-watch-the-dashboard-then-inspect-the-graph) `TICK`). Those live under a *different* schema key, `requests`, and the Inspector renders them as a distinct button kind.

The real plugin's source nodes declare a `TICK` request through `Source_Node::source_schema()`, the shared helper every concrete connector merges into its own `node_schema()` (`newspack-intelligence/includes/class-source-node.php`):

```php
return \array_merge( parent::node_schema(), [
	'category'    => 'Source',
	'description' => $description,
	'requests'    => [
		[
			'name'        => 'TICK',
			'description' => $tick_description,
		],
	],
	'accepts_fill' => false,
] );
```

and the reresolver its `RERESOLVE` request (`newspack-intelligence/includes/class-reresolver-node.php`):

```php
'requests'     => [
	[
		'name'        => 'RERESOLVE',
		'description' => 'Re-resolve every item dated in a range of UTC days: RERESOLVE <since Y-m-d> <until Y-m-d>.',
		'reply_shape' => '{ since, until } or { refused }',
		'handler'     => static fn ( self $node ): array => $node->queue_range(),
	],
],
```

None of these is a `TM_COMMAND` dispatched through the interpreter's command table — they're `TM_REQUEST` triggers handled directly in the node's own `fill()` (`if ( $type & Message::TM_REQUEST )`). The schema split mirrors the wire split, and the Inspector keeps them visually distinct ([`src/topology-console/components/Inspector.js`](../src/topology-console/components/Inspector.js)):

```jsx
<Section title={ __( 'Class Commands and Requests', 'newspack-nodes' ) }>
	<div className="topology-insp__actions">
		{ commands.map( ( spec ) => (
			<CommandButton … kind="command" … />
		) ) }
		{ requests.map( ( spec ) => (
			<CommandButton … kind="request" … />
		) ) }
	</div>
</Section>
```

Empty both lists and the Class Commands and Requests section returns `null`, which is how a `hidden` schema erases the whole panel rather than leaving an empty heading. Both button kinds are labelled with the bare verb name; the `kind` shows in the tooltip, which reads `Send TM_REQUEST <name>` for a request whose spec declares no description of its own. The kind also decides three things at dispatch ([`src/topology-console/hooks/useGraphHandlers.js`](../src/topology-console/hooks/useGraphHandlers.js)):

| | `kind="command"` | `kind="request"` |
|---|---|---|
| Message type | `TM_COMMAND`, minted and signed by `_output` | `TM_REQUEST`, marked LOCAL and unsigned |
| Addressed to | `<node>:config`, unless the catalog's `is_interpreter` flag says the class *is* an interpreter, in which case the node itself | the node itself |
| Echoed in the transcript as | `command_node <target> <verb>` | `request_node <node> <verb>` |

A request whose entry declares `'value' => 'struct'` is **structured**: a Table's `ADD` and `SADD`, and a Row_Table's `ROWS`. Its `json` field renders as a textarea, Run stays disabled until the text parses to a JSON object or array, and the button sends `TM_REQUEST|TM_STRUCT` with VALUE `{ "<verb>": <parsed> }`, echoed as the `request_struct <node> '<json>'` line that sends the same message.

So select your `releases` source in the console, hit the **TICK** button, and you've driven the pipeline from the canvas — the same trigger the toy guide types as `request_node releases TICK` at the REPL, now a button. Declaring a `requests` entry is all it takes; the inspector wiring is free.

Both kinds share the Class Commands and Requests panel with a fixed row of operator actions that are not declared by any schema: `dump_node` and `dump_config`, a raw `send`, `tell`, `send_struct` or `send_eof` into the node, a `trace` that sets its Dumper level, and — on a fan-out node — a Tail that appends the console's own reply path to the node's targets as a bare `connect_node <node>`, dropped again by Disconnect. Register and Unregister are the exception, since the `registrations` field above decides what they offer.

The takeaway for a real dashboard: your operator-facing **actions** (admin commands the CI answers) go in `commands`; your pipeline **triggers** (the runtime pokes that make data flow) go in `requests`. Both render, as different kinds, because they *are* different kinds on the wire.

---

## 3. Floating panels need *measured* ceilings, not viewport math

The toy view is a normal block in the admin content column — it scrolls with the page, no height math. A real REPL surface is different: the transcript pane can't grow past the canvas it floats over, and "the canvas" is a different height in every host. This is where a hard-coded `window.innerHeight − const` quietly goes wrong.

![Three stacked height budgets. The fallback, maxHeight(), subtracts 32 for the WordPress admin bar, 64 for the station header, 40 for the tab bar and 38 for the prompt bar (FIXED_CHROME_PX, 174) plus a 6-pixel handle overhang from window.innerHeight, never going under 80, and cannot see the TabHost bar the console sits under. Host A, the Topology Console station tab, measures .topology-app through a ResizeObserver with a debounce of 0, which runs after layout and before paint, and gives the transcript appHeight − 38 − 0, never under 80, returning null before layout; it carries no header term, because the brand header belongs to the station. Host B, the overlay's Console tab, starts from the panel's live frame.h and subtracts a 64-pixel header, the 38-pixel prompt bar, a measured tab bar and a 4-pixel handle, never going under 80. Beneath: the transcript's overlay height flowing back to autofit through useGraphSurface and ChromeProvider, with useChrome() throwing outside a provider rather than defaulting the obstruction to zero; and what the two hosts share — one persisted REPL height under newspack-nodes:topology-console:repl-height, a camera stored as a delta from autofit, and ConsoleShell, useGraphSurface and useCompletion.](img/wrd-console-ceilings.png)

[`ReplFooter`](../src/topology-console/components/ReplFooter.js) is deliberately dumb about its own ceiling. It accepts a `maxHeightPx` prop and, when set, prefers it over its viewport fallback:

```js
const ceiling = maxHeightPx ?? maxHeight();
```

That fallback, `maxHeight()`, is the trap: `FIXED_CHROME_PX` sums four magic constants, so it is right only on a full-page console with exactly that chrome above it. The two hosts that mount a REPL each compute their own ceiling and pass it in.

The ceiling is the one thing they compute apart. Everything else in that surface is shared, and a third host reuses it rather than rebuilding it. Both mount the same `ConsoleShell` ([`src/topology-console/components/ConsoleShell.js`](../src/topology-console/components/ConsoleShell.js)), which owns the vertical order — Header, canvas, REPL footer — and swaps `GraphView` for a placeholder div until `ready`; it returns a bare Fragment, so it drops into each host's own `.topology-app` CSS grid, whose children claim the `canvas` and `repl` areas by class. Both build its chrome through `useGraphSurface` (`src/topology-console/hooks/useGraphSurface.js`), which composes the palette and inspector collapse flags, the transcript's overlay height and the REPL's expand state and input ref into one hook, because a behavior threaded separately has to be added twice and the overlay is the copy that gets missed. Anything belonging to one host — the console's edit toolbar, topology picker and modals, the overlay's floating-panel chrome — stays a sibling of the shell instead of growing a prop on it.

`GraphView` itself supplies none of the context its children read, so a host wraps it: `LayoutProvider`, `CatalogProvider`, `ChromeProvider`, and `DraftProvider` in edit mode. `ChromeProvider` is the one that surprises: `Palette` and `SchematicCanvas` both call `useChrome()` unconditionally, so a host that omits it throws during render, `useChrome called outside a ChromeProvider`. The `ready` flag is worth as much care: each host hands the same flag to `ConsoleShell` and to `useCanvasLayout`, and it means the graph has nodes AND, in a worker scope, that the saved server layout has arrived — the one-shot auto-layout runs 250 ms after the nodes stop streaming in and never again except through Reset Layout, so a `ready` that fires early lays the graph out and forces a late server layout to overwrite the positions somebody saved.

**Host A — the full-page Topology Console.** It measures its `.topology-app` grid with a `ResizeObserver` rather than trusting the viewport (the `appRef` measure effect in [`TopologyConsole.js`](../src/topology-console/TopologyConsole.js)):

```js
const measureApp = useCallback( () => {
	if ( appRef.current ) {
		setAppHeight( appRef.current.offsetHeight );
	}
}, [] );
useEffect( measureApp, [ measureApp ] );
useContainerRefit( appRef, measureApp, [ measureApp ], 0 );
```

[`useContainerRefit`](../src/shared/hooks/useContainerRefit.ts) is the shared hook every chart and canvas observes through, and §8 covers what it does under load.

It then derives the ceiling from the *measured* app height, subtracting only the grid's own rows (`replCeilingFromAppHeight` in `TopologyConsole.js`):

```js
const CONSOLE_REPL_BAR_PX = 38;
const CONSOLE_RESIZE_HANDLE_PX = 0;
export function replCeilingFromAppHeight( appHeight ) {
	if ( ! appHeight || appHeight <= 0 ) {
		return null;
	}
	return Math.max(
		REPL_MIN_HEIGHT_PX,
		appHeight - CONSOLE_REPL_BAR_PX - CONSOLE_RESIZE_HANDLE_PX
	);
}
```

The handle term stays named at `0` so the ceiling reads as the sum of the chrome it accounts for.

**Host B — the debug overlay's Console tab (`InspectorTab`).** Same disease, different frame. It measures *its own* tab bar instead of hardcoding it, and answers `0` where the host renders no bar at all ([`src/debug-overlay/tabs/InspectorTab.tsx`](../src/debug-overlay/tabs/InspectorTab.tsx)):

```js
export function measureTabBarHeight( rootEl ) {
	const content = rootEl?.closest?.( '.nodes-tab-host__tab-content' );
	const bar = content?.previousElementSibling;
	if ( ! bar?.classList?.contains( 'nodes-tab-host__tabbar' ) ) {
		return 0;
	}
	return bar.offsetHeight;
}
```

and folds that measurement into its ceiling (`replMaxHeight` in `InspectorTab.tsx`):

```js
export function replMaxHeight( frameHeight, tabBarHeight = 0 ) {
	// -4 reserves the resize handle so full height doesn't clip it.
	return Math.max( 80, frameHeight - 64 - 38 - tabBarHeight - 4 );
}
```

`frameHeight` is `frame.h`, the panel's live height from [`useDebugFrame`](../src/debug-overlay/useDebugFrame.ts), threaded down as the `frame` prop in `tabProps`. The prompt-bar term is `38` because the transcript's CSS anchor sits at `bottom: 38px` (`.topology-repl__transcript` in [`src/topology-console/styles/graph-view.scss`](../src/topology-console/styles/graph-view.scss)): get that number from the CSS, not from intuition.

The canvas stores its camera the same way, and for the same reason. A pan or zoom persists as a DELTA from autofit — `{ dcx, dcy, zoom }` through `deltaFromAutofit` / `viewportFromDelta` ([`src/topology-console/utils/autofitDelta.js`](../src/topology-console/utils/autofitDelta.js)) — never as an absolute viewBox, which goes stale the moment the window, the panel or the transcript changes the canvas size. The zero delta `{ 0, 0, 1 }` *is* autofit, so an untouched view reopens as autofit at any size, and a panned one re-derives against the new fit. Both directions refuse rather than guess: a box without positive width and height, or a stored `zoom` that is zero, negative or unreadable, returns null and leaves the caller at autofit instead of an infinite or mirrored viewBox.

`ReplFooter` is a pure consumer of `maxHeightPx`; **each host measures its own frame and hands the ceiling in.** A floating panel never knows its own bounds from the viewport — it knows them from the box it's mounted in. If you build a third REPL surface, you measure, you don't guess `window.innerHeight − 174`.

The rest of the REPL plumbing splits between what comes free and what that surface owes. Command history is free: `ReplFooter` loads and saves it itself through `consolePersistence`, credential values masked on the way in, since browser storage has no expiry. The transcript is not — each host names its own key (`loadTranscript` / `saveTranscript` for the overlay, `loadStationTranscript` / `saveStationTranscript` for the console, so worker-realm lines and overlay lines never clobber each other), and only the overlay's `useDebugRepl` persists `debug_ui`; neither host stores `debug_level` or a node's `debug_state`, so a reload starts the verbosity and the browser's nodes at 0, while a worker's nodes keep a traced level until the worker restarts. Tab completion is shared, through one `useCompletion` hook ([`src/topology-console/hooks/useCompletion.js`](../src/topology-console/hooks/useCompletion.js)) both hosts call with their own `cwd`, `fill` and `append`; reuse it rather than re-minting the `_completion` query. And the two skin builtins reach the shared `theme` module only through `shell.host`, which `makeSkinHost()` builds — `ShellNode` defaults `host` to `{}` and calls its members optionally, so a Shell that never assigns one makes `set_skin` and `list_skins` print nothing and throw nothing.

---

## 4. The `@wordpress/icons` build gotcha

The toy build works because it imports only `@wordpress/element`, `@wordpress/i18n` and `@wordpress/api-fetch` — packages WordPress exposes as runtime scripts. The first time a real dashboard reaches for an **icon**, the build kit's externalization model breaks in a way that stays invisible until runtime.

`buildDashboards` rewrites every `@wordpress/*` import to a `window` global and records the matching enqueue handle in `*.asset.php` ([toy guide §6](writing-a-dashboard.md#6-build-it--a-few-lines-not-a-build-system)). The map that drives it is `WP_EXTERNALS` ([`src/build-kit/index.mjs`](../src/build-kit/index.mjs)). Look at what's *absent*, and at the docblock explaining why:

```js
/**
 * Import specifier → the window global that supplies it at runtime and the
 * WordPress enqueue handle that guarantees the global is there.
 *
 * WordPress already serves these packages, so bundling a second copy ships
 * dead bytes, and a second React breaks hooks outright. `@wordpress/icons` is
 * absent deliberately: it publishes no runtime global, so a consumer importing
 * it bundles the icons it uses.
 */
export const WP_EXTERNALS = { … };
```

The failure mode is a two-stage trap. `@wordpress/element` and `@wordpress/i18n` are runtime scripts: WP serves them, registers `wp-element` / `wp-i18n` handles, and `window.wp.element` exists. `@wordpress/icons` is **not** that — it's a *build-time* package of SVG-as-React-components. WordPress does not ship a `window.wp.icons` global or register a `wp-icons` script handle. So if you added it to `WP_EXTERNALS`:

1. **At runtime:** esbuild rewrites `import { chartBar } from '@wordpress/icons'` to read `window.wp.icons.chartBar` — which is `undefined`. Your icon renders nothing, no error at build time.
2. **In wp-admin:** the `*.asset.php` lists `wp-icons` as a dependency WordPress can't satisfy, and WP logs *"dependencies that are not registered: wp-icons."*

The fix is the absence itself: **omit `@wordpress/icons` from `WP_EXTERNALS` so esbuild bundles it** from `node_modules` like any ordinary library. The icon's SVG ends up inlined in your bundle (esbuild already loads `.svg` and `.png` as `dataurl` — `index.mjs`), `window.wp.icons` is never read, and the `.asset.php` does not name a phantom `wp-icons`.

The general rule for any package you're tempted to add to that map: **only externalize packages WordPress registers as runtime scripts.** The map holds React (`react`, `react-dom`, `react/jsx-runtime`), the editor and data packages (`@wordpress/element`, `-api-fetch`, `-components`, `-blocks`, `-block-editor`, `-block-library`, `-i18n`, `-data`, `-a11y`), and the eight that `@wordpress/dataviews` reaches (`-compose`, `-date`, `-deprecated`, `-keycodes`, `-primitives`, `-private-apis`, `-theme`, `-warning`), and WP serves every one. The one entry WP does not serve is `@wordpress/dataviews` itself, which reads the substrate's `window.newspackNodesDataViews`, published by the bundle whose build entry `provides` it. Everything else is bundled for the same reason the icons are: `d3`, which the shared time charts draw through, and `@noble/hashes`, which the runtime's command signer needs synchronously, publish no WordPress global either. Treat the `WP_EXTERNALS` map as a closed set you extend only with proof WP registers the handle.

---

## 5. The tab host, the station, and the tab registry

Sections 0 and 3 both name "the overlay" and "the station." Here is the shared machinery; the files carry the detail.

![One tab registry on window between two hosts. The floating overlay (host overlay) holds io-overview (ownsScroll) at order 0, console (fullBleed) at 1 and event-logger-nodes' eln-current-request at 2, hands every tab publishHeader, storageKey and frame, and mounts on every page newspack_nodes/overlay_pages names. The station (host station) holds overview at 0, jobs 10, topology-console 15, log-viewer 20, config-audit 30, vault 30, sessions 35 and aggregator 40; the Console, Vault, Sessions and Aggregator are lazy, the Console is fullBleed and the Log Viewer ownsScroll, and the two 30s sort by label. The registry's registerTab shadows a repeated id across hosts, and getTabs returns a host's own tabs plus the both tabs, gated per read and sorted by order then label. A lower rail traces a lazy tab from the station_tab_bundles filter to the load recipe on window.NewspackNodesLazyTabs, the LAZY_TABS placeholders spreading each tabMeta.js, and first activation, where loadTabBundle injects the script and the real bundle's registerTab shadows the placeholder by id. Beneath: what TabHost does for every tab (mount only the active one, hide the bar at one tab and inset the pane, the WAI-ARIA tabs pattern, the landing tab resolved once at first render), how syncUrl resolves ?tab=, and why a consumer's lazy bundle never joins the bar.](img/wrd-tab-host.png)

The center of it is **`TabHost`** ([`src/shared/tabs/TabHost.tsx`](../src/shared/tabs/TabHost.tsx)) — one component, two hosts. It reads the tab registry for a given `host`, renders a tab bar (hidden when ≤1 tab), and **lazily mounts only the selected tab**, keyed on the active id so each tab's build-before-render runs fresh on switch:

```jsx
<Active key={ active.id } { ...tabProps } host={ host } />
```

The routing `host` is applied *after* `tabProps` spreads, so a caller cannot hand a tab the wrong surface even by putting `host` in `tabProps`.

The bar itself is **`TabBar`** ([`src/shared/tabs/TabBar.tsx`](../src/shared/tabs/TabBar.tsx)), the WAI-ARIA tablist with arrow, Home and End keys. Under `NARROW_PX` (600 px, from `@newspack-nodes/shared/hooks/useNarrow`) it renders one select labelled "View" instead, in the same `.nodes-tab-host__tabbar` wrapper, and focus inside the bar follows it across the breakpoint. A page that holds its own view state, as the Intelligence page does, renders `TabBar` directly beside one panel of its own, and spreads `useTabPanelProps( scope, activeId, shown )` onto it: a shown, wide bar's panel is a `tabpanel` labelled by the selected tab, and otherwise the panel carries only its `id`, which the select's `aria-controls` names.

A tab is a descriptor in the registry ([`src/shared/tabs/tabRegistry.ts`](../src/shared/tabs/tabRegistry.ts)). `id`, `label`, `host` and `component` are required; `order`, `slug`, `params`, `gate`, `icon`, `ownsScroll`, `fullBleed` and `beforeLeave` are optional:

| Field | Contract |
|---|---|
| `id` | The registry key. Registering it again **shadows** the holder rather than adding a second tab. The key space is not partitioned by host, so ids must be globally distinct — the overlay's Overview is deliberately `io-overview`, because reusing the station's `overview` would replace that descriptor and leave the station with no Overview at all. |
| `host` | `overlay`, `station` or `both`. A read asks for `overlay` or `station` and gets the `both` tabs as well. |
| `order` | Sort weight, ties broken alphabetically by label. |
| `slug` | Deep-link slug (`?tab=<slug>`); defaults to the id. |
| `params` | Every query param the tab owns, such as the Log Viewer's `[ 'log' ]`; none unless named. The host clears them all while another tab is active, from the entry a switch pushes and, once the landed tab renders, from the entry Back or Forward lands on, which a departing tab's own popstate write-back may have refilled. Anything but a list of non-empty names throws at registration, and so does a `param` key. |
| `gate` | A predicate that excludes the tab while it returns false, run per read rather than at registration, so a tab gated on live state appears and disappears without re-registering. |
| `icon` | A node the tab bar renders ahead of the label. |
| `ownsScroll` | The tab scrolls in a pane of its own, as the Log Viewer's rows do, so the host adds `.is-own-scroll` to the `.nodes-tab-host__tab-content` pane: a flex column with no outer scroll, still wearing the shared `newspack-nodes-page-inset`. |
| `fullBleed` | The tab owns a full-height canvas, so the host adds `.is-full-bleed` to the pane instead, opting it out of both the default vertical scroll and the page inset, which every other pane wears. |
| `beforeLeave` | Asked with `{ id, slug, leave }` before a tab-bar pick or a Back or Forward takes the tab away. Only `true` lets the switch happen; any other answer keeps the tab, restoring the entry a Back left, and the tab may switch later by calling `leave()`, as the station's composed tabs do from their "Discard changes" `Confirm`. Leaving the whole page, by a wp-admin menu link, a reload or closing the tab, never reaches it; `useLeaveGuard( dirty )` from `@newspack-nodes/shared/hooks/useLeaveGuard` asks then, through the browser's own prompt. |

That `fullBleed` flag is exactly why §3's console-in-the-station needs the measured ceiling: it fills the frame, and the default container would wrap its self-scrolling canvas in a second outer scrollbar.

The Console is the worked example, and it declares four: `params: [ 'topology', 'partition', 'new', 'edit' ]`. `topologyFromParam()` seeds the picker from `?topology=`, falling back to the first registered topology when the URL names one this install has never registered rather than stranding the console on it, and `useQueryParamState` rewrites the param as the open topology changes; `?partition=` picks that worker's partition, and anything but a non-negative integer opens p0. `?new=1` and `?edit=1` are one-shot deep links from the Topologies tab: a mount-only effect opens the editor, on a fresh draft or on the current topology, and then deletes both params through `replaceState`, so a reload lands in view mode instead of reopening the editor. Declare every param a tab reads: the host clears only the ones its descriptor names, and one left out rides into the next tab's entries.

The two hosts are thin wrappers around it:

- **The floating overlay** mounts tabs with `host="overlay"` — the substrate registers Overview and the Console tab from §3 ([`src/debug-overlay/tabs/index.ts`](../src/debug-overlay/tabs/index.ts)), and a consumer adds its own: event-logger-nodes contributes `eln-current-request`, labelled Request.
- **The full-page station** ([`src/station/Station.js`](../src/station/Station.js)) mounts `host="station"` inside a `position: fixed`, full-height admin container positioned against `useAdminMenuWidth()`, so a full-screen canvas tab gets usable height, and passes `syncUrl`, which makes the host own the page's query string. It also gates the floating overlay's REPL off the Console tab, where a second overlay REPL would collide on the shared `_output` infra.

One nuance of `syncUrl` decides whether a deep link works: until the first click retires the initial `?tab=` slug, a slug naming a tab the registry does not hold yet is retried on every registry version bump and the URL is left alone, so a slow lazy bundle, or a consumer's tab registering after the host mounted, can still be reached by link.

Absent a `?tab=` slug, the landing tab is whichever sorts first when the host first renders, and it is resolved once. Overview holds that slot only because WordPress runs same-priority callbacks in registration order, so the order-0 tab is in the registry before the station bundle executes. Swap those two `add_action` calls, or add an eager bundle at an earlier priority, and the station lands on whatever lowest-order tab happens to exist — no error, just the wrong tab.

Whichever tab wins, the host reports the RESOLVED id — never the requested one — through `onActiveTabChange`, on mount and on every switch, and `undefined` while it has no tabs at all; `Station` keys its floating overlay's `storageKey` and `buildRepl` on that value.

The station also renders **one shared header** and spreads its controls slot into every tab as `headerControlsSlot`. A tab with a toolbar of its own places it through `HeaderSlot` ([`src/shared/components/HeaderSlot.js`](../src/shared/components/HeaderSlot.js)) rather than rendering it directly, because that prop carries three states: an Element portals the controls into the header, `undefined` means the page has no host offering a slot and the controls render inline — the standalone admin page — and `null` means the slot has not mounted yet, so the controls are withheld for that render. Render them inline on `null` and they land in the tab body, then jump to the header a frame later. `LogStreamViewer`, `SessionsAdmin`, `StationLayout` and `VaultAdmin` all take the prop and hand it straight to `HeaderSlot`. Two screens — `TopologyConsole` and `ConfigAudit` — write those three branches out by hand instead, so a grep for `createPortal` near `headerControlsSlot` finds copies rather than one authority. Follow the `HeaderSlot` import; don't copy one of the three.

The floating overlay runs the same idea through a different wire, and an `overlay`-host tab has to know which. `DebugPanel` renders one `Header` ([`src/topology-console/components/Header.js`](../src/topology-console/components/Header.js)) above the tab bar and hands every tab a `publishHeader` callback in `tabProps`; a tab with controls of its own calls it with the props `HeaderControls` accepts — the Console tab publishes its cwd cluster, `pathOptions`, `path` and `onPathChange` — and calls it with `null` on unmount to retract them. The panel spreads that object *after* its own `mode` and `onClose`, so a tab publishing either key takes over the panel's mode or its close button. `onClose` is itself the switch that collapses the console's NEW/OPEN/EDIT/LIVE row into a lone close X, which is why the overlay's header shows no mode buttons. Two more props ride along in `tabProps`: `storageKey`, the per-tab canvas-layout key, and `frame`, the panel's live `{ x, y, w, h }` geometry, which §3's ceiling is computed from. A tab needing neither ignores both, as event-logger-nodes' Request tab does.

### Registering a tab, and shipping it lazily

You register a tab by filtering into **[`newspack_nodes/station_tab_bundles`](API.md#filters)** (the PHP analogue of the toy's CI mount); the sheet's lower rail shows each entry's shape and what `Admin::enqueue_station_tab_bundles()` skips. Importing the bundle is what registers the tab, so PHP never names one.

That filter covers the station. An `overlay`-host tab needs the other half — **`newspack_nodes/overlay_pages`**, the slug list naming every admin page beyond the station that mounts the floating overlay. `Admin::overlay_pages()` reads it, drops non-strings and dedupes, and each plugin contributing an overlay tab enqueues its bundle on every slug in the list, so an overlay embedded by one plugin still carries another plugin's tab. Your own dashboard page joins the list in one `add_filter` — `newspack-intelligence` declares its Publisher Insights slug that way, and `newspack-event-logger-nodes` unions the list with its own defaults to decide where the Request tab loads.

`lazy: true` is the knob that matters at production size. The substrate's four heaviest station tabs — Console, Vault, Sessions and Aggregator, together roughly 600KB of minified JS — ship on tab click rather than page load. Each registers a **placeholder** carrying the same descriptor the real bundle spreads, kept in its own `tabMeta.js` so importing it pulls a label string and no component tree:

```js
// src/vault/tabMeta.js — every field of the tab except the component.
export default {
	id: 'vault',
	label: __( 'Vault', 'newspack-nodes' ),
	host: 'station',
	slug: 'vault',
	order: 30,
};
```

`src/vault/tabs.js` spreads that same object with its component, and `station/lazyTabs.js` spreads it into the placeholder, so the arriving bundle's own `registerTab` shadows the placeholder by id. Two spellings of the descriptor would rename, reorder or duplicate the tab the moment the bundle lands.

**`lazy` is substrate-internal, and a consumer that reaches for it gets silence**, as the sheet's red box traces: the `LAZY_TABS` array lists the four substrate `tabMeta` descriptors by hand with no filter to extend it, and `loadTabBundle()` sits beside it in `src/station/`, which [`alias-map.cjs`](../src/build-kit/alias-map.cjs) never reaches — it maps `runtime`, `debug-overlay` and `shared` and nothing else. Event-logger-nodes' Request tab is the shape a consumer ships: an eager bundle, no `lazy` key.

Inside the substrate a lazy tab is three files that have to agree. `src/<name>/tabMeta.js` holds the descriptor, its `handle` the enqueue handle PHP registered; `src/<name>/index.js` is the bundle entry, a single `import './tabs'`, and needs its own line in `scripts/build.mjs`'s `ENTRIES` or nothing writes `build/<name>` and `Admin` omits the unbuilt handle from the recipe map; `LAZY_TABS` lists that `tabMeta`. The handle is the only join between the two halves, and it need not resemble the build directory — Aggregator ships from `event-aggregator` under `newspack-nodes-aggregator-tab` — so a rename on one side that misses the other leaves `loadTabBundle()` with no entry to act on, and the placeholder's "Loading…" never resolves. A lazy tab reads its own `localize` keys through `tabData( handle )` in `src/station/loadTabBundle.js`, never off `NewspackNodesData`: WordPress prints each enqueued bundle's localize as a fresh `var NewspackNodesData = {…}` in the footer, and one that runs after the injection replaces the whole object.

If your real dashboard genuinely *is* a Nodes-internal tool rather than a standalone page, this is where it belongs — a `host: 'station'` tab, split into `tabMeta.js` + `tabs.js`, enqueued eagerly — instead of the toy guide's standalone `add_menu_page`.

---

## 6. Where the API credentials go — the Vault, not a page you build

The most production-real question — **where do the API credentials go?** — has an answer you *don't* write. The substrate already ships it: the **Vault**, a built-in station tab at `admin.php?page=newspack-nodes-station&tab=vault`, not a WordPress Settings-API page and not a React tree you have to author.

The Vault is a real station tab (`src/vault/`, registered `host: 'station'` / `slug: 'vault'` through the `newspack_nodes/station_tab_bundles` filter as a lazy bundle) — a thin `VaultAdmin` view over the `Vault_CI_Node` credential store ([`includes/rest/class-vault-ci-node.php`](../includes/rest/class-vault-ci-node.php)). Secrets persist server-side in the `newspack_nodes_vault` option and are **never** returned to the browser: `list` and `get` both project through one `public_shape()` that hands back `{ id, url, auth_username, auth_header, auth_scheme, has_credentials, group }` and nothing else. The username, header and scheme ride along because each is half an address rather than a secret, and an edit form cannot offer to change what it cannot show — which is why leaving the password field blank means "keep the stored one". That disclosure holds only while every Vault command is `manage`; declaring one `read` would widen it.

Your topology only *references* entries. A node that fetches names a Vault group — `make_node Curl <name> <vault_group>`, or a consumer node that builds its own Curl sibling under one, as newspack-intelligence's sources do (`make_node Linear_Source linear internal linear`) — and each request carries the header line `Vault::credential_header()` builds for the one entry in that group whose url shares the request's origin. The node never holds the secret. Non-secret per-source config rides commands on the same node (`add_repo <owner/name>`, `add_url <feed>`), never the Vault, and each writes a round-trippable `config_line()` so the topology dumps back exactly as it was built.

So the split is: **the operator enters the secret in the Vault tab; the topology names its group.** When the right surface is credentials, reach for a Vault entry and a vault group — not a hand-rolled settings form and not a React page. The full credentials-in-the-Vault / config-in-the-topology model is [writing-a-real-plugin.md §4](writing-a-real-plugin.md#4-credentials-in-the-vault-config-in-the-topology); here it's the reminder that the credential surface is a tab you already have.

---

## 7. Build & deploy realities

The toy runs `npm run build` and `wp nodes status` and calls it done. Shipping for real has sharp edges around that.

**`release:archive` bundles `build/`, not `src/`, with an optimized autoloader.** Your plugin's zip carries the *built* `build/dashboard/index.js` (and its `.asset.php` / `.css` / `-rtl.css`), a `composer install --no-dev --optimize-autoloader` autoloader, and none of `src/` or `tests/` — [`.distignore`](../.distignore) names both. So your `npm run build` output is the artifact; if you didn't build, the zip ships stale JS.

**The setup scripts install a PREBUILT zip — they don't build.** This is the one that silently runs old code. `newspack-nodes.sh` and `newspack-intelligence.sh` `wp plugin install` the existing `release/*.zip`; neither runs esbuild. So the deploy loop is **`npm run release:archive` first, then the setup script** — otherwise `wp nodes` runs the previous build, and PHPUnit (which runs from the `/services` source mount) won't catch it, because the source on disk *is* current. Only the deployed copy is stale.

**A shared-source edit fans out to every consumer bundle.** The `@newspack-nodes/*` surface is three aliases, all resolved from one base by [`src/build-kit/alias-map.cjs`](../src/build-kit/alias-map.cjs):

| Alias | Resolves to |
|---|---|
| `@newspack-nodes/runtime` | `src/runtime/index.ts` |
| `@newspack-nodes/debug-overlay` | `src/debug-overlay/DebugOverlay.tsx` |
| `@newspack-nodes/shared` | `src/shared` (a directory; subpaths append) |

Everything reached through them is *inlined* into each consumer's bundle at build time; the one shared runtime script is the `newspack-nodes-dataviews` handle that `@wordpress/dataviews` resolves to. `src/build-kit` is the fourth shared tree and is not an alias at all: a consumer's `scripts/build.mjs` and `jest.config.js` load it by real path. Either way, editing `ReplFooter`'s ceiling logic or `WP_EXTERNALS` means rebuilding **and redeploying every consumer** — `newspack-nodes` itself, `newspack-event-logger-nodes`, `newspack-intelligence`, and the in-repo example — or the un-rebuilt ones ship the old inline copy.

**`src/build-kit/index.mjs` exports five names, and your `scripts/build.mjs` calls one.** `buildDashboards()` is that one. The other four serve it, and the kit exports them so its own tests can reach them ([`src/build-kit/__tests__/buildKit.test.js`](../src/build-kit/__tests__/buildKit.test.js)); the `esbuildAlias` and `assertNoRetiredOverrides` your script also loads come from `alias-map.cjs` beside it:

| Export | What it does |
|---|---|
| `buildDashboards( opts )` | Builds — or, under `watch`, keeps rebuilding — every entry, one esbuild context each. The one export a consumer calls. It minifies with `keepNames`, which is load-bearing: `Node.shellClassName()` and the REPL's `list_timers` / `list_handles` rows both read `constructor.name`, so mangling it blanks those labels in a production bundle while dev and jest, unminified, stay green. |
| `WP_EXTERNALS` | §4's specifier → `{ global, handle }` map, driving both the import rewrite and the `.asset.php` dependency list. |
| `substrateVersion()` | Returns the `SUBSTRATE_VERSION` literal the kit stamps as every bundle's `/* @newspack-nodes <version> */` banner, so a deployed bundle names the substrate it was built against. `scripts/bump-version.sh` rewrites it alongside the plugin header, the `NEWSPACK_NODES_VERSION` constant and `package.json`. |
| `assertAliasPathsExist( alias )` | Throws on the first alias pointing nowhere, naming that alias and `NEWSPACK_NODES_SRC`. `buildDashboards()` calls it before esbuild starts, which is what turns a bad checkout into a fixable message instead of an `ERR_MODULE_NOT_FOUND` from deep inside a resolve. |
| `emitAssetPhp( handles, version )` | Renders the `<base>.asset.php` manifest, sorted and deduped, so it changes only when the dependencies do. The `version` it stamps is a content hash of the emitted JS, so a rebuild that changed nothing leaves the tracked `build/` tree alone. |

**One env var names the substrate, and four per-alias overrides are refused.** A consumer's release workflow checks the substrate out and points `NEWSPACK_NODES_SRC` at its `src`; every alias and the kit path derive from that. `assertNoRetiredOverrides()` throws when `NEWSPACK_NODES_RUNTIME`, `_DEBUG_OVERLAY`, `_SHARED` or `_BUILD_KIT` is set — refused rather than ignored, because a stale override that silently does nothing is how a release builds against the wrong checkout and still goes green.

**Pin your own dependencies, or a dev build ships two copies of one.** `NEWSPACK_NODES_SRC` moves the substrate; it does not move where a bare import resolves. Aliased substrate source importing `d3` (the shared time charts) or `@noble/hashes` (the command signer) resolves it from the substrate's own tree first, and `nodePaths` is the fallback esbuild reaches only after that fails. In CI the substrate is a dependency-free checkout, so the fallback finds your copy; in a dev checkout the sibling has `node_modules`, so esbuild bundles a second copy under a different absolute path — 88KB of duplicate d3 in event-logger-nodes' overview bundle. Both standalone consumers close it with the same loop over the dependencies they declare, reading `package.json` and writing into an `alias` binding they lift out of the `buildDashboards` call ([`newspack-event-logger-nodes/scripts/build.mjs`](https://github.com/Automattic/newspack-event-logger-nodes/blob/v0.96.0/scripts/build.mjs), verbatim in `newspack-intelligence`). Two edits make the standalone script in [writing-a-dashboard.md §6](writing-a-dashboard.md#6-build-it--a-few-lines-not-a-build-system) take that loop: widen its `node:fs` import to `import { existsSync, readFileSync } from 'node:fs';`, and bind the alias map above the call as `const alias = esbuildAlias( SUBSTRATE_SRC );` so the call can pass `alias` where it now inlines that projection.

```js
for ( const dep of Object.keys(
	JSON.parse( readFileSync( path.join( ROOT, 'package.json' ), 'utf8' ) )
		.dependencies || {}
) ) {
	// `@wordpress/*` is externalised by a plugin; a path alias would defeat it.
	if ( ! dep.startsWith( '@wordpress/' ) ) {
		alias[ dep ] = path.resolve( ROOT, 'node_modules', dep );
	}
}
```

`@wordpress/*` skips the loop because those specifiers belong to §4's externals plugin, which matches the bare name: alias one to a path and the bundle carries a copy of a package WordPress already serves. The in-repo example needs no loop — it declares no `d3`, and its `nodePaths` names the substrate's own `node_modules`, so one tree answers every bare import. writing-a-dashboard.md §6 hands you that example's script, so a standalone plugin that changes only `SUBSTRATE_SRC` builds green and ships the duplicate.

**Mounting the debug overlay needs more jest config than the toy shows.** writing-a-dashboard.md §6 hands you a 2-key `createJestConfig` (`aliasBase` + `pinReactFrom`) — enough for the toy's thin view. But the moment you follow its [§9](writing-a-dashboard.md#9-make-it-inspectable-mount-the-debug-overlay) and mount `<DebugOverlay>` in your dashboard, jest has to resolve what the overlay drags in, and `d3` is the one that bites: the overlay's `OverviewTab` pulls it in transitively through the shared `TimeChart`, and it ships ESM-only. Give `extraMappers` an entry for every module jest must resolve outside your own `node_modules` — `newspack-intelligence` installs `d3` and maps `^d3$` at its own tree, while the in-repo `examples/example-ai-newsletter/jest.config.js` installs no `d3` at all and maps it, along with `@wordpress/api-fetch`, at the substrate's copies. Add a `transformIgnorePatterns` alongside that opts d3's ESM packages out of the transform skip.

That api-fetch mapper is there for a second reason, and it is the one the resolution rule misses: api-fetch resolves fine from either tree, so nothing about resolution forces the entry. Shared STATE forces it. `refreshNodesNonce()` ([`src/runtime/nodes-data.ts`](../src/runtime/nodes-data.ts)) writes the renewed REST nonce onto `apiFetch.nonceMiddleware`, which lives on the package instance, so a component importing `apiFetch` from its own tree reads a second middleware that refresh never touched. The question to ask of each mapper, then, is whether substrate source and your source must share a module's state — not only whether each can find it. `newspack-event-logger-nodes` and `newspack-intelligence` both depend on api-fetch and map neither, so a dev checkout, where the substrate sibling has its own `node_modules`, runs their tests against two copies.

**Restart workers after deploy.** Otherwise the running worker process holds the old class until it recycles, which is [`Cooperative_Stop::DEFAULT_MAX_RUNTIME`](../includes/trait-cooperative-stop.php) — 595 seconds — away. `wp nodes restart all` makes the new node code live now.

**The `_Demo` suffix is a deconfliction tactic, not decoration.** The in-repo teaching example (`examples/example-ai-newsletter/`) names its classes `Scorer_Demo_Node`, `Insights_CI_Demo_Node`, `Releases_Source_Demo_Node`, … rather than the bare `Scorer_Node` its walkthrough teaches. It can be active beside any real plugin, and §1's catalog scans *every* registered namespace — so without the suffix the toy's `Scorer` and a real plugin's `Scorer` would collide on one palette tile and one inspector lookup (`shell_name === 'Scorer'` matching two classes). The `_Demo` suffix gives the example its own `Scorer_Demo` shell name, keeping the two pipelines distinct in the one shared catalog. If you ship an example alongside a real plugin, suffix the example.

The rule stops at PHP. The example registers its three JS views under `SourceCountsView`, `TopTableView` and `AccumulatedView`, unsuffixed, and they cannot collide with a real plugin's views of the same names, because `CommandInterpreterNode.includeNodes` is a per-bundle static ([ADR-16](architecture-decisions.md#adr-16-js-node-class-resolution--names-are-the-tsl-surface-classes-are-the-api)) that the `@newspack-nodes/runtime` alias inlines afresh into every bundle: a name resolves only through the interpreter its own bundle mounted. Suffix the PHP classes and leave the view names alone.

### What `@newspack-nodes/shared` holds

The alias resolves to a directory with no index, so every import names a subpath. The map below is the whole of that directory: one row per module, its exported names, and what it is for. [stability.md](stability.md) puts this surface outside the frozen set — a consumer resolves it at build time from its own pinned substrate checkout, so the table says what is there, not what stays. Read it before writing a primitive of your own; §8 covers what several of these cost under load.

| Module | Exports | What it is |
|---|---|---|
| [`errorMessage`](../src/shared/errorMessage.ts) | `errorMessage` | The readable text behind a TM_ERROR reply, including the wording for a payload carrying nothing. |
| [`rateSmoother`](../src/shared/rateSmoother.ts) | `RateSmoother` | Windowed average plus EMA behind every per-second readout, because a raw delta between two samples reads as a burst or a zero. |
| [`theme`](../src/shared/theme.ts) | `applySkin`, `initSkin`, `resetSkin`, `getStoredTheme`, `isValidTheme`, `THEMES`, `DEFAULT_THEME`, `THEME_STORAGE_KEY`, `SKIN_EVENT` | Skin storage and application. One `theme-<slug>` class on `<html>` is the whole skin state, so two surfaces on a page can never disagree — and anything holding a token's COMPUTED value rather than inheriting it needs `SKIN_EVENT` to redraw — `components/ThemedRoot` repaints the wp-admin gutters on it; a chart needs nothing, because `chartColor` hands it the token itself, as §8 covers. |
| [`sources`](../src/shared/sources/index.ts) | `registerSource`, `useSource`, `SourcesProvider`, `useSourcesPaused`, `sourceDeclaration`, `declaredSources`, `stableJson` | A declared name over a poll, a command, a stream or a derived model, which every block reading it under equal params shares, one fetch per key under the nearest `SourcesProvider`; `useSourcesPaused` holds a provider's sources still. |
| [`blocks`](../src/shared/blocks/index.ts) | `SUBSTRATE_VIEWS` | The six shared blocks by block name, each `{ View, Controls }`, which a consumer spreads into its views when its context admits them. |
| [`blocks/sourceBlock`](../src/shared/blocks/sourceBlock.tsx) | `sourceBlock`, `namedFields`, `fieldValue`, `display`, `SettingControls` | The View and inspector Controls every source block is built from: the source its `source` attribute names, its fields of the block's kind labelled as the source declares them, and a field's derived value read once a model. |
| [`blocks/stats`](../src/shared/blocks/stats.tsx) | `StatTile`, `StatTiles`, the block (default) | The stats block, and the tile and row it draws, which the debug overlay's Overview draws too. |
| [`blocks/time-chart`](../src/shared/blocks/time-chart.tsx) | `TimeChart`, `TimeChartPanels`, the block (default) | The time-chart block, over `AreaTimeChart`, and the panels the debug overlay draws. |
| [`blocks/table`](../src/shared/blocks/table.tsx) | the block (default) | The table block, its rows in `DataViewsList`, each keyed by the field its source names as `rowKey`, else `id`. |
| [`blocks/log-stream`](../src/shared/blocks/log-stream.tsx) | `logRow`, the block (default) | The log-stream block over `LogStreamViewer`, and the row shape it lists, each column as its field declares it. |
| [`blocks/sparkline`](../src/shared/blocks/sparkline.tsx) | the block (default) | The sparkline block, one `line` field drawn as a `Sparkline` under its title. |
| [`blocks/section`](../src/shared/blocks/section.tsx) | the block (default) | The section block, a container with a title and a description. |
| [`forceGraph`](../src/shared/forceGraph/index.ts) | `ForceGraph` | Nodes, lines and nested hulls laid out by force on one svg, which the host colors by the classes it hands over; with `live`, each new `pollKey` hands the layout rates that move it. |
| [`composition/page`](../src/shared/composition/page/index.ts) | `ComposedLayout`, `ComposedPage`, `Editing`, `providedViews`, `useEditing`, `usePage`, `useWriteControl`, `definePageState`, `usePageState`, `editLayoutControl`, `editSearch`, `editTarget`, `leaveEdit` | The reader half's page frame a plugin mounts a composed page on, gathered from the modules below; it imports neither `@wordpress/block-editor` nor `@wordpress/blocks`. |
| [`composition/page/ComposedLayout`](../src/shared/composition/page/ComposedLayout.tsx) | `ComposedLayout` (default) | A layout as `Composition_Store::page_data()` answered it, each block by its view and each core block by the substrate's, or a refusal as `Unread` with **Restore default** for a curator. |
| [`composition/page/ComposedPageFrame`](../src/shared/composition/page/ComposedPageFrame.tsx) | `ComposedPageFrame` (default) | A composed page's frame: its header controls beside the ⋯ **Edit layout** menu, its chrome, and its layout or, on its `?edit=` load, its editor, asking through an optional `guardLeave` before an in-page leave discards a change. |
| [`composition/page/coreViews`](../src/shared/composition/page/coreViews.tsx) | `CORE_VIEWS` | The nine core blocks' views, each in core's own element and classes. |
| [`composition/page/editMode`](../src/shared/composition/page/editMode.ts) | `editTarget`, `editSearch`, `leaveEdit`, `editLayoutControl` | The `?edit=` links over a consumer's map of composed pages. |
| [`composition/page/mountComposedEditor`](../src/shared/composition/page/mountComposedEditor.tsx) | `mountComposedEditor` | The editor half, for a consumer's second bundle: the localized blocks registered against the provided views, the canvas confined to what a layout keeps, and `CompositionEditor` mounted inside the consumer's wrap. `composition/page` does not export it. |
| [`composition/page/pageContext`](../src/shared/composition/page/pageContext.tsx) | `ComposedPage`, `Editing`, `usePage`, `useEditing`, `useWriteControl`, `providedViews` | The page a block stands on, and whether its layout is being edited. |
| [`composition/page/pageState`](../src/shared/composition/page/pageState.tsx) | `PageStateProvider`, `definePageState`, `usePageState` | Declared page state several blocks share, a key with a `query` a param of the bundle's bar store. |
| [`components/AreaTimeChart`](../src/shared/components/AreaTimeChart.js) | `AreaTimeChart` (default) | The one area-chart frame every dashboard time chart draws on: axes, stacked or overlaid bands, the legend beside the plot, the tooltip, and two buttons in the corner the reader flips per chart: one stacks the bands, the other doubles the chart's height and is the only resize control. Both show from the first paint and persist in localStorage under the required `storageKey`, a stable, untranslated name unique to the chart: the expansion under `<storageKey>:expanded`, the stack under `<storageKey>:stack`. A click hands the nearest slot's index to an optional `onSlotClick( index, { additive } )`, with `additive` true when cmd or ctrl was held, and does nothing without it. With an optional `onSlotRange( fromIndex, toIndex, { additive } )`, a left-button drag across the plot of at least one slot's width, and never under 4px, selects the span it crossed instead: the span shades live in the `newspack-nodes-chart__selected` role, clamps to the edge slot once the pointer leaves the plot, and Escape cancels it; the release reports `fromIndex <= toIndex` as indexes into `series[0].values`, `additive` read at release, and does not fire `onSlotClick`. A shorter movement stays a click. The press lives in `useTimeChart`'s `dragRef`, so a redraw mid-drag keeps it; an optional `selectedSlots` set of indexes shades those slots' columns beneath the bands. Hand it series sharing one slot list, a `yFormatFor( peak )` factory, a `colorAt( label, index )` and a `yLabel` naming the quantity, whose unit the ticks carry; the Topics panels and event-logger-nodes' Aggregate and Category charts are its callers. |
| [`components/AskPageRing`](../src/shared/components/AskPageRing.js) | `AskPageRing` (default) | The ring around a target the size of the page, mounted for as long as the picker is armed. An outline there is painted over by the box's own children, so it is an overlay, and it goes through `BodyPortal` because the shell it rings is a stacking context of its own. It measures `[data-ask-page]` itself — `clientWidth`/`clientHeight` exclude that box's scrollbar — and re-measures on a resize and when a menu fold settles. |
| [`components/ChartLegend`](../src/shared/components/ChartLegend.js) | `ChartLegend` (default) | The legend beside every dashboard chart: one native button per series, scrolling inside the chart's height; a click picks that series alone and a ctrl- or cmd-click adds to the pick, through `useSeriesSelection`. |
| [`components/ColumnPicker`](../src/shared/components/ColumnPicker.js) | `ColumnPicker` (default) | The checkbox row a "Cols" toolbar button reveals; `useColumnPicker` owns the selection it edits. |
| [`components/CommitInput`](../src/shared/components/CommitInput.js) | `CommitInput` (default) | A text field holding a draft it hands its owner on Enter, on blur or on a pick from its suggestions — or each accepted edit as typed — with optional `<datalist>` suggestions. A draft `validate` refuses, or the owner refuses by returning the reason from `onCommit`, stays in the box with the refusal announced beneath it, and Enter never reaches a parent form or dialog while one shows; Enter asks the owner again, and Escape restores the value. In a field with `onCommit` whose value is empty, Enter on a draft of only spaces discards it rather than reaching the parent; an `onChange` field lets that Enter through, so it submits the dialog around it. The console's name and node-path fields are built on it; a token list wraps one and keeps its tokens itself. |
| [`components/ConnectionBanner`](../src/shared/components/ConnectionBanner.js) | `ConnectionBanner` (default) | The polite live-region banner a dashboard renders while its transport is down. |
| [`components/DashboardShell`](../src/shared/components/DashboardShell.js) | `DashboardShell` (default), `PAGE_CONTENT_CLASS` | The chrome around an application's standalone admin page: a `ThemedRoot`, a box positioned against the admin bar and `useAdminMenuWidth()` and painted by `newspack-nodes-page-surface`, the shared `Header` with the caller's `subtitle`, a scrolling area below it wearing the shared `newspack-nodes-page-inset` unless the page is `fullBleed`, and the `DebugOverlay` under `storageKey`, none while that is null, building its REPL unless `buildRepl` is false. A host's own `className` sits on the surface beside the shared one. `children` is a function handed the header's controls slot, which a page fills through `HeaderSlot`. `overflowY` is required and applies to the scrolling area, `PAGE_CONTENT_CLASS`: clip where the body owns its scroller, scroll where it does not. An optional `askDescriptor` makes the page itself askable. Event-logger-nodes' four dashboards, newspack-intelligence's page and the station mount it; the last two run `fullBleed`, because each insets the panel under its own flush tab bar. |
| [`components/HeaderSlot`](../src/shared/components/HeaderSlot.js) | `HeaderSlot` | §5's placement for a dashboard's own controls: portalled into the host's shared header, or rendered inline where the page has no host offering a slot. |
| [`components/LogBrowser`](../src/shared/components/LogBrowser.js) | `LogBrowser` (default) | The Live/Replay browse rail; both log-stream dashboards drive it as a segment browser. |
| [`components/LogListHeader`](../src/shared/components/LogListHeader.js) | `LogListHeader` (default) | The column-header row capping a log pane, sized from the same cell classes as the rows. Render it as the sibling immediately before `LogRowList`'s `role="rowgroup"` element: an adjacent-sibling rule paints the seam, so a wrapper element around either one breaks it silently. |
| [`components/LogRowList`](../src/shared/components/LogRowList.js) | `LogRowList` (default), `DEBUG_MAX_ROWS` | §8's ring-aware virtualized row list, plus the cap on the un-virtualized debug regime. |
| [`components/LogStreamViewer`](../src/shared/components/LogStreamViewer.js) | `LogStreamViewer` (default), `debugValue` | The chrome every log-stream dashboard wears: toolbar, reconnect banner, browse rail and row list. |
| [`components/Modal`](../src/shared/components/Modal.js) | `Modal` (default), `ModalHeader`, `Confirm`, `BodyPortal`, `ModalBox`, `ModalTitleId`, `ModalClose` | The one plain-DOM dialog shell: a backdrop and a box carrying the canonical `.newspack-nodes-modal` role, portalled to `<body>` through `BodyPortal`, whose host wears `SKIN_ROOT_CLASSES`. `size` is `medium` (640px, the default) or `large` (840px); `role` is `dialog`, or `alertdialog` for a message the operator must read before carrying on, which `ariaDescribedby` points at. `ModalHeader` names the dialog with its title and draws any `actions` and the close; `compact` is the tight header the console, confirms and pickers wear, and a header-less dialog is named by `ariaLabel`. The shell joins the dialog stack through `useDialog`, so only the topmost dialog answers ESC, a press on its own backdrop and Tab, and without `onClose` nothing dismisses it. Every close plays a 240ms exit; a caller closes through `handleRef.current.close()`, or `closeWith( run )` to run its own answer in place of `onClose`. Given `onSubmit`, the box itself is the dialog's `<form>` through `submitProps`, so Enter in a field runs that default action; the primary button is then `type="submit"` and every other button `type="button"`. `AlertModal`, the Overview board's mutation-refusal box, is a `Modal role="alertdialog"`, and `Confirm` is the yes/no whose yes loses work. The console's `ModalShell` draws its own panel-bounded box through `ModalBox` and `useDialog`. |
| [`components/pageContent`](../src/shared/components/pageContent.js) | `PAGE_CONTENT_CLASS` | The shell's scrolling-region class from a module that imports nothing, so a block measuring against the region reads it without bundling `DashboardShell`. |
| [`components/RefreshPicker`](../src/shared/components/RefreshPicker.js) | `RefreshPicker` (default) | The one cadence select, handing `onChange` the chosen option's own value, a number or a string. |
| [`components/ThemedRoot`](../src/shared/components/ThemedRoot.js) | `ThemedRoot` (default), `SKIN_ROOT_CLASSES` | A `display: contents` skin provider carrying `SKIN_ROOT_CLASSES`, `newspack-nodes-skin-root newspack-nodes-theme newspack-nodes-ui`, and no `topology-app`; `BodyPortal`'s host wears the same constant, so a dialog portalled out of the tree keeps the skin. It applies the persisted skin at mount and paints `document.body` with the skin's `--paper-3`, repainting on `SKIN_EVENT` and restoring the original background on unmount, so the admin gutters take the skin. `DashboardShell` wraps itself in one. The gutter paint alone is `paintSkinGutters( host )` in the dependency-free [`skinStore`](../src/shared/skinStore.ts), which paints from a skin root and returns its cleanup; [`hooks/useSkinGutters`](../src/shared/hooks/useSkinGutters.ts), `useSkinGutters( ref )`, calls it from a component, as `ThemedRoot` does on its wrapper. A server-rendered page calls `paintSkinGutters` on the skin root it already printed, as Settings → Nodes Runtime does, with no React and no second root. |
| [`tabs/TabHost`](../src/shared/tabs/TabHost.tsx) | `TabHost` (default) | §5's one tab host, behind both the floating overlay and the full-page station. |
| [`tabs/tabRegistry`](../src/shared/tabs/tabRegistry.ts) | `registerTab`, `getTabs`, `getTabsVersion`, `subscribeTabs`, `resetTabs` | §5's registry on `window`: a bundle registers at import time, the host reads and subscribes, and a test resets. |
| [`helpers/addSliceFetcher`](../src/shared/helpers/addSliceFetcher.ts) | `addSliceFetcher` | One dashboard slice wired in one call, with the Fetcher connected last (§8). |
| [`helpers/armTimer`](../src/shared/helpers/armTimer.ts) | `armTimer`, `pollTimerNow` | Arm a Timer, firing it at once when that arms a disarmed hitchhiker, so a resumed poll refreshes before its next grid boundary; `pollTimerNow` is that fire alone, marking the Timer due and asking the Router for a tick. |
| [`helpers/controlMsg`](../src/shared/helpers/controlMsg.ts) | `controlMsg`, `isControl` | The one minter of a view node's control message, and the recognizer that admits what it mints. |
| [`helpers/egressPath`](../src/shared/helpers/egressPath.ts) | `egressPath` | The TO path a browser-minted command travels, `egressPath( group, ci )`: its group's observe-only `<group>:shell` Tap, the `_http` egress, then the server CI. |
| [`hooks/useAdminMenuWidth`](../src/shared/hooks/useAdminMenuWidth.ts) | `useAdminMenuWidth` (default) | The WordPress admin menu's width as a number, so a fixed-position UI sits flush against a menu that folds. |
| [`hooks/useAskPicker`](../src/shared/hooks/useAskPicker.ts) | `useAskPicker`, `ASK_TRIGGER_ATTR`, `ASK_PAGE_ATTR`, `ASK_PICKED_ATTR`, `ASKING_CLASS` | Ask-about-this-element picking off one `data-ask` attribute; a Cmd/Ctrl-click toggles a target into and out of the selection, reported through `onPick` and `onUnpick`, and each element a pick stands on wears `ASK_PICKED_ATTR`. The attributes and class are exported because the shared SCSS and a consumer's trigger button name them too. |
| [`hooks/useBatchedPoll`](../src/shared/hooks/useBatchedPoll.ts) | `useBatchedPoll`, `useCatalogSlice` | §8's poll backbone — exospine mount, fan-out Tee, hitchhiking Timer, visibility gate — and the catalog slice whose next tick is its retry. |
| [`hooks/useColumnPicker`](../src/shared/hooks/useColumnPicker.ts) | `useColumnPicker`, `gridTemplate` | A table's persisted visible-column set, and the CSS grid track list that lays it out. |
| [`hooks/useCommandRead`](../src/shared/hooks/useCommandRead.ts) | `useCommandRead`, `useCommandWrite`, `commandArgs`, `refusalOfSend` | A page's reads and writes on the batched tick: a read asks again whenever its arguments change and paints its group's remembered answer, stale, while it asks; a write sends once per `run()` and forgets the answers it `dirties`. |
| [`hooks/useCommandOnce`](../src/shared/hooks/useCommandOnce.ts) | `useCommandOnce` | One command sent exactly once per call on the batched tick, its reply landing on the hook's own result node. |
| [`hooks/useContainerRefit`](../src/shared/hooks/useContainerRefit.ts) | `useContainerRefit` | The resize hook of §3 and §8: debounced by default, `0` for a measurement, and deaf to the observation for the box it just drew. |
| [`hooks/useDeepLinkedSelection`](../src/shared/hooks/useDeepLinkedSelection.ts) | `useDeepLinkedSelection` (default) | A picker's `?param=` contract on the bar store: seed the selection once from the URL, reflect every user pick back into it as a Back entry, and select the key a Back lands on. |
| [`hooks/useDismissable`](../src/shared/hooks/useDismissable.ts) | `useDismissable` | ESC and mousedown-outside, the two ways a panel closes besides its own button. The listeners sit on `document`, one pair per mounted caller. An ESC whose default something already prevented dismisses nothing; a caller that acts on an ESC prevents its default, so the listeners after it leave it alone, and one whose `onDismiss` answers `false` declines it. A dialog takes only its ESC from here, through `useDialog`, which answers it only while the dialog is topmost and closes on its own backdrop instead of on a mousedown outside. |
| [`hooks/useLeaveGuard`](../src/shared/hooks/useLeaveGuard.ts) | `useLeaveGuard` | Cancels `beforeunload` while `dirty` holds, so leaving the page raises the browser's own prompt. |
| [`hooks/useLogPositions`](../src/shared/hooks/useLogPositions.tsx) | `useLogPositions` (default), `useLogStatusSegments`, `useSegmentBrowse`, `segmentPositions`, `replayPositions`, `stepPosition` | The browse model both log-stream dashboards share, expressed as the SSE `positions` seed their stream URL already carries. |
| [`hooks/useLogTailStream`](../src/shared/hooks/useLogTailStream.ts) | `useLogTailStream` | A declared log tail on the page's stream link, opened at `SEEK_START` under `history` and at the tail under `follow`, answering its `useStreamGraph` handle. |
| [`hooks/usePageVisibility`](../src/shared/hooks/usePageVisibility.ts) | `usePageVisibility` (default) | The one read of tab visibility every substrate poller gates on. |
| [`hooks/usePersistedState`](../src/shared/hooks/usePersistedState.ts) | `usePersistedState`, `usePersistedChoice`, `usePersistedFlag` | A preference that outlives the page: read the key, validate what came back, fall back, write it again. `usePersistedFlag` stores a boolean as `'1'` or `'0'` and writes only when its `toggle` runs. |
| [`hooks/useQueryParamState`](../src/shared/hooks/useQueryParamState.ts) | `useQueryParamState`, `useQueryParamChoice`, `useQueryParamFlag`, `useQueryParamList` | Dashboard state the address bar names, so a copied link reopens the same view: the URL twin of `usePersistedState`, its value what the bar holds through the bundle's one bar store, so every reader of a param and every `setQueryParams` share one value, cleaned on mount and written back by replaceState, a Back entry only under `push`. `useQueryParamChoice` holds one choice from a list, opening on its fallback for a value the list does not offer; `useQueryParamFlag` an off-by-default toggle, written `?param=1` while on; `useQueryParamList` a list, as one repeated `?param=` per item, so an item may hold any character. All four take a last `{ written }` option: while it is false the value is restored, held and validated as ever but left off the bar, for a view that is shut, and it defaults to true. |
| [`hooks/useRouterTick`](../src/shared/hooks/useRouterTick.ts) | `useRouterTick` (default) | "Call me on the router heartbeat", for any React poller — a passenger on a backbone another mount owns. On a page where the passengers are the only graph traffic, the first one raises the backbone and the last one out removes it, so a lone poller needs no owning mount beside it. |
| [`hooks/useSeriesSelection`](../src/shared/hooks/useSeriesSelection.ts) | `useSeriesSelection`, `useLegend` | Which of a chart's series the reader picked: a set of labels, empty meaning all, read against the labels the chart carries now so a retired series drops out of the effective set on its own. `useLegend( series, colorAt )` is the whole legend on top of it — the rows coloured by rank over the full list, the `drawn` series each carrying its colour, and the pick — which is what a chart drawing one series per label wants; a chart filtering points by class takes `useSeriesSelection` alone. |
| [`hooks/useStreamGraph`](../src/shared/hooks/useStreamGraph.ts) | `useStreamGraph`, `useSteppedRead`, `useLogCatalog` | A streaming dashboard's whole graph (stream Tee and view, riding the page's `_stream`), the one-record stepped read, and the polled subscription catalog. |
| [`hooks/useSubjectAnswers`](../src/shared/hooks/useSubjectAnswers.ts) | `useSubjectAnswers` | Each row's last answer, filed by the subject its reply named, so a row keeps its line while a sibling is answered. |
| [`hooks/useTimeChart`](../src/shared/hooks/useTimeChart.ts) | `useTimeChart`, `openFrame`, `drawAxes`, `setupTooltip`, `shadeSlots`, `buildTimeSlots`, `formatXTick`, `MARGIN`, `PALETTE`, `chartColor`, `BUCKET_MS`, `BUCKET_SECONDS`, `BUCKET_MINUTES`, `NUM_BUCKETS`, `DEFAULT_RETENTION_SECONDS` | The one d3 frame every dashboard time chart is drawn on; a caller owns its marks and nothing else. The legend is `ChartLegend`, beside the SVG in the `.newspack-nodes-chart__row`, not a group inside it — and `AreaTimeChart` is the frame already drawn, which a new chart should take before reaching for this. |
| [`hooks/useVirtualization`](../src/shared/hooks/useVirtualization.ts) | `useVirtualization` (default) | Row-window math for a long list, measured against whichever element actually scrolls: `'self'` for the list's own box, an ancestor selector, or `null` for the window, which also skips the update while the list is off screen. A selector that does not match any ancestor throws on the first measurement rather than degrading, so a list virtualizing against `.newspack-nodes-modal` must sit inside a `Modal`. Its scroll state lands in React, which is why `LogRowList` reads geometry live instead. |
| [`nodes/catalog-list-view-node`](../src/shared/nodes/catalog-list-view-node.ts) | `CatalogListViewNode` | The slice view holding a picker's catalog; `useLogCatalog` is its only builder. |
| [`nodes/command-result-node`](../src/shared/nodes/command-result-node.ts) | `CommandResultNode` | Where a one-shot command's reply lands. Every reply publishes and notifies, refusals included — the opposite of a slice. |
| [`nodes/log-stream-view-node`](../src/shared/nodes/log-stream-view-node.ts) | `LogStreamViewNode` | The view-node base under every log-stream dashboard: the 100 000-row ring, the paused belt and step budget, the decaying rate readout, seek tracking and the shared controls. |
| [`nodes/seekTracker`](../src/shared/nodes/seekTracker.ts) | `SeekTracker`, `browseControl`, `LIVE`, `REPLAY` | Node-side seek and position tracking, derived from each record's `segment:offset:length` breadcrumb. |
| [`nodes/slice-view-node`](../src/shared/nodes/slice-view-node.ts) | `SliceViewNode`, `sliceView`, `registerSliceViews` | The per-widget view-node base a dashboard's slices extend, its declarative factory, and the name registration a TSL or palette surface needs ([ADR-16](architecture-decisions.md#adr-16-js-node-class-resolution--names-are-the-tsl-surface-classes-are-the-api)). |
| [`test-utils/fakeCommandWire`](../src/shared/test-utils/fakeCommandWire.js) | `installFakeCommandWire`, `makeFakeCommandWire`, `answerBatch`, `commandReply` | A `/command` server double whose seam is the wire, so pack/unpack, HttpOut, the Router and the interpreter all run for real. |
| [`test-utils/holdRouterCadence`](../src/shared/test-utils/holdRouterCadence.js) | `holdRouterCadence` | The page's Router stood up with its own cadence stopped, so a test on the real clock ticks only when it asks. |
| [`test-utils/steppedClock`](../src/shared/test-utils/steppedClock.js) | `steppedClock` | The substrate clock held still and the Router's cadence held, with a `tick( seconds )` that moves the clock on and runs one tick, so a test reaches the next poll boundary in one step. |
| [`test-utils/svgBox`](../src/shared/test-utils/svgBox.js) | `installSvgBox` | The box jsdom lacks, for every `<svg>`: its size, its place in the window, and the point and matrix that map the window to it, so a ForceGraph draws and takes a pointer. |
| [`utils/answerStatus`](../src/shared/utils/answerStatus.ts) | `answerStatus` | An answer as the line a row or form shows for it: working, failed with this text, or succeeded. |
| [`utils/axis-ticks`](../src/shared/utils/axis-ticks.ts) | `axisDuration`, `binaryTicks`, `integerTicks` | Ticks and units for a value axis, so a byte axis ticked in base 10 never reads "977 KB". |
| [`utils/buildAlignedSeries`](../src/shared/utils/buildAlignedSeries.ts) | `buildAlignedSeries`, `maxOf`, `LIVE_WINDOW_S`, `RATE_MODE` | One Topics panel's series snapped onto one epoch-aligned bucket grid, so every topic draws against the same axis. |
| [`utils/buttonClass`](../src/shared/utils/buttonClass.ts) | `primaryButtonClass` | The one composition of a confirm button's class list, disabled state included. |
| [`utils/fnv1a`](../src/shared/utils/fnv1a.ts) | `fnv1a` (default) | The 12-character URL identity this port shares with PHP's `Log_Manager::url_hash()`; the two agree on ASCII. |
| [`utils/formatters`](../src/shared/utils/formatters.ts) | `formatBytes`, `formatByteRate`, `formatMsgRate`, `formatCount`, `formatAge`, `formatEta`, `formatEtaSeconds`, `etaSeconds`, `compactFixed` | The presentation formatters, so two surfaces never disagree about what 881869 bytes reads as. |
| [`utils/formatUtils`](../src/shared/utils/formatUtils.ts) | `formatDuration`, `formatLocalDateTime`, `formatTime`, `getDurationClass`, `getDurationColor`, `getStateColor`, `getStatusCategory`, `getStatusClass`, `getStatusColor`, `getTextColor`, `hexToRgba`, `STATUS_COLORS`, `cycledToken`, `phosphorColor`, `phosphorInk`, `PHOSPHOR_COUNT` | The shared color and readout vocabulary. Its colors are literal hex and skin-independent, because these paint fills; `phosphorColor( place, color )` wraps one in CRT's green for the place, `var(--phosphor-N, <color>)`, which only the `crt` skin defines, and `phosphorInk()` its label ink, both built by `cycledToken()`. The text colors that follow the theme live in the SCSS tokens. |
| [`utils/keyboardNav`](../src/shared/utils/keyboardNav.ts) | `ARROWS`, `nearestInDirection`, `nearestTo`, `viewToShow` | The arrow keys as directions, the nearest box that way or to a point, and the view that shows a box. |
| [`utils/parseOffsetJump`](../src/shared/utils/parseOffsetJump.ts) | `parseOffsetJump` (default) | The grammar behind the Jump box, whose three-part form is a message ID verbatim and whose bare-offset form resolves against the caller's current segment. With no segment to resolve against it returns null rather than assuming segment 0, and unparseable text is the same null, because the box runs this on every Enter. |
| [`utils/queryParams`](../src/shared/utils/queryParams.ts) | `getQueryParam`, `getQueryParams`, `setQueryParam`, `setQueryParams`, `openParam`, `subscribeParam`, `peekParam`, `setParam`, `setParamWritten`, `holdPop`, `leaveGuards` | The `?param=` deep-link surface, written so setting one param preserves every other; the plural reads every value of a repeated param, and writes a list as one entry per item. Beside it, the bundle's one bar store, keyed by param, which `useQueryParamState` and page state read: `setQueryParams` tells each param's readers, and Back reads a param that pushes and writes one that does not back over the restored entry. `holdPop( veto )` asks the veto about each Back or Forward before any reader hears of it, and `leaveGuards()` is the page's leave guards by surface, both on the one pop record every bundle shares under `__newspackNodesBar`. |
| [`utils/storage`](../src/shared/utils/storage.ts) | `readStorage`, `writeStorage` | `localStorage` without the try/catch at every call site; both absorb the failure and leave the caller on its default. |
| [`utils/submitProps`](../src/shared/utils/submitProps.ts) | `submitProps` | The `noValidate` and `onSubmit` pair that makes a dialog a `<form>`, so Enter in a text field runs its default action, the same path the submit button's click takes. The handler stops the submit there, because React bubbles it through a portal to any form above. |
| [`utils/viewportChrome`](../src/shared/utils/viewportChrome.ts) | `clientBox`, `adminChromeRects`, `scrollbarWidth` | What the page's chrome takes from the viewport: the client box, which leaves out the scrollbar gutters on whichever side the browser draws them, WordPress's admin bar and admin menu as viewport rectangles with the side the menu stands on, and the gutter's width. Each caller decides what to reserve. |
| [`utils/wheelGesture`](../src/shared/utils/wheelGesture.ts) | `ZOOM_STEP`, `KEY_ZOOM`, `wheelNotches`, `createWheelStream` | Which wheel events pan and which zoom, how far one travelled, and the step of a notch or a zoom key. |

Two things in `src/shared/` sit off that table. `styles/` holds twelve SCSS partials — the tokens, the two mixin files, the focus rules, the shared dashboard components, and the semantic roles for buttons, controls, the toolbar, the modal, a field scope and the non-stock Nodes controls — and SCSS reaches them through the same alias: `@forward "@newspack-nodes/shared/styles/tokens"` resolves because the build kit's Sass importer swaps the prefix for its absolute path, Sass never having seen esbuild's alias map. Those roles are the one implementation, and the contract is one control, one look: `.button` is painted by `_buttons.scss` and the mixins it takes from `_button-roles.scss`, so a component that repaints it locally owns a copy that drifts the moment the shared one moves. `scripts/lint-styles.mjs` fails the build on a selector that names a canonical control **and** a component-specific class **and** sets an appearance property; layout on a control — margin, flex, order, width — is placement rather than paint, and passes. Never import one of those partials from JavaScript through the alias — jest's `^@newspack-nodes/shared/(.*)$` mapper matches ahead of its style mock, and babel then parses SCSS as JS — which is why a shared component imports its own stylesheet by relative path. `test-utils/` belongs to a consumer's jest suite rather than its bundle, and `fakeCommandWire` is the most-imported subpath across the substrate and its consumers.

---

## 8. What the shipped dashboards do to stay fast

The toy polls three commands and renders three numbers, so nothing it does can hurt. The substrate's own dashboards replay 24 hours of probe records, window a 100 000-row log ring under flood, and redraw d3 panels on every tick. Eleven patterns carry that load, and each is a primitive you get by reaching for the right hook rather than a knob you tune afterwards.

![Every bound on the data path, in order. Before any request leaves the page: the 1000 ms poll floor that throws a TypeError, usePageVisibility (which also closes an SSE stream and returns its php-fpm slot), paused and enabled: false, the 30000 ms CATALOG_MS, and useLogTailStream's history or follow seek. At the view node: PUBLISH_THROTTLE_MS 500, 481 buckets of BUCKET_S 180 seconds per worker over 86,400 seconds, ENTRY_TTL_MS 300,000 measured by arrival, GAP_INTERVALS 6, the 100,000-row ring filtered at ingest, and the 1,000 and 262,144-character clips; SettingsAuditViewNode keeps 5,000 entries on the same throttle. At the row list: O(rows on screen) per frame, glide hysteresis between 1 and 2 rows, a 300-row glide debt, 250 ms stats, and one requestAnimationFrame per reorder move. At the chart: 500 points for a 900-pixel panel, probe buckets arriving on one aligned grid that the chart keeps, busiest-first ranking, hold-and-last gauges against zero-and-rate rates, memo, useDeferredValue and a twelve-row tooltip, the two re-skin moves, and a 150 ms useContainerRefit debounce. Beneath: every card summing every reader, as its stacked chart does, and the live cards judging freshness by the sample's own timestamp; and the two orders that are contracts, the Fetcher connecting last and the overlay's one 50 ms setInterval.](img/wrd-load-bounds.png)

**A poll cadence has a floor of 1000 ms, and it is a `TypeError` below it.** [`useBatchedPoll`](../src/shared/hooks/useBatchedPoll.ts) enforces it because the batch **is** the lock/flush bracket the Router puts around `notifyTimer`, and only a timer hitchhiking the router tick sits inside it. Above 1000 ms the timer throttles against the shared wall-clock grid ([ADR-17](architecture-decisions.md#adr-17-timers-fire-on-a-shared-wall-clock-grid)), so two surfaces on one cadence meet on the same tick and share the POST. Sub-second work belongs to `useRouterTick`, a passenger on somebody else's backbone. `useOverviewStats`, behind the debug overlay's Overview cards, takes neither route, for the reason the sheet's last box gives and because the overlay also runs on pages that mount no graph at all.

**An unwatched surface costs nothing.** The sheet's top row orders the three gates by thrift. The three catalog hooks (`useClassCatalog`, `useTopologyList`, `useVaults` in [`src/topology-console/hooks/useCatalogs.js`](../src/topology-console/hooks/useCatalogs.js)) all default to `enabled: false`, so every caller opts a catalog in deliberately: the console holds its classes and vaults open, hands the OPEN dialog's topology list `enabled: openModalShown`, and the overlay's Console tab enables its class catalog only once it has a cwd.

The same gate is worth more on a **streaming** dashboard, where it frees a scarce server resource rather than a request: an SSE stream occupies one php-fpm child for its whole life, so the substrate caps concurrent streams in a slot pool, and [`useStreamGraph`](../src/shared/hooks/useStreamGraph.ts) rides the page's one stream only while the tab is visible and the user has not paused. Pause parks the graph's sources through the same path as the visibility gate, and the page's link reopens without the sources that are not named by any other graph, so the slot goes back once every graph on the page has stopped riding. [sse-host-budget.md](sse-host-budget.md) carries the arithmetic behind the bounds.

A dashboard whose subscription is *declared* — the two probe charts, the Config Audit timeline — reaches `useStreamGraph` through [`useLogTailStream`](../src/shared/hooks/useLogTailStream.ts), where one `name` derives both node names and `mode` picks the opening seek the sheet describes. A dashboard that lets the operator *pick* a log from a catalog builds its graph through `useLogViewerGraph` instead.

**A catalog is a slow slice, and the tick is its retry**, which is also how a session that turns over recovers without a reload. A bad tick keeps what is on screen, because an empty palette is the worse answer.

**Tee fan-out order is contractual, and the Fetcher goes last:** [`addSliceFetcher`](../src/shared/helpers/addSliceFetcher.ts) connects the receiver Tee to the slice's gate before the Fetcher, for the reason the sheet's *The Fetcher connects last* box gives.

**Publish is throttled, the buckets are bounded twice, and the key set is bounded once more.** [`ProbeStreamViewNode`](../src/event-dashboards/nodes/probe-stream-view-node.js), the base under `TopicProbeViewNode` and `JobstatsViewNode`, holds the bounds in the sheet's left column. A record folds into one 180-second bucket of its worker (`BUCKET_S`), found by its own `ts`, so a late frame joins its earlier bucket and a walk over a day of samples never runs per record. Every walk waits for a publish. The window over `BUCKET_S`, 24 hours plus at most one bucket, bounds each worker's row of a key at 481 buckets, a record older than `RETENTION_S` is dropped on arrival, and a publish prunes each bucket ending at or before the window's edge. A bucket folds in place until a snapshot hands it out and is copied once before its next fold after that, so a 24-hour replay allocates no bucket per record and a snapshot never changes under React. `WorkerStatusTransformNode` meets the hidden tab from the other side: across a gap of `GAP_INTERVALS` — six heartbeat intervals, about a minute — between two `dump_graph` snapshots it drops its segment history, so the first poll after the tab returns animates nothing. Its rates need no such reset: a read rate divides a reader's bytes read by the window its probe records cover, and a write rate the bytes a log grew by its newest Partition record's window, so neither ever divides a sweep's work by the poll's interval.

Reading the model that base publishes has a rule of its own, drawn in the sheet's lower left: sum every reader, so a card reads its stacked chart's column total, and judge a value shown as current by its own timestamp, not by `ENTRY_TTL_MS`: [`isLiveSample()`](../src/event-dashboards/liveSample.js) holds the Msgs read/s, Backlog and Total Cache cards to samples within a minute of the newest message seen, `streamHead()`, so every stamp compared comes from the workers' clock and a browser's skew cannot empty a card. `probe24hTotals` sums every reader's `msgs` and `bytes` tallies over the retained buckets.

**Filter at ingest, not at render.** [`LogStreamViewNode`](../src/shared/nodes/log-stream-view-node.ts) runs `matchesFilter()` before a row enters the ring, and `_trackPosition()` calls `_publish()` only where `SeekTracker.track()` reports a segment change or a replay boundary, so a stream at full rate never sets state once per record to keep the rail highlight current.

**Per-frame work is bounded by the viewport, not by the input rate.** [`LogRowList`](../src/shared/components/LogRowList.js) carries the bounds in the sheet's middle column, and reads its window from scroll geometry live inside the frame rather than from `useVirtualization`, whose deferred scroll-state re-render lands a frame behind the pull it would feed.

**A reorder drag writes `transform`, and touches React once**, through the slot arithmetic in [`src/event-dashboards/overviewOrder.js`](../src/event-dashboards/overviewOrder.js): `dragGapTransforms` for the per-row `translateY` each frame writes, and `dragReorder` for the order pointer-up commits. One implementation of that arithmetic keeps the gap the operator saw and the order that lands from disagreeing.

**Downsample to the pixel budget before d3 sees it.** [`TimeChart`](../src/shared/blocks/time-chart.tsx) hands `buildAlignedSeries` a `MAX_POINTS` of 500 and is wrapped in `memo`, so callers hand it props stable across renders — a memoized `series` and module-level formatters — and a panel whose own inputs didn't move skips the draw. Overview and Jobs hand the rollup a `useDeferredValue` copy of its input. The twelve-row tooltip drops only from the tooltip; every area and every legend entry is still drawn.

Two pure steps stand between the probe model and that cap. `topicChartSeries` ([`src/event-dashboards/topicProbeSeries.js`](../src/event-dashboards/topicProbeSeries.js)) groups the stream's entries by a key the caller supplies — Overview groups `topicprobe:view` consumers by source (`bySource`), Jobs groups `jobstats:view` entries and Tables `tablestats:view` entries by their own key (`byKey`) — and, where the caller passes `{ byWorker: true }`, by each bucket's worker too, as `<key> · <worker>`, which keeps each worker's stream apart on the shared bucket grid. That split is the caller's because it follows the key, not the metric: a job identity or a source does not name a worker, so Jobs and Overview's source panels split, while Tables passes `{ byWorker: false }` because a Table's level counts once, as its newest reading across rows, and its rates add; a call that says neither throws. Every bucket sits on the one `BUCKET_S` grid, so the buckets sharing one `start` combine as the metric's `agg` says, and each combined bucket is one point: a rate adds each entry's Σnum / Σden and takes the WIDEST den as its weight, since identities in one window are readers of the same window; a level takes each entry's newest reading across its rows and adds the entries; a max keeps the largest; and a mean pools Σnum and Σden across the entries and divides once, its weight the pooled den. A rate or a mean with nothing in its den reads 0. An entry's rows of a level are one thing several workers measure, as a partition's directory or a Table's file is, so the entry counts once, at its newest reading. A point's `ts` is the newest sample it combines, and every series carries `step: BUCKET_S`. An entry whose key comes back empty is dropped rather than collected under `''`, so a `keyOf` that can return nothing loses those identities from the panel. `buildAlignedSeries` then keeps that grid and ranks as the sheet shows: a series carrying `step` is never re-floored onto a finer one, and the axis widens only by whole steps, which a 24-hour panel, at 481 buckets under `MAX_POINTS`, never needs.

How an empty bucket reads belongs to the metric, and `METRICS` in [`topicProbeSeries.js`](../src/event-dashboards/topicProbeSeries.js), its one reader, is the whole table: per metric a `mode` of `fill` and `agg`, the summed field it reads (`num`), and for a rate or a mean the summed field it divides by (`den`). A sample keeps only raw deltas and levels, so `msgRate` is Σ`msgs` / Σ`elapsed` and `missRate` Σ`misses` / Σ`elapsed`. `topicChartSeries` stamps the metric's `{ fill, agg }` on every series it returns, and `buildAlignedSeries` reads each series' own `mode`, a series with none reading as RATE. `backlog`, `cacheSize`, `fileBytes`, `fileDiskBytes`, `endBytes` and `diskBytes` are LEVEL gauges, `{ fill: 'hold', agg: 'last' }`; `maxMs` keeps a bucket's largest sample; every other rate divides by `elapsed`, its `num` the field its entry names or, with no entry, the field named like the metric, as `op:<OP>` is. A rate whose field carries the metric's own name therefore needs no entry, while a new GAUGE that skips one has every gap in its line drawn to zero. `queueLatencyMs` and `meanMs` are MEANs, `{ fill: 'zero', agg: 'mean' }`, Σ`queueDelta` / Σ`runsDelta` and Σ`ms` / Σ`opsDelta`, because each is a per-unit mean: dividing by seconds would treat a busy window and an idle one as equals. A mean reads one bucket as a rate does; the two part only where `topicChartSeries` combines the entries' buckets of one start, where a mean never adds. A bucket that did not tally a sample of the metric's `num`, because the figure was null and does not apply, charts no point. A Table's operation calls ride as `op:<OP>` fields of the same tally, each divided by the bucket's elapsed over every sweep, so a sweep that did not call an operation counts as a zero over its window.

**A d3 chart re-skins only through CSS.** Applying a skin swaps one class on `<html>` and touches no React state, so a chart that read a token's computed value keeps that colour until something else happens to redraw it, and pays a second draw on mount to read it at all. `TimeChart` reads nothing: `chartColor( index )` ([`src/shared/hooks/useTimeChart.ts`](../src/shared/hooks/useTimeChart.ts)) names the rank's `--chart-N` token with the `PALETTE` entry as its fallback, and that value is what the legend swatch and the area's `.style( 'fill', … )` carry, so the browser re-resolves it with the page. A mark drawn in a data color of its own, a category's or a status class's, wraps it in `phosphorColor( place, color )` the same way, so CRT draws it in the green for its place and every other skin in its own color. Set either through `.style()`, never a presentation attribute, which does not resolve `var()`; and outside a skinned subtree every token is blank, so the chart draws in `PALETTE` or the mark's own color with no other symptom.

**Measure the container, debounced, and ignore your own box.** [`useContainerRefit( ref, callback, deps, debounceMs = 150 )`](../src/shared/hooks/useContainerRefit.ts) is what every chart and canvas resizes through, and it falls back to a `window` listener where `ResizeObserver` is missing. Pass `0` when you want a measurement (§3's ceiling); leave the default when you want a redraw.

---

## 9. Recap — what you wrote vs. what the substrate gave you

**You wrote:** a `category` string on your CI (`'Service'`, not `'Hidden'`), a `requests` entry or two for your runtime triggers, a `tabMeta`-plus-`tabs` pair if your tool belongs in the station, one `add_filter` putting your page on the overlay-page list if it embeds the overlay, a vault group naming your Vault credential entries (not a settings form), and a build/deploy sequence that rebuilds before it deploys.

**The substrate gave you — and these are the contracts, not conveniences:**

| The shared surface | The contract it imposes |
|---|---|
| `Classes_CI`'s one catalog, feeding Palette and Inspector | `'hidden' => true` or `''` drops from BOTH; `'Service'` and `'Hidden'` are palette-only-hidden, inspector-kept |
| `node_schema['requests']` | `TM_REQUEST` triggers render as `kind="request"` buttons, addressed to the node; `commands` go to `<node>:config` unless the class is an interpreter |
| `ReplFooter` `maxHeightPx` | each host MEASURES its own frame, and the overlay its tab bar besides; viewport math drifts |
| `WP_EXTERNALS` | externalize ONLY packages WP registers as runtime scripts (icons, d3 and `@noble/hashes` are bundled) |
| `TabHost` + the tab registry | one host, `host`-scoped tabs, globally distinct ids, lazy-keyed mount, the shared page inset, `ownsScroll` for a self-scrolling tab and `fullBleed` for a canvas, a toolbar placed through `headerControlsSlot` |
| `tabMeta.js` + `lazy` bundles | one descriptor spelling for the placeholder and the bundle, so a lazy tab does not rename itself on arrival |
| the Vault station tab + a vault group | credentials live in the Vault; the topology only names a group, and a request carries its origin's entry |
| `release:archive` / setup zip / `NEWSPACK_NODES_SRC` | rebuild before deploy; a shared edit rebuilds every consumer |
| a standalone consumer's `alias` map | pin every non-`@wordpress/*` dependency to your own `node_modules`, or a dev build bundles the substrate's copy beside yours |
| `useBatchedPoll` / `addSliceFetcher` | one tick is one POST; the cadence floor is 1000 ms and connect order is contractual |
| `LogRowList` / `ProbeStreamViewNode` / `TimeChart` | bound the work by the viewport and the pixel budget, never by the input rate |

None of these is a bug in your code. Each is a contract in a surface the substrate owns, and honoring it is what carries a dashboard off your page and into the console, the overlay, the station, and the next `release:archive`.

---

## Where to go next

- **[writing-a-dashboard.md](writing-a-dashboard.md)** — the toy this guide hardens; the poll loop, the view node, the enqueue.
- **[writing-a-view-node.md](writing-a-view-node.md)** — the view-node bases (`sliceView`, `LogStreamViewNode`, `CommandResultNode`) that §8's throttles and rings sit on.
- **[writing-a-real-plugin.md](writing-a-real-plugin.md)** — this guide's sibling: the real headless pipeline (connectors, the `Source` seam) and the full credentials-in-the-Vault / config-in-the-topology model §6 only gestures at.
- **[writing-a-plugin.md](writing-a-plugin.md)** — the original toy pipeline walkthrough, if you skipped it.
- **[architecture-guide.md](architecture-guide.md)** — the substrate model behind the catalog, the tab host, and the build kit.
- **[`newspack-event-logger-nodes`](https://github.com/Automattic/newspack-event-logger-nodes/blob/main/README.md)** — the production application: four dashboards on these surfaces (Performance, Errors, Gyroscope, Request Log), an `overlay`-host Request tab registered into the same window registry, and the second consumer that proves the shared-alias rebuild rule.
