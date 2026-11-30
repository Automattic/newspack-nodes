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

/** Share of its mass centre's distance to the centre a group is pulled, per alpha. */
const CENTRE_PULL = 0.1;

/** Pixels a line's free end is put clear of a line it crossed. */
const CLEAR_MARGIN = 4;

/** Clear space siblings keep between their boxes; the push is zero at it. */
const GAP = 24;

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
 * branch as a whole.
 *
 * @param {import('./model').Model} model Model whose leaves move.
 * @return {function(number): void} Force of `alpha`.
 */
export const forceCohesion = ( model ) => {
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
		}
	};
};

/**
 * The leaves the pulling lines join, each set a group.
 *
 * @param {import('./model').Model} model Model to group.
 * @return {import('./model').Leaf[][]} The groups, a lone leaf one of its own.
 */
const joined = ( model ) => {
	const root = new Map( model.leaves.map( ( leaf ) => [ leaf, leaf ] ) );
	const find = ( leaf ) => {
		while ( root.get( leaf ) !== leaf ) {
			root.set( leaf, root.get( root.get( leaf ) ) );
			leaf = root.get( leaf );
		}
		return leaf;
	};
	for ( const { source, target } of model.pulls ) {
		root.set( find( source ), find( target ) );
	}
	const groups = new Map();
	for ( const leaf of model.leaves ) {
		const top = find( leaf );
		groups.set( top, [ ...( groups.get( top ) ?? [] ), leaf ] );
	}
	return [ ...groups.values() ];
};

/**
 * Pull each group of leaves its lines pull together toward the centre as a
 * whole, as d3's `forceCenter` moves a whole layout: every leaf of a group
 * takes the same push, by how far the group's mass centre stands from the
 * centre, so the pull never bends a group. A line across hulls pulls nothing,
 * so it joins no group. A group holding a center node, which its pin
 * holds, is not pulled.
 *
 * @param {import('./model').Model} model  Model whose leaves move.
 * @param {{x: number, y: number}}  centre The canvas centre, read each tick.
 * @return {function(number): void} Force of `alpha`.
 */
export const forceGroupCentre = ( model, centre ) => {
	const groups = joined( model ).filter(
		( leaves ) => ! leaves.some( ( { node } ) => node.center )
	);
	return ( alpha ) => {
		for ( const leaves of groups ) {
			let [ x, y ] = [ 0, 0 ];
			for ( const leaf of leaves ) {
				x += leaf.x;
				y += leaf.y;
			}
			const strength = alpha * CENTRE_PULL;
			const dx = ( centre.x - x / leaves.length ) * strength;
			const dy = ( centre.y - y / leaves.length ) * strength;
			for ( const leaf of leaves ) {
				leaf.vx += dx;
				leaf.vy += dy;
			}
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
 * Part overlapping siblings, at least one of them a hull (a branch by its box,
 * a leaf by its circle), along the nearest exit, to the gap, each the share of
 * the way the other's leaves hold, so a part's common centre never moves. Two
 * leaves are left to the charge. The push is exactly zero at the gap and
 * ignores alpha, so the layout ends with every hull clear of its siblings.
 * Siblings sorted by left edge test only the neighbors their box can still
 * reach in x. A branch's push moves all of its leaves; its box is as
 * `updateBoxes` last left it.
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
					if ( 'leaf' === one.type && 'leaf' === two.type ) {
						continue;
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
 * Which side of the line from `a` to `b` a point lies on, by sign.
 *
 * @param {{x: number, y: number}} a A point of the line.
 * @param {{x: number, y: number}} b Another.
 * @param {{x: number, y: number}} p The point.
 * @return {number} Positive on one side, negative on the other.
 */
const side = ( a, b, p ) =>
	( b.x - a.x ) * ( p.y - a.y ) - ( b.y - a.y ) * ( p.x - a.x );

/**
 * Whether two segments cross, each end of either strictly on its own side of
 * the other.
 *
 * @param {Object} a One end of the first.
 * @param {Object} b Its other end.
 * @param {Object} c One end of the second.
 * @param {Object} d Its other end.
 * @return {boolean} Whether they cross.
 */
const crosses = ( a, b, c, d ) =>
	side( a, b, c ) * side( a, b, d ) < 0 &&
	side( c, d, a ) * side( c, d, b ) < 0;

/**
 * Keep every line a host names `clears` from crossing another that is not
 * loose, or outgrowing its length: wherever it crosses one, put the end it
 * names back on the far end's side of that line, `CLEAR_MARGIN` clear, and
 * drop its speed across it; then, past the line's length, pull that end back
 * along the line to it and drop its speed outward, which crosses nothing new.
 * It runs after each tick, on the positions the tick left, and measures a
 * curved line by its straight span. A pinned end is never moved.
 *
 * @param {import('./model').Model}                  model  Model whose leaves move.
 * @param {function(import('./model').Link): number} length Pixels between a line's ends' centres at rest.
 * @return {function(): void} Run after a tick.
 */
export const keepClear = ( model, length ) => {
	const clear = model.links.flatMap( ( line ) => {
		const { source, target, link } = line;
		if ( ! link.clears ) {
			return [];
		}
		const [ free, held ] =
			link.clears === target.id ? [ target, source ] : [ source, target ];
		return pinned( free ) ? [] : [ { free, held, line } ];
	} );
	const others = model.links.filter( ( { link } ) => ! link.loose );
	return () => {
		for ( const { free, held, line } of clear ) {
			for ( const { source, target } of others ) {
				const touches = [ source, target ].some(
					( end ) => end === free || end === held
				);
				if ( touches || ! crosses( held, free, source, target ) ) {
					continue;
				}
				const span =
					Math.hypot( target.x - source.x, target.y - source.y ) || 1;
				let nx = ( source.y - target.y ) / span;
				let ny = ( target.x - source.x ) / span;
				if (
					( held.x - source.x ) * nx + ( held.y - source.y ) * ny <
					0
				) {
					[ nx, ny ] = [ -nx, -ny ];
				}
				const out =
					( free.x - source.x ) * nx + ( free.y - source.y ) * ny;
				free.x += nx * ( CLEAR_MARGIN - out );
				free.y += ny * ( CLEAR_MARGIN - out );
				const across = free.vx * nx + free.vy * ny;
				if ( across < 0 ) {
					free.vx -= nx * across;
					free.vy -= ny * across;
				}
			}
			const most = length( line );
			const reach = Math.hypot( free.x - held.x, free.y - held.y );
			if ( reach > most ) {
				const [ ux, uy ] = [
					( free.x - held.x ) / reach,
					( free.y - held.y ) / reach,
				];
				free.x = held.x + ux * most;
				free.y = held.y + uy * most;
				const outward = free.vx * ux + free.vy * uy;
				if ( outward > 0 ) {
					free.vx -= ux * outward;
					free.vy -= uy * outward;
				}
			}
		}
	};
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
