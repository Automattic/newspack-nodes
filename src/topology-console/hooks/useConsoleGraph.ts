/**
 * The topology console's per-session browser node graph: the nodes it mounts,
 * how a command reaches a worker, and how the answer gets back.
 *
 * SEND. A Shell statement sinks through the console's outgoing gate into
 * `_shell`, then `_command_interpreter`, then `_router`. The Router peels the
 * worker's name off TO and hands the command to that worker's RemoteIpc, which
 * bundles a leading `connect_worker_input` and POSTs the pair through the
 * shared `_http`.
 *
 * RECEIVE. Each RemoteIpc owns an SseIn child that forwards parsed frames to
 * `_router`, which peels the reply node's name and delivers to `_output` (the
 * Dumper), `_metadata`, `_uptime` or `_dmesg`. Nothing here correlates a
 * reply: the server answers TO=FROM, so the address a node minted is what
 * brings its own answer home (ADR-7).
 *
 * Flow is steered by each node's `target`, never by pointing a `sink` at an
 * arbitrary node (ADR-7). All three pollers target `_cwd`, whose own `target`
 * IS the cwd, so a `cd` re-aims the three of them by moving one string.
 *
 * The pollers hold no clock of their own. Each arms its cadence on the shared
 * wall-clock grid the `_router` TIMER drives (ADR-17), so harmonic cadences
 * meet on one tick and everything minted there leaves in one batched POST.
 *
 * Every node this file builds through `makeNode` is handed over as its class,
 * never resolved by name, because the class table is per bundle (ADR-16).
 *
 * Node names come from `reserved-node-names.json`, canonical for PHP and JS.
 */

/**
 * The catalog a caller that passes none gets.
 *
 * One stable object rather than a fresh literal per render: `catalog.classes`
 * is a dependency of the seed effect below, and a new array each render would
 * re-run that effect on every pass.
 */
const NO_CATALOG: CatalogSlice = { classes: [], loading: false, error: null };

/** What the seed reads off the class catalog. */
type CatalogSlice = Pick< ClassCatalog, 'classes' | 'loading' | 'error' >;

import { useEffect, useRef, useState } from '@wordpress/element';
import { Core } from '../../runtime/core';
import {
	isMetadataNode,
	isRemoteIpcNode,
	isRouterNode,
	isTimerNode,
} from '../../runtime/node-kinds';
import { useGraphGeneration } from '../../runtime/react';
import { Node } from '../../runtime/node';
import { aimHttp, mountExospine } from '../../runtime/exospine';
import { DumperNode } from '../../runtime/dumper-node';
import { StdoutNode } from '../../runtime/stdout-node';
import { OutgoingGateNode } from '../core/outgoingGate';
import { ShellNode } from '../../runtime/shell-node';
import { RemoteIpcNode } from '../../runtime/remote-ipc-node';
import { useTopology } from './useCatalogs';
import { graphFromTsl } from '../utils/draftToGraph';
import { DraftInterpreterNode } from '../../runtime/draft-interpreter-node';
import { primeExpandedIncludes } from './useExpandedIncludes';
import { MetadataNode } from '../../runtime/metadata-node';
import { UptimeNode } from '../../runtime/uptime-node';
import { DmesgNode } from '../../runtime/dmesg-node';
import { CompletionNode } from '../../runtime/completion-node';
import type { ClassCatalog } from './useCatalogs';
import type { Expansion } from './useExpandedIncludes';

/**
 * What a document arriving with no include expansion is composed against: no
 * nodes, no edges, no include tree, no hulls.
 */
const EMPTY_EXPANSION: Expansion = {
	nodes: [],
	edges: [],
	tree: {},
	hulls: {},
};
import { withReplAnchor, withResolvedConfigEdges } from '../utils/consoleGraph';
import { augmentWithVirtualEdges } from '../utils/virtualEdges';
import { scopeFromCwd } from '../utils/scope';
import { workerId } from '@newspack-nodes/shared/utils/workerId';
import { makeSkinHost } from '../core/skinCommands';
import { THEMES, getStoredTheme, applySkin } from '../themes';
import {
	loadStationTranscript,
	saveStationTranscript,
} from '../core/consolePersistence';
import usePageVisibility from '@newspack-nodes/shared/hooks/usePageVisibility';
import { pollTimerNow } from '@newspack-nodes/shared/helpers/armTimer';
import names from '../../runtime/reserved-node-names.json';
import { ROUTER_TICK_MS } from '../../runtime/router-node';

/**
 * Mount the console's node graph for one session and keep it standing while
 * `enabled`.
 *
 * One RemoteIpc per active worker, named `{topology}.p{N}`, so `cd /{worker}`
 * routes straight to it and a node never demultiplexes replies for several
 * workers (ADR-7). Only one SSE stream is live at a time, because slots are a
 * finite host-wide pool: the active worker's RemoteIpc steals it on a send or
 * a connect.
 *
 * The view nodes come down on unmount and on entering edit mode. The backbone
 * beneath them stands for as long as the console is mounted.
 *
 * @param params What to mount, and against which catalog.
 * @return `status` is `connecting` while an expected SSE session has yet to
 *   land, `closed` in edit mode, and otherwise `open` — a cwd that opens no
 *   stream included. `shell` is the anonymous Shell a REPL fills and
 *   `outgoing` its gate. `seedError` is whatever the pre-metadata seed threw
 *   — unnarrowed, because its consumer folds it into a union with two REST
 *   error shapes.
 */
export function useConsoleGraph( {
	topology,
	partition,
	enabled,
	workers = [],
	streamEnabled = true,
	debugLevelRef,
	catalog = NO_CATALOG,
}: {
	/** Topology name. */
	topology: string;
	/** Partition number. */
	partition: number;
	/** Mount the graph; false is edit mode. */
	enabled: boolean;
	/** Active worker readers (`['aggregator.p0', …]`); one RemoteIpc per entry. */
	workers?: string[];
	/** Open the active worker's SSE stream (cwd is a worker). The graph stays mounted regardless; this gates only the EventSource and `status`, so cd-ing off a worker stops streaming without rebuilding and reads `open`, since nothing is connecting. Default true. */
	streamEnabled?: boolean;
	/** Ref holding the Dumper's verbosity dial. */
	debugLevelRef: { current: number };
	/** The PHP class catalog slice — `{ classes, loading, error }`. The seed waits on it: without a class's schema a custom fan-out seeds the wrong edges. */
	catalog?: CatalogSlice;
} ) {
	const [ sseSession, setSseSession ] = useState< string | null >( null );
	const [ shell, setShell ] = useState< ShellNode | null >( null );
	// The unnamed outgoing gate; STATE, so a rebuild reaches its consumer.
	const [ outgoing, setOutgoing ] = useState< OutgoingGateNode | null >(
		null
	);
	const [ seedError, setSeedError ] = useState< unknown >( null );

	// A hidden tab throttles the heartbeat until the slot TTLs out.
	const isPageVisible = usePageVisibility();

	// Reset Graph bumps the generation, which re-runs the effects below.
	const generation = useGraphGeneration();

	// The mount TSL seed, as its own slice; painted by the effect below.
	const { open: openSeedTopology, topology: seedTopology } = useTopology( {
		scope: 'seed',
		enabled,
	} );
	useEffect( () => {
		openSeedTopology( enabled ? topology : '' );
	}, [ topology, enabled, openSeedTopology ] );

	// Stash debugLevelRef so the effect wires it without re-subscribing.
	const debugLevelRefRef = useRef( debugLevelRef );
	debugLevelRefRef.current = debugLevelRef;

	// Stable key over the worker list; the effect rebuilds RemoteIpc on change.
	const workersKey = workers.join( ',' );

	// @longform
	// The backbone belongs to the PAGE, not the stream: it stands as long as
	// the console is mounted, and only a graph-generation bump replaces it.
	// Edit mode stops the stream and drops every view node, but a save, a
	// delete and an include expansion all happen in edit mode — tearing the
	// interpreter down under them leaves their commands sinking into a removed
	// node, silently.
	useEffect( () => {
		const { teardown } = mountExospine();
		return teardown;
	}, [ generation ] );

	useEffect( () => {
		if ( ! enabled ) {
			// Cleanup nulls the graph state; a seed error has no other owner.
			setSeedError( null );
			return undefined;
		}
		const reader = workerId( topology, partition );

		// The shared rule-#2 backbone: _command_interpreter sinks into _router.
		const {
			interpreter,
			shell: shellTap,
			teardown: teardownSpine,
		} = mountExospine();
		// Interpreter ships the PHP command set (no overrides).

		// Rule #2: the Dumper sinks into the interpreter and stamps no target.
		const dumper = new DumperNode();
		dumper.debugLevelRef = debugLevelRefRef.current;
		dumper.name = names.OUTPUT;
		dumper.sink = interpreter;
		aimHttp( names.OUTPUT );
		// Persist on every change; restore what the last session left.
		const transcriptListenerId = 'useConsoleGraph/transcript';
		dumper.register( 'transcript', transcriptListenerId, () => {
			saveStationTranscript( dumper.transcript );
			return true;
		} );
		dumper.restore( loadStationTranscript() );
		// Builtin output bypasses `_output`; `_stdout` makes it lines.
		const stdout = new StdoutNode( {
			write: ( text ) => dumper.appendText( text ),
		} );
		stdout.name = names.STDOUT;
		// Rule #2: terminal, but sunk like PHP's TTY_Out_Node.
		stdout.sink = interpreter;
		// Substrate soft-nodes via make_node: name + sink + args in one.
		const metadata = interpreter.makeNode( MetadataNode, names.METADATA );
		const uptime = interpreter.makeNode( UptimeNode, names.UPTIME );
		// `_dmesg` publishes error/warn/debug counts for the stats header.
		const dmesg = interpreter.makeNode( DmesgNode, names.DMESG );
		// Built for its name alone: React reads `_completion`'s candidates.
		const completion = interpreter.makeNode(
			CompletionNode,
			names.COMPLETION
		);

		// One RemoteIpc per worker, each owning an SseIn; one live stream.
		const readers = new Set( [ reader, ...workers ] );
		const remotes: RemoteIpcNode[] = [];
		for ( const wr of readers ) {
			// baseUrl/nonce resolve from the localized global, not tokens.
			const remote = interpreter.makeNode( RemoteIpcNode, wr, [ wr ] );
			remote.target = names.OUTPUT;
			// The active worker's connect handshake drives the session display.
			remote.onConnected = () => setSseSession( remote.session() );
			// Reset on a steal: the closed stream carries no replies now.
			remote.onClose = () => setSseSession( null );
			// A torn line the worker stream skipped still reaches the reader.
			remote.register( 'UNPARSEABLE_LINES', names.OUTPUT, ( count ) => {
				dumper.append( {
					kind: 'error',
					text: `${ wr }: ${ count } unparseable line(s) skipped`,
				} );
				return true;
			} );
			remotes.push( remote );
		}

		// Polls address `_cwd`; its `target` is the cwd and re-stamps TO.
		const cwdNode = new Node();
		cwdNode.name = names.CWD;
		cwdNode.sink = interpreter;
		// Seed cwd to the default path so polls route before the gate runs.
		cwdNode.target = reader;

		const outgoingGate = new OutgoingGateNode();
		outgoingGate.sink = shellTap;

		// Anonymous React Shell, sinking into the gate ahead of `_shell`.
		const consoleShell = new ShellNode();
		consoleShell.path = reader;
		consoleShell.sink = outgoingGate;
		// The skins belong to the host: stylesheet and storage both.
		consoleShell.host = makeSkinHost( {
			skins: THEMES,
			currentSkin: getStoredTheme,
			applySkin,
			print: ( text ) => dumper.appendText( text ),
		} );

		setSseSession( null );

		// The Router's grid drives all three; a shared tick is ONE POST.
		metadata.sink = interpreter;
		uptime.sink = interpreter;
		dmesg.sink = interpreter;
		metadata.target = names.CWD;
		uptime.target = names.CWD;
		dmesg.target = names.CWD;
		// A bare setTimer() arms each poller at its own cadence, not 1s.
		metadata.setTimer();
		uptime.setTimer();
		dmesg.setTimer();

		setShell( consoleShell );
		setOutgoing( outgoingGate );

		return () => {
			// Each node owns teardown; unregister before removeNode.
			dumper.unregister( 'transcript', transcriptListenerId );
			dumper.removeNode();
			stdout.removeNode();
			metadata.removeNode();
			uptime.removeNode();
			dmesg.removeNode();
			completion.removeNode();
			for ( const remote of remotes ) {
				remote.removeNode();
			}
			cwdNode.removeNode();
			aimHttp( names.NULL );
			// The backbone effect above owns the spine; this is a no-op.
			teardownSpine();
			setSseSession( null );
			setShell( null );
			setOutgoing( null );
		};
		// `workersKey` projects `workers` stably; the array's identity churns.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ topology, partition, enabled, workersKey, generation ] );

	/**
	 * Paint the declared topology before the first `dump_metadata` reply lands.
	 *
	 * Seed the COMPOSED graph. A topology that mostly `include`s others owns few
	 * nodes of its own, so seeding the parsed file alone paints a sliver and the
	 * rest pops in on the next `dump_metadata` — a staged paint that defeats
	 * every autofit. `topologies get` ships the expansion that composition
	 * needs. An owner's sidecars stay off it, as they stay off the live graph.
	 */
	useEffect( () => {
		// Without `fans_out` a custom fan-out seeds wrong edges, confidently.
		if (
			! enabled ||
			! topology ||
			seedTopology?.name !== topology ||
			catalog.loading ||
			catalog.error
		) {
			return undefined;
		}
		let cancelled = false;
		setSeedError( null );

		/**
		 * Compose the document with its expansion, then seed `_metadata`.
		 *
		 * `async` with nothing to await: it turns a synchronous throw —
		 * `withResolvedConfigEdges` on a document whose `<ns:key>` targets
		 * arrived unresolved — into the rejection the `catch` below reports as
		 * `seedError`.
		 */
		const paint = async () => {
			const { tsl, expanded } = seedTopology;
			const resolvedConfigEdges = seedTopology.resolved_config_edges;
			const includes = DraftInterpreterNode.includesOf( tsl );
			// @longform `topologies get` always ships the expansion; VIEW
			// mode is read-only, so a document that somehow arrives without
			// one paints unmarked rather than blocking the graph.
			const baseline = expanded ?? EMPTY_EXPANSION;
			primeExpandedIncludes( includes, baseline );
			if ( cancelled ) {
				return;
			}
			// graphFromTsl composed it; the anchor and virtual edges remain.
			const parsedGraph = withReplAnchor(
				withResolvedConfigEdges(
					graphFromTsl(
						tsl,
						baseline,
						catalog.classes,
						resolvedConfigEdges
					),
					resolvedConfigEdges
				)
			);
			const seeded = augmentWithVirtualEdges(
				parsedGraph,
				catalog.classes
			);
			// LIVE metadata; skip if a reply already filled it.
			const node = Core.nodeOf( names.METADATA, isMetadataNode );
			const live = node?.rawMap && Object.keys( node.rawMap ).length > 0;
			// Seed only at a worker scope (else wrong graph).
			const cwd = Core.node( names.CWD )?.target;
			const onWorker = scopeFromCwd(
				'string' === typeof cwd ? cwd : ''
			).isWorker;
			if ( node && seeded.nodes.length && ! live && onWorker ) {
				node.setField( 'metadata', seeded );
			}
		};

		paint().catch( ( error ) => {
			if ( ! cancelled ) {
				setSeedError( error );
			}
		} );

		return () => {
			cancelled = true;
		};
	}, [
		enabled,
		topology,
		seedTopology,
		catalog.classes,
		catalog.loading,
		catalog.error,
		generation,
	] );

	// Stream open only while mounted, cwd is a worker, and the tab is visible.
	useEffect( () => {
		if ( ! enabled ) {
			return undefined;
		}
		const reader = workerId( topology, partition );
		if ( streamEnabled && isPageVisible ) {
			Core.nodeOf( reader, isRemoteIpcNode )?.connect();
		} else {
			RemoteIpcNode.active?.close();
			setSseSession( null );
		}
		return undefined;
	}, [ streamEnabled, isPageVisible, topology, partition, enabled ] );

	// @longform Pollers hitchhike the router tick — dump_metadata, uptime,
	// dmesg, topologies dump. Gating each arm site is one site away from a
	// leak; gating the tick they share stops them together and resumes them in
	// step. NOT gated on `enabled`: that is false in edit mode, where the
	// catalog poller deliberately stays mounted, so honouring it would leave
	// the leak open on the one path guaranteed to still be polling — and a
	// router stopped while hidden would never re-arm. A resume fires every
	// poller at once rather than at its next grid boundary.
	useEffect( () => {
		const router = Core.nodeOf( names.ROUTER, isRouterNode );
		if ( ! router ) {
			return undefined;
		}
		if ( isPageVisible ) {
			const resuming = 'inactive' === router.mode;
			router.setTimer( ROUTER_TICK_MS );
			if ( resuming ) {
				Object.keys( router.registrations.TIMER )
					.map( ( name ) => Core.nodeOf( name, isTimerNode ) )
					.filter( ( node ) => null !== node )
					.forEach( ( node ) => pollTimerNow( node ) );
			}
		} else {
			router.stopTimer();
			// stopTimer zeroes interval_ms; a bare setTimer() inherits it.
			router.interval_ms = ROUTER_TICK_MS;
		}
		return undefined;
	}, [ isPageVisible, generation ] );

	let status = 'open';
	if ( ! enabled ) {
		status = 'closed';
	} else if ( streamEnabled && null === sseSession ) {
		status = 'connecting';
	}

	return { status, sseSession, shell, seedError, outgoing };
}
