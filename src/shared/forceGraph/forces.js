/**
 * The force graph's placement and forces: pure layout math over a model.
 *
 * Each force is a function of `alpha` that adds velocity to leaves, in the
 * shape a d3 simulation takes. A branch has no velocity of its own: its box,
 * centre and radius follow its children through `updateBoxes`.
 */

import { hierarchy, pack } from 'd3';
import { HULL_PADDING } from './hulls';
import { docks } from './model';

/**
 * @typedef {import('./model').Leaf & {boxMinX: number, boxMaxX: number, boxMinY: number, boxMaxY: number}} BoxedLeaf
 * A leaf with the rect `boxLeaves` boxes it by.
 */

/**
 * @typedef {import('./model').Branch & {massX: number, massY: number}} MassBranch
 * A branch with the mass centre `updateBoxes` fits.
 */

/** Share of its distance to a branch's mass centre a leaf is pulled, per alpha. */
const COHESION = 0.1;

/** Multiplier on cohesion from each depth of branch to the one above it. */
const COHESION_FALLOFF = 0.9;

/** Pixels from the centre a leaf stands before the centre pulls it. */
const CENTER_FADE_START = 500;

/** Clear space siblings keep between their boxes; the push is zero at it. */
const GAP = 24;

/** Share of the way to its neighbours' midpoint a chain's leaf is pulled a tick. */
const STRAIGHTEN = 0.5;

/** Fastest a leaf moves, in pixels a tick. */
const MAX_VELOCITY = 100;

/** The charge each leaf carries, as the class grapher's do, a host's aside. */
export const CHARGE = -1000;

/**
 * Refit every branch's box, centre, radius and mass centre to its children.
 *
 * A leaf's box is its rect plus the hull padding, so the box a force sees
 * matches the hull on screen. A branch's mass centre weighs each child's own
 * mass centre by its population, so it is the mean of the branch's leaves.
 *
 * @param {import('./model').Model} model The model.
 */
export const updateBoxes = ( model ) => {
	for ( const branch of model.branches ) {
		let minX = Infinity;
		let maxX = -Infinity;
		let minY = Infinity;
		let maxY = -Infinity;
		let sumX = 0;
		let sumY = 0;
		for ( const child of branch.children ) {
			const [ x, y ] =
				'branch' === child.type
					? [
							/** @type {MassBranch} */ ( child ).massX,
							/** @type {MassBranch} */ ( child ).massY,
					  ]
					: [ child.x, child.y ];
			sumX += x * child.population;
			sumY += y * child.population;
			if ( 'branch' === child.type ) {
				minX = Math.min( minX, child.boxMinX );
				maxX = Math.max( maxX, child.boxMaxX );
				minY = Math.min( minY, child.boxMinY );
				maxY = Math.max( maxY, child.boxMaxY );
			} else {
				minX = Math.min( minX, child.x - child.halfW - HULL_PADDING );
				maxX = Math.max( maxX, child.x + child.halfW + HULL_PADDING );
				minY = Math.min( minY, child.y - child.halfH - HULL_PADDING );
				maxY = Math.max( maxY, child.y + child.halfH + HULL_PADDING );
			}
		}
		branch.boxMinX = minX;
		branch.boxMaxX = maxX;
		branch.boxMinY = minY;
		branch.boxMaxY = maxY;
		branch.x = ( minX + maxX ) / 2;
		branch.y = ( minY + maxY ) / 2;
		/** @type {MassBranch} */ ( branch ).massX = sumX / branch.population;
		/** @type {MassBranch} */ ( branch ).massY = sumY / branch.population;
		const halfW = ( maxX - minX ) / 2;
		const halfH = ( maxY - minY ) / 2;
		branch.radius = Math.sqrt( halfW * halfW + halfH * halfH );
	}
};

/**
 * Box every leaf by its rect, as siblings meet it. A branch's own box is
 * `updateBoxes`'s.
 *
 * @param {import('./model').Model} model The model.
 */
export const boxLeaves = ( model ) => {
	const leaves = /** @type {BoxedLeaf[]} */ ( model.leaves );
	for ( const leaf of leaves ) {
		leaf.boxMinX = leaf.x - leaf.halfW;
		leaf.boxMaxX = leaf.x + leaf.halfW;
		leaf.boxMinY = leaf.y - leaf.halfH;
		leaf.boxMaxY = leaf.y + leaf.halfH;
	}
};

/**
 * Place every leaf as nested circles, since hulls leaving one pile would all
 * take the same axis, then fit the branch boxes to them.
 *
 * @param {import('./model').Model}         model Model whose leaves move.
 * @param {{width: number, height: number}} size  Canvas size.
 */
export const placeNodes = ( model, { width, height } ) => {
	const root = hierarchy( { children: model.siblings[ 0 ] }, ( body ) =>
		body.children?.length ? body.children : null
	).sum( ( body ) => ( 'leaf' === body.type ? 1 : 0 ) );
	pack()
		.radius( ( { data } ) =>
			'leaf' === data.type ? Math.sqrt( data.halfW * data.halfH ) : 0
		)
		.padding( HULL_PADDING )( root );

	const aspect = Math.sqrt( width / height );
	for ( const { data: leaf, x, y } of root.leaves() ) {
		if ( 'leaf' === leaf.type ) {
			leaf.x = width / 2 + ( x - root.x ) * aspect;
			leaf.y = height / 2 + ( y - root.y ) / aspect;
			leaf.vx = 0;
			leaf.vy = 0;
		}
	}
	updateBoxes( model );
};

/**
 * Pull every leaf toward each enclosing branch's mass centre, the deepest
 * branches hardest and each level up weaker, by the branch's own depth, so
 * every leaf of a branch takes the same share and the pull never moves the
 * branch as a whole; then, as the class grapher does, toward the centre once
 * it stands more than `CENTER_FADE_START` pixels out, at the share left past
 * its own ancestors, fading in over as many pixels again.
 *
 * @param {import('./model').Model} model  Model whose leaves move.
 * @param {{x: number, y: number}}  centre The canvas centre.
 * @return {function(number): void} Force of `alpha`.
 */
export const forceCohesion = ( model, centre ) => {
	const deepest = Math.max( 0, ...model.branches.map( ( b ) => b.depth ) );
	const share = new Map(
		model.branches.map( ( branch ) => [
			branch,
			COHESION * COHESION_FALLOFF ** ( deepest - branch.depth ),
		] )
	);
	return ( alpha ) => {
		for ( const leaf of model.leaves ) {
			for ( const body of leaf.ancestors ) {
				const ancestor = /** @type {MassBranch} */ ( body );
				const strength = alpha * share.get( ancestor );
				leaf.vx += ( ancestor.massX - leaf.x ) * strength;
				leaf.vy += ( ancestor.massY - leaf.y ) * strength;
			}
			const dx = centre.x - leaf.x;
			const dy = centre.y - leaf.y;
			const fade =
				( Math.hypot( dx, dy ) - CENTER_FADE_START ) /
				CENTER_FADE_START;
			const strength =
				alpha *
				COHESION *
				COHESION_FALLOFF ** leaf.ancestors.size *
				Math.min( 1, Math.max( 0, fade ) );
			leaf.vx += dx * strength;
			leaf.vy += dy * strength;
		}
	};
};

/**
 * Whether a body never moves: a centred or docked leaf, which its position
 * pins, so a parting gives its share to the other side.
 *
 * @param {import('./model').Body} body The body.
 * @return {boolean} Whether it is pinned.
 */
const pinned = ( body ) =>
	'leaf' === body.type && ( !! body.node.center || docks( body.node ) );

/**
 * Part overlapping siblings (a branch by its box, a leaf by its rect) along
 * the nearest exit, to the gap, as the class grapher does, each the share of
 * the way the other's leaves hold, so a part's common centre never moves. The push is exactly zero at the
 * gap and ignores alpha, so the layout ends with every hull clear of its
 * siblings. Siblings sorted by left edge test only the
 * neighbors their box can still reach in x. A branch's push moves all of its
 * leaves; its box is as `updateBoxes` last left it.
 *
 * @param {import('./model').Model} model Model whose leaves move.
 * @return {function(): void} Force.
 */
export const forceSiblings = ( model ) => {
	// Copies the force sorts, so the model's own sibling order never moves.
	const siblings =
		/** @type {( BoxedLeaf | import('./model').Branch )[][]} */ (
			model.siblings.map( ( bodies ) => [ ...bodies ] )
		);
	return () => {
		boxLeaves( model );

		for ( const bodies of siblings ) {
			bodies.sort( ( a, b ) => a.boxMinX - b.boxMinX );
			for ( let i = 0; i < bodies.length; i++ ) {
				const one = bodies[ i ];
				for ( let j = i + 1; j < bodies.length; j++ ) {
					const two = bodies[ j ];
					if ( two.boxMinX > one.boxMaxX + GAP ) {
						break;
					}
					// Each way `two` could move to clear `one`.
					const right = one.boxMaxX - two.boxMinX + GAP;
					const left = two.boxMaxX - one.boxMinX + GAP;
					const down = one.boxMaxY - two.boxMinY + GAP;
					const up = two.boxMaxY - one.boxMinY + GAP;
					const exit = Math.min( right, left, down, up );
					if ( exit <= 0 ) {
						continue;
					}

					const ones = pinned( one )
						? Infinity
						: one.leafNodes.length;
					const twos = pinned( two )
						? Infinity
						: two.leafNodes.length;
					if ( Infinity === ones && Infinity === twos ) {
						continue;
					}
					const kickOne =
						Infinity === twos
							? exit
							: ( exit * twos ) / ( ones + twos );
					const kickTwo = exit - kickOne;
					let dx = 0;
					let dy = 0;
					if ( exit === right ) {
						dx = 1;
					} else if ( exit === left ) {
						dx = -1;
					} else if ( exit === down ) {
						dy = 1;
					} else {
						dy = -1;
					}
					for ( const leaf of one.leafNodes ) {
						leaf.vx -= dx * kickOne;
						leaf.vy -= dy * kickOne;
					}
					for ( const leaf of two.leafNodes ) {
						leaf.vx += dx * kickTwo;
						leaf.vy += dy * kickTwo;
					}
				}
			}
		}
	};
};

/**
 * Straighten each chain: a leaf with exactly two of the given lines is pulled
 * `STRAIGHTEN` of the way each tick to the point on the straight line between
 * its neighbours that splits it as its two lines do, so their lengths stand,
 * and the neighbours take the push back half each, so the bend eases and nothing moves the
 * chain as a whole. It ignores alpha, as the sibling force does, so a chain
 * keeps straightening while the layout cools.
 *
 * @param {Array<{source: Object, target: Object}>} lines The lines that pull.
 * @return {function(): void} Force.
 */
export const forceStraighten = ( lines ) => {
	const ends = new Map();
	for ( const { source, target } of lines ) {
		ends.set( source, [ ...( ends.get( source ) ?? [] ), target ] );
		ends.set( target, [ ...( ends.get( target ) ?? [] ), source ] );
	}
	const bends = [ ...ends ].filter( ( [ , both ] ) => 2 === both.length );
	return () => {
		for ( const [ middle, [ one, two ] ] of bends ) {
			const near = Math.hypot( middle.x - one.x, middle.y - one.y );
			const far = Math.hypot( two.x - middle.x, two.y - middle.y );
			const share = near / ( near + far || 1 );
			const dx =
				( one.x + ( two.x - one.x ) * share - middle.x ) * STRAIGHTEN;
			const dy =
				( one.y + ( two.y - one.y ) * share - middle.y ) * STRAIGHTEN;
			middle.vx += dx;
			middle.vy += dy;
			for ( const end of [ one, two ] ) {
				end.vx -= dx / 2;
				end.vy -= dy / 2;
			}
		}
	};
};

/**
 * Cut every leaf's speed to the maximum, keeping its heading.
 *
 * @param {import('./model').Model} model Model whose leaves move.
 * @return {function(): void} Force.
 */
export const forceClamp = ( model ) => () => {
	for ( const leaf of model.leaves ) {
		const speed = Math.sqrt( leaf.vx * leaf.vx + leaf.vy * leaf.vy );
		if ( speed > MAX_VELOCITY ) {
			leaf.vx *= MAX_VELOCITY / speed;
			leaf.vy *= MAX_VELOCITY / speed;
		}
	}
};

/**
 * Pin each docked leaf in rows under the rest, centred on their span, in the
 * host's order, GAP apart and GAP below; with nothing else standing, one row
 * hangs from the origin. Which leaves dock is read once, as the model is
 * built; their extents, which a refresh resizes, at each tick.
 *
 * @param {import('./model').Model} model Model whose leaves move.
 * @return {function(): void} Force.
 */
export const forceDock = ( model ) => {
	const docked = model.leaves.filter( ( { node } ) => docks( node ) );
	if ( ! docked.length ) {
		return () => {};
	}
	const rest = model.leaves.filter( ( { node } ) => ! docks( node ) );
	return () => {
		let [ halfW, halfH ] = [ 0, 0 ];
		for ( const leaf of docked ) {
			halfW = Math.max( halfW, leaf.halfW );
			halfH = Math.max( halfH, leaf.halfH );
		}
		const [ step, rise ] = [ 2 * halfW + GAP, 2 * halfH + GAP ];
		let [ left, right, bottom ] = [ Infinity, -Infinity, -Infinity ];
		for ( const { x, y, halfW: w, halfH: h } of rest ) {
			left = Math.min( left, x - w );
			right = Math.max( right, x + w );
			bottom = Math.max( bottom, y + h );
		}
		const across = rest.length
			? Math.max( 1, Math.floor( ( right - left + GAP ) / step ) )
			: docked.length;
		const [ middle, top ] = rest.length
			? [ ( left + right ) / 2, bottom + GAP ]
			: [ 0, 0 ];
		docked.forEach( ( leaf, place ) => {
			const row = Math.floor( place / across );
			const inRow = Math.min( across, docked.length - row * across );
			leaf.fx =
				middle + ( ( place % across ) - ( inRow - 1 ) / 2 ) * step;
			leaf.fy = top + halfH + row * rise;
		} );
	};
};
