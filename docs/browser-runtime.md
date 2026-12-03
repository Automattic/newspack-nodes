# The browser runtime

Every dashboard in these two plugins is a React page in wp-admin, and none runs a fetch loop. Each is a topology in the browser.

![A five-lane swimlane of one dashboard tick, twelve numbered hops from the Timer through the command POST and the record stream back to the widget, with the pages, the debug overlay and the one-node-per-widget rule below it](img/d08.png)

## The same graph, in JavaScript

The runtime ships as [`@newspack-nodes/runtime`](../src/runtime/index.ts), with the PHP vocabulary: fill, sink and target. Every page mounts [`_router`](../src/runtime/router-node.ts), which forwards each message by the first segment of its TO and owns the page's one heartbeat, the tick every periodic node rides, and `_command_interpreter`, which turns each console line into an action on the node table and answers with TO set to the request's FROM. The interpreter alone sinks into `_router`; every other node sinks into the interpreter, which `make_node` wires for each node it builds, and each page wires its own nodes onto those two.

A Timer ticks on that heartbeat, a Tee fans the tick to one Fetcher per command, and each Fetcher sends its fixed command with FROM set to its receiver Tee. The reply returns with TO set to that FROM, so it lands on the receiver Tee and passes to a view node, which parses it into a render model, publishes it, and forwards nothing. One widget draws that one node. A node never holds the whole model: one that fetched everything would have counters that never move and edges a debugger cannot read, so the overlay would have nothing to draw.

## The pages

The station is one wp-admin page with eight tabs, four of which, Console, Vault, Sessions and Aggregator, load only when first opened; the Event Logger adds five dashboards, overview, error log, gyroscope, settings and requests, plus the current-request overlay tab. Any dashboard can mount the [debug overlay](../src/debug-overlay/DebugOverlay.tsx), which reads the page's own node table and draws every live node, edge and counter, carries a REPL for `connect` and `remove`, and renders nothing until `?nodes-debug=1` turns it on. One runtime in both places buys one debugging vocabulary: a stalled dashboard is a node whose counter stopped, drawn in the overlay, rather than a promise nobody kept.

## Two channels to a worker

The page needs two channels because a request cannot wait for a worker. [`_http`](../src/runtime/http-out-node.ts) is the outbound boundary: it holds each message and posts what it holds as one batch, at the end of the router's tick or on the next task, so one [`POST /newspack-nodes/v1/command`](API.md#command-dispatch) carries the whole tick and whatever the same task sent outside one, such as a view's `askNow()` on mount. A dashboard's command passes a Tap named for its group, `<group>:shell`, in front of it, which forwards the command unchanged, so `connect <group>:shell` in a console shows that group's traffic; the interactive session's commands pass `_shell` instead. A command the request answers itself replies in the POST body, with TO set from the browser's FROM. A command routed on to a worker earns a bare 202 and outlives the request; the worker writes its reply to a partition, and the reply rides the record stream from there.

That stream is [`GET /newspack-nodes/v1/messages/stream`](API.md#sse-stream), whose `subscribe` argument names the partition. On the server one request holds one stream and one graph of its own, with the stream's controller mounted as [`_sse`](../includes/rest/class-sse-out-node.php); a Consumer tails the partition into it, every message routed there leaves as a `msg` event, and a receive-only node in the browser hands each frame to the page's stream link, which routes it through its stamp's Tee to every view whose source claims it. The POST body's reply is filled the same way, and `_router` forwards each by its TO. The route gates on the read capability with no nonce, because a nonce would break a hub's cross-server pull of a spoke.

![The slot pool: six cache-key slots across two identities, five held and one still free beside a fourth tab the per-identity share refuses, a timeline of one lease from acquire through three heartbeat pokes to expiry, a slot's free, held and lost states, and the browser's doubling reconnect backoff](img/d08b.png)

## The slot pool

The stream is the expensive channel. It holds one php-fpm child, one of the site's fixed pool of PHP processes, for its whole life. Past the pool the platform queues each request for a worker and refuses it with 429 when the wait for a worker runs out, so readers get pages and refusals by turns for as long as the pool stays full. The [slot pool](../includes/class-sse-slot-pool.php) caps streams before the platform steps in.

Each slot is two cache keys, a permanent owner pointer and an expiring lease, and nothing else. The defaults are six streams per host, three per identity and a sixty-second lease; a hub's pull of a spoke draws on the same six, and an identity holding three has its fourth tab refused with a 429. Acquire, check and touch fail closed: when the cache backend does not answer, ownership is unverifiable and every stream is refused; release fails open, because a lease expires anyway. One `_heartbeat` node per page pokes the heartbeat command every fifteen seconds, pushing the lease out another sixty; the server reads it on every drain tick, about ten times a second, and extends nothing. A slot whose lease is missing is lost: the server disconnects the stream and releases the slot, so a closed tab's slot frees itself one lease after the last poke. A 429 fails the browser's stream outright, and the page reopens the stream under a backoff doubling from two seconds to a thirty-second ceiling, so a tab the pool keeps refusing settles at one attempt every thirty seconds.

Six is the ceiling that leaves the site serving pages while fully subscribed, and a budget rather than a target: a host that reaches it regularly wants fewer dashboards or a larger allocation, because the headroom under it absorbs a traffic spike. Before raising [`sse_max_streams`](sse-host-budget.md#the-bounds-and-where-to-set-them), read the live worker count from [`wp nodes status`](cli.md): a worker holds a php-fpm child for its whole life too, so four running workers have spent four of the same children before a single dashboard connects.

![The build kit: an annotated listing of a consumer's build.mjs with seven callouts, the four files one entry emits, the four consumers and their entry counts, and the inlining and WordPress-pin caveats](img/d08c.png)

## One build kit

A consumer's `scripts/build.mjs` names its entries, one per screen, injects esbuild, Sass and rtlcss from its own tree, and calls the substrate's `buildDashboards()`. The kit takes no bare dependency on those three, so it builds against a substrate checkout carrying no `node_modules`. One entry emits four files: the minified bundle, with a banner stamping the substrate version it carries; the extracted stylesheet; its rtlcss companion; and the `.asset.php` manifest PHP reads for the script handles the bundle reaches for and the version to enqueue at.

One base directory names the substrate's `src`, a sibling checkout or `NEWSPACK_NODES_SRC`. The kit, [`src/build-kit/index.mjs`](../src/build-kit/index.mjs), is reached by joining that path onto the base and carries no alias of its own. The `@newspack-nodes/runtime`, `shared` and `debug-overlay` aliases derive from the same base through [`src/build-kit/alias-map.cjs`](../src/build-kit/alias-map.cjs), the one resolver esbuild and jest share; the `.cjs` is load-bearing, because jest requires it while the build imports it. Four per-alias overrides, one per alias plus one for the kit, are refused rather than ignored, because one left beside a correct base builds green against the wrong checkout.

Four consumers come off this kit. The substrate's fourteen entries cover the theme, ui and graph styles, the station's two bundles and its two layout editors, the four lazy tabs, the settings page's reset module and its skin mount, and the `dataviews` bundle, which `provides` `@wordpress/dataviews` as a global; the Event Logger's six cover its five dashboards and the current-request overlay tab; intelligence has one entry and resolves the substrate as the Event Logger does; the [example newsletter](../examples/example-ai-newsletter) has one, sits inside the substrate repo, and finds `src` at a fixed depth with no environment variable.

The kit inlines shared code. Every bundle carries its own copy of the shared hooks, the view-node base and the debug overlay, so an edit reaches a page only when that page's consumer rebuilds, and CI resolves the substrate to a pinned commit rather than to your working tree. A green release run therefore proves nothing about which substrate shipped: download the published zip and diff its `build/` against a local one.

The kit rewrites every `@wordpress/*` import except `@wordpress/icons` to the `window.wp.*` global WordPress already serves and records the handle in the manifest, because a second React breaks hooks; icons is bundled, because WordPress does not register a handle for it. `@wordpress/dataviews`, which WordPress does not serve either, reads `window.newspackNodesDataViews` instead: the substrate's `dataviews` bundle is its one copy, registered as the `newspack-nodes-dataviews` script and style, and `Admin::enqueue_react_page()` enqueues the style beside any bundle whose manifest names the script. Each package is declared exactly at its `wp-7.0` dist-tag version, and [`scripts/lint-wp-pin.mjs`](../scripts/lint-wp-pin.mjs) fails the push on a range or a drifted lock. Never raise a pin to close an advisory: the bump hands the browser no new code and moves the API you compile against ahead of the one WordPress serves, so a component changed between majors breaks at runtime with every gate green.

## Read more

- [writing-a-dashboard.md](writing-a-dashboard.md)
- [writing-a-view-node.md](writing-a-view-node.md)
- [sse-host-budget.md](sse-host-budget.md)
- [architecture-decisions.md](architecture-decisions.md), [ADR-16](architecture-decisions.md#adr-16-js-node-class-resolution--names-are-the-tsl-surface-classes-are-the-api)

