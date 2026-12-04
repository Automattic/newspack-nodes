/**
 * The palette dock: the source end of every add-a-node gesture on the
 * schematic canvas, mounted by the topology console and by the debug overlay's
 * inspector tab.
 *
 * The drag runs on pointer events rather than native HTML5 drag-and-drop,
 * which never initiates from these tiles in Firefox. A pointer-down arms a
 * ghost that follows the cursor, and a pointer-up over the canvas SVG projects
 * the cursor into SVG space and hands the consumer that point, so a dropped
 * node lands where the operator let go.
 */

import { useRef, useState } from '@wordpress/element';
import { __ } from '@wordpress/i18n';
import { SearchControl } from '@wordpress/components';
import {
	NODE_W,
	NODE_H,
	NodeCard,
	NodeCardDefs,
	PORT_R,
	useCardSurface,
} from './NodeCard';
import { useCatalog } from '../CatalogContext';
import { useChrome } from '../ChromeContext';
import type { PointerEvent } from 'react';
import type { ClassEntry } from '../hooks/useCatalogs';
import type { TopologyListing } from '@newspack-nodes/shared/utils/topologyDump';

/** A class dropped on the canvas, x/y already projected into SVG space. */
export interface NodeDrop {
	shellName: string;
	x: number;
	y: number;
}

/** A topology dropped on the canvas, to be included. */
export interface TopologyDrop {
	name: string;
	x: number;
	y: number;
}

/** The drag in flight: what was picked up, by name. */
interface Drag {
	kind: 'node' | 'topology';
	name: string;
}

/** What follows the cursor: a node card, or a topology's hull blob. */
type Ghost =
	| {
			kind: 'node';
			shellName: string;
			acceptsFill: boolean;
			hasTarget: boolean;
			x: number;
			y: number;
	  }
	| { kind: 'topology'; name: string; x: number; y: number };

/** A pointer event on a palette tile. */
type TilePointerEvent = PointerEvent< HTMLDivElement >;

/**
 * Categories the catalog carries that the palette must never offer.
 *
 * A Service CI is mounted on `newspack_nodes/request_graph_ready`, never
 * declared in TSL, so a tile for one would drop a node that a topology cannot
 * build, and a `Hidden` class is one another node builds, such as a broker's
 * reader. Those entries still belong in the catalog, because the inspector
 * reads the same list for a selected node's commands and arguments — which is why
 * the refusal sits here rather than in the `classes dump` command.
 */
const NON_DRAGGABLE_CATEGORIES = new Set( [ 'Service', 'Remote', 'Hidden' ] );

/**
 * Buckets the class list into one group per category.
 *
 * Categories come out in the order they first appear, which the catalog's
 * `[category, shell_name]` sort makes alphabetical; each bucket is sorted by
 * shell name, so a tile's position never depends on the order the entries
 * arrived in.
 *
 * @param classes Class-catalog entries, each carrying `category` and
 *                `shell_name`.
 * @return Class entries keyed by category, sorted within each group.
 */
function groupByCategory( classes: readonly ClassEntry[] ) {
	const out: Record< string, ClassEntry[] > = {};
	for ( const c of classes ) {
		( out[ c.category ] ||= [] ).push( c );
	}
	for ( const cat of Object.keys( out ) ) {
		out[ cat ].sort( ( a, b ) =>
			a.shell_name.localeCompare( b.shell_name )
		);
	}
	return out;
}

/**
 * Every topology `name` includes, directly or through another include.
 *
 * The palette asks this to refuse a drag that would form a cycle, so it walks
 * the whole `topologies dump` DAG rather than the filtered tiles. `seen`
 * doubles as the visited set: an include chain that loops back terminates
 * instead of recursing forever.
 *
 * @param name   Topology whose closure to compute.
 * @param byName Topology name to its list entry.
 * @param seen   Accumulator the recursion threads through.
 * @return Every topology transitively included by `name`.
 */
function includeClosure(
	name: string,
	byName: Map< string, Pick< TopologyListing, 'includes' > >,
	seen = new Set< string >()
) {
	for ( const child of byName.get( name )?.includes || [] ) {
		if ( seen.has( child ) ) {
			continue;
		}
		seen.add( child );
		includeClosure( child, byName, seen );
	}
	return seen;
}

/**
 * Renders the dock: a filter box over the node classes the catalog registers,
 * grouped by category, plus — in edit mode — the topologies that can be dragged
 * in as includes. Catalog data comes from CatalogContext and the collapse state
 * from ChromeContext; only the drop callbacks come from the consumer.
 *
 * @param props The fetch state, the edit-mode inputs, and the drop callbacks.
 * @return The palette dock.
 */
export default function Palette( {
	loading = false,
	onDropNode,
	editMode = false,
	currentTopology = '',
	declaredIncludes = [],
	onDropTopology,
}: {
	/**
	 * Catalog fetch is in flight; the dock shows a placeholder until classes
	 * arrive. Default false.
	 */
	loading?: boolean;
	/** A class dropped on the canvas. */
	onDropNode?: ( drop: NodeDrop ) => void;
	/** Render the draggable Topologies section. Default false. */
	editMode?: boolean;
	/**
	 * The topology being edited; it and any topology whose include closure
	 * reaches it are undraggable, since either would form a cycle.
	 */
	currentTopology?: string;
	/** Topologies the draft already includes; their tiles are disabled. */
	declaredIncludes?: string[];
	/** A topology dropped on the canvas, to be included. */
	onDropTopology?: ( drop: TopologyDrop ) => void;
} ) {
	const { classes, topologies } = useCatalog();
	const { paletteCollapsed: collapsed, onPaletteToggle: onToggle } =
		useChrome();
	// Ghost is render state; the ref carries the in-flight drag identity.
	const [ ghost, setGhost ] = useState< Ghost | null >( null );
	const surface = useCardSurface();
	const dragRef = useRef< Drag | null >( null );
	// Case-insensitive filter over shell name + description; empty = full list.
	const [ query, setQuery ] = useState( '' );

	// accepts_fill/has_target default true; glyph marks only an ABSENT port.
	const acceptsFillOf = ( c: ClassEntry ) => c.accepts_fill !== false;
	const hasTargetOf = ( c: ClassEntry ) => c.has_target !== false;
	const fansOut = ( c: ClassEntry ) => true === c.fans_out;
	const glyphClass = (
		acceptsFill: boolean,
		hasTarget: boolean,
		fanOut: boolean
	) =>
		`topology-palette__glyph${
			acceptsFill ? '' : ' topology-palette__glyph--no-in'
		}${ hasTarget ? '' : ' topology-palette__glyph--no-out' }${
			fanOut ? ' topology-palette__glyph--fanout' : ''
		}`;

	const onItemPointerDown = ( e: TilePointerEvent, c: ClassEntry ) => {
		e.preventDefault();
		try {
			e.currentTarget.setPointerCapture( e.pointerId );
		} catch {
			// jsdom / browsers without pointer capture — drag still works.
		}
		dragRef.current = { kind: 'node', name: c.shell_name };
		setGhost( {
			kind: 'node',
			shellName: c.shell_name,
			acceptsFill: acceptsFillOf( c ),
			hasTarget: hasTargetOf( c ),
			x: e.clientX,
			y: e.clientY,
		} );
	};

	const onTopologyPointerDown = (
		e: TilePointerEvent,
		t: TopologyListing
	) => {
		e.preventDefault();
		try {
			e.currentTarget.setPointerCapture( e.pointerId );
		} catch {
			// jsdom / browsers without pointer capture — drag still works.
		}
		dragRef.current = { kind: 'topology', name: t.name };
		setGhost( {
			kind: 'topology',
			name: t.name,
			x: e.clientX,
			y: e.clientY,
		} );
	};

	const onItemPointerMove = ( e: TilePointerEvent ) => {
		setGhost( ( prev ) =>
			prev ? { ...prev, x: e.clientX, y: e.clientY } : prev
		);
	};

	const onItemPointerUp = ( e: TilePointerEvent ) => {
		const drag = dragRef.current;
		dragRef.current = null;
		setGhost( null );
		if ( drag ) {
			dropAt( drag, e.clientX, e.clientY );
		}
	};

	const onItemPointerCancel = () => {
		dragRef.current = null;
		setGhost( null );
	};

	// Project cursor onto the canvas SVG (ghost is pointer-events:none).
	const dropAt = (
		{ kind, name }: Drag,
		clientX: number,
		clientY: number
	) => {
		const target = document.elementFromPoint( clientX, clientY );
		const svg =
			target &&
			target.closest &&
			target.closest< SVGSVGElement >( 'svg.topology-canvas-svg' );
		const onDrop =
			kind === 'topology'
				? onDropTopology &&
				  ( ( x: number, y: number ) =>
						onDropTopology( { name, x, y } ) )
				: onDropNode &&
				  ( ( x: number, y: number ) =>
						onDropNode( { shellName: name, x, y } ) );
		if ( ! svg || ! svg.createSVGPoint || ! onDrop ) {
			return;
		}
		const pt = svg.createSVGPoint();
		pt.x = clientX;
		pt.y = clientY;
		const ctm = svg.getScreenCTM();
		if ( ! ctm ) {
			return;
		}
		const local = pt.matrixTransform( ctm.inverse() );
		onDrop( local.x, local.y );
	};
	// One toggle box for both states; glyph + labels flip on `collapsed`.
	const toggleLabel = collapsed
		? __( 'Expand palette', 'newspack-nodes' )
		: __( 'Collapse palette', 'newspack-nodes' );
	const toggle = onToggle && (
		<button
			type="button"
			className="newspack-nodes-rail-toggle topology-palette__toggle"
			onClick={ onToggle }
			aria-label={ toggleLabel }
			aria-expanded={ ! collapsed }
			title={ toggleLabel }
		>
			{ collapsed ? '›' : '‹' }
		</button>
	);
	// Collapsed: dock is a slim rail with only the expand chevron, no aside.
	if ( collapsed ) {
		return (
			<div className="topology-palette-dock topology-palette-dock--collapsed">
				{ toggle }
			</div>
		);
	}
	if ( loading && ! classes.length ) {
		return (
			<div className="topology-palette-dock">
				{ toggle }
				<aside className="topology-palette">
					<div className="newspack-nodes-status topology-palette__footer">
						Loading…
					</div>
				</aside>
			</div>
		);
	}
	const draggable = classes.filter(
		( c ) => ! NON_DRAGGABLE_CATEGORIES.has( c.category )
	);
	// Footer count is the catalog total (registered), not the filtered view.
	const total = draggable.length;
	const q = query.trim().toLowerCase();
	const matches = q
		? draggable.filter(
				( c ) =>
					c.shell_name.toLowerCase().includes( q ) ||
					( c.description || '' ).toLowerCase().includes( q )
		  )
		: draggable;
	const grouped = groupByCategory( matches );
	// Filter the tiles too; byName keeps the full DAG for cycle detection.
	const shownTopologies = q
		? topologies.filter( ( t ) => t.name.toLowerCase().includes( q ) )
		: topologies;
	const byName = new Map( topologies.map( ( t ) => [ t.name, t ] ) );

	return (
		<div className="topology-palette-dock">
			{ toggle }
			<aside className="topology-palette">
				<SearchControl
					size="compact"
					value={ query }
					onChange={ setQuery }
					placeholder="Filter nodes…"
					label="Filter node classes"
				/>
				{ editMode && shownTopologies.length > 0 && (
					<div className="topology-palette__section">
						<h3 className="topology-palette__group">Topologies</h3>
						{ shownTopologies.map( ( t ) => {
							const disabled =
								t.name === currentTopology ||
								declaredIncludes.includes( t.name ) ||
								includeClosure( t.name, byName ).has(
									currentTopology
								);
							return (
								<div
									key={ t.name }
									data-testid={ `palette-topology-${ t.name }` }
									className={ `topology-palette__item topology-palette__item--topology${
										disabled ? ' is-disabled' : ''
									}` }
									title={
										disabled
											? 'Would form a cycle, or is already included'
											: `include ${ t.name }`
									}
									onPointerDown={ ( e ) =>
										disabled
											? undefined
											: onTopologyPointerDown( e, t )
									}
									onPointerMove={ onItemPointerMove }
									onPointerUp={ onItemPointerUp }
									onPointerCancel={ onItemPointerCancel }
								>
									<div className="topology-palette__hull-glyph" />
									<div className="topology-palette__name">
										{ t.name }
									</div>
								</div>
							);
						} ) }
					</div>
				) }
				{ Object.entries( grouped ).map( ( [ group, items ] ) => (
					<div key={ group } className="topology-palette__section">
						<h3 className="topology-palette__group">{ group }</h3>
						{ items.map( ( c ) => (
							<div
								key={ c.shell_name }
								className={ `topology-palette__item topology-palette__item--${ c.shell_name.toLowerCase() }` }
								data-shell-name={ c.shell_name }
								title={ c.description || '' }
								onPointerDown={ ( e ) =>
									onItemPointerDown( e, c )
								}
								onPointerMove={ onItemPointerMove }
								onPointerUp={ onItemPointerUp }
								onPointerCancel={ onItemPointerCancel }
							>
								<div
									className={ glyphClass(
										acceptsFillOf( c ),
										hasTargetOf( c ),
										fansOut( c )
									) }
								/>
								<div className="topology-palette__name">
									{ c.shell_name }
								</div>
							</div>
						) ) }
					</div>
				) ) }
				<div className="topology-palette__footer">
					<span className="topology-palette__count">{ total }</span>{ ' ' }
					classes registered
				</div>
				{ ghost && ghost.kind === 'topology' && (
					// Ghost = a rounded translucent hull blob, not a node card.
					<div
						className="topology-palette__drag-ghost topology-palette__drag-ghost--topology"
						style={ { left: ghost.x, top: ghost.y } }
					>
						{ ghost.name }
					</div>
				) }
				{ ghost && ghost.kind !== 'topology' && (
					// Ghost = dropped node card; pointer-events:none, no hits.
					<svg
						className="topology-palette__drag-ghost"
						style={ { left: ghost.x, top: ghost.y } }
						width={ NODE_W + 2 * PORT_R }
						height={ NODE_H + 6 }
						viewBox={ `${ -PORT_R } 0 ${ NODE_W + 2 * PORT_R } ${
							NODE_H + 6
						}` }
					>
						<defs>
							<NodeCardDefs surface={ surface } />
						</defs>
						<NodeCard
							surface={ surface }
							id=""
							cls={ ghost.shellName }
							hasIn={ ghost.acceptsFill }
							hasOut={ ghost.hasTarget }
						/>
					</svg>
				) }
			</aside>
		</div>
	);
}
