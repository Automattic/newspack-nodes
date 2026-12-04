/**
 * The view that shows a whole force graph.
 */

import { max, min, zoomIdentity } from 'd3';
import { effectiveInset, maxInsetBeforeLOD } from '../utils/viewportResize';
import type { ZoomTransform } from 'd3';
import type { Leaf, Size } from './model';

/** The least and the greatest scale of the view. */
export const ZOOM_RANGE: [ number, number ] = [ 0.01, 10 ];

/** Room around the graph in a fitted view, in the graph's own units. */
const FIT_PADDING = 50;

/** Share of the canvas a fitted graph and its padding take. */
const FIT_SHARE = 0.9;

/** The least scale a view draws its names at. */
export const TEXT_ZOOM = 0.25;

/** The least scale a view names every node at, where a host hides some. */
export const NEAR_ZOOM = 2;

/** The least scale a fit takes, a hair above TEXT_ZOOM so rounding cannot hide the names. */
const FIT_FLOOR_SCALE = TEXT_ZOOM * 1.2;

/**
 * Where a graph's labels begin and end along an axis, with the fit's padding,
 * spread evenly about its centre nodes where it has any.
 *
 * @param leaves At least one leaf.
 * @param axis   The axis.
 * @param half   The leaf's half extent along it.
 * @return The start and the end.
 */
const spread = (
	leaves: Leaf[],
	axis: 'x' | 'y',
	half: 'halfW' | 'halfH'
): [ number, number ] => {
	const low = min( leaves, ( leaf ) => leaf[ axis ] - leaf[ half ] );
	const high = max( leaves, ( leaf ) => leaf[ axis ] + leaf[ half ] );
	if ( undefined === low || undefined === high ) {
		throw new Error( 'spread: no leaves to spread' );
	}
	const start = low - FIT_PADDING;
	const end = high + FIT_PADDING;
	const held = leaves.filter( ( leaf ) => leaf.node?.center );
	if ( ! held.length ) {
		return [ start, end ];
	}
	// About a centre node, as far each way as the graph's farther side.
	const at =
		held.reduce( ( sum, leaf ) => sum + leaf[ axis ], 0 ) / held.length;
	const reach = Math.max( at - start, end - at );
	return [ at - reach, at + reach ];
};

/**
 * The view that shows a whole graph above the foot a host covers.
 *
 * @param leaves At least one leaf.
 * @param size   Canvas size.
 * @param inset  Pixels the host covers at the canvas's foot.
 * @return The view.
 */
export const fitOf = (
	leaves: Leaf[],
	{ width, height }: Size,
	inset: number
): ZoomTransform => {
	const [ left, right ] = spread( leaves, 'x', 'halfW' );
	const [ top, bottom ] = spread( leaves, 'y', 'halfH' );
	const clear = Math.min(
		effectiveInset( height, inset ),
		maxInsetBeforeLOD( {
			canvasH: height,
			bboxH: bottom - top,
			detailScale: FIT_FLOOR_SCALE,
			fill: FIT_SHARE,
		} )
	);
	const shown = height - clear;
	const [ least, greatest ] = ZOOM_RANGE;
	const scale = Math.min(
		width / ( right - left ),
		shown / ( bottom - top )
	);
	const k = Math.min( greatest, Math.max( least, scale * FIT_SHARE ) );

	return zoomIdentity
		.translate( width / 2, shown / 2 )
		.scale( k )
		.translate( -( left + right ) / 2, -( top + bottom ) / 2 );
};
