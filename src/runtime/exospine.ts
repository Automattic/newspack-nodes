/**
 * Exospine — the backbone every browser node graph clips onto, and the single
 * call a dashboard makes to get one.
 *
 * `_command_interpreter` sinks into `_router`, everything else sinks into the
 * interpreter, and the router dispatches by TO while staying bare: no sink, no
 * target. Flow is steered by each node's `target`, never by pointing a `sink`
 * at an arbitrary node (ADR-7). The backbone is the skeleton a page keeps; a
 * dashboard's soft view-nodes hang off it and come and go with a rebuild.
 */

import { ensureSession } from './command-auth';
import { Core } from './core';
import { RouterNode } from './router-node';
import { CommandInterpreterNode } from './command-interpreter-node';
import { TapNode } from './tap-node';
import type { TeeNode } from './tee-node';
import { CallbackNode } from './callback-node';
import { HttpOutNode } from './http-out-node';
import { NullNode } from './null-node';
import { targetsOf } from './node';
import type { Node } from './node';
import {
	isDumperNode,
	isHeartbeatNode,
	isHttpOutNode,
	isInterpreterNode,
	isRemoteLinkNode,
	isRouterNode,
	isTeeNode,
} from './node-kinds';
import { HeartbeatNode } from './heartbeat-node';
import { RemoteLinkNode } from './remote-link-node';
import names from './reserved-node-names.json';
import { TO, TYPE, TM_ERROR } from './message';
import type { Message } from './message';

/** What closes a group Tap's name, and the head of a path addressed to one. */
const SHELL_GROUP_SUFFIX = ':shell';

/**
 * The name of a dashboard group's Tap: `<group>:shell`.
 *
 * Every command a dashboard sends passes the Tap of the group it belongs to,
 * so `connect <group>:shell` watches that group's traffic alone. The name has
 * no underscore, because the Tap is a dashboard's own node rather than a
 * backbone fixture: it comes and goes with the mounts whose nodes target it.
 *
 * @param  group The group, such as `url`.
 * @return The Tap's node name.
 * @throws {TypeError} When the group is missing or not a string.
 */
export function shellGroup( group: string ): string {
	if ( 'string' !== typeof group || '' === group ) {
		throw new TypeError(
			`a shell group is a non-empty string, not ${ JSON.stringify(
				group
			) }`
		);
	}
	return `${ group }${ SHELL_GROUP_SUFFIX }`;
}

/**
 * The groups the given nodes' targets route through: the head of every
 * target path that names a group Tap.
 *
 * @param nodes Nodes, any of them gone.
 * @return The groups, without the `:shell` suffix.
 */
function groupsTargetedBy( nodes: ( Node | null )[] ): Set< string > {
	const groups = new Set< string >();
	for ( const node of nodes ) {
		for ( const path of targetsOf( node ) ) {
			const head = path.split( '/' )[ 0 ];
			if ( head.endsWith( SHELL_GROUP_SUFFIX ) ) {
				groups.add( head.slice( 0, -SHELL_GROUP_SUFFIX.length ) );
			}
		}
	}
	return groups;
}

/**
 * What a mount hands back: the six backbone nodes it points at, plus the two
 * lifecycle handles its caller drives. A build runs only on a live
 * interpreter; each other node is null once the REPL's `rm` has removed it.
 */
export interface Exospine {
	/** `_command_interpreter`, the sink everything reaches. */
	interpreter: CommandInterpreterNode;
	/** `_router`, dispatching by TO on its own TIMER. */
	router: RouterNode | null;
	/** `_shell`, the observe-only Tap an interactive session's commands pass. */
	shell: TeeNode | null;
	/** `_http`, the batched `/command` egress. */
	http: HttpOutNode | null;
	/** `_heartbeat`, the SSE-slot poke. */
	heartbeat: HeartbeatNode | null;
	/** `_stream`, the page's one SSE link. */
	stream: RemoteLinkNode | null;
	/** Rebuilds the build nodes, keeping the backbone. */
	reinit: () => void;
	/** Undoes this mount; the caller MUST call it. */
	teardown: () => void;
}

/**
 * A dashboard's own wiring: it registers the soft view-nodes onto the backbone
 * it is handed, and returns a cleanup for whatever it started that is not a
 * node — an EventSource handle, a slot poke — or nothing.
 */
export type ExospineBuild = ( spine: Exospine ) => ( () => void ) | void;

/**
 * Relay one reply a UI button asked for.
 *
 * A button's command names `_ui/<receiver>` as its FROM, so the Router hands
 * the reply here with TO peeled to `<receiver>`. `_output` gets a copy only
 * while `debug_ui` is on, which is what keeps button traffic out of the
 * transcript by default. The reply then goes on down the remainder; a bare
 * `_ui`, the address of a button that does not read a reply, ends it here. An
 * error ending here prints whatever `debug_ui` says, since there is no receiver
 * to show it.
 *
 * @param ui      The `_ui` node, whose sink is the interpreter.
 * @param message The reply, TO already peeled by the Router.
 */
function uiRelay( ui: CallbackNode, message: Message ): void {
	const sink = ui.sink;
	if ( null === sink ) {
		throw new Error( 'exospine: _ui sink missing' );
	}
	const unanswered = '' === message[ TO ] && message[ TYPE ] & TM_ERROR;
	if ( unanswered || Core.nodeOf( names.OUTPUT, isDumperNode )?.debugUi ) {
		const copy: Message = [ ...message ];
		copy[ TO ] = names.OUTPUT;
		sink.fill( copy );
	}
	if ( '' !== message[ TO ] ) {
		sink.fill( message );
	}
}

/**
 * Aim `_http`'s unaddressed-reply target. A REPL aims it at its `_output`
 * while mounted and back at `_null` on teardown: `_output` exists only while
 * a console is open, and a target naming an unregistered node turns every
 * unaddressed server reply into a NOT_AVAILABLE bounce with nowhere to go.
 *
 * @param target Node name to stamp an unaddressed reply with.
 */
export function aimHttp( target: string ): void {
	const http = Core.node( names.HTTP );
	if ( http ) {
		http.target = target;
	}
}

/**
 * Construct and register the backbone, then run `build` against it.
 *
 * THE CONSUMER CONTRACT IS ONE LINE: hand `mountExospine` a `build` callback that
 * registers your dashboard's nodes, keep the returned `teardown` for your effect
 * cleanup, and you're done. You get a working debug overlay — including a "Reset
 * Graph" that rebuilds your ENTIRE graph in place — for free. Nothing leaks into
 * your hook: no generation, no rebuild wiring, no reset plumbing.
 *
 *   useEffect( () => {
 *     const { teardown } = mountExospine( buildMyDashboard );
 *     return teardown;
 *   }, [] );
 *
 * Two rebuild granularities, both handled here so callers never touch them:
 *  - `reinit()` tears down and rebuilds the soft build nodes alone, keeping the
 *    backbone. The fine-grained rebuild, and what a mount REUSING someone else's
 *    backbone runs off both the graphGeneration and the backbone-up signal.
 *  - A `Core.bumpGraphGeneration()` bump is the FULL rebuild: the owning mount
 *    tears down EVERYTHING it owns (backbone and build nodes) and reconstructs
 *    it. The overlay's "Reset Graph" removes every node then bumps, so the whole
 *    graph comes back fresh. mountExospine subscribes to that signal for you and
 *    unsubscribes on teardown; the build callback re-runs against the fresh
 *    backbone.
 *
 * mountExospine snapshots Core around `build` so a rebuild removes EXACTLY the
 * nodes build registered and rebuilds them — never a sibling's nodes (the debug
 * overlay mounts its own `_output`/`_metadata` into the same per-page Core, and
 * rebuilds them off the same generation signal). The build callback may return a
 * cleanup function (to undo non-node side effects — EventSource handles, slot
 * pokes — before its nodes are removed); it runs before every rebuild.
 *
 * One graph per admin page (`Core` is a per-page singleton), so the reserved
 * `_command_interpreter`/`_router` names never collide across dashboards. The
 * caller MUST pair every mount with `teardown()` (e.g. in a useEffect cleanup);
 * a second mount before teardown throws a name collision, by design.
 *
 * Every node `build` registers whose target opens `<group>:shell/` claims that
 * group's Tap for this mount, so a slice targeting `egressPath( group, ci )`
 * needs no other declaration. A Tap stands while any mount claims its group,
 * and the last claim released removes it.
 *
 * The backbone stands while any mount does. The first non-passenger mount
 * owns it and answers a Reset Graph with the full rebuild; when it leaves
 * while others stay, ownership passes to the next non-passenger mount in
 * `Core.backboneMounts`.
 *
 * @param  build          Wires this dashboard's nodes onto the backbone. Re-run
 *                        on every rebuild.
 * @param  opts           Mount options.
 * @param  opts.passenger True to clip onto the backbone without owning it —
 *                        see `ownsBackbone` below.
 * @return The six backbone nodes `syncSpineFromCore` assigns, a `reinit()`
 *   that rebuilds the build-registered nodes, and a `teardown()` that
 *   additionally removes the backbone — every node but the kept Router — when
 *   this mount is the last out, and unsubscribes the rebuild.
 * @throws {Error} What `build` threw, once the nodes it registered, this
 *   mount's record and, when it was the last mount, the backbone are gone.
 */
export function mountExospine(
	build?: ExospineBuild,
	{ passenger = false }: { passenger?: boolean } = {}
): Exospine {
	// Core reads the owner off these records; claimGroups reads the claims.
	const mount = {
		passenger,
		rebuilds: 'function' === typeof build,
		claimed: new Set< string >(),
	};
	Core.backboneMounts.push( mount );
	// Signing reads the session synchronously; start the fetch at mount.
	void ensureSession();

	// Assigned once the first mountBackbone() has registered its nodes.
	let spine: Exospine;

	/**
	 * The six backbone nodes Core holds now.
	 *
	 * @return The spine's node fields, or null until an interpreter is up.
	 */
	const backboneFromCore = (): Omit<
		Exospine,
		'reinit' | 'teardown'
	> | null => {
		const interpreter = Core.nodeOf(
			names.COMMAND_INTERPRETER,
			isInterpreterNode
		);
		if ( null === interpreter ) {
			return null;
		}
		return {
			interpreter,
			router: Core.nodeOf( names.ROUTER, isRouterNode ),
			shell: Core.nodeOf( names.CONSOLE_TAP, isTeeNode ),
			http: Core.nodeOf( names.HTTP, isHttpOutNode ),
			heartbeat: Core.nodeOf( names.HEARTBEAT, isHeartbeatNode ),
			stream: Core.nodeOf( names.STREAM, isRemoteLinkNode ),
		};
	};

	/**
	 * Point the spine's six backbone fields at the nodes Core holds now.
	 *
	 * Runs before every build, because a mount reusing a backbone another
	 * mount later replaced would otherwise hand `build` dead nodes.
	 *
	 * @return False until an interpreter is up, leaving the spine as it was.
	 */
	const syncSpineFromCore = (): boolean => {
		const live = backboneFromCore();
		if ( null === live ) {
			return false;
		}
		Object.assign( spine, live );
		return true;
	};
	/**
	 * Whether THIS mount owns the backbone, and so runs its full rebuild.
	 *
	 * A PASSENGER never owns: it may bring the backbone up so its node has
	 * something to clip onto, but the graph's real owner (the console) adopts
	 * it on arrival and remains the one that can replace it. Every other mount
	 * re-attaches on backbone-up, which is what that signal exists for.
	 *
	 * @return Whether `Core.backboneOwner` is this mount.
	 */
	const ownsBackbone = (): boolean => Core.backboneOwner === mount;

	/**
	 * The page's ONE Router, constructed on the first mount and kept from then
	 * on (see `teardownBackbone`).
	 *
	 * A kept Router comes back AS IS, never re-armed, because a stopped Router
	 * is usually stopped on purpose: the console stops it while the tab is
	 * hidden and re-arms it on the way back. Arming here would restart the
	 * heartbeat behind that gate every time anything mounted a passenger
	 * backbone.
	 *
	 * @return The page's Router, kept or freshly named.
	 */
	const ensureRouter = (): RouterNode => {
		const kept = Core.nodeOf( names.ROUTER, isRouterNode );
		if ( kept ) {
			return kept;
		}
		const fresh = new RouterNode();
		fresh.name = names.ROUTER;
		return fresh;
	};

	/**
	 * Create the backbone, or adopt the one already standing.
	 *
	 * A FULL rebuild runs it again, so every node here is disposable — bar the
	 * Router, which `ensureRouter` carries across.
	 */
	const mountBackbone = () => {
		// Idempotent under StrictMode double-invoke: reuse existing backbone.
		const existing = Core.node( names.COMMAND_INTERPRETER );
		if ( existing ) {
			ensureRouter();
			return;
		}
		const router = ensureRouter();

		const interpreter = new CommandInterpreterNode();
		interpreter.name = names.COMMAND_INTERPRETER;
		interpreter.sink = router;

		// `_shell` — the interactive session's observe-only Tap.
		const shell = new TapNode();
		shell.name = names.CONSOLE_TAP;
		shell.sink = interpreter;

		// `_ui` — UI buttons' replies return through it; see `uiRelay`.
		const ui = new CallbackNode( ( message ) => uiRelay( ui, message ) );
		ui.name = names.UI;
		ui.sink = interpreter;

		// `_null` — the black hole `_http` aims at with no console open.
		const nul = new NullNode();
		nul.name = names.NULL;
		// Rule #2: a terminal sinks too, even never reading it.
		nul.sink = interpreter;

		// `_http` + `_heartbeat` — shared backbone singletons, reused widely.
		const http = new HttpOutNode();
		http.name = names.HTTP;
		http.sink = interpreter;
		// Unaddressed reply-leg output (a server `log` line) lands here.
		http.target = names.NULL;

		const heartbeat = new HeartbeatNode();
		heartbeat.name = names.HEARTBEAT;
		heartbeat.sink = interpreter;
		// The poke's destination is fixed wiring: `_http/workers`.
		heartbeat.target = `${ names.HTTP }/workers`;

		// `_stream`, the page's one SSE link, which stream graphs attach to.
		const stream = new RemoteLinkNode();
		stream.name = names.STREAM;
		stream.sink = interpreter;
		CommandInterpreterNode.wireConfig( stream );

		// A bare mount never bumps graphGeneration; passengers need this.
		Core.notifyBackboneUp();
	};

	/**
	 * Record `groups` as this mount's claim, remove the Tap of every group
	 * whose last claim is gone, and stand every claimed Tap on the live
	 * interpreter.
	 *
	 * A Tap another mount raised is shared, and re-pointed rather than
	 * rebuilt, because a backbone replaced since left it sinking into a
	 * removed interpreter.
	 *
	 * @param groups The groups this mount claims from now on.
	 */
	const claimGroups = ( groups: Set< string > ): void => {
		const released = [ ...mount.claimed ].filter(
			( group ) => ! groups.has( group )
		);
		mount.claimed = groups;
		for ( const group of released ) {
			if (
				! Core.backboneMounts.some( ( other ) =>
					other.claimed.has( group )
				)
			) {
				Core.node( shellGroup( group ) )?.removeNode();
			}
		}
		for ( const group of groups ) {
			const name = shellGroup( group );
			let tap = Core.node( name );
			if ( ! tap ) {
				tap = new TapNode();
				tap.name = name;
			}
			tap.sink = spine.interpreter;
		}
	};

	/** Names `build` registered, the exact set a rebuild removes. */
	let builtNames: string[] = [];
	/** The optional cleanup `build` returned, run before every rebuild. */
	let cleanup: ( () => void ) | void;
	/**
	 * Run `build` against the live backbone, recording what it registers.
	 *
	 * The before/after snapshot of Core is what keeps a rebuild off a
	 * sibling's nodes: only names that appeared during the call are ours.
	 */
	const runBuild = () => {
		// No interpreter to clip onto yet; backbone-up brings this build back.
		if ( ! syncSpineFromCore() ) {
			builtNames = [];
			return;
		}
		const before = new Set( Core.nodes.keys() );
		const added = () =>
			[ ...Core.nodes.keys() ].filter( ( name ) => ! before.has( name ) );
		try {
			cleanup = 'function' === typeof build ? build( spine ) : undefined;
		} catch ( error ) {
			// A build that throws keeps none of what it registered.
			for ( const name of added() ) {
				Core.node( name )?.removeNode();
			}
			builtNames = [];
			throw error;
		}
		builtNames = added();
		// After the snapshot, so a Tap does not count as a node of this build.
		claimGroups(
			groupsTargetedBy( builtNames.map( ( name ) => Core.node( name ) ) )
		);
	};
	/** Run the build cleanup, then remove every node `build` registered. */
	const teardownBuilt = () => {
		if ( 'function' === typeof cleanup ) {
			cleanup();
		}
		cleanup = undefined;
		// Full removeNode (not unregister) so each node clears its refs.
		for ( const name of builtNames ) {
			Core.node( name )?.removeNode();
		}
		builtNames = [];
	};
	/**
	 * Tear the backbone down — everything but the ROUTER, which is never
	 * removed.
	 *
	 * It is the page's one heartbeat: every poller hitchhikes its TIMER and
	 * every command batches inside the lock/flush bracket its tick opens. A
	 * Reset-Graph that replaced it would stop the clock the whole graph runs
	 * on, so nothing could depend on the tick, and every loop that must survive
	 * a rebuild would fall back to a private setInterval — exactly the
	 * unbatched second heartbeat the graph exists not to have.
	 *
	 * A node the rebuild removes unregisters itself (TimerNode.removeNode →
	 * stopTimer), so a stale TIMER registration never outlives its node.
	 */
	const teardownBackbone = () => {
		Core.node( names.CONSOLE_TAP )?.removeNode();
		Core.node( names.UI )?.removeNode();
		// Before `_http` and `_heartbeat`: its close() reaches both.
		Core.node( names.STREAM )?.removeNode();
		Core.node( names.HTTP )?.removeNode();
		Core.node( names.NULL )?.removeNode();
		Core.node( names.HEARTBEAT )?.removeNode();
		Core.node( names.COMMAND_INTERPRETER )?.removeNode();
	};

	/** Fine-grained rebuild: the soft build nodes, backbone preserved. */
	const reinit = (): void => {
		teardownBuilt();
		runBuild();
	};

	/** FULL rebuild: tear the backbone and build nodes down, then remount. */
	const fullRebuild = () => {
		teardownBuilt();
		teardownBackbone();
		mountBackbone();
		runBuild();
	};

	/** Drops this mount's rebuild subscriptions; unset on a bare mount. */
	let unsubscribe: ( () => void ) | undefined;
	/**
	 * Undo this mount: subscriptions and build nodes, then the backbone when
	 * it is the last mount out.
	 *
	 * An owner leaving while other mounts stay hands ownership, and with it
	 * the Reset Graph rebuild, to the next non-passenger mount; the backbone
	 * stays up for them. The last mount out tears it down because it is the
	 * only one left, and the Router self-arms a 1s timer the moment it is
	 * constructed.
	 *
	 * The caller pairs it with the mount (a useEffect cleanup), because the
	 * reserved names stay taken until it runs.
	 */
	const teardown = (): void => {
		if ( unsubscribe ) {
			unsubscribe();
		}
		teardownBuilt();
		claimGroups( new Set() );
		Core.backboneMounts = Core.backboneMounts.filter(
			( other ) => other !== mount
		);
		if ( 0 === Core.backboneMounts.length ) {
			teardownBackbone();
		}
	};

	try {
		mountBackbone();
		const live = backboneFromCore();
		if ( null === live ) {
			throw new Error( 'exospine: the backbone did not mount' );
		}
		spine = { ...live, reinit, teardown };
		runBuild();
	} catch ( error ) {
		// A mount that failed leaves no record, and no backbone of its own.
		Core.backboneMounts = Core.backboneMounts.filter(
			( other ) => other !== mount
		);
		if ( 0 === Core.backboneMounts.length ) {
			teardownBackbone();
		}
		throw error;
	}

	// Only a build-delegated mount has nodes a rebuild signal could rebuild.
	if ( mount.rebuilds ) {
		if ( ownsBackbone() ) {
			// Pre-subscribe bump: an open overlay rebuilds its poll.
			Core.bumpGraphGeneration();
		}
		// Ownership can arrive later, handed on by an owner that left.
		const offGeneration = Core.subscribeGraphGeneration( () =>
			ownsBackbone() ? fullRebuild() : spine.reinit()
		);
		// A replaced backbone leaves a non-owner sinking into a removed node.
		const offBackbone = Core.subscribeBackboneUp( () => {
			if ( ! ownsBackbone() ) {
				spine.reinit();
			}
		} );
		unsubscribe = () => {
			offGeneration();
			offBackbone();
		};
	}

	return spine;
}
