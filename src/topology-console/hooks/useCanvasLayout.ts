/**
 * useCanvasLayout — where every node card sits on the schematic canvas, and
 * what of that survives a reload.
 *
 * The canvas draws only the nodes it finds in the position map, so the map has
 * to be complete: this hook seeds it once from `autoLayout` or from a worker
 * topology's server-saved layout, then mutates it on drags, palette drops and
 * tucks for nodes that arrive later. An untouched autoLayout map is laid out
 * again instead when the graph gains a node or an edge it was not laid for. A
 * saved layout of `LAYOUT_AUTO` seeds a fresh autoLayout where a saved map
 * seeds its positions.
 * Positions and the viewport persist to localStorage under one key per scope,
 * which is what makes layout browser state rather than part of the draft
 * document; `LayoutContext` publishes the result to the canvas and never
 * writes it.
 */

import { useCallback, useEffect, useRef, useState } from '@wordpress/element';
import { autoLayout, placeBelow } from '../utils/autoLayout';
import { isRecord } from '../../runtime/message';
import type { Position, ViewportDelta } from '../LayoutContext';
import type { Box } from '@newspack-nodes/shared/utils/keyboardNav';
import type { Wire } from '../utils/autoLayout';

/**
 * The saved layout that is not a map: a fresh autoLayout of the graph on screen.
 * `Layouts_CI_Node::AUTO` is its server twin, matched exactly.
 */
export const LAYOUT_AUTO = 'auto';

/** The graph being laid out: the nodes on the canvas and the edges between them. */
interface Graph {
	nodes: { id: string }[];
	edges: Wire[];
}

/**
 * One scope's layout state.
 *
 * `key` rides along so an effect that started under the previous scope can tell
 * that the scope has moved on and leave the new state alone. `modified` means a
 * person changed this layout: it gates the Reset Layout chip, and it is what
 * makes the browser map outrank a server layout that lands later. Storage keeps
 * `positions`, `viewportDelta`, `modified` and `laidEdges`; the other two are
 * per-mount.
 */
interface LayoutState {
	/** Node id to position, or null before the one-shot init runs. */
	positions: Record< string, Position > | null;
	/** Live viewBox, or null while the canvas autofits. */
	viewport: Box | null;
	/** The viewport as an offset from autofit, which is the durable form. */
	viewportDelta: ViewportDelta | null;
	/** A person moved, dropped or reset something in this scope. */
	modified: boolean;
	/** `edgeKey()` of every edge an autoLayout of this map has covered; null when the record predates it. */
	laidEdges: string[] | null;
	/** The storage key this state was built for. */
	key: string | null;
}

/**
 * The hook's return: the map to draw, the view to draw it through, and the five
 * mutators for the two.
 */
export interface CanvasLayout {
	/** Every node's position, complete because the canvas draws only what it finds here. */
	positions: Record< string, Position >;
	/** Live viewBox, or null while the canvas autofits. */
	viewport: Box | null;
	/** The stored offset from autofit the canvas restores its view from. */
	viewportDelta: ViewportDelta | null;
	/** A person changed this scope's layout, so Reset Layout has something to undo. */
	canReset: boolean;
	/** Commit one card's new position and mark the scope modified. */
	onPositionChange: ( id: string, pos: Position ) => void;
	/** Commit a pan or zoom; the write to storage is debounced. */
	onViewportChange: ( vp: Box | null, delta: ViewportDelta | null ) => void;
	/** Carry an entry and its laid edges over to a renamed node, leaving `modified` alone. */
	renamePosition: ( oldId: string, newId: string ) => void;
	/** Light the Reset Layout chip without moving a card. */
	markDirty: () => void;
	/** Forget the stored layout, so the graph is laid out again. */
	resetLayout: () => void;
}

/**
 * The zero state: nothing placed, no view, nothing to reset.
 *
 * Every fresh state spreads this and adds the scope's key, so `key` is never
 * missing and a stale effect always has something to compare against.
 */
const EMPTY = {
	positions: null,
	viewport: null,
	viewportDelta: null,
	modified: false,
	laidEdges: null,
};

/**
 * Read one scope's stored layout.
 *
 * `viewport` comes back null even for a scope that was panned: the durable form
 * is `viewportDelta`, and `SchematicCanvas` re-derives the live viewBox from it
 * once it knows its first autofit box. Re-deriving is what keeps a restored
 * view fitted after the window, overlay or transcript resized the canvas, and a
 * record carrying no delta simply autofits.
 *
 * @param key The scope's localStorage key.
 * @return The stored layout, or the zero state when nothing is stored,
 * storage refuses, or what it holds does not parse.
 */
function load( key: string | null ): LayoutState {
	// Null key (e.g. untitled draft) is in-memory only — never touch storage.
	if ( ! key ) {
		return { ...EMPTY, key };
	}
	try {
		const raw = window.localStorage.getItem( key );
		if ( ! raw ) {
			return { ...EMPTY, key };
		}
		const p = JSON.parse( raw );
		return {
			positions:
				p && typeof p.positions === 'object' && p.positions
					? sanitizePositions( p.positions )
					: null,
			viewport: null,
			viewportDelta:
				p && p.viewportDelta !== undefined ? p.viewportDelta : null,
			modified: !! ( p && p.modified ),
			laidEdges: p && Array.isArray( p.laidEdges ) ? p.laidEdges : null,
			key,
		};
	} catch ( _e ) {
		return { ...EMPTY, key };
	}
}

/**
 * Write one scope's durable layout: positions, viewport delta, dirty flag and
 * the edges its autoLayout covered.
 *
 * The live viewBox stays out of storage deliberately. Absolute coordinates
 * restore a view that no longer fits once the canvas has been resized, so the
 * offset from autofit is the only viewport form worth keeping.
 *
 * @param key The scope's localStorage key.
 * @param s   The state to write.
 */
function persist( key: string | null, s: LayoutState ) {
	// A null key (untitled draft) is in-memory only — never write storage.
	if ( ! key ) {
		return;
	}
	try {
		window.localStorage.setItem(
			key,
			JSON.stringify( {
				positions: s.positions,
				viewportDelta: s.viewportDelta,
				modified: s.modified,
				laidEdges: s.laidEdges,
			} )
		);
	} catch ( _e ) {
		// localStorage disabled / quota — in-session only.
	}
}

/**
 * Restrict a position map to the nodes currently on the canvas.
 *
 * `placeBelow` anchors on the left-most-then-bottom-most entry it is handed, so
 * an entry left behind by a deleted node would tuck new cards underneath a card
 * that is not on the canvas.
 *
 * @param positions Every position the scope knows.
 * @param nodes     The nodes on the canvas.
 * @return The on-screen subset.
 */
function visiblePositions(
	positions: Record< string, Position >,
	nodes: Graph[ 'nodes' ]
) {
	const out: Record< string, Position > = {};
	for ( const n of nodes ) {
		if ( positions[ n.id ] ) {
			out[ n.id ] = positions[ n.id ];
		}
	}
	return out;
}

/**
 * Complete a server layout so every node on the canvas has a position.
 *
 * A saved layout records the nodes that existed when someone saved it, and the
 * canvas draws only what the map holds. Tucking the rest below the placed cards
 * is what keeps a node added since then visible.
 *
 * @param serverLayout The saved id-to-position map.
 * @param nodes        The nodes on the canvas.
 * @return The completed map.
 */
function materializeServerPositions(
	serverLayout: Record< string, Position >,
	nodes: Graph[ 'nodes' ]
) {
	const positions = { ...serverLayout };
	const visible = visiblePositions( positions, nodes );
	for ( const n of nodes ) {
		if ( ! positions[ n.id ] ) {
			const position = placeBelow( visible );
			positions[ n.id ] = position;
			visible[ n.id ] = position;
		}
	}
	return positions;
}

/**
 * Drop every stored entry that is not a finite `{x, y}` pair.
 *
 * Storage is not trusted input: a NaN coordinate serializes to null, and the
 * stored copy outlives any bug that wrote it. `modified` makes the browser copy
 * beat the server layout, and the one-shot init skips a non-null map, so the
 * card would stay off-graph. Dropping the bad entries lets the tuck re-place
 * them.
 *
 * @param positions The parsed map, unvalidated.
 * @return Only the entries the canvas can draw.
 */
function sanitizePositions( positions: Record< string, unknown > ) {
	const clean: Record< string, Position > = {};
	for ( const [ id, position ] of Object.entries( positions ) ) {
		if ( isPosition( position ) ) {
			clean[ id ] = position;
		}
	}
	return clean;
}

/**
 * Is this value a position the canvas can draw?
 *
 * @param value An entry of a parsed map, unvalidated.
 * @return True for an object carrying finite `x` and `y`.
 */
function isPosition( value: unknown ): value is Position {
	return (
		isRecord( value ) &&
		Number.isFinite( value.x ) &&
		Number.isFinite( value.y )
	);
}

/**
 * Do two maps hold the same ids at the same coordinates?
 *
 * The late-server reconcile asks this to tell an acknowledgement from a
 * conflict: an equal map means the server has caught up with the browser's
 * edits, so the dirty flag clears without a card moving.
 *
 * @param left  One map.
 * @param right The other.
 * @return True when they match entry for entry.
 */
function positionsEqual(
	left: Record< string, Position >,
	right: Record< string, Position >
) {
	const leftIds = Object.keys( left );
	const rightIds = Object.keys( right );
	return (
		leftIds.length === rightIds.length &&
		leftIds.every( ( id ) => {
			const leftPosition = left[ id ];
			const rightPosition = right[ id ];
			return (
				isPosition( leftPosition ) &&
				isPosition( rightPosition ) &&
				leftPosition.x === rightPosition.x &&
				leftPosition.y === rightPosition.y
			);
		} )
	);
}

/**
 * One edge's identity in `laidEdges`: its two ends.
 *
 * @param edge Any edge; only its two ends are read.
 */
const edgeKey = ( edge: Wire ) => `${ edge.from }\n${ edge.to }`;

/**
 * The keys of every edge whose two ends are both on the canvas.
 *
 * @param graph An edge with an end off its `nodes` is left out.
 * @return One `edgeKey()` per drawable edge.
 */
function edgeKeysOf( graph: Graph ) {
	const ids = new Set( graph.nodes.map( ( n ) => n.id ) );
	return graph.edges
		.filter( ( e ) => ids.has( e.from ) && ids.has( e.to ) )
		.map( edgeKey );
}

/**
 * Lay a graph out from scratch, as an id-to-position map.
 *
 * @param graph Laid out whole; no stored position is read.
 * @return Every node's position.
 */
function laidOut( graph: Graph ) {
	const positions: Record< string, Position > = {};
	for ( const n of autoLayout( graph ).nodes ) {
		positions[ n.id ] = n.position;
	}
	return positions;
}

/**
 * Has the graph outgrown this scope's untouched autoLayout map?
 *
 * A node the map does not place, or an edge its autoLayout never covered,
 * leaves the map's columns blind to where that node belongs: tucking it
 * below the left-most column strands an owned Table under unrelated cards,
 * its wire crossing them. A map a person changed is theirs to keep.
 *
 * @param s          The scope's state.
 * @param storageKey The scope's current key.
 * @param graph      The graph on the canvas.
 * @return True when the whole graph is due a fresh layout.
 */
function outgrows( s: LayoutState, storageKey: string | null, graph: Graph ) {
	if ( s.positions === null || s.key !== storageKey || s.modified ) {
		return false;
	}
	const positions = s.positions;
	const laid = new Set( s.laidEdges ?? [] );
	return (
		graph.nodes.some( ( n ) => ! positions[ n.id ] ) ||
		edgeKeysOf( graph ).some( ( key ) => ! laid.has( key ) )
	);
}

/**
 * A graph's structure as one string: its node ids and drawable edges, sorted.
 *
 * Two graphs with one structure lay out alike, so a metadata poll that
 * republishes the same nodes and edges reuses the last autoLayout.
 *
 * @param graph Only its node ids and drawable edges count.
 */
function structureOf( graph: Graph ) {
	return JSON.stringify( [
		graph.nodes.map( ( n ) => n.id ).sort(),
		edgeKeysOf( graph ).sort(),
	] );
}

/**
 * The positions a fresh autoLayout gives the graph, laid once per structure.
 *
 * @param cache The hook's last layout and the structure it was laid for.
 * @param graph The graph on the canvas.
 * @return Every node's position.
 */
function autoPositions(
	cache: {
		current: {
			structure: string | null;
			positions: Record< string, Position > | null;
		};
	},
	graph: Graph
) {
	const structure = structureOf( graph );
	const kept = cache.current;
	if ( kept.structure === structure && kept.positions ) {
		return kept.positions;
	}
	const positions = laidOut( graph );
	cache.current = { structure, positions };
	return positions;
}

/**
 * How long the node set must stop growing before the one-shot layout runs.
 *
 * Nodes stream in a batch at a time and `autoLayout` runs once, so laying out
 * on the first batch would freeze half a topology into positions the rest has
 * to live around. Laying an outgrown map out again waits the same, and so does
 * the fresh layout a saved `LAYOUT_AUTO` asks for whenever the structure
 * changes, so a streaming load moves its cards once rather than per batch.
 */
const LAYOUT_SETTLE_MS = 250;

/**
 * The canvas position map: built once when the complete graph is ready — by
 * `autoLayout`, or from the server layout for a worker topology — then
 * reconciled with a late server layout or mutated by drags, drops and tucks.
 * `autoLayout` runs again through `resetLayout`, or once the graph outgrows an
 * untouched autoLayout map and stops growing for `LAYOUT_SETTLE_MS`; the map
 * then keeps every edge it has covered, so a seed and a live graph that each
 * hold an edge the other lacks lay the canvas out once, not on every load.
 *
 * A saved `LAYOUT_AUTO` is reconciled as a saved map is, its positions being
 * `autoLayout` of the graph on screen. That layout runs once the node set has
 * stopped changing for `LAYOUT_SETTLE_MS`, again whenever the structure
 * changes, and not at all for a poll that republishes the same structure.
 *
 * Dirty browser positions outrank a server layout that arrives afterwards until
 * the two maps agree, at which point the acknowledgement clears the dirty flag
 * without moving a card. Otherwise a fetch landing after a drag would snap
 * every card back to what the server last saved.
 *
 * @param opts The scope, its graph, and the server's saved layout.
 * @return This scope's layout and its mutators.
 */
export function useCanvasLayout( {
	storageKey,
	graph,
	ready,
	serverLayout = null,
}: {
	/** localStorage key, one per scope. Null for an untitled draft, which never persists. */
	storageKey: string | null;
	/** The COMPLETE graph for the scope. */
	graph: Graph;
	/** Graph fully built, and the server fetch resolved for a worker scope. */
	ready: boolean;
	/** The worker topology's saved layout: an id-to-`{x, y}` map, LAYOUT_AUTO, or null when the topology has no saved layout. */
	serverLayout?: Record< string, Position > | typeof LAYOUT_AUTO | null;
} ): CanvasLayout {
	const [ state, setState ] = useState( () => load( storageKey ) );
	const stateRef = useRef( state );
	stateRef.current = state;
	const vpTimer = useRef< ReturnType< typeof setTimeout > | null >( null );
	const settleTimer = useRef< ReturnType< typeof setTimeout > | null >(
		null
	);
	const isAuto = LAYOUT_AUTO === serverLayout;
	const autoLaid = useRef< {
		structure: string | null;
		positions: Record< string, Position > | null;
	} >( { structure: null, positions: null } );
	const hasServerLayout =
		isAuto || ( !! serverLayout && Object.keys( serverLayout ).length > 0 );

	// Reload on scope switch; cancel any pending viewport write.
	useEffect( () => {
		if ( vpTimer.current ) {
			clearTimeout( vpTimer.current );
			vpTimer.current = null;
		}
		setState( load( storageKey ) );
	}, [ storageKey ] );

	// One-shot init / late server reconcile; a concurrent key-change wins.
	useEffect( () => {
		if ( ! ready ) {
			return undefined;
		}
		const nodes = graph?.nodes ?? [];
		if ( nodes.length === 0 ) {
			return undefined;
		}

		const cancelSettle = () => {
			if ( settleTimer.current ) {
				clearTimeout( settleTimer.current );
				settleTimer.current = null;
			}
		};

		// Dirty browser positions win until the complete server map matches.
		const adopt = ( serverPositions: Record< string, Position > ) =>
			setState( ( prev ) => {
				if ( prev.key !== storageKey ) {
					return prev;
				}
				const matches =
					prev.positions !== null &&
					positionsEqual( prev.positions, serverPositions );
				if ( prev.positions !== null && prev.modified && ! matches ) {
					return prev;
				}
				if ( matches ) {
					if ( ! prev.modified ) {
						return prev;
					}
					const acknowledged = { ...prev, modified: false };
					persist( storageKey, acknowledged );
					return acknowledged;
				}
				const next = {
					positions: serverPositions,
					viewport: prev.viewport,
					viewportDelta: prev.viewportDelta,
					modified: false,
					laidEdges: isAuto ? edgeKeysOf( graph ) : null,
					key: storageKey,
				};
				persist( storageKey, next );
				return next;
			} );
		if ( isAuto ) {
			// "auto" lays out once the node set settles, as autoLayout does.
			settleTimer.current = setTimeout( () => {
				settleTimer.current = null;
				adopt( autoPositions( autoLaid, graph ) );
			}, LAYOUT_SETTLE_MS );
			return cancelSettle;
		}
		if ( hasServerLayout ) {
			adopt( materializeServerPositions( serverLayout, nodes ) );
			return undefined;
		}

		// Already initialized for this scope; the effect below handles growth.
		if ( state.positions !== null && state.key === storageKey ) {
			return undefined;
		}

		// No saved layout: wait for the node set to SETTLE, then lay out.
		settleTimer.current = setTimeout( () => {
			settleTimer.current = null;
			setState( ( prev ) => {
				if ( prev.positions !== null || prev.key !== storageKey ) {
					return prev;
				}
				const next = {
					positions: laidOut( graph ),
					viewport: prev.viewport,
					viewportDelta: prev.viewportDelta,
					modified: false,
					laidEdges: edgeKeysOf( graph ),
					key: storageKey,
				};
				persist( storageKey, next );
				return next;
			} );
		}, LAYOUT_SETTLE_MS );
		return cancelSettle;
	}, [
		ready,
		graph,
		serverLayout,
		isAuto,
		hasServerLayout,
		storageKey,
		state.positions,
		state.key,
	] );

	const relayoutDue =
		ready &&
		! hasServerLayout &&
		outgrows( state, storageKey, graph ?? { nodes: [], edges: [] } );

	// New, undropped nodes tuck below the left-most-then-bottom-most node.
	useEffect( () => {
		const nodes = graph?.nodes ?? [];
		// An outgrown untouched map is laid out again once the graph settles.
		if ( relayoutDue ) {
			const timer = setTimeout( () => {
				setState( ( prev ) => {
					if ( ! outgrows( prev, storageKey, graph ) ) {
						return prev;
					}
					const next = {
						...prev,
						positions: { ...prev.positions, ...laidOut( graph ) },
						laidEdges: [
							...new Set( [
								...( prev.laidEdges ?? [] ),
								...edgeKeysOf( graph ),
							] ),
						],
					};
					persist( storageKey, next );
					return next;
				} );
			}, LAYOUT_SETTLE_MS );
			return () => clearTimeout( timer );
		}
		setState( ( prev ) => {
			// Guard a stale-scope run: skip until the reload commits this key.
			if ( prev.positions === null || prev.key !== storageKey ) {
				return prev;
			}
			const positions = { ...prev.positions };
			const visible = visiblePositions( positions, nodes );
			let changed = false;
			for ( const n of nodes ) {
				if ( ! positions[ n.id ] ) {
					const pos = placeBelow( visible );
					positions[ n.id ] = pos;
					visible[ n.id ] = pos;
					changed = true;
				}
			}
			if ( ! changed ) {
				return prev;
			}
			// Externally-added node tucked is NOT a user mod — keep the flag.
			const next = { ...prev, positions };
			persist( storageKey, next );
			return next;
		} );
		return undefined;
	}, [ graph, storageKey, state.key, relayoutDue ] );

	const onPositionChange = useCallback(
		( id: string, pos: Position ) => {
			setState( ( prev ) => {
				const next = {
					...prev,
					positions: {
						...( prev.positions || {} ),
						[ id ]: { x: pos.x, y: pos.y },
					},
					modified: true,
				};
				persist( storageKey, next );
				return next;
			} );
		},
		[ storageKey ]
	);

	// Debounced 200ms: state keeps the viewBox, storage keeps the delta.
	const onViewportChange = useCallback(
		( vp: Box | null, delta: ViewportDelta | null ) => {
			setState( ( prev ) => ( {
				...prev,
				viewport: vp,
				viewportDelta: delta,
			} ) );
			if ( vpTimer.current ) {
				clearTimeout( vpTimer.current );
			}
			vpTimer.current = setTimeout( () => {
				persist( storageKey, stateRef.current );
			}, 200 );
		},
		[ storageKey ]
	);

	// A rename moves no card, so `modified` stays and the laid edges follow.
	const renamePosition = useCallback(
		( oldId: string, newId: string ) => {
			setState( ( prev ) => {
				if ( ! prev.positions || ! prev.positions[ oldId ] ) {
					return prev;
				}
				const positions = { ...prev.positions };
				positions[ newId ] = positions[ oldId ];
				delete positions[ oldId ];
				const renamed = ( id: string ) => ( id === oldId ? newId : id );
				const laidEdges =
					prev.laidEdges &&
					prev.laidEdges.map( ( key ) => {
						const [ from, to ] = key.split( '\n' );
						return edgeKey( {
							from: renamed( from ),
							to: renamed( to ),
						} );
					} );
				const next = { ...prev, positions, laidEdges };
				persist( storageKey, next );
				return next;
			} );
		},
		[ storageKey ]
	);

	// Surface the Reset Layout chip without moving anything (e.g. Reset Graph).
	const markDirty = useCallback( () => {
		setState( ( prev ) => {
			if ( prev.positions === null || prev.modified ) {
				return prev;
			}
			const next = { ...prev, modified: true };
			persist( storageKey, next );
			return next;
		} );
	}, [ storageKey ] );

	// Wipe the scope's storage; the init effect lays the graph out again.
	const resetLayout = useCallback( () => {
		if ( vpTimer.current ) {
			clearTimeout( vpTimer.current );
			vpTimer.current = null;
		}
		setState( { ...EMPTY, key: storageKey } );
		if ( ! storageKey ) {
			return;
		}
		try {
			window.localStorage.removeItem( storageKey );
		} catch ( _e ) {
			// localStorage disabled — in-session only.
		}
	}, [ storageKey ] );

	// Unmount drops a viewport write still inside the debounce window.
	useEffect(
		() => () => {
			if ( vpTimer.current ) {
				clearTimeout( vpTimer.current );
			}
		},
		[]
	);

	return {
		positions: state.positions || {},
		viewport: state.viewport,
		viewportDelta: state.viewportDelta,
		canReset: state.modified,
		onPositionChange,
		onViewportChange,
		renamePosition,
		markDirty,
		resetLayout,
	};
}
