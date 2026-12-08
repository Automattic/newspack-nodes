import {
	useState,
	useEffect,
	useRef,
	useCallback,
	useMemo,
} from '@wordpress/element';
import { Core } from '../runtime/core';
import { TO, VALUE } from '../runtime/message';
import type { Message } from '../runtime/message';
import { isCommandAsk } from '../runtime/command-auth';
import { addressesBrowser } from '../topology-console/utils/scope';
import type { OutgoingGateNode } from '../topology-console/core/outgoingGate';
import type { ShellNode } from '../runtime/shell-node';
import { isRecord } from '../runtime/guards';

/** `make_node` and the interpreter alias that mint a node. */
const CREATE_VERBS = new Set( [ 'make_node', 'make' ] );

/** `remove_node` and the interpreter aliases that tear one down. */
const REMOVE_VERBS = new Set( [ 'remove_node', 'remove', 'rm' ] );

/** `move_node` and the interpreter aliases that rename one. */
const MOVE_VERBS = new Set( [ 'move_node', 'move', 'mv' ] );

/**
 * Every verb whose commands structurally mutate the graph: the create, remove
 * and move verbs, the wiring pair, `set_sink` and the listener pair `register`
 * and `unregister`, each with its interpreter aliases.
 *
 * The gate announces a forward without inspecting it, so this set is where a
 * verb becomes "structural". A command that rewires the graph, and whose verb
 * is missing here, leaves its edit invisible to the Reset Graph chip.
 */
const MUTATING_VERBS = new Set( [
	...CREATE_VERBS,
	...REMOVE_VERBS,
	...MOVE_VERBS,
	'set_sink',
	'register',
	'unregister',
	'connect_node',
	'connect',
	'disconnect_node',
	'disconnect',
] );

/**
 * The one empty answer `userNodeIds` gives; a poll that changes none of the
 * console-made nodes hands the canvas the same reference too.
 */
const NO_USER_NODES = new Set< string >();

/**
 * The node a create, remove or move command names, and the name a move gives it:
 * `make_node <Class> <name>` puts the node second, `remove_node <name>` and
 * `move_node <name> <new name>` first. Every producer tokenizes — the Shell,
 * and the Compose modal through the Shell's tokenizer — so arguments arrive
 * as a token array; any other shape reads as an empty argument list.
 *
 * Three forms do not name a node. The wiring verbs are not in either set, and
 * their first token is a node that already exists — connecting two nodes
 * creates neither. `remove_node -a <regex>` removes by pattern rather than by
 * name. `remove_node` also takes further names after the first, and only the
 * first comes back; the rest stay in the console-minted set, where they do not
 * match a live node and so cannot hold the chip on.
 *
 * @param verb The dispatched verb.
 * @param args Its arguments.
 * @return The created, removed or moved node, and a move's new name.
 */
function namesOf(
	verb: string,
	args: unknown
): { target: string | undefined; renamed: string | undefined } {
	const argv = Array.isArray( args ) ? args : [];
	if ( CREATE_VERBS.has( verb ) ) {
		return { target: argv[ 1 ], renamed: undefined };
	}
	if ( MOVE_VERBS.has( verb ) ) {
		return { target: argv[ 0 ], renamed: argv[ 1 ] };
	}
	// `remove_node -a <regex>` removes by pattern; not a single name.
	const named = REMOVE_VERBS.has( verb ) && ! argv[ 0 ]?.startsWith( '-' );
	return { target: named ? argv[ 0 ] : undefined, renamed: undefined };
}

/**
 * Graph-dirty state and the Reset Graph action, shared by the debug overlay
 * and the topology console so the chip behaves identically on both.
 *
 * `structureDirty` is driven by the outgoing gate's `onForward` tap, the one
 * chokepoint every console send passes: every graph-mutating command flips
 * it, whether it came from a canvas gesture, an Inspector action, a typed REPL
 * line or the Compose modal. Tapping the one send point is what keeps the chip
 * in sync — dirtying inside each GUI handler instead sees the gestures and
 * misses a REPL rewire. Only an edit of the browser graph counts: a send
 * addressed to a worker or through `_http` marks the layout only, and a mint
 * or move onto a name already taken, which the interpreter refuses, nothing.
 *
 * `resetGraph` tears down every node, bumps the graph generation so each
 * builder rebuilds off the canonical wiring, clears dirty, and marks the
 * LAYOUT dirty. The layout itself survives, so the canvas does not shift, and
 * Reset Layout surfaces beside it for a re-autofit.
 *
 * `canResetGraph` is true when either a mutating command flipped
 * `structureDirty` — a rewire or disconnect, invisible to a node scan — or a
 * node the console minted is still on the canvas. Those nodes are
 * `userNodeIds`, the browser graph's runtime drift. That second half survives a
 * Shell rebuild, which clears `structureDirty`; a topology change is one.
 *
 * Both halves read the SAME forward tap, which makes "user-added" a recorded
 * fact rather than a guess. Inferring it from the node registry instead counts
 * anything minted outside a `mountExospine` build — every `useRouterTick`
 * timer, `useConsoleGraph`'s bare-mount RemoteIpc — as user-added, and pins the
 * chip on permanently, because resetGraph's rebuild recreates it.
 *
 * @param params              Hook options.
 * @param params.gate         The console's outgoing gate; the hook claims its `onForward` tap.
 * @param params.shell        The session Shell; a new one is a rebuilt, canonical graph, which clears `structureDirty`.
 * @param params.nodes        Live graph nodes ({id}), matched against the console-minted names.
 * @param params.isLocalScope The in-browser graph is in view (empty cwd) — a remote worker's graph is not resettable from here.
 * @param params.canRebuild   A rebuild path exists: the overlay passes `Core.rebuildable`, the console passes "not in edit mode".
 * @param params.markDirty    Layout-dirty hook, called on every structural mutation and by resetGraph so Reset Layout surfaces alongside Reset Graph.
 * @return The dirty flag, the reset action, whether to offer it, and the console-minted nodes on the canvas (null off the local scope: no drift information).
 */
export function useGraphReset( {
	gate,
	shell,
	nodes,
	isLocalScope,
	canRebuild,
	markDirty,
}: {
	gate: OutgoingGateNode | null;
	shell: ShellNode | null;
	nodes: Array< { id: string } > | null;
	isLocalScope: boolean;
	canRebuild: boolean;
	markDirty: () => void;
} ): {
	structureDirty: boolean;
	resetGraph: () => void;
	canResetGraph: boolean;
	userNodeIds: Set< string > | null;
} {
	const [ structureDirty, setStructureDirty ] = useState( false );
	// Console-minted names; the set outlives the gate that recorded them.
	const [ userNames, setUserNames ] = useState( () => new Set() );

	// Latest markDirty, read by the stable tap closure (deps are [gate]).
	const markDirtyRef = useRef( markDirty );
	markDirtyRef.current = markDirty;

	// A fresh Shell means a rebuilt, canonical graph; clear stale dirty.
	useEffect( () => {
		setStructureDirty( false );
	}, [ shell ] );

	// Tap the gate's forward chokepoint: a mutating command flips both flags.
	useEffect( () => {
		if ( ! gate ) {
			return undefined;
		}
		const tap = ( message: Message ) => {
			// An answer — a refusal echoing a verb's name — is not an edit.
			if ( ! isCommandAsk( message ) ) {
				return;
			}
			const value = message[ VALUE ];
			const command = isRecord( value ) ? value : null;
			let name = command?.name;
			let args = command?.arguments;
			// `reply_to <target> <verb> <args…>` runs its inner command.
			if ( 'reply_to' === name && Array.isArray( args ) ) {
				[ , name, ...args ] = args;
			}
			if ( 'string' !== typeof name || ! MUTATING_VERBS.has( name ) ) {
				return;
			}
			const { target, renamed } = namesOf( name, args );
			const local = addressesBrowser( message[ TO ] );
			// A local mint or move onto a taken name is refused: no edit.
			const taken = CREATE_VERBS.has( name ) ? target : renamed;
			if ( local && taken && Core.node( taken ) ) {
				return;
			}
			markDirtyRef.current();
			// A worker's or the server's edit leaves the browser graph be.
			if ( ! local ) {
				return;
			}
			setStructureDirty( true );
			if ( ! target ) {
				return;
			}
			setUserNames( ( prev ) => {
				if ( CREATE_VERBS.has( name ) ) {
					return new Set( prev ).add( target );
				}
				if ( ! prev.has( target ) ) {
					return prev;
				}
				const next = new Set( prev );
				next.delete( target );
				// A console-made node keeps counting under its new name.
				if ( renamed ) {
					next.add( renamed );
				}
				return next;
			} );
		};
		gate.onForward = tap;
		return () => {
			if ( gate.onForward === tap ) {
				gate.onForward = null;
			}
		};
	}, [ gate ] );

	const resetGraph = useCallback( () => {
		// Remove every node; an orphan user node has no owner to rebuild it.
		for ( const node of [ ...Core.nodes.values() ] ) {
			node.removeNode();
		}
		// Then bump: each builder tears down and rebuilds off canonical wiring.
		Core.bumpGraphGeneration();
		setStructureDirty( false );
		setUserNames( new Set() );
		// Keep the layout; surface Reset Layout so the user can re-autofit.
		markDirtyRef.current();
	}, [] );

	// The console-minted nodes still on the canvas, one Set while unchanged.
	const userIdsKey = useMemo( () => {
		if ( ! isLocalScope ) {
			return null;
		}
		if ( 0 === userNames.size ) {
			return '';
		}
		return ( nodes ?? [] )
			.map( ( n ) => n.id )
			.filter( ( id ) => userNames.has( id ) )
			.sort()
			.join( '\0' );
	}, [ isLocalScope, nodes, userNames ] );
	const userNodeIds = useMemo( () => {
		if ( null === userIdsKey ) {
			return null;
		}
		return userIdsKey ? new Set( userIdsKey.split( '\0' ) ) : NO_USER_NODES;
	}, [ userIdsKey ] );

	const canResetGraph =
		!! isLocalScope &&
		!! canRebuild &&
		( structureDirty || 0 < ( userNodeIds?.size ?? 0 ) );

	return { structureDirty, resetGraph, canResetGraph, userNodeIds };
}
