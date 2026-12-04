/**
 * What follows a changed graph: how a model's shape differs from the one
 * before it, what a model of the same shape takes over, where a new model's
 * leaves start, and which of them crowd a sibling.
 *
 * Shape is the nodes, which of them are centered, docked or solid, their
 * charges, the links' ends, distances and strengths, which links are loose and
 * the tree of hulls.
 * Text, classes, weights and extents are not shape: a model takes those over in
 * place.
 */

import { boxLeaves, updateBoxes } from './forces';
import { docks, solid } from './model';
import type { Branch, Leaf, Link, Model, Point, Size } from './model';

/**
 * Links by their ends, their distance, their strength and whether they are
 * loose, parallel links told apart by their turn.
 *
 * @param links Links.
 * @return Links by key.
 */
const byEnds = ( links: Link[] ): Map< string, Link > => {
	const turns = new Map();
	return new Map(
		links.map( ( link ) => {
			const { source, target, link: host } = link;
			const alike = JSON.stringify( [
				source.id,
				target.id,
				host.distance,
				host.strength,
				!! host.loose,
			] );
			const turn = turns.get( alike ) ?? 0;
			turns.set( alike, turn + 1 );
			return [ `${ turn } ${ alike }`, link ];
		} )
	);
};

/**
 * Bodies by id. A node may carry a hull's id, so leaves and branches take a
 * map each.
 *
 * @param bodies Leaves or branches.
 * @return Bodies by id.
 */
const byId = < T extends { id: string } >( bodies: T[] ): Map< string, T > =>
	new Map( bodies.map( ( body ) => [ body.id, body ] ) );

/**
 * What a map holds under a key the caller knows it holds, as a model of the
 * same shape holds every body of the other.
 *
 * @param map    The map.
 * @param key    The key.
 * @param reader Who reads, named in the error.
 * @return The value.
 */
const held = < T >( map: Map< string, T >, key: string, reader: string ): T => {
	const value = map.get( key );
	if ( undefined === value ) {
		throw new Error( `${ reader }: no ${ key }` );
	}
	return value;
};

/**
 * Whether two maps have the same keys.
 *
 * @param one A map.
 * @param two Another.
 * @return True when each has every key of the other.
 */
const sameKeys = (
	one: Map< string, unknown >,
	two: Map< string, unknown >
): boolean =>
	one.size === two.size &&
	[ ...one.keys() ].every( ( key ) => two.has( key ) );

/**
 * Whether two leaves take up different room.
 *
 * @param one A leaf.
 * @param two Another.
 * @return True when either extent differs.
 */
const resized = ( one: Leaf, two: Leaf ): boolean =>
	one.halfW !== two.halfW || one.halfH !== two.halfH;

/**
 * Whether a model's hulls hold its survivors as the hulls before it did. A
 * hull in both models is under the same ones of the hulls in both, and a new
 * hull holds a leaf that is new or back: a removal that dissolves a hull, and
 * the return that forms it again, change nothing about the rest.
 *
 * @param was       The model in place.
 * @param next      The model that follows.
 * @param survivors Leaves in both, by id.
 * @return True when nothing was regrouped.
 */
const sameHulls = (
	was: Model,
	next: Model,
	survivors: Map< string, Leaf >
): boolean => {
	const before = byId( was.branches );
	const after = byId( next.branches );
	const under = ( branch: Branch, others: Map< string, Branch > ) =>
		JSON.stringify(
			[ ...branch.ancestors ].flatMap( ( { id } ) =>
				others.has( id ) ? [ id ] : []
			)
		);

	return next.branches.every( ( branch ) => {
		const old = before.get( branch.id );
		return old
			? under( old, after ) === under( branch, before )
			: ! branch.leafNodes.every( ( { id } ) => survivors.has( id ) );
	} );
};

/**
 * How a model's shape differs from the one it follows.
 *
 * @param was  The model in place.
 * @param next The model that follows.
 * @return Whether the whole shape, and the surviving nodes with their hulls and the links among them, are as they were.
 */
export const compare = (
	was: Model,
	next: Model
): { same: boolean; sameSurvivors: boolean } => {
	const before = byId( was.leaves );
	const survivors = byId(
		next.leaves.filter( ( { id } ) => before.has( id ) )
	);
	const among = ( { links }: Model ) =>
		byEnds(
			links.filter(
				( { source, target } ) =>
					survivors.has( source.id ) && survivors.has( target.id )
			)
		);

	const sameSurvivors =
		[ ...survivors.values() ].every( ( leaf ) => {
			const old = held( before, leaf.id, 'compare' );
			return (
				old.parent?.id === leaf.parent?.id &&
				!! old.node.center === !! leaf.node.center &&
				docks( old.node ) === docks( leaf.node ) &&
				solid( old.node ) === solid( leaf.node ) &&
				old.node.charge === leaf.node.charge
			);
		} ) &&
		sameKeys( among( was ), among( next ) ) &&
		sameHulls( was, next, survivors );

	return {
		same:
			sameSurvivors &&
			survivors.size === was.leaves.length &&
			survivors.size === next.leaves.length &&
			was.branches.length === next.branches.length,
		sameSurvivors,
	};
};

/**
 * Hand a model the host data and the extents of another of its shape.
 *
 * @param model The model in place.
 * @param next  A model of the same shape.
 * @return The leaves whose extents changed.
 */
export const refresh = ( model: Model, next: Model ): Leaf[] => {
	const nodes = byId( next.leaves );
	const grown = model.leaves.filter( ( leaf ) =>
		resized( leaf, held( nodes, leaf.id, 'refresh' ) )
	);
	for ( const leaf of model.leaves ) {
		const { node, halfW, halfH, radius } = held(
			nodes,
			leaf.id,
			'refresh'
		);
		Object.assign( leaf, { node, halfW, halfH, radius } );
	}
	const branches = byId( next.branches );
	for ( const branch of model.branches ) {
		branch.group = held( branches, branch.id, 'refresh' ).group;
	}
	const links = byEnds( next.links );
	for ( const [ key, link ] of byEnds( model.links ) ) {
		link.link = held( links, key, 'refresh' ).link;
	}
	return grown;
};

/**
 * Give every new leaf a place, working out from the placed ones: beside the
 * first of its neighbors that has a place, else at the centre of the nearest
 * enclosing group the model in place draws, else at the centre of the canvas.
 *
 * @param fresh The leaves without a place.
 * @param was   The model in place.
 * @param next  The model that follows.
 * @param size  Canvas size.
 */
const placeFresh = (
	fresh: Set< Leaf >,
	was: Model,
	next: Model,
	{ width, height }: Size
): void => {
	updateBoxes( was );
	const branches = byId( was.branches );
	const placed = next.leaves.filter( ( leaf ) => ! fresh.has( leaf ) );

	const put = ( leaf: Leaf, x: number, y: number ) => {
		Object.assign( leaf, { x, y } );
		fresh.delete( leaf );
		placed.push( leaf );
	};

	for ( let i = 0; fresh.size; i++ ) {
		if ( i === placed.length ) {
			const [ leaf ] = fresh;
			const around = [ ...leaf.ancestors ].find( ( { id } ) =>
				branches.has( id )
			);
			const centre = around && branches.get( around.id );
			put( leaf, centre?.x ?? width / 2, centre?.y ?? height / 2 );
		}
		for ( const leaf of placed[ i ].neighbors ) {
			if ( fresh.has( leaf ) ) {
				const beside = leaf.neighbors.find(
					( other ) => ! fresh.has( other )
				);
				if ( ! beside ) {
					throw new Error( `placeFresh: ${ leaf.id } lost its link` );
				}
				put( leaf, beside.x + beside.halfW + leaf.halfW, beside.y );
			}
		}
	}
};

/**
 * Start a model's leaves from the model it follows: a survivor where it was
 * and at its speed, a returning leaf at its last place and at rest, a new one
 * beside a neighbor.
 *
 * @param was  The model in place.
 * @param next The model that follows.
 * @param seen Last places by node id; takes those of the model in place.
 * @param size Canvas size.
 * @return Whether a leaf is new, and the leaves that are back or resized.
 */
export const carry = (
	was: Model,
	next: Model,
	seen: Map< string, Point >,
	size: Size
): { added: boolean; unsettled: Leaf[] } => {
	const before = byId( was.leaves );
	for ( const { id, x, y } of was.leaves ) {
		seen.set( id, { x, y } );
	}

	const fresh = new Set< Leaf >();
	const unsettled: Leaf[] = [];
	for ( const leaf of next.leaves ) {
		const old = before.get( leaf.id );
		if ( ! seen.has( leaf.id ) ) {
			fresh.add( leaf );
			continue;
		}
		Object.assign( leaf, seen.get( leaf.id ) );
		leaf.vx = old?.vx ?? 0;
		leaf.vy = old?.vy ?? 0;
		if ( ! old || resized( old, leaf ) ) {
			unsettled.push( leaf );
		}
	}
	const added = fresh.size > 0;
	placeFresh( fresh, was, next, size );

	return { added, unsettled };
};

/**
 * Whether any of the leaves, or a hull around one, overlaps a sibling.
 *
 * @param leaves Leaves of the model.
 * @param model  The model, whose boxes are fitted here.
 * @return True on the first sibling overlapped.
 */
export const crowds = ( leaves: Leaf[], model: Model ): boolean => {
	updateBoxes( model );
	boxLeaves( model );
	return leaves.some( ( leaf ) =>
		[ leaf, ...leaf.ancestors ].some( ( body ) => {
			const one = body;
			const siblings = body.parent?.children ?? model.siblings[ 0 ];
			return siblings.some(
				( two ) =>
					two !== one &&
					one.boxMinX < two.boxMaxX &&
					two.boxMinX < one.boxMaxX &&
					one.boxMinY < two.boxMaxY &&
					two.boxMinY < one.boxMaxY
			);
		} )
	);
};
