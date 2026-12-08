---
name: nodes-workflow
description: Implement, test and deploy a change inside newspack-nodes, the substrate. Use when adding a node type (`includes/class-*-node.php`), a browser node under `src/runtime/`, a `topologies/*.tsl.php` file, a `Settings_Schema` key or a `*_CI_Node` or `wp nodes` command, when touching Worker or `_fleet` lifecycle, and for "add a node type", `npm run release:archive`, `wp nodes restart`, or old code still running after a deploy.
argument-hint: "[node-type or feature]"
---

# Newspack Nodes Workflow

This skill covers work **inside** newspack-nodes (the substrate).

Read `AGENTS.md` first for the architecture-decisions table, and `docs/layout.md` for the key-files map; this skill is the procedural companion. Every decision it cites by number is an ADR in `docs/architecture-decisions.md`.

## When to Use

- Adding a Node subclass to the substrate — something every consumer benefits from, not something application-specific
- Adding or modifying a Command_Interpreter shell command, a Service CI command, or a `wp nodes` subcommand
- Adding a browser-runtime node under `src/runtime/`, or a topology under `topologies/`
- Adding or changing a substrate setting, which means editing `Settings_Schema` and its commented entry in `newspack-nodes-config.php`
- Touching Worker or fleet-revival lifecycle code
- Any change that ships in `newspack-nodes/` and rides through the deploy and restart cycle

For application-side changes (`Request_Builder_Node`, `Flame_Builder_Node`, REST controllers, dashboards), use the `event-logger-nodes-workflow` skill in that plugin instead.

## Phases

### Phase 1: Locate the right layer

The boundary that matters: **does this belong in the substrate?** Substrate code is application-agnostic. Reaching for an event-logger-specific concept (request_id, firehose, flame) means you are in the wrong plugin — go to `newspack-event-logger-nodes/`.

Substrate-appropriate: a generic Filter node, a new TYPE flag, a Tail buffering mode, a Router heuristic, a file-writing primitive (Log), a routing helper (Echo), generic async-job *dispatch* (`Job_Worker_Node`). Substrate-inappropriate: a node that knows what a "request" is.

The seam: generic job dispatch is substrate, but the per-job request *context* is application-side. `Job_Worker_Node` is the substrate's job seam — apps register handlers through the `newspack_nodes/job_handlers` and `newspack_nodes/remote_job_handlers` filters, and hook per-job context through `newspack_nodes/job_worker/before_job` (a **filter**: returning false skips the job), `newspack_nodes/job_worker/after_job` and `newspack_nodes/job_worker/batch_complete` (both actions). `after_job` fires for a declined or thrown job too, so its context still tears down, and a listener that throws is raised beside the job's own failure through `Worker_Should_Stop::raise()` rather than masking it or being dropped; a `before_job` listener that throws fails the job. Extend job-dispatch-adjacent substrate code through those, and never pull request-aware code into `Job_Worker_Node`.

### Phase 2: Implement

For a new Node subclass:

1. Create `includes/class-{name}.php` with `class Foo_Node extends Node`. Every node class ends in `_Node`, and the shell name in `make_node <type> <name>` is the class minus `_Node`, so callers type `make_node Foo my_foo` ([ADR-10](../../../docs/architecture-decisions.md#adr-10-class-naming--make_node-namespace-resolution)). Override `fill( array $message ): void` — that is the contract, and it returns nothing ([ADR-13](../../../docs/architecture-decisions.md#adr-13-fill-returns-nothing)). Bump `$this->counter` and forward via `$this->require_sink()->fill( $message )` unless you have a specific reason not to. A node that also writes somewhere neither its sink nor its target names — a Partition it resolves through `Core::node()` and fills directly — declares that destination in `extra_targets()`, or the console draws it with no inbound edge while it fills ([ADR-19](../../../docs/architecture-decisions.md#adr-19-a-node-may-declare-a-destination-it-writes-without-routing)).
2. **The Tachikoma construction sequence** ([ADR-11](../../../docs/architecture-decisions.md#adr-11-make_node-construction-sequence)): the constructor must be parameter-less. Declare positional config in `node_schema()['arguments']` as `[{name, type, default?, required?, variadic?}]`, where a `variadic` argument is last and is never bound; `make_node` instantiates with `new $fqcn()`, then calls `name()`, then `arguments( $arg_tokens )`, then `sink( $this )`. The tokens are the scalar `make_node` arguments as a **flat token array** — `arguments( ?array $args = null ): array` takes and returns `list<string>` argv, never a space-joined string. `Node::arguments()` only stores that array; re-joining happens once, in `Node::serialize_args()`, at the `dump_config()` anchor.
3. To get schema arguments onto properties, `use Schema_Reflection` — `Node` itself carries none of it — whose `arguments()` runs the tokens through `parse_schema_args()` and stores them. Override `arguments()` only to derive state after the parse, following the `Partition_Node` reference: `if ( null === $args ) { return parent::arguments(); }` for the pure getter, else `parse_schema_args( $args )` and then derive. `parse_schema_args()` assigns each declared name to the matching property (a name that is not a real property is refused), records the raw tokens into `$this->arguments` so `dump_config()` round-trips, fills a missing token from its schema `default`, and **throws** when the argument is `required` — so a bare `make_node Foo` fails loud instead of writing filesystem-root junk like `/p0`. ADR-11's amendment is the one exception: declare a positional optional when the node refuses the same invariant at the point of use, because a required token that only makes a deferred caller invent a placeholder moves the failure from loud to silent. A `Timer_Node` subclass arms nothing for free from that override: `Timer_Node::arguments()` reads its own `ReflectionObject` short name and, for anything that is not literally `Timer_Node`, hands the tokens straight to `Node::arguments()`, which only stores them. `Settings_Sync_Node::arguments()` is the shape to copy — `parse_schema_args( $args )`, then `set_timer( $this->cadence_ms( $this->interval_seconds ) )` — where `cadence_ms()` floors the value at `Timer_Node::MIN_INTERVAL_S` and any cadence at or above `router_interval_ms()` hitchhikes the Router's TIMER instead of taking an Event_Framework slot. Omit the `set_timer()` call and the node parses its cadence, reports it and never fires; nothing throws.
4. Per [ADR-5](../../../docs/architecture-decisions.md#adr-5-lazy-init-for-topic--partition), event-loop and filesystem work (`set_timer`, `mkdir`, `fopen`, `scandir`, `Core::node()`) stays OUT of both the constructor and `arguments()` for request-scope nodes such as Topic and Partition. File handles open lazily on first `fill()`. Path validation is fine there — Partition calls `Config::assert_within_base()` from `arguments()`.
5. Programmatic dependencies (objects, callables, streams) are public properties the caller assigns AFTER `make_node` returns, not constructor parameters. Object arguments passed positionally to `make_node` are filtered out by `is_scalar` with a rate-limited warning, because they cannot round-trip. Reference: `Workers_CI_Node::$cli`, which `newspack_nodes_mount_substrate_cis()` assigns on `newspack_nodes/request_graph_ready`, and whose `cli()` accessor throws a named refusal when nothing did.
6. Runtime commands come from the same schema. A `node_schema()['commands']` entry naming a property under `toggle` or `setter` takes its handler from `declared_setter()` and its `dump_config()` fragment from `dump_toggles()` or `dump_setters()`, which the node calls from its own `dump_config()`. A command that appends to a list is declared with `...self::list_commands( $noun, $property, $arg, $description )`, which yields `add_<noun>` and its `remove_<noun>` inverse, both handled by `declared_list()` and dumped by `dump_lists()`; a hand-written `add_*` declares its `remove_*` beside it. Anything else declares an explicit `handler` callable. Call `auto_wire_interpreter()` from the constructor, as `Partition_Node`, `Consumer_Node` and `Table_Node` do, and the trait publishes the sibling `{name}:config` interpreter that answers them — the one a topology addresses as `cmd jobs:consumer:config set_line_mode true`. A command declaring none of these is catalog-only and dispatches to nothing. A constructor you write yourself must chain `parent::__construct()`, which is the whole job `Node::__construct()` does: it calls `seed_registrations()`, turning `node_schema()['registrations']` into the allow-list `register()` checks against. It is declared on the base so any subclass can chain to it whatever the intermediate classes do. Skip the chain and `$registrations` stays empty, so every `register()` against an event the class itself declares throws `no such event: <NAME>` — a symptom that reads as a schema bug rather than a missing call.
7. **A command that names another node stores the NAME and resolves it late.** Store a `string`, have `dump_config()` emit it, and resolve `Core::node( $name )` at each use — flush, read, message flow — logging a rate-limited `print_less_often()` line when it is missing then. Never resolve or validate the node inside the command handler: that makes construction order-dependent, so a console-serialized topology emitting a cross-node `cmd` ahead of its target's `make_node` fails to build, and two nodes naming each other cannot be built in any order at all. `Consumer_Node`'s `add_snapshot_node` is the reference: it stores the snapshot node's name and resolves it at each checkpoint, so the Consumer and the node it names configure in either order. A side effect that belongs to the OTHER node — a Partition lifting its PIPE_BUF cap — goes in the `.tsl` beside that node's `make_node`, not reached into from this command.
8. **No registration needed.** `make_node Foo` resolves `\Newspack_Nodes\Foo_Node` through a registered namespace prefix, and the console palette scans the composer classmap for concrete `*_Node` Node subclasses whose `node_schema()` declares a category. Put the class under `Newspack_Nodes\` or `Newspack_Nodes\Rest\` (the two prefixes `Bootstrap` registers via `Command_Interpreter_Node::register_namespace()`) and regenerate the classmap with `composer build:autoloaders` (= `composer install --optimize-autoloader`) or `composer dump-autoload -o`. A `Hidden` category, an empty category or a `hidden` flag keeps a node out of the palette while `make_node` still resolves it.
9. Newspaper-order the methods: constructor, `arguments`, `fill`, `fire_cb`, `fire`, the call-graph middle, `node_schema` last. Declared fields keep source order, because a `foreach`, an `(array)` cast and JSON all observe it. `scripts/reorder-node-methods.php --check` gates this at commit; fix with `php scripts/reorder-node-methods.php --write <file>` on the host, then `phpcbf`. The `.js` twin, which lint-staged runs over staged `src/` files, refuses two class shapes rather than reordering them, because moving spans past either would change what the class means: a computed member key, and two same-named members that are not a get/set accessor pair. It prints `skipped (computed key)` or `skipped (duplicate member '<name>')` and leaves that class untouched, so a class that never reorders carries one of those two shapes rather than a broken tool.
10. Add a row to `docs/layout.md`'s table for the new file. If the change shifts an architecture decision — a new lifecycle ordering, a new constructor restriction — write or amend the ADR in `docs/architecture-decisions.md` and add its row to the AGENTS.md decision table. Numbers are stable: supersede, never renumber.

A consumer plugin gets the same shapes for free from `wp nodes scaffold {plugin,node,topology}`, which writes the canonical shapes of `docs/writing-a-plugin.md`: `plugin` creates `./<name>/` with a bootstrap, a composer.json, one working node, a topology wiring it and a README, while `topology` writes `<name>.tsl.php` into the current directory. `node` writes its class into an `includes/` subdirectory of the cwd, beside you only when the cwd is already named `includes`, and takes the namespace from the plugin directory holding that `includes/` — the one combination that both autoloads and resolves. The command refuses every path before writing the first byte, so a collision leaves nothing half-written — and substrate classes are still hand-written.

For a new Command_Interpreter command:

1. Add to `$H` (help text) and `$C` (callable map) in `init_C()`. Aliases get their own `$C` row pointing at the same `cmd_foo` static; document them in the canonical verb's `$H` entry (`alias: bar`).
2. Add a `cmd_foo()` static method. The `$C` closures carry `( Command_Interpreter_Node $self, array $args )`, plus a third `array $envelope` where the command reads the issuing message, and they hand the handler a pre-split token array normalized through `arg_strings()`, so read positionals out of that array and never `preg_split` a string. A base-table command declares no schema `args`, so its arguments are never bound and it reads its own tokens; a command wanting named arguments, defaults and refusals belongs on a node's schema, where `dispatch()` binds them (ADR-25, below).
3. A command the Shell answers itself never reaches interpreter dispatch. Pure shell state (`cd`, `include`, `var`, `print`) belongs in `Shell_Node::run_builtin()`, which does not mint a message; a command minting a message of its own TYPE (`tell_node` as TM_INFO, `send_node` as TM_BYTESTREAM) belongs in `parse()`'s verb switch. Document either in `$H` anyway, so `help` covers everything the user can type. Either way `parse()` is half the change: `Shell_Node::build_statement()` carries a switch mirroring it verb for verb, because the static record has to MEAN what `parse()` means — replaying a statement's `raw` line at the root cwd must mint the very Message `parse()` minted at the live cwd. A command added to one half alone falls through `build_statement()`'s default branch, which prefixes the cwd and treats the path argument as opaque, so every static reader — `Topology_Analyzer`, the `topologies` CI's `save` validation, the browser editor — describes it wrongly. An alias that must canonicalize statically goes in `VERB_ALIASES`, applied to token[0] and nothing else. `StatementRuntimeParityTest` pins `parse()` against `parse_statements()` and `StatementFrontEndParityTest` pins both against `src/runtime/shell-node.ts` through the committed `tests/fixtures/statements/` JSON, so both halves and both ports move in one change.
4. **A refusal throws; a `return` is a result.** `interpret()` catches `\Throwable` and wraps the response as `TM_COMMAND|TM_ERROR`, so every `usage: …`, unknown-name and denial raises. Returning the refusal as a string leaves the caller unable to tell refusal from success. `class-log-sources.php` is the one exception: the unavailable rows its listings show carrying a failure as `error`; do not copy it into a new command. Do not add a per-command `try/catch`: the central catch is the contract, and it re-throws `Worker_Should_Stop` first so a cooperative stop still propagates ([ADR-14](../../../docs/architecture-decisions.md#adr-14-cooperative-stop-propagates-through-broad-catches)).

For a new Service CI command (the capability-gated surface dashboards and the admin call):

1. Declare it once in the concrete `*_CI_Node`'s `node_schema()['commands']`, as `[{name, capability, description, args, handler}]`. `Service_CI_Node` derives the dispatch table from that declaration, and `dispatch()` refuses a caller below the role it names (ADR-26). An explicit callable `handler` is the only source it accepts: `commands_from_schema()` tests `is_callable( $command['handler'] )` and synthesizes nothing, so the `toggle`, `setter` and `list_commands()` shorthand `auto_wire_interpreter()` honours does not work here — the two builders read the same `commands` entries under different rules. A named command carrying no callable handler is warn-skipped: `Core::print_less_often()` emits one `Service_CI: verb "<name>" on <Class> has no callable handler; skipping` line, then the command drops out of the dispatch table while still listing in the class catalog and the palette, so it answers `unknown command` and is missing from `help`. That warning keys on its first argument alone, the constant prefix, so one process prints it once however many CIs raised it.
2. Name the role deliberately — `Capabilities::READ`, `TUNE` or `MANAGE`, cut by blast radius. A command declaring none gets MANAGE, the strictest role rather than the loosest.
3. Do not declare a credential argument. A dispatch wrapper logs every token of a command verbatim except an arg the command declares `'secret' => true`, which it masks wherever it binds, named or positional; the Vault's `password` is the only one: credentials enter the system through the Vault alone, and a node that needs one names a Vault id.
4. Declare every argument the handler reads in the command's `args` — `name`, `type`, `required` or a `default`, `variadic` on the one arg collecting a positional tail or `--name=` repeats, and `secret` on a credential, which the binder then accepts by name only — and read it by name. `Command_Interpreter_Node::dispatch()` binds the tokens through `Command_Args::bind()` before the handler runs ([ADR-25](../../../docs/architecture-decisions.md#adr-25-a-commands-arguments-are-bound-by-its-schema)), so `$args` is `array<string,mixed>`: each arg by position or `--name=value`, the default applied, `int` / `float` / `bool` typed, and an unknown option, surplus token, duplicate, missing required arg or mistyped number refused before your code runs. Read each through the `Core` coercions (`Core::as_string( $args['id'] )`) and parse nothing yourself. Validate a file-name token with `require_valid_name()`. A read-only slice command's `handler` is a shape closure over the CI's memoized snapshot, `static fn ( self $ci ): array`, and the array it returns is the reply's struct. The same binding covers a `:config` command; a `toggle` or `setter` declares its one arg too.

For a new `wp nodes` subcommand:

1. Put the class in `includes/cli/class-{name}-cli-command.php` and register the command in `newspack_nodes_register_cli_commands()`, which `newspack-nodes.php` calls under WP-CLI. A single command registers as a bound method, because the command methods cannot be static (wp-cli#5472); a group of commands registers its class under the group's own path, as `nodes memcache` does, BEFORE anything beneath it. WP-CLI defers a command whose path meets an unregistered level, and `wp nodes` prints its usage before a deferred command attaches. `tests/unit/CliUsageOverviewTest.php` replays the registration through `tests/Helpers/ListsEveryCliCommand.php`, which models that deferral and fails a command an overview would hide or one registered under a single command, which WP-CLI refuses.
2. Read every integer flag through `CLI::require_flag_int()`, which refuses `--partition=abc` rather than casting it to 0 and restarting the wrong fleet.
3. Document the command in `docs/cli.md`, the CLI reference.

For a new browser-runtime node (`src/runtime/`):

1. Write `src/runtime/{name}-node.ts` exporting a `Node` subclass, then add its shell name to `CommandInterpreterNode.includeNodes` — a bundle has no autoloader, so that flat map stands in for the classmap. A consumer plugin merges its own through `CommandInterpreterNode.registerNodeClasses( map )`. The NAME is what TSL and the palette spell, while a builder assembling a graph in code hands `makeNode` the CLASS, because `includeNodes` is a per-bundle static ([ADR-16](../../../docs/architecture-decisions.md#adr-16-js-node-class-resolution--names-are-the-tsl-surface-classes-are-the-api)).
2. Mirror the PHP argument contract: declare positionals in `static nodeSchema()`, and extend `SchemaReflection( <your base> )`, the JS counterpart of the `Schema_Reflection` trait, whose `arguments` setter stores the tokens and walks them onto the declared properties. A node that does more around the walk overrides `set arguments` and calls `super.arguments = value` for it, as `SseInNode` does to split `subscribe` after. That schema is also what `help <Type>` renders. The walk assigns each declared name to an OWN property of the same name and throws `Invalid argument specification: <name>` when the node has none, so a positional whose natural field name collides with an inherited method cannot go through it. `FetcherNode` is the live case: it declares the argument as `command` for `help` and the palette, then destructures the tokens by hand in its own `set arguments` into `this.verb`, because an own `command` field would shadow `Node`'s `command()` method. Follow that precedent rather than renaming the schema. Leaving a class OUT of `includeNodes` is what keeps it off TSL and the palette — `CallbackNode` and `HookNode` take a required constructor argument and are reached by import instead.
3. `scripts/lint-contract.mjs` is the gate the other reviewers miss, because it fails the ADR violations that WORK: a correlation table, a minted id, a parked resolver pair, a registry of pending replies, a KEY demux, a subclass computing its own timer boundary, a hook naming a class. One line opts out with `contract-ok:` and a reason; a file that implements the routing belongs in the script's `EXEMPT` list. It walks JavaScript alone, so nothing mechanical reads the PHP equivalents.

For a new or changed topology (`topologies/*.tsl`):

1. A `.tsl` is a Shell script — `var`, `make_node`, `connect_node` and `cmd`, with `include <name>` pulling another topology in under a `#pragma once` and a cycle guard. End it with `secure`, a ratchet that climbs 1 to 3 and never descends: level 1 disables the `make_node` class (`make_node`, `move_node`, `remove_node` and their aliases), level 2 adds the `command_node` class (`reply_to`), and level 3 adds the `connect_node` class (`connect_node`, `disconnect_node`, `set_sink`, `register`, `unregister`). A bare `secure` climbs one level, and that is where all five stock topologies stop. The line belongs to the topology being loaded: a `secure` inside an INCLUDED file is skipped, or it would refuse its parent's remaining `make_node` lines. A node classifies its own verbs into those classes through `node_schema()['verb_classes']`.
2. Never hardcode a path. `Topology_Loader` binds the partition and `<topology>` into `Core::$var` before the eval, a node resolves `{partition}` in the arguments its schema marks, the Shell refuses `<partition>`, and every `<config:key>` token resolves through the registered namespace. `<topology>` names the FLEET, which is why it belongs in an offsetlog path: two fleets tailing one log need two cursors. Read `topologies/job-worker.tsl.php` as the reference.
3. The substrate appends its own dir LAST, as the lowest-priority fallback, so a consumer overrides a stock topology by shipping a same-named `.tsl` and registering its dir through `Topology_Registry::register_plugin( $namespace_prefix, $topologies_dir )`.
4. A topology stays inert until it is activated. `wp nodes activate <topology>` runs `Topology_Analyzer::find_conflicts()` over the resulting set first and refuses when two of them write the same file, then writes the option, invalidates the config cache and spawns the fleet. A partition both declare with the identical `make_node` line and the PIPE_BUF cap intact is the deliberate multi-writer exception every `include topic-probe` relies on; offsetlogs and dead-letter dirs stay sole-writer, so any overlap there conflicts.
5. `wp nodes gc` sweeps every log and offsetlog dir no ACTIVE topology's write set declares. A log written outside any topology — a request-scope producer — registers its path template through the `newspack_nodes/registered_log_producers` filter, in the same `<config:logs_dir>/name.p{partition}` vocabulary a write-set entry uses, or the sweep takes it.
6. Prove the wiring in process rather than by scanning the text. `Topology_Loader::load( $name, $partition, $sink )` types its sink as `Node`, so a test boots the real file: register the stock dir through `Topology_Registry::register_stock_dir()`, load against a `Command_Interpreter_Node` sinking into a `Capture_Sink_Node`, then assert on `Core::node( '<name>' )` for the graph or on the captured `make_node` lines for token expansion, with `Topology_Registry::reset()` in teardown. That tests the graph the file builds, where a text-scanning shape test tests only its spelling. `TopologyLoaderTest` and `JobIntakeTopologyCutoverTest` are the substrate examples; event-logger-nodes' `AggregatorTopologyTest`, `HubControlTopologyTest` and `TopologyCompactSummaryTest` do the same for an application topology.

### Phase 3: Test, lint, deploy, restart

Push runs the full gate for you (`scripts/pre-push`): the JS suite with coverage, the per-file JS coverage gate, `lint-docs.sh` (a grep gate over `docs/`, `README.md`, `AGENTS.md` and `.claude/skills` catching prose that drifted from the runtime — this file included), `lint-english.mjs` over the whole repo, and the self-tests for the reorder twins, the comment gate and both coverage gates. Then, scoped to what the push touched: `lint:php`, a container deploy, the coverage suite and the per-class 90% gate for PHP; `lint:js` and `build` for JS; `lint:scss` and `build` for SCSS. Run the narrow commands below while you work, and let the push run the rest.

```bash
# Unit, integration and examples suites. Use the vendored binary, NOT whatever
# `phpunit` a host puts on PATH — composer's lock pins 10.5.64, and a newer
# major dies on our bootstrap with DispatchingEmitter::exportsObjects().
# phpunit.xml sets enforceTimeLimit="true" and defaultTimeLimit="10", so a hung
# test (readline without a TTY, an infinite drain loop) aborts at ten seconds,
# with or without --enforce-time-limit, instead of stalling the whole suite.
# The budget is ten seconds because the heaviest cases run past PHPUnit's own
# one second. failOnRisky="true" makes breaking it fail the run rather than
# warn, where the abort escapes the test: php-invoker throws from a SIGALRM
# handler inside it, so a broad catch in the code under test can absorb it.
# Buying time with #[Medium] or #[Large] is not the way out, and the suite
# declares neither: a test must not wait in real time. It calls use_loop_time()
# instead, which binds Core::$clock and Event_Framework::$sleep so a drain
# wait advances the clock rather than blocking. Filter while iterating.
# tests/run-coverage.sh runs the same configuration under PCOV, through
# scripts/lib/coverage-php.sh, and writes the clover the per-class gate reads.
# WP_ABSPATH names the WordPress install whose block parser and schema
# validator the composition tests load; they fail at setup without it.
cd tests && WP_ABSPATH=/var/www/html ../vendor/bin/phpunit --enforce-time-limit --filter FooNodeTest

# Lint. lint:php is phpcs plus the PHP comment gate; lint:js is eslint, the JS
# comment gate and the contract linter; lint:scss is stylelint plus the
# shared-role style gate; lint:types is tsc --noEmit over the JSDoc types; and
# lint:shell is shellcheck over pre-push, pre-push.local and scripts/*.sh.
npm run lint:php
npm run lint:js
npm run lint:scss
npm run lint:types
npm run lint:shell

# JS. jest runs on the host, and the push holds every src/ file to 90%.
# `build` recompiles the fourteen bundles PHP enqueues; release:archive runs it
# for you, so this one is for iterating against the live admin.
npm run test:js
npm run build

# Static analysis: PHPStan level 10 with strict rules plus the shipmonk
# dead-code overlay. lint-staged runs it on every staged .php, so it IS the
# commit gate. Substrate caveat: most dead-code findings are public API,
# WP-CLI entrypoints, JS-PHP wire constants or test seams — verify every call
# path (siblings, JS, dynamic) before deleting. `lint:deadcode:js` is the knip
# half, gated on staged .js/.jsx.
# Tests are excluded as consumers, so an export only tests import reads as
# unused: dead if it serves only its own tests, live (mark it `@testonly`) if a
# test uses it to drive production code. knip has two blind spots. The
# `@newspack-nodes/*` surface is entry, so a dead export there needs a manual
# cross-repo sweep; and knip cannot parse JSX in a `.js` file, so a
# `lazy( () => import( './X' ) )` target must be listed as `entry` in knip.json.
npm run lint:phpstan          # alias: npm run lint:deadcode
npm run lint:deadcode:js

# Deploy. The setup script installs the EXISTING release zip; it does not
# build. Skip the archive and the site serves old code, which PHPUnit cannot
# catch because it runs from the /services source mount.
npm run release:archive
docker exec eve-pyrobase1-1 /services/pyrobase/setup/newspack-nodes.sh

# Restart workers to pick up the new code; otherwise the old class lives in
# the running process for the rest of its 595-second budget
# (DEFAULT_MAX_RUNTIME, declared in the Cooperative_Stop trait). `all`
# restarts every type; a named target must be an ACTIVE topology, which is
# deployment-specific — the five stock topologies (`job-worker`, `job-intake`,
# `settings-sync`, `topic-probe`, `table-probe`) are only the ones the
# substrate bundles, and application plugins register their own. `wp nodes
# types` and `wp nodes status` are the source of truth. Every partition
# restarts unless `--partition=<n>` names one, and a type is a fleet:
# restarting one of six leaves five running the old code.
docker exec -u bend eve-pyrobase1-1 wp nodes types --path=/var/www/html
docker exec -u bend eve-pyrobase1-1 wp nodes restart all --path=/var/www/html

# Verify workers came back: per-partition live/stale/down, heartbeat age, lag.
docker exec -u bend eve-pyrobase1-1 wp nodes status --path=/var/www/html
```

In dndocker the split is intrinsic: **PHPUnit runs inside `eve-pyrobase1-1` as `bend`** (it needs the DB, memcache and worker IPC), while **phpcs, PHPStan, the comment gate, jest and eslint run on the host** — the container mounts `/services` read-only, so PHPStan cannot write its `tmpDir` cache and dies on a lock file. Never `docker exec` these as root: root-owned scratch in the temp dir locks later `-u bend` runs out. Each PHPUnit process runs on a base of its own, `/tmp/newspack-nodes-test-<pid>`, which `tests/bootstrap.php` names in `NEWSPACK_TEST_BASE_DIR` unless a consumer's bootstrap already did, and removes when the process exits; a consumer suite extending the substrate `TestCase` keeps the config it booted with, so concurrent suites never share a base.

The per-class gate measures statement coverage on every `includes/` class, so a new Node subclass needs its own tests before the push will pass.

If the change also requires an application plugin to update — a substrate change affecting how the app's consumer attaches — redeploy that plugin too.

### Phase 4: Live-verify

Exercise the path the change touches. Three substrate commands cover most of it — `wp nodes status`, `wp nodes cli` and `wp nodes doctor` — while the firehose filter `wp nodes reqgrep` belongs to `newspack-event-logger-nodes` and exists only where that plugin is installed (it is, in dndocker):

```bash
curl -sk "<site>/" -o /dev/null
docker exec -u bend eve-pyrobase1-1 bash -c 'wp nodes reqgrep --recent --path=/var/www/html | head -10'
```

Keep `head` inside the container. A closed pipe ends the command only when `head` shares a pipe with `wp`; run on the host, `head` closes the `docker` client's pipe, and `wp` reads to the end of the firehose with nobody watching.

Match what you see against your expectations. If something is off, the `nodes-debugging` skill walks through `wp nodes cli` for live introspection.

## Patterns That Trip People Up

- **Constructors must be event-loop-free** for Topic and Partition, and for anything else instantiated per request. No `set_timer`, no `Core::node()` lookup, no `scandir`. [ADR-5](../../../docs/architecture-decisions.md#adr-5-lazy-init-for-topic--partition) carries the reason: the constructor runs in request scope, where there is no event loop to fire a timer and the graph has not been built, so `Core::node()` returns null.
- **Sources mint FROM; forwarders leave it alone.** A node that mints a new message stamps FROM with its own name — Shell stamps `_output/_cli:<pid>/_output`, interpreter responses stamp `$this->name`, and Timer, Tail and Consumer stamp at their I/O boundary. Pass-through forwarders (Tee, Hook, Grep, application relays) never re-stamp, so a summary `request-builder` mints still carries `FROM=request-builder` after `completed:tee` fans it into `completed:partition`. Adding `stamp_message()` to a Tee or a Hook is what produces the path explosion `MAX_FROM_SIZE = 1024` exists to stop.
- **A reply is already addressed — never correlate it.** The server replies TO=FROM, so the reply lands on the node that minted the command and its `fill()` handles it. Do not mint an op-id into `message[ID]`, keep a promise registry, or press KEY into service as a demux discriminator. "I batch N commands per tick, so I need to tell the replies apart" means one node is doing N jobs: split by JOB. See [ADR-7](../../../docs/architecture-decisions.md#adr-7-sink-vs-target-and-tofrom-replies).
- **Use `Message::new_message()`, not `[]`.** It pre-populates the 7 indices with safe defaults and a warmed timestamp; an uninitialized slot produces null-coalesce errors deep in Router or Dumper. Index with the `Message::*` constants: `$message['type'] = …` lands under a string key beside the seven, `packed()` emits the seven positional fields and drops it, and TYPE keeps the value the write meant to replace.
- **A self-pacing node holds a RECURRING timer.** `fire_cb()` disarms a oneshot before dispatching, so a node that re-arms a fresh oneshot at the bottom of its own `fire()` stays in the event loop only as long as it reaches that last line every tick — one early return, one throw, one refactor and it leaves the loop for good. Compute the interval you want and call `set_timer( $next_ms )` only when it differs from `interval_ms`, leaving the recurring timer armed in between, and make the stop explicit with `stop_timer()`. Reserve `oneshot` for a single wakeup, as Partition's debounce and HTTP_Out's flush do. The browser `TimerNode` adds a constraint the PHP one has no equivalent of: it fires on a shared wall-clock grid, so a JS subclass picks a harmonic interval and never computes its own boundary or adds a second throttle ([ADR-17](../../../docs/architecture-decisions.md#adr-17-timers-fire-on-a-shared-wall-clock-grid)).
- **Touching a substrate setting? Edit `Settings_Schema`, not parallel lists.** The substrate declares each setting once as a `Config_System\Field` in `class-settings-schema.php`, carrying its default, bounds and restart class; `Config` (key list, defaults, worker-restart classification) and the admin settings page both derive from it. `ConfigSchemaTest` parses `newspack-nodes-config.php`'s commented entries back into an array and holds them to `Settings_Schema::get()->defaults()`, key for key and value for value, so a default changed in one file alone fails the suite. A key with no value that is right everywhere declares `null`, which is a declared default rather than a missing one ([ADR-20](../../../docs/architecture-decisions.md#adr-20-a-config-default-lives-in-code-every-config-file-is-an-override-surface)). Each `Field`'s `restart` classification is a list of consumer NODE-TYPE tokens (`[ 'Partition', 'Topic', 'Log' ]`), `'all'` for a process-wide setting, or `[]` where live workers pick the value up from the reload flag — never a topology name, which is deployment config and would signal a lock dir that does not exist. A rendered numeric Field must declare both `min` and `max`: `Admin::render_number()` resolves the Field through `field_for_short()` and throws `settings field declares no bounds: <field>` when either bound is null, or when the schema declares no such field at all, taking Settings → Nodes Runtime down for the whole install. The refusal is deliberate — an unbounded number box accepts a partition count of 900 or a segment size of 0 and sanitizes clean — and `Settings_CI_Node::cmd_set()` validates an operator's token against that same `min`, so one declaration serves both writers. A knob with no sensible ceiling declares `ui: false` and stays an overlay-only key set in the config file. That flag carries a second consequence: `ui: true` beside a key enrols the option's VALUES in the durable Config Audit log, because `Settings_Event_Writer::is_allowlisted()` starts from `Schema::setting_option_names()`, and bounded old/new excerpts then ride into the `settings.p0` partition on every change. Never declare a credential-bearing setting as a rendered Field — `vault` is `ui: false` for exactly that reason, and the writer refuses it before the `newspack_nodes/settings_audit_values_allowlist` filter runs, so a filter cannot opt the encrypted store back in. The admin surface gates on `Capabilities::can( Capabilities::MANAGE )`, which applies the optional `allowed_users` list itself — route any admin or menu registration you add through that funnel.
- **Don't reintroduce TM_PERSIST.** Its absence is deliberate ([ADR-3](../../../docs/architecture-decisions.md#adr-3-fire-and-forget-messaging)). If you think you need ack/cancel, you almost certainly don't — the single-threaded drain is the backpressure. The one reply-control flag the substrate keeps is `Message::TM_NOREPLY`: a Shell with `want_reply( false )` (topology load, script mode) ORs it onto commands, and `interpret()` then suppresses the reply and lets a failure propagate, so a broken topology line fails the load. That is what stops a worker's boot-topology command from bouncing a `NOT_AVAILABLE` to `_output` on startup, and it is the only reply-control surface a command author may touch.
- **A signature change raises every consumer's `version_at_least()` floor.** Change the signature outright, update every caller in the sibling plugins in the same pass, and raise each caller's floor to the release carrying the change, so a consumer meeting an older substrate goes dormant rather than fataling. Never give a new parameter a default so an older caller keeps working: a default that reads nothing is fail-silent. `docs/upgrading.md` lists the rewrite.

## After You Land

- Update the ADR and AGENTS.md's decision table if the change altered an architecture decision, `docs/layout.md` if it altered a key file, and `CHANGELOG.md` for anything that changes behavior
- Writing a new version number into `CHANGELOG.md` means running `./scripts/bump-version.sh <version>`. The version lives in four places — the `Version:` header, `NEWSPACK_NODES_VERSION`, `package.json`, and the `SUBSTRATE_VERSION` banner in `src/build-kit/index.mjs` — and each has a distinct consumer, so hand-editing one ships the drift
- If a file is creeping up in size, split it rather than growing it
- Push to GitHub via the plugin's own remote — its git repo is independent of dndocker, and `pre-push` runs the whole gate

## Related Skills

- `nodes-debugging` — live REPL, log paths, common gotchas while running
- `nodes-review` — substrate contract checklist (run before merging)
- `nodes-dashboards` — building a dashboard, inspector or panel on the substrate
