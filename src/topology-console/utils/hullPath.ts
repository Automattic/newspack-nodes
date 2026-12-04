/**
 * Include boundaries for the topology console canvas: member rects in, one
 * soft closed region out.
 *
 * A TSL `include` contributes a set of nodes, and the canvas draws a region
 * around each set so composition is visible without rearranging the graph.
 * The region is the convex hull of every member rect's padded corners, joined
 * with quadratic curves so it reads as a blob rather than a polygon. Hulls
 * overlap freely: a node that two includes both provide sits in the
 * intersection instead of being assigned to one of them.
 *
 * Convex over-approximates, so a non-member card standing between two members
 * falls inside the outline. Nothing reads the geometry as a membership test —
 * `SchematicCanvas` hovers, selects and drags a hull by its `nodeIds` — but
 * the polygon is the hit region, which is what the padding leaves grabbable
 * between cards, and `hullAt` resolves a press against it.
 */

import type { Box } from '@newspack-nodes/shared/utils/keyboardNav';
import type { Position } from '../LayoutContext';

/** A polygon vertex, `[x, y]` in canvas units. */
type Vertex = [ number, number ];

/** A drawn hull, as far as a press reads it. */
interface PressableHull {
	/** Its include's name. */
	include: string;
	/** Its polygon, convex vertices in order, unclosed. */
	poly: Vertex[];
}

/**
 * How far back along each edge `roundedPath` trims a corner, in canvas units.
 *
 * The trim is capped at half an edge, so two corners sharing a short edge meet
 * at its midpoint instead of overrunning each other into a crossing path.
 */
const ROUND = 18;

/**
 * Convex hull of a point set, by Andrew's monotone chain.
 *
 * Sorting by x then y and sweeping the sorted points twice yields the lower
 * and upper chains; each sweep drops its last point, so concatenating the two
 * repeats no vertex. Popping on a non-positive cross product also discards
 * collinear and duplicate points, which is what keeps `roundedPath` off a
 * zero-length edge.
 *
 * @param points Candidate points, in any order.
 * @return Hull vertices in winding order, the first not repeated at the end.
 *         Fewer than three points come back merely sorted, for the caller to
 *         reject as degenerate.
 */
function hull( points: Vertex[] ): Vertex[] {
	const pts = [ ...points ].sort(
		( a, b ) => a[ 0 ] - b[ 0 ] || a[ 1 ] - b[ 1 ]
	);
	if ( pts.length < 3 ) {
		return pts;
	}
	const cross = ( o: Vertex, a: Vertex, b: Vertex ) =>
		( a[ 0 ] - o[ 0 ] ) * ( b[ 1 ] - o[ 1 ] ) -
		( a[ 1 ] - o[ 1 ] ) * ( b[ 0 ] - o[ 0 ] );
	const build = ( source: Vertex[] ) => {
		const out: Vertex[] = [];
		for ( const p of source ) {
			while (
				out.length >= 2 &&
				cross( out[ out.length - 2 ], out[ out.length - 1 ], p ) <= 0
			) {
				out.pop();
			}
			out.push( p );
		}
		out.pop();
		return out;
	};
	return [ ...build( pts ), ...build( [ ...pts ].reverse() ) ];
}

/**
 * The point a fraction `t` of the way from `a` to `b`.
 *
 * @param a Start point, returned at `t` of 0.
 * @param b End point, returned at `t` of 1.
 * @param t Fraction along the segment.
 * @return The interpolated point.
 */
const lerp = ( a: Vertex, b: Vertex, t: number ): Vertex => [
	a[ 0 ] + ( b[ 0 ] - a[ 0 ] ) * t,
	a[ 1 ] + ( b[ 1 ] - a[ 1 ] ) * t,
];

/**
 * Shoelace area of a polygon, as a magnitude.
 *
 * The sign carries only the winding direction, and the caller ranks hulls by
 * size alone.
 *
 * @param poly Vertices in order, unclosed.
 * @return The enclosed area, in square canvas units.
 */
function polygonArea( poly: Vertex[] ) {
	let sum = 0;
	for ( let i = 0; i < poly.length; i++ ) {
		const [ x1, y1 ] = poly[ i ];
		const [ x2, y2 ] = poly[ ( i + 1 ) % poly.length ];
		sum += x1 * y2 - x2 * y1;
	}
	return Math.abs( sum ) / 2;
}

/**
 * Geometry for one include's members: the rounded path, and the area that
 * orders it against the siblings it overlaps.
 *
 * This measures the polygon's area, not its bounding box's. Two members far apart
 * span a large box around a thin hull, so a box-based tiebreak would call that
 * hull the biggest and paint it first, burying it. Equal-depth siblings paint
 * biggest-first, which leaves the smaller region on top and clickable.
 *
 * @param rects Member node boxes, in layout units.
 * @param pad   Padding added around each rect before hulling; the canvas
 *              takes the default.
 * @return The SVG path data, the hull's area, and the polygon `hullAt` tests
 *   a press against. `d` is empty when fewer than three points survive, and
 *   the canvas drops those hulls.
 */
export function hullGeometry(
	rects: Box[],
	pad = 24
): { d: string; area: number; poly: Vertex[] } {
	if ( ! rects || ! rects.length ) {
		return { d: '', area: 0, poly: [] };
	}
	const points: Vertex[] = [];
	for ( const r of rects ) {
		points.push(
			[ r.x - pad, r.y - pad ],
			[ r.x + r.w + pad, r.y - pad ],
			[ r.x + r.w + pad, r.y + r.h + pad ],
			[ r.x - pad, r.y + r.h + pad ]
		);
	}
	const poly = hull( points );
	if ( poly.length < 3 ) {
		return { d: '', area: 0, poly: [] };
	}
	return { d: roundedPath( poly ), area: polygonArea( poly ), poly };
}

/**
 * Whether a point lies inside a convex polygon, edges included: it sits on the
 * same side of every edge, whichever way the polygon winds.
 *
 * @param poly  Convex vertices in order, unclosed.
 * @param point The point to test.
 * @return True when the polygon contains the point.
 */
export function hullContains( poly: Vertex[], point: Position ) {
	let sign = 0;
	for ( let i = 0; i < poly.length; i++ ) {
		const [ x1, y1 ] = poly[ i ];
		const [ x2, y2 ] = poly[ ( i + 1 ) % poly.length ];
		const side = Math.sign(
			( x2 - x1 ) * ( point.y - y1 ) - ( y2 - y1 ) * ( point.x - x1 )
		);
		if ( 0 !== side && 0 !== sign && side !== sign ) {
			return false;
		}
		sign = sign || side;
	}
	return true;
}

/**
 * The hulls containing `point`, in paint order.
 *
 * @param hulls In paint order, bottom first.
 * @param point A point, in canvas units.
 * @return Those holding it.
 */
export function hullsUnder< H extends PressableHull >(
	hulls: H[],
	point: Position
) {
	return hulls.filter( ( h ) => hullContains( h.poly, point ) );
}

/**
 * The hull a press at `point` belongs to.
 *
 * Normally that is the topmost hull containing the point. Within a selected
 * hull's bounds, the selection and every hull painted above it are transparent,
 * so the press reaches the topmost hull painted below the selection; with none
 * there, it wraps to the topmost again. Repeated presses at one point cycle
 * through every hull stacked there, which is how a buried hull stays
 * reachable.
 *
 * @param hulls    In paint order, bottom first.
 * @param point    The press, in canvas units.
 * @param selected Include name of the selected hull.
 * @return The include the press selects, or null outside every hull.
 */
export function hullAt(
	hulls: PressableHull[],
	point: Position,
	selected: string | null
): string | null {
	const under = hullsUnder( hulls, point );
	if ( ! under.length ) {
		return null;
	}
	const at = under.findIndex( ( h ) => h.include === selected );
	return ( at > 0 ? under[ at - 1 ] : under[ under.length - 1 ] ).include;
}

/**
 * The polygon as SVG path data, every corner rounded.
 *
 * A corner contributes a line to the trim point `ROUND` back along the
 * incoming edge, then a quadratic curve to the matching trim point on the
 * outgoing edge, with the corner itself as the control point. A quadratic
 * needs neither a radius nor sweep flags, and the curve follows however sharp
 * or shallow the join turns out to be.
 *
 * @param poly Hull vertices in order, unclosed.
 * @return Path data, closed with `Z`.
 */
function roundedPath( poly: Vertex[] ) {
	const parts: string[] = [];
	for ( let i = 0; i < poly.length; i++ ) {
		const prev = poly[ ( i - 1 + poly.length ) % poly.length ];
		const cur = poly[ i ];
		const next = poly[ ( i + 1 ) % poly.length ];
		const dPrev = Math.hypot( cur[ 0 ] - prev[ 0 ], cur[ 1 ] - prev[ 1 ] );
		const dNext = Math.hypot( next[ 0 ] - cur[ 0 ], next[ 1 ] - cur[ 1 ] );
		const a = lerp(
			cur,
			prev,
			Math.min( 0.5, ROUND / Math.max( dPrev, 1 ) )
		);
		const b = lerp(
			cur,
			next,
			Math.min( 0.5, ROUND / Math.max( dNext, 1 ) )
		);
		parts.push(
			0 === i ? `M ${ a[ 0 ] },${ a[ 1 ] }` : `L ${ a[ 0 ] },${ a[ 1 ] }`
		);
		parts.push( `Q ${ cur[ 0 ] },${ cur[ 1 ] } ${ b[ 0 ] },${ b[ 1 ] }` );
	}
	parts.push( 'Z' );
	return parts.join( ' ' );
}
