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

/** Clear space siblings keep between their boxes; the push is zero at it. */
const HULL_GAP = 30;

/** Pixels apart two parallel lines are pushed to; the push is zero at it. */
const PARALLEL_GAP = 30;

/** Least cosine of the angle between two lines that run parallel: 20 degrees. */
const PARALLEL_COS = Math.cos( ( 20 * Math.PI ) / 180 );

/** Share of its shortfall from the gap a pair of parallel lines is pushed, per alpha. */
const PARALLEL_STRENGTH = 0.5;

/** Pixels a node's edge keeps from a line it is not an end of. */
const LINE_CLEARANCE = 15;

/** Space between docked leaves, and between their rows and the rest. */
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
 * so it joins no group. A group holding a center or docked node, which its
 * pin holds, is not pulled.
 *
 * @param {import('./model').Model} model  Model whose leaves move.
 * @param {{x: number, y: number}}  centre The canvas centre, read each tick.
 * @return {function(number): void} Force of `alpha`.
 */
export const forceGroupCentre = ( model, centre ) => {
	const groups = joined( model ).filter(
		( leaves ) => ! leaves.some( pinned )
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
 * a leaf by its circle), along the nearest exit, to `HULL_GAP`, each the share of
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
					if ( two.boxMinX > one.boxMaxX + HULL_GAP ) {
						break;
					}
					if ( 'leaf' === one.type && 'leaf' === two.type ) {
						continue;
					}
					// Each way `two` could move to clear `one`.
					const right = one.boxMaxX - two.boxMinX + HULL_GAP;
					const left = two.boxMaxX - one.boxMinX + HULL_GAP;
					const down = one.boxMaxY - two.boxMinY + HULL_GAP;
					const up = two.boxMaxY - one.boxMinY + HULL_GAP;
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
 * Push apart every two lines that run side by side: within 20 degrees of
 * each other, overlapping along their length, nearer than `PARALLEL_GAP`, and
 * sharing no node. The push is along the first line's normal, by the
 * shortfall from the gap, half to each line, which moves both its ends
 * alike; a pinned end gives its share to the other. Loose lines are left out.
 *
 * @param {import('./model').Model} model Model whose leaves move.
 * @return {function(number): void} Force of `alpha`.
 */
export const forceParallel = ( model ) => {
	const lines = model.links.filter(
		( { source, target, link } ) => ! link.loose && source !== target
	);
	/**
	 * Move a line along a direction by moving both its ends, a pinned end's
	 * share given to the other.
	 *
	 * @param {import('./model').Link} line The line.
	 * @param {number}                 dx   Its push along x.
	 * @param {number}                 dy   Its push along y.
	 */
	const push = ( { source, target }, dx, dy ) => {
		const free = [ source, target ].filter( ( end ) => ! pinned( end ) );
		for ( const end of free ) {
			end.vx += ( 2 * dx ) / free.length;
			end.vy += ( 2 * dy ) / free.length;
		}
	};
	return ( alpha ) => {
		for ( let i = 0; i < lines.length; i++ ) {
			const { source: a1, target: a2 } = lines[ i ];
			const length = Math.hypot( a2.x - a1.x, a2.y - a1.y );
			if ( ! length ) {
				continue;
			}
			const [ ux, uy ] = [
				( a2.x - a1.x ) / length,
				( a2.y - a1.y ) / length,
			];
			for ( let j = i + 1; j < lines.length; j++ ) {
				const { source: b1, target: b2 } = lines[ j ];
				if ( b1 === a1 || b1 === a2 || b2 === a1 || b2 === a2 ) {
					continue;
				}
				const span = Math.hypot( b2.x - b1.x, b2.y - b1.y );
				const along = ( b2.x - b1.x ) * ux + ( b2.y - b1.y ) * uy;
				if ( ! span || Math.abs( along ) < span * PARALLEL_COS ) {
					continue;
				}
				const t1 = ( b1.x - a1.x ) * ux + ( b1.y - a1.y ) * uy;
				const t2 = ( b2.x - a1.x ) * ux + ( b2.y - a1.y ) * uy;
				if ( Math.max( t1, t2 ) <= 0 || Math.min( t1, t2 ) >= length ) {
					continue;
				}
				const apart =
					( ( b1.x + b2.x ) / 2 - a1.x ) * -uy +
					( ( b1.y + b2.y ) / 2 - a1.y ) * ux;
				const short = PARALLEL_GAP - Math.abs( apart );
				if ( short <= 0 ) {
					continue;
				}
				const kick = ( short * alpha * PARALLEL_STRENGTH ) / 2;
				const side = apart < 0 ? -1 : 1;
				push( lines[ j ], -uy * side * kick, ux * side * kick );
				push( lines[ i ], uy * side * kick, -ux * side * kick );
			}
		}
	};
};

/**
 * Push every node nearer than `LINE_CLEARANCE`, by its edge, to a line it is
 * not an end of, off that line: the shortfall times alpha, half to the node
 * and half to the line, whose ends share it by the node's nearness to each.
 * A pinned node or end gives its share to the other side. A node beyond a
 * line's ends is the charge's to keep. A loose line takes no part, nor a
 * leaf with fewer than two lines. It measures a curved line by its straight
 * span.
 *
 * @param {import('./model').Model} model Model whose leaves move.
 * @return {function(number): void} Force of `alpha`.
 */
export const forceOffLines = ( model ) => {
	const drawn = model.links.filter(
		( { source, target, link } ) => ! link.loose && source !== target
	);
	const lines = drawn;
	const count = new Map();
	for ( const { source, target } of drawn ) {
		count.set( source, ( count.get( source ) ?? 0 ) + 1 );
		count.set( target, ( count.get( target ) ?? 0 ) + 1 );
	}
	// A leaf with one line stays on it.
	const leaves = model.leaves.filter( ( leaf ) => count.get( leaf ) > 1 );
	return ( alpha ) => {
		for ( const { source: a, target: b } of lines ) {
			const [ dx, dy ] = [ b.x - a.x, b.y - a.y ];
			const length = dx * dx + dy * dy;
			if ( ! length ) {
				continue;
			}
			for ( const leaf of leaves ) {
				if ( leaf === a || leaf === b ) {
					continue;
				}
				const t =
					( ( leaf.x - a.x ) * dx + ( leaf.y - a.y ) * dy ) / length;
				if ( t <= 0 || t >= 1 ) {
					continue;
				}
				const [ ox, oy ] = [
					leaf.x - ( a.x + t * dx ),
					leaf.y - ( a.y + t * dy ),
				];
				const off = Math.hypot( ox, oy );
				const short = ( LINE_CLEARANCE - ( off - leaf.halfW ) ) * alpha;
				if ( short <= 0 ) {
					continue;
				}
				const [ nx, ny ] = off
					? [ ox / off, oy / off ]
					: [ -dy / Math.sqrt( length ), dx / Math.sqrt( length ) ];
				const ends = [
					{ end: a, w: 1 - t },
					{ end: b, w: t },
				].filter( ( { end } ) => ! pinned( end ) );
				const free = ! pinned( leaf );
				if ( ! free && ! ends.length ) {
					continue;
				}
				const mine = free ? short / ( ends.length ? 2 : 1 ) : 0;
				const theirs = short - mine;
				const weight = ends.reduce( ( sum, { w } ) => sum + w, 0 );
				leaf.vx += nx * mine;
				leaf.vy += ny * mine;
				for ( const { end, w } of ends ) {
					end.vx -= ( nx * theirs * w ) / weight;
					end.vy -= ( ny * theirs * w ) / weight;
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
