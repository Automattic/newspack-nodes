/**
 * The one sparkline geometry every surface draws on: the topology card's rate
 * line, the inspector's telemetry rows and the shared `Sparkline` component.
 *
 * A sparkline scales to its own tallest value, so a trickle and a flood draw
 * the same shape; a surface that must keep rows comparable labels the peak
 * beside it. A value at or below zero, such as a rate across a counter reset,
 * rests on the floor rather than plotting below the box.
 */

/** The peak an all-zero series scales against, so no point divides by zero. */
const PEAK_FLOOR = 1e-9;

/** A point's x and y in the box. */
type Point = [ number, number ];

/**
 * Each value as a point in a box, oldest at the left: the box's `slots`
 * spread across its width, the values in the last of them, so a window
 * longer than its history right-aligns it, and the tallest value at the top.
 *
 * @param values     The values, oldest first.
 * @param box        The box the points fill.
 * @param box.width  Its width.
 * @param box.height Its height, and so a full-scale deflection.
 * @param box.left   Its left edge; 0 by default.
 * @param box.top    Its top edge; 0 by default.
 * @param box.slots  The places across it; one per value by default.
 * @param box.peak   The value its top stands for; the tallest value by default.
 * @return Each value's x and y, oldest first.
 */
export function sparklinePoints(
	values: number[],
	{
		width,
		height,
		left = 0,
		top = 0,
		slots = values.length,
		peak: ceiling = Math.max( ...values ),
	}: {
		width: number;
		height: number;
		left?: number;
		top?: number;
		slots?: number;
		peak?: number;
	}
): Point[] {
	const peak = Math.max( ceiling, PEAK_FLOOR );
	const step = 1 < slots ? width / ( slots - 1 ) : 0;
	const first = slots - values.length;
	return values.map( ( value, i ) => [
		left + ( first + i ) * step,
		top + height - ( Math.max( value, 0 ) / peak ) * height,
	] );
}

/**
 * Points joined as one SVG path, each coordinate to two places.
 *
 * @param points The points, in drawing order.
 * @return The path's `d`, or null under two points, which make no line.
 */
export function linePath( points: Point[] ): string | null {
	if ( points.length < 2 ) {
		return null;
	}
	return points
		.map(
			( [ x, y ], i ) =>
				`${ 0 === i ? 'M' : 'L' } ${ x.toFixed( 2 ) },${ y.toFixed(
					2
				) }`
		)
		.join( ' ' );
}
