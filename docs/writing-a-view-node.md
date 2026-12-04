# Writing a View Node

A **view node** is the terminal node of a dashboard slice: it receives what
lands on that slice — one command reply per poll, or a stream's records —
parses it into a render model, publishes the model for a React widget, and
forwards nothing. This is the one-page contract; the full walkthrough is
[writing-a-dashboard.md](writing-a-dashboard.md), and the base most views extend
is [`@newspack-nodes/shared/nodes/slice-view-node`](../src/shared/nodes/slice-view-node.ts).

## Declare it; subclass only when the view owns more than its slice

A view whose whole content is an empty model and a guard-then-map parse is a
**declaration**, not a class. `registerSliceViews()` builds each declared class
and enters it in the browser interpreter's name table in one call —
[`src/topology-console/nodes/register.ts`](../src/topology-console/nodes/register.ts) is the pattern:

```js
import { registerSliceViews } from '@newspack-nodes/shared/nodes/slice-view-node';
import { topologyDumpOf } from '@newspack-nodes/shared/utils/topologyDump';

export const views = registerSliceViews( {
	// The rows or nothing; an empty user_dir means no writable directory.
	TopologyListView: {
		empty: { topologies: null, userDir: '', error: null },
		parse: ( body ) => {
			const dump = topologyDumpOf( body );
			return dump && { ...dump, error: null };
		},
	},
} );
```

| Key | What it declares |
|---|---|
| `empty` | The shaped-but-empty model, copied per node so one view's mutation never surfaces in the next. |
| `parse` | The map from reply to model. It receives the command's struct as the wire decoded it, and returning `null` keeps the model already on screen. Omit `parse` when the reply *is* the slice: an object payload then publishes whole, and anything else keeps the model on screen. |
| `description` | The `help <Name>` description, the only part of the schema a declaration can restate. It never reaches a palette tile, because `sliceView()` overrides the description and never the inherited `Hidden` category. |

Omitting `parse` moves the shape guard to the widget. The view then publishes
whatever the command answered, over the status fields the empty model declares, so
a field of your own shape is never guaranteed. The example's `SourceCountsViewNode`
declares neither `loading` nor `error`, which leaves its published model the
command's struct wholesale; `<SourceCounts/>` carries the only guard on that path,
reading `slice.sources ?? {}` on top of the `{ sources: {} }` default that covers
the render before the node exists. A widget must default every slice field it
reaches into — `Object.entries( undefined )` throws inside render and unmounts
the React tree.

`registerSliceViews()` returns the classes keyed by name, and a dashboard needs
both halves. A **name** serves TSL, `make_node` typed into the REPL and
`help <Name>`, never the console palette — the palette offers only a class whose
category is neither `Hidden` nor empty, and every slice view inherits `Hidden`.
The **class** is what a hook hands `addSliceFetcher` as its `viewClass`, because
`includeNodes` is a per-bundle static and a station tab mounted
against another bundle's interpreter cannot resolve a name its own bundle
registered ([ADR-16](architecture-decisions.md#adr-16-js-node-class-resolution--names-are-the-tsl-surface-classes-are-the-api)).

`sliceView()` alone returns one class, which is what a view shared across
dashboards wants instead: `CatalogListViewNode` is declared that way in
[`src/shared/nodes/catalog-list-view-node.ts`](../src/shared/nodes/catalog-list-view-node.ts), and [`useStreamGraph.ts`](../src/shared/hooks/useStreamGraph.ts) registers
it under the name `CatalogListView`.

Subclass `SliceViewNode` when the view owns more than a slice — its own `fill()`,
a ring buffer, a timer, a teardown. Override `emptySlice()`, returning a fresh
object each call rather than a module-level literal every node would share, and
`_parse()` when the reply payload is not already your model:

```js
import { SliceViewNode } from '@newspack-nodes/shared/nodes/slice-view-node';

export class AccumulatedViewNode extends SliceViewNode {
	// Shaped-but-empty so a render BEFORE the first reply is valid.
	emptySlice() {
		return { accumulated: 0 };
	}
}
```

Register it — `CommandInterpreterNode.registerNodeClasses( { AccumulatedView:
AccumulatedViewNode } )`, importing `CommandInterpreterNode` from
`@newspack-nodes/runtime` — and React reads it with
`useNodeField( 'accumulated:view', isSliceViewNode, 'view' )`. The name
decides which model the widget reads; the guard confirms the node under it
is a slice view. Every slice view holds the same members, so the model
reads as a bare object until `holdsSlice( view, 'accumulated' )` confirms
a view stands and its model carries `accumulated`, a field its empty model
declares, and narrows it to that shape.

`examples/example-ai-newsletter`'s three views subclass for that shape alone;
each would read as a declaration carrying only `empty`. A view that earns a
class owns a ring, a timer or its own `fill()`, and one holding a timer cancels
it in `removeNode()` before calling `super.removeNode()`: a torn-down node whose
timer still fires publishes into a graph the dashboard has already replaced.
`ProbeStreamViewNode` and `SettingsAuditViewNode` are the two that cancel one.
`WorkerStatusViewNode` holds no timer and nothing across polls: a model's
`removingSegments` are that poll's departures, and `TreeEntity`'s `LogRows`
keeps each departed bar in its own state until the bar's `segment-slide-out`
animation ends, so the keyframe's duration lives in
[`src/event-dashboards/styles/worker-status.scss`](../src/event-dashboards/styles/worker-status.scss)
alone. A folded row unmounts and takes its departures with it.

## 3 routing facts

![A slice drawn three ways, every node named <subject>:<role>. A polled slice runs <subject>:timer, :tee and :fetch, which sends the command to the server CI with FROM = <subject>:in; the reply comes back TO = FROM to the :in receiver Tee, through its :in:current gate and an optional :transform, to the :view, which publishes its view field with setField( 'view', … ) for the React widget's useNodeField. A one-shot, useCommandOnce under the default scope <ci>:<command>, runs vault:add:fetch, vault:add:in and vault:add:result, a CommandResultNode. A stream, useStreamGraph under a prefix, runs <prefix>:stream and <prefix>:view, a LogStreamViewNode, fed by _stream, the page's one RemoteLink, beside the <prefix>-catalog:* and <prefix>-step:* slices. Beneath: the subject is the noun and never the verb, the three routing facts, and the rule that a node playing none of the fixed roles is a second slice with a subject of its own.](img/wvn-slice-path.png)

1. **A view is a terminal — no `target`, no `sink`** (`has_target: false`). A
   per-slice merge or dedup rides the gate → view edge, in
   `addSliceFetcher`'s `transform` slot; `WorkerStatusTransform` is the shipped
   example.

2. **The `TO = FROM` reply delivers your data.** `fill()` handles it and never
   sends the request; a stream view sends nothing either.

3. **One slice per view — replies never cross.** Each slice command has its own path from a Fetcher
through a receiver to a view, so a `counts` reply lands only on
   `source-counts:view`. A command somebody awaits is minted from its own node and
   answered there
   ([ADR-7](architecture-decisions.md#adr-7-sink-vs-target-and-tofrom-replies)),
   so nothing reaching a view needs telling apart. There is no god node holding
   `{ counts, top, accumulated }`: decompose the command *and* the view. A view
   still sitting at counter `0` in the topology console while its widget renders
   data is not the node receiving it — look upstream for the god node that is.

## Naming the slice's nodes

Every node a dashboard builds in the browser is named **`<subject>:<role>`**,
and the sheet above carries the rule: the subject names what the slice shows,
never the verb it sends; the roles are a fixed set; a node playing none of them
is a second slice with a subject of its own; and a one-shot command is the one
exception. `hook-catalog`, `error-log` and `log-viewer` are subjects under the
same rule. The shared hooks derive every name from the subject you hand them:
`scope` in `useCatalogSlice` and `useCommandOnce`, `prefix` in `useStreamGraph`.

## The `view` field

![The base SliceViewNode.fill() as a decision chain. Every message first bumps this.counter. A message whose FROM is controlFrom goes to _control(), where loading raises the spinner and clears the error, clear resets to emptySlice(), error stops the spinner with value.error or 'Operation failed', and an unknown control changes nothing. Otherwise a TM_ERROR becomes { ...view, error, loading: false }, keeping the slice on screen. Otherwise an object VALUE goes to _parse( value.payload ), which takes an object payload as the slice or runs a declared parse; a slice becomes view = { ...settled, ...slice }, rebuilt rather than merged, while null or a non-object VALUE returns and keeps the prior slice. Every publishing branch hands a new object to setField( 'view', … ); the field is the current model, so a widget that mounts late reads it off the node. Beneath: preserve origin-then-TYPE order in an override, garbage keeps the prior slice, recovery needs no reload, and CommandResultNode, the one-shot mirror, notifies every reply on result with the same seven fields.](img/wvn-fill-branches.png)

The model lives in the node's **`view`** field, the field
`useNodeField( '<subject>:view', isSliceViewNode, 'view' )` reads. A node publishes a field
through **`ReactBridge`**, the mixin `@newspack-nodes/runtime` exports:
`SliceViewNode` extends `ReactBridge( Node )`, so every view inherits its
`setField()`, which assigns the field and notifies the event of the same name
with no payload. Every change hands it a new object:

```js
this.setField( 'view', { ...this.settled, ...slice } );
```

`Node` itself carries no `setField()`, because neither PHP's `Node` nor
Tachikoma's holds output for a UI. A node publishing a field outside the view
bases mixes the bridge in once, at the highest class that needs it —
`class MyView extends ReactBridge( Node )` — and its subclasses inherit it.

The new object is what makes the re-read a re-render: mutating the field in
place leaves React holding the same reference, and the widget never updates.
Seed the field in the constructor from `emptySlice()`, as the base does: a
shaped `{ loading: true }` beats `undefined`. The field IS the current model,
so a widget mounting after the reply reads it off the node, with no cache in
between.

`setState()` is for lifecycle state alone. It takes a string or a number, as
PHP's `set_state( string, string )` does, and throws on anything else, so a
view model handed to it fails loud at the first publication. `useNodeState`
reads that scalar state — `SseInNode`'s `CONNECTED`, `UptimeNode`'s `uptime`,
the Dumper's `debug_level` — and never a view.

Declare `loading` and `error` in `empty` when the widget renders them; a view
declaring neither still gets `error` and `loading: false` on a TM_ERROR, and
the next good reply drops both.

`dump_node` leaves the field out. `Node`'s snapshot prints every own field,
`registrations` and `setStateCache` included, with any function at any depth
as `(closure)`. `ReactBridge` adds `static dumpOmits`, the bulk fields a class
leaves out: `SliceViewNode` declares `[ 'view' ]`, because the slice is bulk
data a dashboard renders rather than state an operator reads. A view holding a
field of its own that size declares its own list naming that field alone; the
lists merge down the class chain, and the omitted fields are skipped unread, so
a ring is never copied. `dump_node <name> view` still prints the field whole.

## Controls: a view its own dashboard drives

A dashboard that drives its own slice — a modal opening, a Pause button, a
refused id — fills a control straight into the view instead of waiting for a
reply. Both halves live in
[`@newspack-nodes/shared/helpers/controlMsg`](../src/shared/helpers/controlMsg.ts):
`controlMsg( view, value )` mints one and `isControl( view, message )` admits it.

A control is recognised by **who sent it**, never by what its payload looks
like, and the view trusts one origin, `controlFrom`, which the graph builder
assigns: `addSliceFetcher` from its own `controlFrom` option, `useStreamGraph`
from the view's own name. A transform on the gate → view edge takes one
the same way, through `transform.controlFrom`, for a dashboard driving the
transform rather than the view. A node that declares none takes no controls, and
`controlMsg()` throws rather than stamp an empty origin, so a forgotten
assignment fails loud instead of leaving a dead button.

`SliceViewNode` handles the three controls the sheet's `_control()` box lists, and
a subclass handles its own first, deferring the rest with
`super._control( value )`. `LogStreamViewNode` recognises a control the same way and answers eight
controls of its own, so a stream view's Pause button rides this channel too.

## No throw from `fill()`

`fill()` runs synchronously in the drain, and the Router dispatches it with
`target.fill( message )` — **no per-message try/catch** — so a throw aborts the
whole message turn that delivered the reply. The base `SliceViewNode.fill()` is
total, branch by branch as the sheet under the `view` field traces; preserve its order
if you override: origin, then TYPE, then shape. A `TM_ERROR` VALUE is a bare
string, which `errorMessage()` coerces to readable text, and the example's three
cards test `slice.error` first and render the notice alone. `_parse` receives
the reply VALUE's `payload` field, the command's struct, and answers null for
anything that is not an object; a parse of your own guards its shape the same
way.

Never `throw` to signal a bad reply — `return`, and either surface an error
slice or keep the prior one. Count what arrives, too: a terminal node has no
sink to count for it, so `fill()` bumps `this.counter` on every message, the
ones it drops included.

## The node schema

A view declares itself Hidden and terminal. The base's schema is usually the
whole of it:

```js
static nodeSchema() {
	return {
		category: 'Hidden',
		description: 'Owns one dashboard slice for its React widget.',
		registrations: [ 'view' ],
		arguments: [],
		commands: [],
		has_target: false,
	};
}
```

**Hidden** because a dashboard wires its slice views itself rather than an
operator dropping one from the palette, and **`has_target: false`** because a
view settles its reply and forwards nothing. `registrations` names the state
keys a direct `register()` call may use; `useNodeField` subscribes through
`useNodeEvent`, which seeds a key it does not find, so a view that only React
reads needs none — the stream views declare no `registrations` at all.

## What ships

Every view node in this repo, and which contract it follows. A registered name
is written out by hand where the class is registered — each bundle's
`register.js`, and `useStreamGraph.ts` for the one shared view — rather than
derived, though a named class conventionally registers as its own name minus the
trailing `Node`. A `sliceView()` declaration returns an anonymous class, so that
registered name is the only handle TSL and the REPL have on it. An
unregistered base is an import and nothing more: a TSL line can never name it.

| Class | Registers as | Where | Base, and what it owns |
|---|---|---|---|
| `SliceViewNode` | — | [`src/shared/nodes/slice-view-node.ts`](../src/shared/nodes/slice-view-node.ts) | `ReactBridge( Node )`; the contract above, plus `sliceView()` and `registerSliceViews()` |
| `CatalogListViewNode` | `CatalogListView` | [`src/shared/nodes/catalog-list-view-node.ts`](../src/shared/nodes/catalog-list-view-node.ts) | A `sliceView()` declaration; a picker's rows, published under `items` for `useLogCatalog` |
| `LogStreamViewNode` | — | [`src/shared/nodes/log-stream-view-node.ts`](../src/shared/nodes/log-stream-view-node.ts) | `ReactBridge( Node )`; the log-stream base — a newest-first ring capped at `maxLines` (100,000 by default), pause and step, decaying lines/s, seek breadcrumbs, and the `pause` / `step` / `connection` / `browse` / `follow` / `clear` / `filter` / `select` controls. Subclasses implement `shapeRow()` and extend `_control()`, `viewModel()` and `matchesFilter()` |
| — | `ClassCatalogView`, `TopologyListView` | [`src/topology-console/nodes/register.ts`](../src/topology-console/nodes/register.ts) | `sliceView()` declarations; the palette's classes and formatters, and the OPEN dialog's topologies |
| — | `AggregatorSummaryView`, `AggregatorServersView` | [`src/event-aggregator/nodes/register.ts`](../src/event-aggregator/nodes/register.ts) | `sliceView()` declarations; the header strip and the server cards |
| — | `SessionListView` | [`src/sessions/nodes/register.ts`](../src/sessions/nodes/register.ts) | A `sliceView()` declaration; the issued sessions, the TTL ceiling and the scope ladder in one slice |
| — | `VaultListView` | [`src/vault/nodes/register.ts`](../src/vault/nodes/register.ts) | A `sliceView()` declaration; the credential table |
| — | `TopologyManagerView` | [`src/event-dashboards/nodes/register.ts`](../src/event-dashboards/nodes/register.ts) | A `sliceView()` declaration, the only one overriding `description`; the Topology Manager list |
| `WorkerStatusViewNode` | `WorkerStatusView` | [`src/event-dashboards/nodes/worker-status-view-node.ts`](../src/event-dashboards/nodes/worker-status-view-node.ts) | `SliceViewNode`; its slice arrives already parsed, as a TM_STRUCT from `WorkerStatusTransform`, so it dispatches the struct actions itself and defers TM_ERROR to the base. `TreeEntity`'s `LogRows` draws what it publishes, one `SegmentBar` per segment |
| `LogViewerViewNode` | `LogViewerView` | [`src/event-dashboards/nodes/`](../src/event-dashboards/nodes/) | `LogStreamViewNode`; `shapeRow()` shapes an SSE envelope into a row carrying all seven positional fields ([ADR-2](architecture-decisions.md#adr-2-one-message-format-the-7-field-positional-array)) plus `msgId`, `key`, `struct`, `raw` and a computed `partition` column, clipping `content` and `value` at 1,000 characters and `raw` at 262,144, and returning null on an empty VALUE so the base drops the record without moving the seek breadcrumb. Two controls ride on the base's eight: `select` records the chosen log, resets the seek tracker and empties the ring, and `logs` publishes the catalog, adopting its first available entry only while nothing is selected — a later catalog never yanks a live pick. That `select` REPLACES the base's rather than deferring to it, taking a `log` instead of a `dir`, so the base's dir-driven breadcrumb arming never runs and seek tracking stays on for the life of the node. |
| `ProbeStreamViewNode` | — | [`src/event-dashboards/nodes/probe-stream-view-node.ts`](../src/event-dashboards/nodes/probe-stream-view-node.ts) | `ReactBridge( Node )`; per-key entries holding each worker's 180-second buckets (`BUCKET_S`), a publish throttle, TTL eviction and a 24h prune. Subclasses declare `identitySlot`, `modelKey`, `_fold()` and `_entryView()` |
| `TopicProbeViewNode`, `JobstatsViewNode`, `TablestatsViewNode` | `TopicProbeView`, `JobstatsView`, `TablestatsView` | [`src/event-dashboards/nodes/`](../src/event-dashboards/nodes/) | `ProbeStreamViewNode`; each publishes `buckets` per key — the readers under `consumers`, the job handlers under `handlers` and the Tables under `tables` |
| `SettingsAuditViewNode` | `SettingsAuditView` | [`src/event-dashboards/nodes/settings-audit-view-node.ts`](../src/event-dashboards/nodes/settings-audit-view-node.ts) | `ReactBridge( Node )`; a throttled newest-first ring of settings-change events |
| `SourceCountsViewNode`, `TopTableViewNode`, `AccumulatedViewNode` | `SourceCountsView`, `TopTableView`, `AccumulatedView` | [`examples/example-ai-newsletter/src/dashboard/nodes/`](../examples/example-ai-newsletter/src/dashboard/nodes/) | `SliceViewNode`; one `emptySlice()` each, for the walkthrough's three slices |

`WorkerStatusTransformNode`, registered as `WorkerStatusTransform`, sits beside
them and is **not** a view: it rides the gate → view edge, enriching the
reply before the view stores it.

The `consumers` map `TopicProbeViewNode` publishes is keyed by READER, and
several readers can tail one source. Each entry carries `buckets`, not a list
of samples: one `{ start, worker, f }` per worker per 180-second window, where
`f[ field ]` tallies `{ sum, max, last, lastTs }` over the samples the window
folded. A record joins the bucket of the worker that swept it, at the
`ts` it carries, so a late frame lands in its own earlier bucket. A bucket
folds in place until a snapshot hands it out, and is copied once before its
next fold after that, so a snapshot never changes under React. A key holds at
most 481 buckets per worker. A sample keeps its raw deltas and levels, and a
chart metric divides two of them: `msgRate` is Σ`msgs` / Σ`elapsed` over the
bucket. The Overview's charts plot one series per
partition per worker, since a source does not name a worker and Overview asks
`topicChartSeries()` to split by one: co-readers of a partition inside one
worker sum, and the stacked chart sums the workers. Every card sums the same
readers its chart stacks, so `liveTotal` (rate, backlog, cache size) and
`probe24hTotals` sum every reader and dedup nothing, two topologies on
`firehose.p0` each counted. `probe24hTotals` adds each reader's `msgs` and
`bytes` tallies through `bucketTotals()`, and `liveTotal` reads the entry's
`latest` sample.

"Live" is one rule for the current cards: `liveTotal()` counts a reader only
while it names a source and its newest sample is at most `LIVE_WINDOW_S`, 60
seconds, behind the newest message seen (`streamHead()`), because the map keeps
a stopped reader's 24h buckets for the charts. The charts apply the same
window: `buildAlignedSeries` holds each reading of a level gauge for
`LIVE_WINDOW_S` past the newest sample its bucket saw, then reads 0, so a
stopped reader leaves the stack and a gap mid-series reads 0 until the series
resumes. A chart point is one bucket, and `topicChartSeries` stamps `step:
BUCKET_S` on its series so the grid the view folded onto is the grid
`buildAlignedSeries` draws on.

The `partitions` map is keyed by the directory, which several workers measure,
each into its own row. A level charts each entry's newest reading across its
rows before it adds the entries, so a directory, or a Table file two worker
types hold, counts once at its newest size.

`JobstatsViewNode` publishes `buckets` under `handlers` the same way, and the
Tables tab's view under `tables`, where a Table's operation calls ride as
`op:<OP>` fields of the same tally.

## The one-shot mirror

A view holds a model that keeps arriving — a poll's replies, or a stream's
records. A command with a caller waiting on its answer — a save, a delete, a
test — lands on
[`CommandResultNode`](../src/shared/nodes/command-result-node.ts) instead, which
[`useCommandOnce`](../src/shared/hooks/useCommandOnce.ts) builds. The two are
deliberate opposites, as the sheet under the `view` field draws: a one-shot
notifies each reply on `result`, refusals included, and holds none of them:
`result` is an event, not a field. Anything acting once per answer registers a
listener through `useNodeEvent`, because two replies inside one React batch
would cost one re-render, and a late listener hears only the replies after it.
