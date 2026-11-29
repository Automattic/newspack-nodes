/**
 * A curved line's path: the Catmull-Rom segment between its ends, through
 * the neighbours that carry the line on most straight, so a chain of curved
 * lines reads as one smooth curve through its points. The untangling still
 * judges each line by the straight span between its ends.
 */

/** @typedef {{x: number, y: number}} Point */

/** Bisections that find where a curve meets its target. */
const CUT_STEPS = 24;

/**
 * The neighbour of `through` that carries a line from `from` on most
 * straight, else `through` itself, which ends the line square.
 *
 * @param {Point}   from    Where the line comes from.
 * @param {Point}   through Where it passes.
 * @param {Point[]} others  The neighbours of `through` past `from`.
 * @return {Point} The neighbour, or `through`.
 */
export const onward = ( from, through, others ) => {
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
 * @param {Point[]} points The cubic's four points.
 * @param {number}  t      Where it is cut, from 0 to 1.
 * @return {Point[]} The four points of the part before the cut.
 */
const firstHalf = ( points, t ) => {
	const mix = ( a, b ) => ( {
		x: a.x + ( b.x - a.x ) * t,
		y: a.y + ( b.y - a.y ) * t,
	} );
	const [ p0, p1, p2, p3 ] = points;
	const [ a, b, c ] = [ mix( p0, p1 ), mix( p1, p2 ), mix( p2, p3 ) ];
	const [ d, e ] = [ mix( a, b ), mix( b, c ) ];
	return [ p0, a, d, mix( d, e ) ];
};

/**
 * The Catmull-Rom segment from `p1` to `p2` through `p0` before and `p3`
 * after, as a cubic, cut where it comes within `back` of the chord of `p2`.
 *
 * @param {Point}  p0   The point before the segment.
 * @param {Point}  p1   The segment's start.
 * @param {Point}  p2   The segment's end.
 * @param {Point}  p3   The point after the segment.
 * @param {number} back Share of the chord that lies within the target.
 * @return {string} The path's `d`.
 */
export const splinePath = ( p0, p1, p2, p3, back ) => {
	let points = [
		p1,
		{ x: p1.x + ( p2.x - p0.x ) / 6, y: p1.y + ( p2.y - p0.y ) / 6 },
		{ x: p2.x - ( p3.x - p1.x ) / 6, y: p2.y - ( p3.y - p1.y ) / 6 },
		p2,
	];
	const stop = back * Math.hypot( p2.x - p1.x, p2.y - p1.y );
	if ( stop > 0 ) {
		let [ low, high ] = [ 0, 1 ];
		for ( let i = 0; i < CUT_STEPS; i++ ) {
			const t = ( low + high ) / 2;
			const [ , , , end ] = firstHalf( points, t );
			if ( Math.hypot( end.x - p2.x, end.y - p2.y ) > stop ) {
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
