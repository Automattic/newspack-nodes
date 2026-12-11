/**
 * The force graph's placement and forces: pure layout math over a model.
 *
 * Each force is a function of `alpha` that adds velocity to leaves, in the
 * shape a d3 simulation takes. A branch has no velocity of its own: its box,
 * centre and radius follow its children through `updateBoxes`.
 */

import { forceManyBody, hierarchy, pack } from 'd3';
import { HULL_PADDING } from './hulls';
import { docks, solid } from './model';
import type { Body, Branch, Leaf, Link, Model, Point, Size } from './model';

/** Share of its distance to a branch's mass centre a leaf is pulled, per alpha. */
const COHESION = 0.1;

/** Multiplier on cohesion from each depth of branch to the one above it. */
const COHESION_FALLOFF = 0.9;

/** Share of its mass centre's distance to the centre a group is pulled, per alpha. */
const CENTRE_PULL = 0.03;

/** Clear space siblings keep between their boxes; the push is zero at it. */
const HULL_GAP = 30;

/** Clear space chains keep between their rects; the push is zero at it. */
const CHAIN_GAP = 60;

/** Pixels apart two parallel lines are pushed to; the push is zero at it. */
const PARALLEL_GAP = 30;

/** Least cosine of the angle between two lines that run parallel: 20 degrees. */
const PARALLEL_COS = Math.cos( ( 20 * Math.PI ) / 180 );

/** Share of its shortfall from the gap a pair of parallel lines is pushed, per alpha. */
const PARALLEL_STRENGTH = 0.5;

/** Space between docked leaves, and between their rows and the rest. */
const GAP = 24;

/**
 * What `placeNodes` packs: the bodies, under a root holding the top level.
 * The root's `type?: never` lets `'leaf' === data.type` narrow to a leaf.
 */
type Packed = Body | { type?: never; children: Body[] };

/** The charge each leaf carries, as the class grapher's do, a host's aside. */
export const CHARGE = -1000;

/**
 * Refit every branch's box, centre, radius and mass centre to its children.
 *
 * A leaf's box is its rect plus the hull padding, so the box a force sees
 * matches the hull on screen. A branch's mass centre weighs each child's own
 * mass centre by its population, so it is the mean of the branch's leaves.
 *
 * @param model The model.
 */
export const updateBoxes = ( model: Model ): void => {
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
					? [ child.massX, child.massY ]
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
		branch.massX = sumX / branch.population;
		branch.massY = sumY / branch.population;
		const halfW = ( maxX - minX ) / 2;
		const halfH = ( maxY - minY ) / 2;
		branch.radius = Math.sqrt( halfW * halfW + halfH * halfH );
	}
};

/**
 * Box every leaf by its rect, as siblings meet it. A branch's own box is
 * `updateBoxes`'s.
 *
 * @param model The model.
 */
export const boxLeaves = ( model: Model ): void => {
	const leaves = model.leaves;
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
 * @param model Model whose leaves move.
 * @param size  Canvas size.
 */
export const placeNodes = ( model: Model, { width, height }: Size ): void => {
	const root = hierarchy< Packed >(
		{ children: model.siblings[ 0 ] },
		// The shape every body shares; a leaf has no `children`.
		( body: { type?: Body[ 'type' ]; children?: Body[] } ) =>
			body.children?.length ? body.children : null
	).sum( ( body ) => ( 'leaf' === body.type ? 1 : 0 ) );
	const packed = pack< Packed >()
		.radius( ( { data } ) =>
			'leaf' === data.type ? Math.sqrt( data.halfW * data.halfH ) : 0
		)
		.padding( HULL_PADDING )( root );

	const aspect = Math.sqrt( width / height );
	for ( const { data: leaf, x, y } of packed.leaves() ) {
		if ( 'leaf' === leaf.type ) {
			leaf.x = width / 2 + ( x - packed.x ) * aspect;
			leaf.y = height / 2 + ( y - packed.y ) / aspect;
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
 * @param model Model whose leaves move.
 * @return Force of `alpha`.
 */
export const forceCohesion = (
	model: Model
): ( ( alpha: number ) => void ) => {
	const deepest = Math.max( 0, ...model.branches.map( ( b ) => b.depth ) );
	const share = new Map(
		model.branches.map( ( branch ) => [
			branch,
			COHESION * COHESION_FALLOFF ** ( deepest - branch.depth ),
		] )
	);
	return ( alpha ) => {
		for ( const leaf of model.leaves ) {
			for ( const ancestor of leaf.ancestors ) {
				const pull = share.get( ancestor );
				if ( undefined === pull ) {
					throw new Error(
						`forceCohesion: ${ ancestor.id } unmodelled`
					);
				}
				const strength = alpha * pull;
				leaf.vx += ( ancestor.massX - leaf.x ) * strength;
				leaf.vy += ( ancestor.massY - leaf.y ) * strength;
			}
		}
	};
};

/**
 * The leaves the pulling lines join, each set a group.
 *
 * @param model Model to group.
 * @return The groups, a lone leaf one of its own.
 */
const joined = ( model: Model ): Leaf[][] => {
	const root = new Map( model.leaves.map( ( leaf ) => [ leaf, leaf ] ) );
	const up = ( leaf: Leaf ): Leaf => {
		const parent = root.get( leaf );
		if ( ! parent ) {
			throw new Error( `joined: ${ leaf.id } is not in the model` );
		}
		return parent;
	};
	const find = ( leaf: Leaf ): Leaf => {
		while ( up( leaf ) !== leaf ) {
			root.set( leaf, up( up( leaf ) ) );
			leaf = up( leaf );
		}
		return leaf;
	};
	for ( const { source, target } of model.pulls ) {
		root.set( find( source ), find( target ) );
	}
	const groups = new Map< Leaf, Leaf[] >();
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
 * @param model  Model whose leaves move.
 * @param centre The canvas centre, read each tick.
 * @return Force of `alpha`.
 */
export const forceGroupCentre = (
	model: Model,
	centre: Point
): ( ( alpha: number ) => void ) => {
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
 * @param body The body.
 * @return Whether it is pinned.
 */
const pinned = ( body: Body ): boolean =>
	'leaf' === body.type && ( !! body.node.center || docks( body.node ) );

/** What `part` reads of a body or a chain: its box and the leaves it moves. */
type Boxed = Pick<
	Body,
	'boxMinX' | 'boxMaxX' | 'boxMinY' | 'boxMaxY' | 'leafNodes'
>;

/** How two boxes part: the unit direction the second moves, and how far in all. */
type Exit = [ dx: number, dy: number, distance: number ];

/**
 * How far the second box must move one way along an axis to clear the first
 * by `gap`.
 *
 * @param one First box.
 * @param two Second box, which the direction moves.
 * @param dx  Its unit direction along x, or zero.
 * @param dy  Its unit direction along y, or zero.
 * @param gap Clear space they keep.
 * @return The exit, its distance at most zero when they are clear that way.
 */
const exitBy = (
	one: Boxed,
	two: Boxed,
	dx: number,
	dy: number,
	gap: number
): Exit => {
	const [ min, max ] =
		0 === dy
			? [ one.boxMaxX - two.boxMinX, two.boxMaxX - one.boxMinX ]
			: [ one.boxMaxY - two.boxMinY, two.boxMaxY - one.boxMinY ];
	return [ dx, dy, ( dx + dy > 0 ? min : max ) + gap ];
};

/** The four ways along an axis, right, left, down and up, in `nearestExit`'s order. */
const WAYS: Array< [ number, number ] > = [
	[ 1, 0 ],
	[ -1, 0 ],
	[ 0, 1 ],
	[ 0, -1 ],
];

/**
 * The shortest of the four ways along an axis that clears two boxes to `gap`.
 *
 * @param one First box.
 * @param two Second box, which the direction moves.
 * @param gap Clear space they keep.
 * @return The exit, its distance at most zero when they are clear.
 */
const nearestExit = ( one: Boxed, two: Boxed, gap: number ): Exit =>
	WAYS.map( ( [ dx, dy ] ) => exitBy( one, two, dx, dy, gap ) ).reduce(
		( best, exit ) => ( exit[ 2 ] < best[ 2 ] ? exit : best )
	);

/**
 * The way square to the side of the first box the second lies on, its
 * offset measured against how far each axis must reach, so a chain beside a
 * wide one parts sideways rather than by the shallower overlap.
 *
 * @param one First box.
 * @param two Second box, which the direction moves.
 * @param gap Clear space they keep.
 * @return The exit, its distance zero when they are clear.
 */
const sideExit = ( one: Boxed, two: Boxed, gap: number ): Exit => {
	const cx = ( two.boxMinX + two.boxMaxX - one.boxMinX - one.boxMaxX ) / 2;
	const cy = ( two.boxMinY + two.boxMaxY - one.boxMinY - one.boxMaxY ) / 2;
	const reachX =
		( one.boxMaxX - one.boxMinX + two.boxMaxX - two.boxMinX ) / 2 + gap;
	const reachY =
		( one.boxMaxY - one.boxMinY + two.boxMaxY - two.boxMinY ) / 2 + gap;
	const overX = reachX - Math.abs( cx );
	const overY = reachY - Math.abs( cy );
	if ( overX <= 0 || overY <= 0 ) {
		return [ 1, 0, 0 ];
	}
	return Math.abs( cx ) / reachX >= Math.abs( cy ) / reachY
		? [ cx < 0 ? -1 : 1, 0, overX ]
		: [ 0, cy < 0 ? -1 : 1, overY ];
};

/**
 * Part two boxes along an exit, each the share of the way the other's leaves
 * hold, so their common centre never moves; a held one gives its share to
 * the other, and two held stay. The push ignores alpha.
 *
 * @param one     First box.
 * @param two     Second box.
 * @param exit    The way the second moves from the first, and how far.
 * @param oneHeld Whether the first holds still.
 * @param twoHeld Whether the second holds still.
 */
const part = (
	one: Boxed,
	two: Boxed,
	[ dx, dy, distance ]: Exit,
	oneHeld: boolean,
	twoHeld: boolean
): void => {
	if ( distance <= 0 || ( oneHeld && twoHeld ) ) {
		return;
	}
	const ones = oneHeld ? Infinity : one.leafNodes.length;
	const twos = twoHeld ? Infinity : two.leafNodes.length;
	const kickOne =
		Infinity === twos ? distance : ( distance * twos ) / ( ones + twos );
	const kickTwo = distance - kickOne;
	for ( const leaf of one.leafNodes ) {
		leaf.vx -= dx * kickOne;
		leaf.vy -= dy * kickOne;
	}
	for ( const leaf of two.leafNodes ) {
		leaf.vx += dx * kickTwo;
		leaf.vy += dy * kickTwo;
	}
};

/** A sibling as parting moves it: a body, or a clump of leaves lines join. */
type Part = Boxed & {
	body: Body | null;
	held: boolean;
	branch: boolean;
	solid: boolean;
};

/**
 * A sibling set as parting moves it: each branch whole, each solid leaf alone,
 * and every other leaf with the leaves of the set its pulling lines join, as
 * one clump boxed by its leaves.
 *
 * @param bodies The siblings.
 * @param group  Each leaf's group of leaves the pulling lines join.
 * @return The parts.
 */
const partsOf = ( bodies: Body[], group: Map< Leaf, Leaf[] > ): Part[] => {
	const clumps = new Map< Leaf[], Leaf[] >();
	const parts: Part[] = [];
	for ( const body of bodies ) {
		if ( 'branch' === body.type || solid( body.node ) ) {
			parts.push( {
				boxMinX: 0,
				boxMaxX: 0,
				boxMinY: 0,
				boxMaxY: 0,
				leafNodes: body.leafNodes,
				body,
				held: pinned( body ),
				branch: 'branch' === body.type,
				solid: 'leaf' === body.type,
			} );
			continue;
		}
		const key = group.get( body ) ?? [ body ];
		clumps.set( key, [ ...( clumps.get( key ) ?? [] ), body ] );
	}
	for ( const leaves of clumps.values() ) {
		parts.push( {
			boxMinX: 0,
			boxMaxX: 0,
			boxMinY: 0,
			boxMaxY: 0,
			leafNodes: leaves,
			body: null,
			held: leaves.some( pinned ),
			branch: false,
			solid: false,
		} );
	}
	return parts;
};

/**
 * Box each part as `boxLeaves` and `updateBoxes` last left its members.
 *
 * @param parts The parts.
 */
const boxParts = ( parts: Part[] ): void => {
	for ( const piece of parts ) {
		const leaves = piece.body ? [ piece.body ] : piece.leafNodes;
		piece.boxMinX = Math.min( ...leaves.map( ( l ) => l.boxMinX ) );
		piece.boxMaxX = Math.max( ...leaves.map( ( l ) => l.boxMaxX ) );
		piece.boxMinY = Math.min( ...leaves.map( ( l ) => l.boxMinY ) );
		piece.boxMaxY = Math.max( ...leaves.map( ( l ) => l.boxMaxY ) );
	}
};

/**
 * The way out of a wedge for each part two siblings push opposite ways along
 * one axis: along the other axis, to the side that clears all its pushers
 * soonest.
 *
 * @param pairs The overlapping pairs and the way each pair's second moves.
 * @return Each wedged part's way out.
 */
const wedgeWays = (
	pairs: Array< [ Part, Part, Exit ] >
): Map< Part, [ number, number ] > => {
	const pushes = new Map< Part, Array< [ Part, number, number ] > >();
	const push = ( piece: Part, by: Part, dx: number, dy: number ) =>
		pushes.set( piece, [
			...( pushes.get( piece ) ?? [] ),
			[ by, dx, dy ],
		] );
	for ( const [ one, two, [ dx, dy ] ] of pairs ) {
		push( two, one, dx, dy );
		push( one, two, -dx, -dy );
	}
	const ways = new Map< Part, [ number, number ] >();
	for ( const [ piece, by ] of pushes ) {
		const opposed = ( x: number, y: number ) =>
			by.some( ( [ , dx, dy ] ) => dx === x && dy === y ) &&
			by.some( ( [ , dx, dy ] ) => dx === -x && dy === -y );
		const across = opposed( 1, 0 ) ? 1 : 0;
		if ( ! across && ! opposed( 0, 1 ) ) {
			continue;
		}
		const sides: Array< [ number, number ] > = across
			? [
					[ 0, 1 ],
					[ 0, -1 ],
			  ]
			: [
					[ 1, 0 ],
					[ -1, 0 ],
			  ];
		const reach = ( [ dx, dy ]: [ number, number ] ) =>
			Math.max(
				...by.map(
					( [ other ] ) =>
						exitBy( other, piece, dx, dy, HULL_GAP )[ 2 ]
				)
			);
		ways.set(
			piece,
			reach( sides[ 0 ] ) <= reach( sides[ 1 ] ) ? sides[ 0 ] : sides[ 1 ]
		);
	}
	return ways;
};

/**
 * Part overlapping siblings, at least one of them a hull, or two solid
 * leaves, along the nearest exit, to `HULL_GAP`, each the share of the way
 * the other's leaves hold, so a pair's common centre never moves. Leaves the
 * pulling lines join part as one clump, so a hull never tears them apart. A
 * part two siblings push opposite ways along one axis would sit in the wedge
 * between them, so it parts from both along the other axis instead, to the
 * side that clears them soonest. Any other two parts are left to the charge.
 * The push is exactly zero at the gap and ignores alpha, so the layout ends
 * with every pair it parts clear. Parts sorted by left edge test only the
 * neighbors their box can still reach in x. A branch's push moves all of its
 * leaves; its box is as `updateBoxes` last left it.
 *
 * @param model Model whose leaves move.
 * @return Force.
 */
export const forceSiblings = ( model: Model ): ( () => void ) => {
	const group = new Map(
		joined( model ).flatMap( ( leaves ) =>
			leaves.map( ( leaf ) => [ leaf, leaves ] as const )
		)
	);
	const sets = model.siblings.map( ( bodies ) => partsOf( bodies, group ) );
	return () => {
		boxLeaves( model );
		for ( const parts of sets ) {
			boxParts( parts );
			parts.sort( ( a, b ) => a.boxMinX - b.boxMinX );
			const pairs: Array< [ Part, Part, Exit ] > = [];
			for ( let i = 0; i < parts.length; i++ ) {
				const one = parts[ i ];
				for ( let j = i + 1; j < parts.length; j++ ) {
					const two = parts[ j ];
					if ( two.boxMinX > one.boxMaxX + HULL_GAP ) {
						break;
					}
					if (
						! one.branch &&
						! two.branch &&
						! ( one.solid && two.solid )
					) {
						continue;
					}
					const exit = nearestExit( one, two, HULL_GAP );
					if ( exit[ 2 ] > 0 ) {
						pairs.push( [ one, two, exit ] );
					}
				}
			}
			const ways = wedgeWays( pairs );
			for ( const [ one, two, nearest ] of pairs ) {
				const twoWay = ways.get( two );
				const oneWay = ways.get( one );
				let exit = nearest;
				if ( twoWay ) {
					exit = exitBy( one, two, ...twoWay, HULL_GAP );
				} else if ( oneWay ) {
					const [ dx, dy, distance ] = exitBy(
						two,
						one,
						...oneWay,
						HULL_GAP
					);
					exit = [ -dx, -dy, distance ];
				}
				part( one, two, exit, one.held, two.held );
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
 * @param model Model whose leaves move.
 * @return Force of `alpha`.
 */
export const forceParallel = (
	model: Model
): ( ( alpha: number ) => void ) => {
	const lines = model.links.filter( ( { link } ) => ! link.loose );
	/**
	 * Move a line along a direction by moving both its ends, a pinned end's
	 * share given to the other.
	 *
	 * @param line The line.
	 * @param dx   Its push along x.
	 * @param dy   Its push along y.
	 */
	const push = ( { source, target }: Link, dx: number, dy: number ): void => {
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

/** A charge that acts only within each chain, as d3's many-body force. */
export interface ChainCharge {
	( alpha: number ): void;
	initialize: ( nodes: Leaf[], random: () => number ) => void;
	strength: {
		(): ( leaf: Leaf ) => number;
		( strength: ( leaf: Leaf ) => number ): ChainCharge;
	};
}

/**
 * Charge the leaves of each chain against each other and no other, so a
 * chain stays as tight as its lines hold it while `forceChains` keeps the
 * chains apart. Every chain takes the strength the force is given.
 *
 * @param model Model whose chains are charged.
 * @return Force.
 */
export const forceCharge = ( model: Model ): ChainCharge => {
	const parts = model.chains.map( () => forceManyBody< Leaf >() );
	let strength: ( leaf: Leaf ) => number = () => CHARGE;
	const force = ( ( alpha: number ) =>
		parts.forEach( ( one ) => one( alpha ) ) ) as ChainCharge;
	force.initialize = ( _nodes, random ) =>
		parts.forEach(
			( one, i ) => one.initialize?.( model.chains[ i ], random )
		);
	force.strength = ( ( next?: ( leaf: Leaf ) => number ) => {
		if ( ! next ) {
			return strength;
		}
		strength = next;
		parts.forEach( ( one ) => one.strength( next ) );
		return force;
	} ) as ChainCharge[ 'strength' ];
	return force;
};

/**
 * The innermost group holding every leaf of a chain, null for the root.
 *
 * @param chain The chain.
 * @return Its group.
 */
const home = ( chain: Leaf[] ): Branch | null => {
	const holds = ( group: Branch ) =>
		chain.every( ( { ancestors } ) => ancestors.has( group ) );
	let group = chain[ 0 ].parent;
	while ( group && ! holds( group ) ) {
		group = group.parent;
	}
	return group;
};

/**
 * Part every two chains with one home whose rects come within `CHAIN_GAP`,
 * by the box round each chain's rects, on the side one lies on, so chains
 * spread round each other rather than stack; a chain holding a pinned leaf
 * holds still. Chains with different homes are left to their hulls, so a
 * chain spanning groups never pushes a small one out of its own.
 *
 * @param model Model whose leaves move.
 * @return Force.
 */
export const forceChains = ( model: Model ): ( () => void ) => {
	const held = model.chains.map( ( chain ) => chain.some( pinned ) );
	const homes = model.chains.map( home );
	return () => {
		boxLeaves( model );
		const boxes = model.chains.map( ( chain ) => ( {
			boxMinX: Math.min( ...chain.map( ( leaf ) => leaf.boxMinX ) ),
			boxMaxX: Math.max( ...chain.map( ( leaf ) => leaf.boxMaxX ) ),
			boxMinY: Math.min( ...chain.map( ( leaf ) => leaf.boxMinY ) ),
			boxMaxY: Math.max( ...chain.map( ( leaf ) => leaf.boxMaxY ) ),
			leafNodes: chain,
		} ) );
		for ( let i = 0; i < boxes.length; i++ ) {
			for ( let j = i + 1; j < boxes.length; j++ ) {
				if ( homes[ i ] !== homes[ j ] ) {
					continue;
				}
				part(
					boxes[ i ],
					boxes[ j ],
					sideExit( boxes[ i ], boxes[ j ], CHAIN_GAP ),
					held[ i ],
					held[ j ]
				);
			}
		}
	};
};

/**
 * Wrap a force so the moves it gives a chain's leaves never turn the chain:
 * the turn they sum to is taken back across it, about its middle, or about
 * its pin when one holds it, which may push it but never turn it about
 * itself. A leaf alone, or a chain two pins hold, keeps its moves whole. The
 * wrapper carries the force's own methods.
 *
 * @param model Model whose leaves move.
 * @param force The force to wrap.
 * @return The wrapped force.
 */
export const steadied = < F extends ( alpha: number ) => void >(
	model: Model,
	force: F
): F => {
	const turning = model.chains.flatMap( ( chain ) => {
		const pins = chain.filter( pinned );
		const free = chain.filter( ( leaf ) => ! pinned( leaf ) );
		return pins.length < 2 && free.length + pins.length > 1
			? [ { free, pin: pins[ 0 ] } ]
			: [];
	} );
	const wrapped = ( alpha: number ) => {
		const before = turning.map( ( { free } ) =>
			free.map( ( { vx, vy } ) => [ vx, vy ] )
		);
		force( alpha );
		turning.forEach( ( { free, pin }, i ) =>
			unturn( free, before[ i ], pin )
		);
	};
	return Object.assign( wrapped, force );
};

/**
 * Take back from a chain's free leaves the turn their moves since `before`
 * sum to, about the pin, else about their middle, leaving the push.
 *
 * @param chain  The chain's free leaves.
 * @param before Each leaf's velocity before the moves.
 * @param pin    The leaf holding the chain, if one does.
 */
const unturn = ( chain: Leaf[], before: number[][], pin?: Leaf ): void => {
	const n = chain.length;
	const mx = pin?.x ?? chain.reduce( ( sum, leaf ) => sum + leaf.x, 0 ) / n;
	const my = pin?.y ?? chain.reduce( ( sum, leaf ) => sum + leaf.y, 0 ) / n;
	let [ turn, spread ] = [ 0, 0 ];
	chain.forEach( ( { x, y, vx, vy }, i ) => {
		turn +=
			( x - mx ) * ( vy - before[ i ][ 1 ] ) -
			( y - my ) * ( vx - before[ i ][ 0 ] );
		spread += ( x - mx ) ** 2 + ( y - my ) ** 2;
	} );
	const spin = spread ? turn / spread : 0;
	for ( const leaf of chain ) {
		leaf.vx += spin * ( leaf.y - my );
		leaf.vy -= spin * ( leaf.x - mx );
	}
};

/**
 * Pin each docked leaf in rows under the rest, centred on their span, in the
 * host's order, GAP apart and GAP below; with nothing else standing, one row
 * hangs from the origin. Which leaves dock is read once, as the model is
 * built; their extents, which a refresh resizes, at each tick.
 *
 * @param model Model whose leaves move.
 * @return Force.
 */
export const forceDock = ( model: Model ): ( () => void ) => {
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
