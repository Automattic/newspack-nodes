/**
 * The force graph's drawing: the elements d3 joins to a model, keyed by id,
 * and where each one stands.
 */

import { min, polygonCentroid, polygonContains, scaleLog, select } from 'd3';
import { classes } from '../components/Modal';
import { hullPoints } from './hulls';
import { circleRadius } from './model';
import { onward, splinePath } from './spline';
import type { Selection } from 'd3';
import type { Box } from '../utils/keyboardNav';
import type { ForceGraphProps } from './ForceGraph';
import type { Branch, GraphLink, GraphNode, Leaf, Link, Model } from './model';

/** The class every part of the graph is named from. */
export const BLOCK = 'newspack-nodes-force-graph';

/** Opacity of a line with a rate, while the rate is zero and above it. */
const IDLE_OPACITY = 0.25;
const LIT_OPACITY = 0.9;

/** Pixels from a circle to its label's baseline. */
const LABEL_RISE = 8;

/** Pixels from a hull to its label's baseline. */
const HULL_LABEL_RISE = 8;

/** Drop from a text's middle to its baseline. */
const MIDDLE_DROP = 4;

/** Width of a line's stroke: 1 idle, 3 at ten times as much, and so on. */
const strokeScale = scaleLog().range( [ 1, 3 ] );

/**
 * The width of a line.
 *
 * @param link The line.
 * @return Width in the graph's own units.
 */
const strokeOf = ( { weight = 0, rate = 0 }: GraphLink ): number =>
	strokeScale( 1 + Math.max( weight, rate ) );

/**
 * The opacity of a line, which one without a rate leaves to its classes.
 *
 * @param link The line.
 * @return The opacity, or null.
 */
const opacityOf = ( { rate }: GraphLink ): number | null => {
	if ( undefined === rate ) {
		return null;
	}
	return rate > 0 ? LIT_OPACITY : IDLE_OPACITY;
};

/**
 * A line's path: from its source's centre to the edge of its target,
 * straight, or, when the line is curved, the Catmull-Rom segment through
 * the curved lines that carry it on most straight at either end.
 *
 * @param line  The line.
 * @param along Each leaf's neighbours by curved line.
 * @return The path's `d`.
 */
const linkPath = (
	{ source, target, link }: Link,
	along: Map< Leaf, Leaf[] >
): string => {
	const dx = target.x - source.x;
	const dy = target.y - source.y;
	// The share of the line that lies within its target.
	const within = target.node.size
		? circleRadius( target.node ) / Math.hypot( dx, dy )
		: Math.min(
				target.halfW / Math.abs( dx ),
				target.halfH / Math.abs( dy )
		  );
	const back = Math.min( within, 1 );
	if ( link.curved ) {
		const past = ( end: Leaf, other: Leaf ) =>
			( along.get( end ) ?? [] ).filter( ( one ) => one !== other );
		return splinePath(
			onward( target, source, past( source, target ) ),
			source,
			target,
			onward( source, target, past( target, source ) ),
			back
		);
	}
	const [ x, y ] = [ target.x - dx * back, target.y - dy * back ];
	return `M${ source.x },${ source.y }L${ x },${ y }`;
};

/**
 * Each leaf's neighbours by curved line, which a curve's ends read.
 *
 * @param lines The lines drawn.
 * @return The neighbours.
 */
const curvedNeighbours = ( lines: Link[] ): Map< Leaf, Leaf[] > => {
	const along = new Map();
	for ( const { source, target, link } of lines ) {
		if ( link.curved ) {
			along.set( source, [ ...( along.get( source ) ?? [] ), target ] );
			along.set( target, [ ...( along.get( target ) ?? [] ), source ] );
		}
	}
	return along;
};

/**
 * Keep one child of a kind in each parent that wants it.
 *
 * @param parents Selection of the parents.
 * @param tag     The child's tag.
 * @param part    What the child is of the graph.
 * @param wants   Whether a parent's datum wants it.
 * @param before  Selector of the sibling it precedes; last without one.
 * @return Selection of the children, each with its parent's datum.
 */
const keep = < Datum >(
	parents: Layer< Datum >,
	tag: string,
	part: string,
	wants: ( datum: Datum ) => unknown,
	before?: string
) =>
	parents
		.selectChildren( `${ tag }.${ BLOCK }__${ part }` )
		.data( ( datum ) => ( wants( datum ) ? [ datum ] : [] ) )
		.join( ( enter ) =>
			enter.insert( tag, before ).attr( 'class', `${ BLOCK }__${ part }` )
		);

/**
 * Where a node's label stands, before its scale: in the middle of its rect, or
 * clear above its circle.
 *
 * @param node The node.
 * @return The baseline.
 */
const labelY = ( node: GraphNode ): number =>
	node.size
		? ( -circleRadius( node ) - LABEL_RISE ) / ( node.scale ?? 1 )
		: MIDDLE_DROP;

/** Wants for `keep`. */
const all = () => true;
/** One layer's elements, each bound to the body or line it draws. */
type Layer< Datum > = Selection< SVGElement, Datum, SVGGElement, unknown >;

const sized = ( { node }: Leaf ) => node.size;
const unsized = ( { node }: Leaf ) => ! node.size;
const titled = ( { link }: Link ) => link.title;

/**
 * Draw on an svg.
 *
 * @param svg     The svg, empty.
 * @param arrowId Id of its arrowhead, unique in the document.
 */
export const createDrawing = ( svg: SVGSVGElement, arrowId: string ) => {
	const root = select( svg );
	const layer = < E extends SVGElement >(
		parent: Selection< E, unknown, null, undefined >,
		part: string
	) => parent.append( 'g' ).attr( 'class', `${ BLOCK }__${ part }` );

	root.append( 'defs' )
		.append( 'marker' )
		.attr( 'id', arrowId )
		.attr( 'viewBox', '0 -5 10 10' )
		.attr( 'refX', 10 )
		.attr( 'markerWidth', 6 )
		.attr( 'markerHeight', 6 )
		.attr( 'orient', 'auto' )
		.append( 'path' )
		.attr( 'class', `${ BLOCK }__arrow` )
		.attr( 'd', 'M0,-5L10,0L0,5' );
	const view = layer( root, 'view' );
	let hulls: Layer< Branch > = layer( view, 'hulls' ).selectChildren();
	let links: Layer< Link > = layer( view, 'links' ).selectChildren();
	let hits: Layer< Link > = layer( view, 'hits' ).selectChildren();
	let nodes: Layer< Leaf > = layer( view, 'nodes' ).selectChildren();
	// Each hull's outline as painted, outermost first.
	let outlines: { branch: Branch; points: [ number, number ][] }[] = [];
	// The line under each target for a press.
	let aimed: Element[] = [];
	// The scale the view draws at, which a landmark's label alone reads.
	let zoom = 1;

	/** Tell each landmark's label the scale, and no other element. */
	const holdZoom = () =>
		nodes
			.filter( ( { node } ) => !! node.landmark )
			.select( `.${ BLOCK }__label` )
			.style( '--force-graph-zoom', zoom );

	/**
	 * @param host The host's props.
	 */
	const dressNodes = ( {
		selectedId,
		hoveredId,
		onSelect,
	}: ForceGraphProps ): void => {
		nodes.attr( 'class', ( { id, node } ) =>
			classes(
				`${ BLOCK }__node`,
				node.className,
				( node.rate ?? 0 ) > 0 && 'is-live',
				node.landmark && 'is-landmark',
				node.quiet && 'is-quiet',
				onSelect && 'is-pressable',
				id === selectedId && 'is-selected',
				id === hoveredId && 'is-hovered'
			)
		);
		holdZoom();
	};

	/** Lay each target for a press over its line, as that is painted. */
	const placeHits = () =>
		hits.attr( 'd', ( _, i ) => aimed[ i ].getAttribute( 'd' ) );

	/**
	 * @param host The host's props.
	 */
	const dressLinks = ( {
		selectedLink,
		onSelectLink,
	}: ForceGraphProps ): void => {
		const takesPress = ( { link }: Link ) =>
			!! onSelectLink && false !== link.pressable;
		links.attr( 'class', ( datum ) =>
			classes(
				`${ BLOCK }__link`,
				datum.link.className,
				( datum.link.rate ?? 0 ) > 0 && 'is-live',
				takesPress( datum ) && 'is-pressable',
				datum.link.id === selectedLink && 'is-selected'
			)
		);
		// Every line is opaque, so a lit one goes last or a crossing cuts it.
		links.filter( '.is-lit' ).raise();

		const pressed = links.filter( takesPress );
		aimed = pressed.nodes();
		hits = hits
			.data( pressed.data(), ( { link } ) => link.id )
			.join( 'path' )
			.attr( 'class', `${ BLOCK }__hit` )
			.attr( 'aria-hidden', 'true' );
		keep( hits, 'title', 'title', titled ).text(
			( { link } ) => link.title ?? null
		);
		placeHits();
	};

	/**
	 * @param host The host's props.
	 */
	const dressHulls = ( { selectedGroup }: ForceGraphProps ) =>
		hulls
			.selectChildren< SVGPathElement, Branch >( 'path' )
			.attr( 'class', ( { group } ) =>
				classes(
					`${ BLOCK }__hull`,
					group.className,
					group.id === selectedGroup && 'is-selected'
				)
			);

	return {
		view,
		dressNodes,

		/**
		 * Take the scale the view draws at.
		 *
		 * @param scale The scale.
		 */
		setZoom: ( scale: number ): void => {
			zoom = scale;
			holdZoom();
		},
		dressLinks,
		dressHulls,

		/**
		 * Draw a model: one element for each body and line, in its words and
		 * classes, wherever it last was.
		 *
		 * @param model The model.
		 * @param host  The host's props.
		 */
		join: ( model: Model, host: ForceGraphProps ): void => {
			// The model lists hulls deepest first; paint is outermost first.
			hulls = hulls
				.data( [ ...model.branches ].reverse(), ( { id } ) => id )
				.join( 'g' );
			keep( hulls, 'path', 'hull', all );
			keep( hulls, 'text', 'hull-label', all ).text(
				( { group } ) => group.label
			);
			dressHulls( host );

			links = links
				.data( model.links, ( { link } ) => link.id )
				.join( 'path' )
				.attr( 'stroke-width', ( { link } ) => strokeOf( link ) )
				.attr( 'opacity', ( { link } ) => opacityOf( link ) )
				.attr( 'marker-end', ( { link } ) =>
					link.directed ? `url(#${ arrowId })` : null
				);
			keep( links, 'title', 'title', titled ).text(
				( { link } ) => link.title ?? null
			);
			dressLinks( host );

			nodes = nodes
				.data( model.leaves, ( { id } ) => id )
				.join( 'g' )
				.attr( 'data-id', ( { id } ) => id );
			keep( nodes, 'rect', 'shape', unsized, ':first-child' )
				.attr( 'x', ( { halfW } ) => -halfW )
				.attr( 'y', ( { halfH } ) => -halfH )
				.attr( 'width', ( { halfW } ) => 2 * halfW )
				.attr( 'height', ( { halfH } ) => 2 * halfH )
				.attr( 'rx', 4 );
			keep( nodes, 'circle', 'shape', sized, ':first-child' ).attr(
				'r',
				( { node } ) => circleRadius( node )
			);
			keep( nodes, 'text', 'label', all )
				.attr( 'y', ( { node } ) => labelY( node ) )
				.attr( 'transform', ( { node: { scale = 1 } } ) =>
					1 === scale ? null : `scale(${ scale })`
				)
				.text( ( { node } ) => node.label );
			keep(
				nodes,
				'text',
				'detail',
				( { node } ) => node.size && node.detail
			)
				.attr( 'y', MIDDLE_DROP )
				.text( ( { node } ) => node.detail ?? null );
			keep( nodes, 'title', 'title', ( { node } ) => node.title ).text(
				( { node } ) => node.title ?? null
			);
			dressNodes( host );
		},

		/** Write every position, as the model has it. */
		place: () => {
			nodes.attr(
				'transform',
				( { x, y } ) => `translate(${ x },${ y })`
			);
			const along = curvedNeighbours( links.data() );
			links.attr( 'd', ( line ) => linkPath( line, along ) );
			placeHits();
			outlines = [];
			hulls.each( function ( branch ) {
				const points = hullPoints( branch.leafNodes );
				outlines.push( { branch, points } );
				const hull = select( this );
				hull.select( 'path' ).attr( 'd', `M${ points.join( 'L' ) }Z` );
				const top = min( points, ( [ , y ] ) => y );
				if ( undefined === top ) {
					throw new Error( 'place: a hull with no points' );
				}
				hull.select( 'text' )
					.attr( 'x', polygonCentroid( points )[ 0 ] )
					.attr( 'y', top - HULL_LABEL_RISE );
			} );
		},

		/**
		 * The rects of the nodes, where they are painted.
		 *
		 * @return One for each node, by its id and its corner of least x and y.
		 */
		boxes: (): ( Box & { id: string } )[] =>
			nodes.nodes().map( ( el ) => {
				const { id, halfW, halfH } = select< Element, Leaf >(
					el
				).datum();
				const placed = el.getAttribute( 'transform' );
				if ( null === placed ) {
					throw new Error( `boxes: node ${ id } is not placed` );
				}
				const [ x, y ] = placed
					.slice( 'translate('.length, -1 )
					.split( ',' )
					.map( Number );
				return {
					id,
					x: x - halfW,
					y: y - halfH,
					w: 2 * halfW,
					h: 2 * halfH,
				};
			} ),

		/**
		 * The hull painted at a point, the deepest of several.
		 *
		 * @param at The point, in the graph's own units.
		 * @return The branch of the hull, or undefined off any.
		 */
		hullAt: ( at: [ number, number ] ): Branch | undefined =>
			outlines
				.filter( ( { points } ) => polygonContains( points, at ) )
				.pop()?.branch,

		/** Whether no node is painted. */
		isEmpty: () => nodes.empty(),

		clear: () => root.selectChildren().remove(),
	};
};

/** What `createDrawing()` hands the stage. */
export type Drawing = ReturnType< typeof createDrawing >;
