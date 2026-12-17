/**
 * The console's graph as the shared ForceGraph takes it: nodes, lines and
 * nested groups, with the classes that say what each one is and what the
 * selection and the hover make of it.
 *
 * What lights is what lights in Tachikoma's visualizer. A node lights while
 * its own rate is above zero; a sink line, while the rate of its source is; a
 * target or a registration line, while the rates of both ends are; a patron
 * line, while the rate of the sidecar is. Port flags play no part.
 *
 * A target or a registration line takes the lower rate of its ends, so a node
 * that folds many messages into few draws no line busier than its target. A
 * node that counts what it emits, not what it is sent, draws its lines thin.
 *
 * Every node is a rect holding its name, and under it the message rate it
 * holds while above zero, written out whole and grouped; a draft's nodes hold
 * no rate. No rate resizes a rect.
 *
 * Every class, for the console's stylesheet to paint:
 *
 * | On    | Class             | Meaning                                         |
 * |-------|-------------------|-------------------------------------------------|
 * | Node  | `is-idle`         | Live, at rate zero and without focus.           |
 * | Node  | `is-drift`        | Runtime drift.                                  |
 * | Node  | `is-owner`        | A target line leaves it.                        |
 * | Node  | `is-lit`          | In the hull in focus.                           |
 * | Node  | `is-dimmed`       | Another node is hovered, or it is off the hull. |
 * | Line  | `is-target`       | An edge to a target.                            |
 * | Line  | `is-virtual`      | A target that a command argument names.         |
 * | Line  | `is-registration` | An edge to an event's listener.                 |
 * | Line  | `is-sink`         | A node's sink.                                  |
 * | Line  | `is-patron`       | A sidecar and its patron.                       |
 * | Line  | `is-touched`      | Ends at the hovered node, else the selected.    |
 * | Line  | `is-lit`          | Both ends are in the hull in focus.             |
 * | Line  | `is-dimmed`       | The hovered node or the hull in focus lacks it. |
 * | Group | `is-hull-1` … `6` | Its color, as the schematic paints its hull.    |
 *
 * A line wears one of the five kinds. The hull in focus is the hovered one,
 * else the selected one. The component adds `is-live`, `is-pressable`,
 * `is-selected` and `is-hovered` itself.
 */

import { classes } from '@newspack-nodes/shared/components/Modal';
import { formatGroupedCount } from '@newspack-nodes/shared/utils/formatters';
import names from '../../runtime/reserved-node-names.json';
import { headOf } from '../../runtime/metadata-node';
import { targetsOf } from '../../runtime/node';
import { edgeHasConnectRole } from './consoleGraph';
import { hullColorIndex } from './hullColor';
import type {
	GraphGroup,
	GraphLink,
	GraphNode,
} from '@newspack-nodes/shared/forceGraph/model';
import type {
	MetadataGraphEdge,
	MetadataGraphNode,
} from '../../runtime/metadata-node';
import type { CanvasGraph } from './consoleGraph';
import type { IncludeNode } from '../components/IncludeTree';

/** Pixels between its ends' edges a sidecar's line pulls them to. */
const SIDECAR_GAP = 10;

/** What a sidecar's label is drawn at. */
const SIDECAR_SCALE = 0.8;

/** What each node carries, to spread a hull of hundreds; -1000 is the shared one. */
const CHARGE = -2500;

/** An include's hull. */
export interface Hull {
	/** Its name. */
	include: string;
	/** Its deepest occurrence in the tree, 1 at the top. */
	depth: number;
	/** The nodes it provides. */
	nodeIds: string[];
}

/** A node of the console's graph, as far as the force graph reads it. */
type Body = Pick< MetadataGraphNode, 'id' | 'class' > &
	Partial< Pick< MetadataGraphNode, 'sink' | 'sidecars' | 'target' > >;

/** A canvas graph as the force graph reads it: edges, and nodes as bodies. */
export type ForceGraphInput = Pick< CanvasGraph, 'edges' > & { nodes: Body[] };

/** The canvas state that classes read. */
interface CanvasState {
	/** The selected canvas node. */
	selectedId: string | null;
	/** The sidecar shown in its place. */
	sidecar: string | null;
	/** The hovered node. */
	hoveredId: string | null;
	/** The hovered include. */
	hoveredHull: string | null;
	/** The selected include. */
	selectedHull: string | null;
	/** Drifted nodes; null without drift information. */
	driftIds: Set< string > | null;
	/** Whether the graph is a draft. */
	editMode: boolean;
}

type Patrons = Map< string, { root: string; owner: string } >;

/**
 * The canvas node a drawn node belongs to: for a sidecar, the one at the root
 * of its chain; for any other, itself.
 *
 * @param patronOf Each sidecar's patron.
 * @param id       A drawn node, sidecar or not.
 * @return The canvas node.
 */
const rootOf = ( patronOf: Patrons, id: string ) =>
	patronOf.get( id )?.root ?? id;

/**
 * The hulls' places in the include tree. A parent is taken only at its own
 * deepest occurrence, so it lies shallower than its child and no chain of
 * parents can close.
 *
 * @param hulls Each with the deepest depth its include reaches.
 * @param tree  The include tree.
 * @return The hull around each, and the order the tree first names them in.
 */
const placesOf = ( hulls: Hull[], tree: IncludeNode ) => {
	const depthOf = new Map( hulls.map( ( h ) => [ h.include, h.depth ] ) );
	const parentOf = new Map< string, string | null >();
	const rankOf = new Map< string, number >();
	const walk = (
		level: IncludeNode,
		depth: number,
		parent: string | null
	) => {
		for ( const [ name, subtree ] of Object.entries( level ) ) {
			const isDeepest = depthOf.get( name ) === depth;
			if ( ! rankOf.has( name ) ) {
				rankOf.set( name, rankOf.size );
			}
			if ( isDeepest && ! parentOf.has( name ) ) {
				parentOf.set( name, parent );
			}
			walk( subtree, depth + 1, isDeepest ? name : parent );
		}
	};
	walk( tree, 1, null );
	return { parentOf, rankOf };
};

/**
 * The hulls as groups.
 *
 * @param hulls    In the order the groups come back.
 * @param parentOf The hull around each.
 * @return One group for each hull, in order.
 */
const groupsUnder = (
	hulls: Hull[],
	parentOf: Map< string, string | null >
): GraphGroup[] =>
	hulls.map( ( { include } ) => ( {
		id: include,
		label: include,
		parent: parentOf.get( include ),
		className: `is-hull-${ 1 + hullColorIndex( include ) }`,
	} ) );

/**
 * The include each node sits in: its deepest, and of several at one depth the
 * first the tree names.
 *
 * @param hulls  Each with its depth and the nodes it provides.
 * @param rankOf The order the tree names them in.
 * @return Include by node.
 */
const seatsOf = ( hulls: Hull[], rankOf: Map< string, number > ) => {
	const seats = new Map< string, string >();
	// A hull the tree does not name ranks level with every other.
	const byRank = ( a: Hull, b: Hull ) => {
		const ra = rankOf.get( a.include );
		const rb = rankOf.get( b.include );
		return undefined === ra || undefined === rb ? 0 : rb - ra;
	};
	const innermostLast = [ ...hulls ].sort(
		( a, b ) => a.depth - b.depth || byRank( a, b )
	);
	for ( const { include, nodeIds } of innermostLast ) {
		nodeIds.forEach( ( id ) => seats.set( id, include ) );
	}
	return seats;
};

/**
 * The graph's nodes, then every sidecar they list at any depth, then with
 * `showSinks` the interpreter nearly every node sinks into, which the layout
 * holds at the centre of the canvas.
 *
 * @param nodes     The graph's nodes.
 * @param rows      The polled rows; absent draws the graph's nodes alone.
 * @param showSinks Whether sinks are drawn.
 * @return Nodes by name, and for each sidecar the node owning it and the canvas node at the root of its chain.
 */
const bodiesOf = (
	nodes: Body[],
	rows: Body[] | undefined,
	showSinks: boolean
) => {
	const bodies = new Map< string, Body >(
		nodes.map( ( node ) => [ node.id, node ] )
	);
	const patronOf: Patrons = new Map();
	if ( ! rows ) {
		return { bodies, patronOf };
	}
	const rowOf = new Map< string, Body >(
		rows.map( ( row ) => [ row.id, row ] )
	);
	// A Map iterates what the walk adds, each once: breadth first.
	for ( const [ owner, body ] of bodies ) {
		const { sidecars = [] } = rowOf.get( owner ) ?? body;
		const root = rootOf( patronOf, owner );
		for ( const { name, class: shellName } of sidecars ) {
			if ( ! bodies.has( name ) ) {
				const unpolled = { id: name, class: shellName };
				bodies.set( name, rowOf.get( name ) ?? unpolled );
				patronOf.set( name, { root, owner } );
			}
		}
	}
	const interpreter = rowOf.get( names.COMMAND_INTERPRETER );
	if ( showSinks && interpreter ) {
		bodies.set( interpreter.id, interpreter );
	}
	return { bodies, patronOf };
};

/**
 * An edge's ends in one key. A node name cannot hold a `/`.
 *
 * @param edge Any edge; only its ends are read.
 * @return `<from>/<to>`.
 */
const pathOf = ( { from, to }: MetadataGraphEdge ) => `${ from }/${ to }`;

/**
 * The id of the line an edge to a target draws.
 *
 * @param edge An edge to a target, neither a registration nor an edge from a patron.
 * @return The id.
 */
export const targetLinkId = ( edge: MetadataGraphEdge ) =>
	`target:${ pathOf( edge ) }`;

/**
 * The pairs a connection joins, and those whose target a command argument
 * names. A pair in both draws the line of its connection.
 *
 * @param edges The edges drawn.
 * @return Their paths.
 */
const pairsOf = ( edges: MetadataGraphEdge[] ) => {
	const connected = new Set< string >();
	const named = new Set< string >();
	for ( const edge of edges ) {
		if ( edge.virtual ) {
			named.add( pathOf( edge ) );
		} else if ( ! edge.registration && edgeHasConnectRole( edge ) ) {
			connected.add( pathOf( edge ) );
		}
	}
	return { connected, named };
};

/**
 * The paths from a patron to a target its sidecar writes to and its own
 * `target` does not name. The patron lists such a target so that a view
 * without sidecars joins it to something. The row does not say who writes to
 * a listed target, so a patron that writes there too loses its line.
 *
 * @param edges    The edges drawn.
 * @param bodies   Every node drawn.
 * @param patronOf Each sidecar's patron.
 * @return Their paths.
 */
const borrowedOf = (
	edges: MetadataGraphEdge[],
	bodies: Map< string, Body >,
	patronOf: Patrons
) => {
	const borrowed = new Set< string >();
	for ( const { from, to, registration } of edges ) {
		let owner = registration ? undefined : patronOf.get( from )?.owner;
		while ( undefined !== owner ) {
			const own = targetsOf( bodies.get( owner ) ).map( headOf );
			if ( ! own.includes( to ) ) {
				borrowed.add( pathOf( { from: owner, to } ) );
			}
			owner = patronOf.get( owner )?.owner;
		}
	}
	return borrowed;
};

/**
 * A rate above zero written out whole and grouped; one under half a message
 * reads `<1/s`, never `0/s`, so a live node's text still says it has traffic.
 *
 * @param rate Messages per second.
 * @return The rate's text.
 */
const rateText = ( rate: number ) =>
	rate < 0.5 ? '<1/s' : `${ formatGroupedCount( Math.round( rate ) ) }/s`;

/**
 * What the state makes of a node and of a line.
 *
 * @param state    The canvas state.
 * @param hulls    Searched for the one in focus.
 * @param patronOf Each sidecar's patron.
 * @param rateOf   A node's rate, undefined in a draft.
 * @return Their classes.
 */
const classesUnder = (
	state: CanvasState,
	hulls: Hull[],
	patronOf: Patrons,
	rateOf: ( id: string ) => number | undefined
) => {
	const { selectedId, hoveredId, driftIds } = state;
	const focused = state.hoveredHull ?? state.selectedHull;
	const hull = hulls.find( ( { include } ) => include === focused );
	const members = hull && new Set( hull.nodeIds );
	const isLit = ( id: string ) => !! members?.has( rootOf( patronOf, id ) );
	const touchedBy = hoveredId ?? selectedId;
	const isDimmed = ( hovered: boolean, lit: boolean ) =>
		( !! hoveredId && ! hovered ) || ( !! hull && ! lit );

	return {
		node: ( id: string ) => {
			const lit = isLit( id );
			const hovered = id === hoveredId;
			const hasFocus = lit || hovered || id === selectedId;
			return classes(
				0 === rateOf( id ) && ! hasFocus && 'is-idle',
				driftIds?.has( id ) && 'is-drift',
				lit && 'is-lit',
				isDimmed( hovered, lit ) && 'is-dimmed'
			);
		},
		line: ( kind: string, source: string, target: string ) => {
			const lit = isLit( source ) && isLit( target );
			const touched = source === touchedBy || target === touchedBy;
			return classes(
				`is-${ kind }`,
				touched && 'is-touched',
				lit && 'is-lit',
				isDimmed( touched, lit ) && 'is-dimmed'
			);
		},
	};
};

/**
 * Where the hulls stand: the includes as groups, each nested under the include
 * around its deepest occurrence, skipping one without a hull, and the include
 * each node sits in.
 *
 * @param hulls Every include drawn, with its depth and the nodes it provides.
 * @param tree  The include tree.
 * @return One group for each hull, in order, and include by node.
 */
export const placeHulls = ( hulls: Hull[], tree: IncludeNode ) => {
	const { parentOf, rankOf } = placesOf( hulls, tree );
	return {
		groups: groupsUnder( hulls, parentOf ),
		seats: seatsOf( hulls, rankOf ),
	};
};

/**
 * The console's graph, for the ForceGraph.
 *
 * An edge between a sidecar and its patron folds into their patron line,
 * which takes its direction, and of a registration the event. A target
 * that a sidecar writes to and its patron's own `target` does not name draws
 * the sidecar's line alone. Edges that collapse on one pair draw one line,
 * virtual where the pair is not connected.
 * The line of a connection alone takes a press.
 *
 * @param options What to draw.
 * @return The props, each sidecar's patron, and what is selected: the sidecar shown when it is drawn, else the canvas node.
 */
export const toForceGraph = ( {
	graph,
	rows,
	hulls,
	seats,
	showSinks,
	rateOf,
	state,
}: {
	/** The graph on the canvas. */
	graph: ForceGraphInput;
	/** The `dump_metadata -s` graph, or null before it answers. */
	rows: ForceGraphInput | null;
	hulls: Hull[];
	/** The include each node sits in, as `placeHulls` answers. */
	seats: Map< string, string >;
	/** Whether to draw sinks. */
	showSinks: boolean;
	/** A node's messages a second. */
	rateOf: ( id: string ) => number;
	/** The canvas state. */
	state: CanvasState;
} ): {
	nodes: GraphNode[];
	links: GraphLink[];
	patronOf: Patrons;
	selectedId: string | null;
} => {
	const polled = state.editMode ? null : rows;
	const liveRate = state.editMode ? () => undefined : rateOf;
	const { bodies, patronOf } = bodiesOf(
		graph.nodes,
		polled?.nodes,
		showSinks
	);
	// The graph holds the edges of its own nodes, so the rows add the rest.
	const edges = graph.edges.concat(
		( polled?.edges ?? [] ).filter(
			( { from } ) =>
				patronOf.has( from ) || names.COMMAND_INTERPRETER === from
		)
	);
	const { connected, named } = pairsOf( edges );
	const borrowed = borrowedOf( edges, bodies, patronOf );
	const selectedId =
		null !== state.sidecar && bodies.has( state.sidecar )
			? state.sidecar
			: state.selectedId;
	const classOf = classesUnder(
		{ ...state, selectedId },
		hulls,
		patronOf,
		liveRate
	);

	const links = new Map< string, GraphLink >();
	// A node a target line leaves owns it, as the visualizer colors one.
	const owners = new Set< string >();
	const draw = (
		id: string,
		kind: string,
		source: string,
		target: string,
		rest: Partial< GraphLink >
	) => {
		if (
			bodies.has( source ) &&
			bodies.has( target ) &&
			! links.has( id )
		) {
			const className = classOf.line( kind, source, target );
			links.set( id, {
				id,
				source,
				target,
				className,
				pressable: false,
				...rest,
			} );
		}
	};
	const drawPatron = (
		sidecar: string,
		source: string,
		target: string,
		directed: boolean
	) =>
		draw( `patron:${ sidecar }`, 'patron', source, target, {
			rate: liveRate( sidecar ),
			directed,
			gap: SIDECAR_GAP,
			tight: true,
		} );
	const eventsOf = new Map< string, Set< string > >();
	const fold = ( sidecar: string, edge: MetadataGraphEdge ) => {
		const { from, to, event } = edge;
		drawPatron( sidecar, from, to, true );
		const line = links.get( `patron:${ sidecar }` );
		if ( event ) {
			if ( ! line ) {
				throw new Error( 'forceGraphModel: patron line missing' );
			}
			const events = eventsOf.get( sidecar ) ?? new Set();
			eventsOf.set( sidecar, events.add( event ) );
			line.title = [ ...events ].join( ', ' );
		}
	};
	const owns = ( owner: string, id: string ) =>
		patronOf.get( id )?.owner === owner;
	/** @param edge The edge to draw. */
	const drawEdge = ( edge: MetadataGraphEdge ) => {
		const { from, to, registration, event } = edge;
		const rate = state.editMode
			? undefined
			: Math.min( rateOf( from ), rateOf( to ) );
		const path = pathOf( edge );
		if ( owns( to, from ) ) {
			fold( from, edge );
		} else if ( owns( from, to ) ) {
			fold( to, edge );
		} else if ( registration ) {
			draw(
				`registration:${ path }/${ event }`,
				'registration',
				from,
				to,
				{
					rate,
					directed: true,
					title: event,
				}
			);
		} else if ( ! borrowed.has( path ) ) {
			const pressable = connected.has( path );
			const isVirtual = ! pressable && named.has( path );
			const kind = isVirtual ? 'virtual' : 'target';
			const id = targetLinkId( edge );
			draw( id, kind, from, to, {
				rate,
				directed: true,
				curved: true,
				pressable,
			} );
			if ( links.has( id ) ) {
				owners.add( from );
			}
		}
	};

	edges.forEach( drawEdge );
	for ( const [ sidecar, { owner } ] of patronOf ) {
		drawPatron( sidecar, sidecar, owner, false );
	}
	if ( showSinks ) {
		for ( const { id, sink } of bodies.values() ) {
			// An unpolled sidecar has no sink to draw.
			if ( undefined === sink ) {
				continue;
			}
			draw( `sink:${ id }/${ sink }`, 'sink', id, sink, {
				rate: liveRate( id ),
				directed: true,
				loose: true,
			} );
		}
	}

	const drawn = [ ...bodies.values() ].map( ( body ) => {
		const rate = liveRate( body.id );
		const detail = rate ? rateText( rate ) : undefined;
		return { ...body, rate, detail };
	} );

	return {
		nodes: drawn.map( ( { id, class: shellName, rate, detail } ) => ( {
			id,
			label: id,
			title: shellName,
			group: seats.get( rootOf( patronOf, id ) ),
			className: classes(
				classOf.node( id ),
				owners.has( id ) && 'is-owner'
			),
			rate,
			detail,
			scale: patronOf.has( id ) ? SIDECAR_SCALE : 1,
			center: names.COMMAND_INTERPRETER === id,
			charge: CHARGE,
		} ) ),
		links: [ ...links.values() ],
		patronOf,
		selectedId,
	};
};
