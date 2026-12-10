/**
 * A curved line's path: the centripetal Catmull-Rom segment between its ends,
 * through the neighbours that carry the line on most straight, so a chain of
 * curved lines reads as one smooth curve through its points, and a short
 * segment beside a long one never loops.
 */

import type { Point } from './model';

/** Bisections that find where a curve meets its target. */
const CUT_STEPS = 24;

/**
 * The neighbour of `through` that carries a line from `from` on most
 * straight, else `through` itself, which ends the line square.
 *
 * @param from    Where the line comes from.
 * @param through Where it passes.
 * @param others  The neighbours of `through` past `from`.
 * @return The neighbour, or `through`.
 */
export const onward = (
	from: Point,
	through: Point,
	others: Point[]
): Point => {
	const [ ax, ay ] = [ through.x - from.x, through.y - from.y ];
	const ahead = Math.hypot( ax, ay ) || 1;
	let best = through;
	let straightest = 0;
	for ( const other of others ) {
		const [ bx, by ] = [ other.x - through.x, other.y - through.y ];
		const straight =
			( ax * bx + ay * by ) / ( ahead * ( Math.hypot( bx, by ) || 1 ) );
		if ( straight > straightest ) {
			[ best, straightest ] = [ other, straight ];
		}
	}
	return best;
};

/**
 * The part of a cubic before `t`, by de Casteljau's construction.
 *
 * @param points The cubic's four points.
 * @param t      Where it is cut, from 0 to 1.
 * @return The four points of the part before the cut.
 */
const firstHalf = ( points: Point[], t: number ): Point[] => {
	const mix = ( a: Point, b: Point ): Point => ( {
		x: a.x + ( b.x - a.x ) * t,
		y: a.y + ( b.y - a.y ) * t,
	} );
	const [ p0, p1, p2, p3 ] = points;
	const [ a, b, c ] = [ mix( p0, p1 ), mix( p1, p2 ), mix( p2, p3 ) ];
	const [ d, e ] = [ mix( a, b ), mix( b, c ) ];
	return [ p0, a, d, mix( d, e ) ];
};

/**
 * The control point leaving `from` toward `to`, of the centripetal
 * Catmull-Rom segment between them with `before` behind `from`: it heads
 * along the bisector of the ways in and out. Where `before` is `from`, a sixth
 * of the way to `to`, so the segment leaves square.
 *
 * @param before The point behind `from`.
 * @param from   Where the segment starts.
 * @param to     Where it ends.
 * @return The control point.
 */
const control = ( before: Point, from: Point, to: Point ): Point => {
	const behind = Math.hypot( from.x - before.x, from.y - before.y );
	const ahead = Math.hypot( to.x - from.x, to.y - from.y );
	if ( ! behind || ! ahead ) {
		return {
			x: from.x + ( to.x - from.x ) / 6,
			y: from.y + ( to.y - from.y ) / 6,
		};
	}
	// Each span's square root, which keeps the curve from looping.
	const [ a, b ] = [ Math.sqrt( behind ), Math.sqrt( ahead ) ];
	const mix = ( axis: keyof Point ) =>
		( behind * to[ axis ] -
			ahead * before[ axis ] +
			( 2 * behind + 3 * a * b + ahead ) * from[ axis ] ) /
		( 3 * a * ( a + b ) );
	return { x: mix( 'x' ), y: mix( 'y' ) };
};

/**
 * The centripetal Catmull-Rom segment from `p1` to `p2` through `p0` before
 * and `p3` after, as a cubic, cut where it meets the edge of the rect
 * centred on `p2`.
 *
 * @param p0    The point before the segment.
 * @param p1    The segment's start.
 * @param p2    The segment's end, the centre of its target's rect.
 * @param p3    The point after the segment.
 * @param halfW Half the target rect's width, 0 for no cut.
 * @param halfH Half the target rect's height, 0 for no cut.
 * @return The path's `d`.
 */
export const splinePath = (
	p0: Point,
	p1: Point,
	p2: Point,
	p3: Point,
	halfW: number,
	halfH: number
): string => {
	let points = [ p1, control( p0, p1, p2 ), control( p3, p2, p1 ), p2 ];
	if ( halfW > 0 && halfH > 0 ) {
		let [ low, high ] = [ 0, 1 ];
		for ( let i = 0; i < CUT_STEPS; i++ ) {
			const t = ( low + high ) / 2;
			const [ , , , end ] = firstHalf( points, t );
			const outside = Math.max(
				Math.abs( end.x - p2.x ) / halfW,
				Math.abs( end.y - p2.y ) / halfH
			);
			if ( outside > 1 ) {
				low = t;
			} else {
				high = t;
			}
		}
		points = firstHalf( points, low );
	}
	const [ start, c1, c2, end ] = points;
	return `M${ start.x },${ start.y }C${ c1.x },${ c1.y } ${ c2.x },${ c2.y } ${ end.x },${ end.y }`;
};
