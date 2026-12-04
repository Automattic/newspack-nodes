/**
 * Grid geometry for the topology canvas: the automatic layout, and the snap
 * every drag lands on.
 *
 * `autoLayout` turns a parsed `{nodes, edges}` graph into positions;
 * `snapToGrid`, `snapPosition` and `snapClusterDelta` quantise a pointer
 * gesture; `placeBelow` finds a slot for a node that appears after the layout
 * ran. All of them measure from the four step-and-pad constants below, which
 * `SchematicCanvas` also draws its background grid from, so a dragged card and
 * a laid-out card cannot land on different grids. The snap helpers quantise to
 * HALF a step, because `autoLayout` puts a fan-out producer on a half row and a
 * full-step lattice could not reproduce its own output.
 *
 * The graph lays out as BANDS: each weakly-connected component is layered on
 * its own, so a two-node slice spans two columns whatever depth its neighbours
 * reach, and one slice's members never share rows with another's. The bands
 * gather into BLOCKS — a hub with the bands that feed it, or a band feeding no
 * hub on its own, merged with every block a wire joins it to — and the blocks
 * pack into side-by-side stacks toward a canvas about as wide as it is tall,
 * widest blocks first; a small graph fills one stack. The bands feeding one hub
 * stack with no gap: each rises until a card of it would sit less than a row
 * below a card above it in the same column. Blocks stacked in one column of the
 * canvas leave exactly one empty row between them, save lone cards, which stack
 * a row apart as one group. A block that would open a new stack waits, and so
 * does every block after it. Each waiting block then takes room above or below
 * the cards the waiting blocks before it hold, or else room the stacks leave,
 * on the row nearest the canvas's middle, clear of every hub's column and of
 * any card beside it showing an unwired port; failing both, the same rooms a
 * stack may still grow into, down to the square's height; and opens a stack
 * only when it fits none of them. So a small block sits by the fan it fits
 * beside, not in the corner under it, nor in the column a hub's fan-in
 * converges on, and widens the canvas no sooner than it would have stacked. An
 * edgeless node is a block of one.
 *
 * Within a band, columns come from a Coffman-Graham-flavored layering: a true
 * source starts in column 0, a true sink seats two columns past its deepest
 * feeder, within its band — or one, beside it, where it shares a feeder and
 * feeds nothing past its band — and rises to the furthest consumer it shares a
 * feeder with, and an interior node takes the barycenter of its neighbours'
 * columns clamped into the range its edges allow (longest path from a source
 * on the left; longest path to a sink, and the column before the nearest node
 * it feeds, on the right), so a "processor tier" aligns in one column instead
 * of spreading by raw longest-path. Rows come from barycenter
 * crossing-reduction in index space, an exchange of neighbours wherever that
 * uncrosses a wire (kept only where its block, once drawn, crosses fewer), a
 * median settle, and a symmetric spread of same-column overlaps — with a
 * wire that spans two or more columns standing in for itself as a
 * placeholder in every column between, so the sweeps put a card on the
 * right side of it, and a last pass (`clearWires`) nudging any card off the
 * rows such a wire is drawn across. A source whose successors all sit in one
 * column, two or more columns on, has a column to choose, so its wires take
 * no placeholder: `seatSources` seats it inside its band, moving right only
 * where the middle tier has no card between it and what it feeds, and
 * otherwise keeping its band's first column on a row the band cuts open for
 * it; then again once its block is laid out. Where that column lies left of
 * the anchor, it waits there for the row spread, so it straddles a card
 * fanning to the same column instead of taking the nearest row that card
 * leaves free. A card sits in the column right after the cards feeding it: a
 * chain a stretched sink drew further right comes back beside its feeder
 * unless the block then crosses fewer wires without the move, and a nudge off
 * a wire carries along the card its mover alone feeds, on the same row.
 * A loop layers on from where its feeder enters it, and only its closing wire
 * runs back.
 *
 * HUBS leave their band for the column right after the bands that feed them,
 * on those bands' middle row, with the bands they feed continuing to their
 * right, level with them — a hub is not always the end of its chain. A hub
 * is a node whose FAN-IN clears both `HUB_MIN_FAN_IN` and `HUB_MEDIAN_FACTOR`
 * times the median fan-in of the nodes anything feeds; the backbone is the
 * hubs plus any bridge whose every neighbour is a hub. A node many separate slices
 * feed would otherwise weld those slices into one component, and the ordering
 * sweep that runs against the flow hands every feeder of that node one key, so
 * the feeders' own slices come apart around it. Fan-in, not degree: a node
 * that fans OUT orders its consumers with the flow and scatters nothing, so a
 * Tee feeding four partitions is a wire, not a hub. A band wired to several
 * hubs goes with the one serving the fewest bands — a publication's own over
 * the fleet's — and a hub every band left for a closer one sits beside the
 * block holding most of its feeders. A block's hubs layer by their own
 * longest path; a hub that also feeds a band draws that edge leftward. A
 * band's last card feeding a hub, short of the column the deeper bands'
 * feeders share and wired over any card, moves into that column where the
 * block draws cleaner for it, the chain into it running level.
 *
 * Half a step opens between two columns where three or more wires meet one
 * node across that boundary — into a hub, out of a Tee, or neither — so
 * converging and diverging wires have room to fan. A wire running on past
 * the next column crowds no boundary. Each block opens its own half steps and
 * packs by the width it draws, so a gap moves no card outside its block. A
 * card that alone feeds its one successor then sits a column's step before
 * that successor's column, so the half step opens before a chain, not inside
 * it, wherever that runs no wire over a card the block drawn column by column
 * keeps clear.
 *
 * A FAN is a card's three or more wires into the next column, and it reads as
 * one: its targets in the anchor column keep one unbroken run, gathered where
 * the first of them sits, the cards between them moved past it. Left of the
 * anchor, a card with a wire running past the next column seats level with
 * it, so the long wire runs flat past the cards it crosses and the short one
 * bends; a card with none, alone in fanning into targets a late source never
 * feeds, seats between the first two of them.
 */

import { NODE_H, NODE_W } from '../components/NodeCard';
import type { Position } from '../LayoutContext';
import type { MetadataGraphEdge } from '../../runtime/metadata-node';

/** Node ids by node id: successors, predecessors or neighbours. */
type Adjacency = Record< string, string[] >;

/** A graph's wires, read both ways. */
interface Wires {
	succ: Adjacency;
	pred: Adjacency;
}

/** Bands grouped by the hubs they share, under the key that names them. */
interface HubBlock {
	key: string;
	bands: string[][];
	hubs: string[];
}

/** A wire, by the names of its two ends. */
export type Wire = Pick< MetadataGraphEdge, 'from' | 'to' >;

/** A band's grid units, long wires, and whether `pullBeside` moved a chain. */
interface BandGrid {
	col: Record< string, number >;
	row: Record< string, number >;
	wires: [ string, string ][];
	pulled?: boolean;
}

/** One column order's grid, with its unpulled twin where one was asked for. */
interface BandOrder extends BandGrid {
	still?: BandGrid;
}

/** A band laid out: the order kept, the sweeps' own, and its late sources. */
interface LaidBand extends BandOrder {
	deferred: string[];
	plain?: BandOrder;
}

/** A pinned trial: its members, their pinned columns, and its layout. */
type Trial = [ string[], Record< string, number >, LaidBand | null ];

/** Horizontal distance between layout columns, in canvas pixels. */
export const X_STEP = 240;

/** Half a column's step: blocks pack in half columns, a card taking two. */
const HALF_X = X_STEP / 2;

/** Vertical distance between layout rows, in canvas pixels. */
export const Y_STEP = 110;

/** Canvas x of column 0, and the snap lattice's horizontal origin. */
export const X_PAD = 60;

/** Canvas y of row 0, and the snap lattice's vertical origin. */
export const Y_PAD = 80;

/**
 * Snap a pointer drop to the nearest grid intersection.
 *
 * The drop point is where the pointer released, i.e. the card's centre; the
 * returned position is the card's top-left, which is what the canvas stores,
 * offset by half the card's own `NODE_W` and `NODE_H`.
 *
 * @param x Drop point's centre x, in canvas coordinates.
 * @param y Drop point's centre y, in canvas coordinates.
 * @return The snapped top-left position.
 */
export function snapToGrid( x: number, y: number ): Position {
	const sx = X_STEP / 2;
	const sy = Y_STEP / 2;
	const ox = X_PAD + NODE_W / 2;
	const oy = Y_PAD + NODE_H / 2;
	const centerX = Math.round( ( x - ox ) / sx ) * sx + ox;
	const centerY = Math.round( ( y - oy ) / sy ) * sy + oy;
	return {
		x: centerX - NODE_W / 2,
		y: centerY - NODE_H / 2,
	};
}

/**
 * Snap a top-left POSITION onto the lattice `snapToGrid` drops onto.
 *
 * `snapToGrid` takes a pointer centre and has to subtract the card size; a drag
 * already carries a top-left, so this one quantises it directly. Both land on
 * half-step intersections.
 *
 * @param x Current top-left x, in canvas coordinates.
 * @param y Current top-left y, in canvas coordinates.
 * @return The snapped top-left position.
 */
export function snapPosition( x: number, y: number ): Position {
	const sx = X_STEP / 2;
	const sy = Y_STEP / 2;
	return {
		x: X_PAD + Math.round( ( x - X_PAD ) / sx ) * sx,
		y: Y_PAD + Math.round( ( y - Y_PAD ) / sy ) * sy,
	};
}

/**
 * The delta a hull drag should commit: snap the ANCHOR member's absolute target,
 * then move every member by that same delta.
 *
 * Snapping each member's own position would quantise away the cluster's internal
 * offsets and reshape the group you grabbed. Snapping the raw delta instead
 * preserves whatever offset a member already carries, so an off-grid cluster
 * could never be tidied by dragging its hull. Anchoring gives both: the shape
 * survives and the cluster lands on the grid. An empty map has no anchor, so
 * the raw delta passes through.
 *
 * @param origin Members' start positions.
 * @param dx     Raw pointer dx.
 * @param dy     Raw pointer dy.
 * @return The snapped delta to apply to every member.
 */
export function snapClusterDelta(
	origin: Record< string, Position >,
	dx: number,
	dy: number
) {
	// Top-left-most member, so the anchor is stable across drags of one hull.
	const anchor = Object.values( origin ).reduce< Position | null >(
		( a, p ) =>
			! a || p.x < a.x || ( p.x === a.x && p.y < a.y ) ? p : a,
		null
	);
	if ( ! anchor ) {
		return { dx, dy };
	}
	const target = snapPosition( anchor.x + dx, anchor.y + dy );
	return { dx: target.x - anchor.x, dy: target.y - anchor.y };
}

/**
 * Tuck a node that appeared after the layout ran below the bottom-most card of
 * the left-most column.
 *
 * Hand it only the nodes currently on the canvas: an entry left behind by a
 * deleted node would tuck new cards underneath a card that is not on the
 * canvas. An empty or missing map yields the origin cell.
 *
 * @param positions Node id to position.
 * @return The new node's position.
 */
export function placeBelow(
	positions: Record< string, Position > | null
): Position {
	const vals = Object.values( positions || {} );
	if ( vals.length === 0 ) {
		return { x: X_PAD, y: Y_PAD };
	}
	let minX = Infinity;
	for ( const p of vals ) {
		if ( p.x < minX ) {
			minX = p.x;
		}
	}
	let bottom = -Infinity;
	for ( const p of vals ) {
		if ( p.x === minX && p.y > bottom ) {
			bottom = p.y;
		}
	}
	return { x: minX, y: bottom + Y_STEP };
}

/**
 * Round a row index to the nearest half.
 *
 * Rows land on the same half-step lattice the snap helpers quantise to, so a
 * spread block's fractional row stays a position a later drag can reproduce.
 *
 * @param v Row index, whole or fractional.
 * @return The row rounded to the nearest 0.5.
 */
const snapHalf = ( v: number ) => Math.round( v * 2 ) / 2;

/**
 * Midpoint of an array's smallest and largest value.
 *
 * A fan centres on its OUTERMOST neighbours rather than their mean: a mean
 * drags the node toward whichever side is crowded, bending the one link to the
 * lone neighbour on the other side.
 *
 * @param arr Neighbour rows; an empty array yields NaN.
 * @return The midpoint of the extremes.
 */
const midMinMax = ( arr: number[] ) =>
	( Math.min( ...arr ) + Math.max( ...arr ) ) / 2;

/**
 * The rows the given cards hold, skipping any card without one.
 *
 * @param row Rows by card.
 * @param ids The cards to read.
 * @return Their rows, in `ids` order.
 */
const rowsOf = ( row: Record< string, number >, ids: string[] ) =>
	ids.map( ( id ) => row[ id ] ).filter( ( v ) => v !== undefined );

/**
 * Median of a numeric array.
 *
 * The settle passes order a column by its neighbours' rows, where the median
 * resists the one distant neighbour that would drag a mean across the column.
 *
 * @param arr Values to take the median of.
 * @return The median, or 0 for an empty array.
 */
const median = ( arr: number[] ) => {
	const s = arr.slice().sort( ( a, b ) => a - b );
	const n = s.length;
	if ( ! n ) {
		return 0;
	}
	return n % 2 ? s[ ( n - 1 ) / 2 ] : ( s[ n / 2 - 1 ] + s[ n / 2 ] ) / 2;
};

/**
 * Sort by a numeric key, keeping the input order for equal keys.
 *
 * Columns start in alphabetical id order, so a tie resolves the same way on
 * every run and one topology always lays out identically.
 *
 * Each key is taken ONCE, before the sort: a comparator reads its operands
 * O(n log n) times, and every key here walks a node's neighbours.
 *
 * @param arr Items to sort.
 * @param key The sort key for one item.
 * @return A new sorted array; `arr` is left alone.
 */
const stableSort = < T >( arr: T[], key: ( item: T ) => number ) =>
	arr
		.map( ( v, i ): [ T, number, number ] => [ v, i, key( v ) ] )
		.sort( ( a, b ) => a[ 2 ] - b[ 2 ] || a[ 1 ] - b[ 1 ] )
		.map( ( x ) => x[ 0 ] );

/**
 * Alphabetical id order.
 *
 * Every tie in the layout breaks here, so one graph lays out one way however
 * its nodes reached the canvas.
 *
 * @param a One id.
 * @param b The other.
 */
const byId = ( a: string, b: string ) =>
	String( a ).localeCompare( String( b ) );

/** Wires to one adjacent column before a half step opens at that boundary. */
const GAP_MIN_WIRES = 3;

/**
 * The neighbours `nb` holds in column `c`, where they number `GAP_MIN_WIRES`
 * or more: a fan, which opens a half step and reads as one; none otherwise.
 *
 * @param nb  A card's neighbours on one side.
 * @param col Every card's column, a fan's all `c`.
 * @param c   The column beside the card.
 * @return The fan's cards, or none.
 */
const fanInto = ( nb: string[], col: Record< string, number >, c: number ) => {
	const to = nb.filter( ( n ) => col[ n ] === c );
	return to.length >= GAP_MIN_WIRES ? to : [];
};

/** A hub's floor fan-in; below it a node is ordinary however sparse the graph. */
const HUB_MIN_FAN_IN = 4;

/** How far above the median fan-in a hub must sit, so a dense graph declares none. */
const HUB_MEDIAN_FACTOR = 3;

/**
 * The slot of a card without a bounding band: every row.
 */
const ANY_ROW: Readonly< [ number, number ] > = Object.freeze( [
	-Infinity,
	Infinity,
] );

/** Empty rows between two blocks stacked in one column of the canvas. */
const BLOCK_GAP = 1;

/** Fewer nodes than a poll's timer, tee and fetcher make no slice to band. */
const SLICE_MIN = 3;

/** Past this a part is a sheet of its own, not one slice sharing an egress. */
const SLICE_MAX = 8;

/**
 * Longest path to every node, walking `next` from nodes without inbound wires.
 *
 * Kahn's algorithm over `next`, so a node's value counts the edges on the
 * longest chain reaching it. Swapping the two arguments walks the graph the
 * other way, which is how the layering gets both its depth from the sources and
 * its height to the sinks out of one implementation. It takes a graph with no
 * loop, which `breakLoops` gives it.
 *
 * @param ids  Nodes to walk, in seed order.
 * @param next Edges to follow.
 * @param prev The reverse of `next`, read for in-degree.
 * @return Node id to longest-path length.
 */
const longestPath = ( ids: string[], next: Adjacency, prev: Adjacency ) => {
	const dist: Record< string, number > = {};
	const indeg: Record< string, number > = {};
	for ( const id of ids ) {
		dist[ id ] = 0;
		indeg[ id ] = prev[ id ].length;
	}
	const queue = ids.filter( ( id ) => indeg[ id ] === 0 );
	while ( queue.length ) {
		const u = queue.shift();
		if ( undefined === u ) {
			throw new Error( 'autoLayout: queued node missing' );
		}
		for ( const v of next[ u ] ) {
			if ( dist[ v ] < dist[ u ] + 1 ) {
				dist[ v ] = dist[ u ] + 1;
			}
			if ( --indeg[ v ] === 0 ) {
				queue.push( v );
			}
		}
	}
	return dist;
};

/**
 * The wires of `ids` with each loop's closing wire dropped.
 *
 * A depth-first walk drops each wire that closes a loop back onto the walk. It
 * starts from every card fed by nothing inside `ids`, then from every card fed
 * from outside, then from any card a loop leaves unvisited, and follows each
 * card's wires in id order. So a loop runs on from where its feeder enters
 * it, every card's depth exceeds each card's feeding it but across a closing
 * wire, the wire it drops never turns on the order the wires were declared in,
 * and the depth and the height `longestPath` reads off the result agree on
 * which wire runs back.
 *
 * @param ids  Nodes to walk, alphabetical.
 * @param succ Successors inside `ids`, loops included.
 * @param pred The whole graph's predecessors.
 * @return The successors and predecessors left, a graph with no loop.
 */
const breakLoops = ( ids: string[], succ: Adjacency, pred: Adjacency ) => {
	const inside = new Set( ids );
	const next: Adjacency = {};
	const prev: Adjacency = {};
	const wires: Adjacency = {};
	for ( const id of ids ) {
		next[ id ] = [];
		prev[ id ] = [];
		wires[ id ] = [ ...succ[ id ] ].sort( byId );
	}
	const tierOf = ( id: string ) => {
		const outside = pred[ id ].filter( ( p ) => ! inside.has( p ) ).length;
		if ( outside === pred[ id ].length ) {
			return 0;
		}
		return outside ? 1 : 2;
	};
	const seen = new Set();
	const onWalk = new Set();
	for ( const root of stableSort( ids, tierOf ) ) {
		if ( seen.has( root ) ) {
			continue;
		}
		seen.add( root );
		onWalk.add( root );
		const stack: [ string, number ][] = [ [ root, 0 ] ];
		while ( stack.length ) {
			const top = stack[ stack.length - 1 ];
			const [ u, i ] = top;
			if ( i === wires[ u ].length ) {
				onWalk.delete( u );
				stack.pop();
				continue;
			}
			top[ 1 ]++;
			const v = wires[ u ][ i ];
			if ( onWalk.has( v ) ) {
				continue;
			}
			next[ u ].push( v );
			prev[ v ].push( u );
			if ( ! seen.has( v ) ) {
				seen.add( v );
				onWalk.add( v );
				stack.push( [ v, 0 ] );
			}
		}
	}
	return { next, prev };
};

/**
 * Narrow an adjacency map to the edges staying inside one id set.
 *
 * A band is laid out on its own, so an edge leaving it — into a hub, or into
 * another band — must not reach the layering, or the band would be sized and
 * ordered by nodes it does not contain.
 *
 * @param ids       The id set.
 * @param adjacency The whole graph's neighbours.
 * @return Neighbours inside `ids` only.
 */
const restrictAdjacency = ( ids: string[], adjacency: Adjacency ) => {
	const inside = new Set( ids );
	const out: Adjacency = {};
	for ( const id of ids ) {
		out[ id ] = adjacency[ id ].filter( ( n ) => inside.has( n ) );
	}
	return out;
};

/**
 * Shift every row so the topmost sits at 0.
 *
 * A spread block averages its members' desired rows, so it can settle above the
 * first row; the canvas draws from the origin.
 *
 * @param ids Nodes to shift.
 * @param row Rows, mutated in place.
 */
const normalizeRows = ( ids: string[], row: Record< string, number > ) => {
	let minRow = Infinity;
	for ( const id of ids ) {
		if ( row[ id ] < minRow ) {
			minRow = row[ id ];
		}
	}
	if ( minRow === Infinity || minRow === 0 ) {
		return;
	}
	for ( const id of ids ) {
		row[ id ] -= minRow;
	}
};

/**
 * Spread one column's overlapping rows apart, symmetrically.
 *
 * Pool-adjacent-violators: merge a member into the block above it while
 * their layouts would overlap, and re-centre the merged block on the mean of
 * its members' desired rows. Centring is what makes a fan-out straddle its
 * targets instead of shunting the whole stack downward. A card takes a row; a
 * through wire's placeholder none, since `clearWires` keeps the cards off the
 * rows the drawn wire holds.
 *
 * @param members Ids sharing the column.
 * @param row     Desired rows, mutated in place.
 * @param order   Tie-break rank for equal rows.
 * @param size    Rows a member occupies.
 */
const spreadColumn = (
	members: string[],
	row: Record< string, number >,
	order: Record< string, number >,
	size: ( id: string ) => number = () => 1
) => {
	// A member taking no row has nothing to overlap, so it stays where it is.
	const sorted = members
		.filter( ( id ) => size( id ) > 0 )
		.sort( ( a, b ) => row[ a ] - row[ b ] || order[ a ] - order[ b ] );
	const blocks: { ids: string[]; first: number }[] = [];
	// Where a member sits inside its block, and how tall the block is.
	const offsets = ( ids: string[] ) => {
		const at: number[] = [];
		let sum = 0;
		for ( const m of ids ) {
			at.push( sum );
			sum += size( m );
		}
		return { at, height: sum };
	};
	for ( const id of sorted ) {
		let block = { ids: [ id ], first: row[ id ] };
		// Merge into the previous block while their layouts overlap.
		while ( blocks.length ) {
			const prev = blocks[ blocks.length - 1 ];
			if (
				block.first >=
				prev.first + offsets( prev.ids ).height - 1e-9
			) {
				break;
			}
			const merged = prev.ids.concat( block.ids );
			const { at } = offsets( merged );
			let sum = 0;
			merged.forEach( ( m, k ) => ( sum += row[ m ] - at[ k ] ) );
			block = { ids: merged, first: sum / merged.length };
			blocks.pop();
		}
		blocks.push( block );
	}
	for ( const b of blocks ) {
		const first = snapHalf( b.first );
		const { at } = offsets( b.ids );
		b.ids.forEach( ( m, k ) => ( row[ m ] = first + at[ k ] ) );
	}
};

/**
 * Every half row outward from `from`: `from` itself, then half a row below and
 * above it, a row below and above, and on out, below first.
 *
 * The one search order every row hunt shares, so a caller taking the first row
 * that will do and one taking the best of them break a tie the same way.
 *
 * @param from  The row to search out from.
 * @param limit Half-row steps to try each way.
 * @yield Each row in turn.
 */
function* rowsOutward( from: number, limit = Infinity ) {
	yield from;
	for ( let k = 1; k <= limit; k++ ) {
		yield from + k / 2;
		yield from - k / 2;
	}
}

/**
 * The nearest half row to `from` that `ok` accepts.
 *
 * @param from The row to search out from.
 * @param ok   Whether a row will do; the search runs until one does.
 * @return The row.
 */
const nearestRow = ( from: number, ok: ( r: number ) => boolean ): number => {
	for ( const r of rowsOutward( from ) ) {
		if ( ok( r ) ) {
			return r;
		}
	}
	throw new Error( 'autoLayout: unbounded row search ended' );
};

// Whether row `r` lies past an interval's low edge `lo`, by the one margin.
const pastLow = ( r: number, lo: number ) => r > lo + 1e-9;

// Whether row `r` reaches an interval's high edge `hi`, by the same margin.
const reachesHigh = ( r: number, hi: number ) => r >= hi - 1e-9;

/**
 * How many of `ids` sit within a row of the interval `lo`..`hi`, `skip` aside.
 *
 * The ONE "a card holds this row" rule: a card whose centre falls inside the
 * interval is drawn over it, and a caller wanting a yes-or-no reads the count
 * as one. A card with no row yet holds nothing.
 *
 * @param ids  Ids sharing one column.
 * @param row  Every card's row; a card with none holds nothing.
 * @param lo   Low edge, exclusive.
 * @param hi   High edge, exclusive.
 * @param skip Ids to leave out, the asker first.
 * @return How many hold the interval.
 */
const cardsWithin = (
	ids: string[],
	row: Record< string, number >,
	lo: number,
	hi: number,
	skip?: ( id: string ) => boolean
) => {
	let k = 0;
	for ( const o of ids ) {
		if ( row[ o ] === undefined || skip?.( o ) ) {
			continue;
		}
		if ( pastLow( row[ o ], lo ) && ! reachesHigh( row[ o ], hi ) ) {
			k++;
		}
	}
	return k;
};

// Whether value `v` lies past bound `b`, exactly.
const exceeds = ( v: number, b: number ) => v > b;

// Whether value `v` reaches bound `b`, exactly.
const atLeast = ( v: number, b: number ) => v >= b;

/**
 * The first index of a sorted list whose value passes `test` against
 * `bound`, the test refusing a prefix of the list and passing the rest.
 *
 * @param list    The list, in the order the test follows.
 * @param valueOf The value an entry is tested by.
 * @param test    Whether a value is past the prefix.
 * @param bound   What the test measures against.
 * @return The prefix's length.
 */
const lowerBound = < T >(
	list: T[],
	valueOf: ( item: T ) => number,
	test: ( v: number, b: number ) => boolean,
	bound: number
) => {
	let lo = 0;
	let hi = list.length;
	while ( lo < hi ) {
		const mid = ( lo + hi ) >> 1;
		if ( test( valueOf( list[ mid ] ), bound ) ) {
			hi = mid;
		} else {
			lo = mid + 1;
		}
	}
	return lo;
};

/**
 * The slice of a column, rows ascending, that `cardsWithin` counts as
 * holding the interval `lo`..`hi`: its edges by the same rule.
 *
 * @param list  The column, rows ascending.
 * @param rowOf A card's row.
 * @param lo    Low edge, exclusive.
 * @param hi    High edge, exclusive.
 * @return The slice's first index and the index past it.
 */
const heldSlice = (
	list: string[],
	rowOf: ( id: string ) => number,
	lo: number,
	hi: number
): [ number, number ] => [
	lowerBound( list, rowOf, pastLow, lo ),
	lowerBound( list, rowOf, reachesHigh, hi ),
];

/**
 * How many cards of a column, rows ascending, `cardsWithin` counts as
 * holding the interval `lo`..`hi`.
 *
 * @param list  The column, rows ascending.
 * @param rowOf A card's row.
 * @param lo    Low edge, exclusive.
 * @param hi    High edge, exclusive.
 * @return How many hold it.
 */
const countHeld = (
	list: string[],
	rowOf: ( id: string ) => number,
	lo: number,
	hi: number
) => {
	const [ start, stop ] = heldSlice( list, rowOf, lo, hi );
	return Math.max( 0, stop - start );
};

/**
 * Put `id` into a column kept in row order, where its row belongs.
 *
 * @param list The column, rows ascending.
 * @param id   The card to place.
 * @param row  Every card's row, the placed card's included.
 */
const insertByRow = (
	list: string[],
	id: string,
	row: Record< string, number >
) => {
	list.splice(
		lowerBound( list, ( o ) => row[ o ], atLeast, row[ id ] ),
		0,
		id
	);
};

/**
 * The value `map` holds at `key`, built and kept the first time it is asked.
 *
 * @param map   Where each value is kept once built.
 * @param key   What the value is kept under.
 * @param build Builds the value, called only on the first ask; never undefined.
 */
const memo = < K, V >( map: Map< K, V >, key: K, build: () => V ): V => {
	const kept = map.get( key );
	if ( undefined !== kept ) {
		return kept;
	}
	const built = build();
	map.set( key, built );
	return built;
};

/** Rows a card keeps between its centre and a wire: half its own height. */
const WIRE_CLEARANCE = 0.5;

/** Rows off the midpoint of what a late source feeds that its seat searches. */
const SEAT_ROWS = 3;

/** Canvas x a drawn wire stops short of its IN port, the arrow marker's room. */
const ARROW_GAP = 6;

/**
 * The cubic a wire is drawn as, from the source's OUT port to the sink's IN
 * port: it leaves and arrives horizontally, so which end is the source reads
 * without following the line, each control point half the run out with a
 * 60-unit floor that holds the S when the two cards nearly touch, and it ends
 * `ARROW_GAP` short of the IN port. `SchematicCanvas` draws every wire from
 * it and `wireRows` measures clearance on it, so the two cannot drift.
 *
 * @param x1 The OUT port's canvas x.
 * @param y1 The OUT port's canvas y.
 * @param x2 The IN port's canvas x.
 * @param y2 The IN port's canvas y.
 * @return The start, the two control points, the end.
 */
export function wireCurve(
	x1: number,
	y1: number,
	x2: number,
	y2: number
): [ number, number ][] {
	const dx = Math.max( 60, Math.abs( x2 - x1 ) / 2 );
	return [
		[ x1, y1 ],
		[ x1 + dx, y1 ],
		[ x2 - dx, y2 ],
		[ x2 - ARROW_GAP, y2 ],
	];
}

const rises = new Map< number, Map< number, [ number, number ] > >();

/**
 * How far along its rise a wire is where it enters and leaves a card it
 * passes, on the `wireCurve` from the source's right edge to the sink's left
 * edge. A wire running backward loops, so its whole rise counts.
 *
 * @param run  Canvas x from the source card's left edge to the sink's.
 * @param left Canvas x from the source card's left edge to the card's.
 * @return The fraction of the rise at the card's left and right edges.
 */
const riseOver = ( run: number, left: number ): [ number, number ] => {
	const byLeft = memo( rises, run, () => new Map() );
	const known = byLeft.get( left );
	if ( known ) {
		return known;
	}
	const pts = wireCurve( NODE_W, 0, run, 1 );
	const at = ( t: number, k: 0 | 1 ) =>
		pts[ 0 ][ k ] * ( 1 - t ) ** 3 +
		3 * pts[ 1 ][ k ] * t * ( 1 - t ) ** 2 +
		3 * pts[ 2 ][ k ] * t * t * ( 1 - t ) +
		pts[ 3 ][ k ] * t ** 3;
	const rise = ( x: number ) => {
		let [ lo, hi ] = [ 0, 1 ];
		for ( let i = 0; i < 40; i++ ) {
			const mid = ( lo + hi ) / 2;
			[ lo, hi ] = at( mid, 0 ) < x ? [ mid, hi ] : [ lo, mid ];
		}
		return at( lo, 1 );
	};
	const fractions: [ number, number ] =
		run > NODE_W ? [ rise( left ), rise( left + NODE_W ) ] : [ 0, 1 ];
	byLeft.set( left, fractions );
	return fractions;
};

/**
 * The rows a wire holds over a card it passes, `WIRE_CLEARANCE` added each
 * side: where the drawn curve enters and leaves the card's width, not its
 * whole rise, since past one column the curve stays near its nearer end.
 *
 * @param run     Canvas x from the source card to the sink card.
 * @param left    Canvas x from the source card to the passed card.
 * @param fromRow The source's row.
 * @param toRow   The sink's row.
 * @return The rows held, top then bottom.
 */
const wireRows = (
	run: number,
	left: number,
	fromRow: number,
	toRow: number
) => rowsAlong( riseOver( run, left ), fromRow, toRow );

/**
 * The rows `wireRows` gives a wire over a card, from the rise fractions
 * `riseOver` gives for the card's column, which a row never moves.
 *
 * @param rise    The fractions at the card's two edges.
 * @param fromRow The source's row.
 * @param toRow   The sink's row.
 * @return The rows held, top then bottom.
 */
const rowsAlong = (
	[ f, g ]: [ number, number ],
	fromRow: number,
	toRow: number
): [ number, number ] => {
	const enter = fromRow + ( toRow - fromRow ) * f;
	const leave = fromRow + ( toRow - fromRow ) * g;
	return [
		Math.min( enter, leave ) - WIRE_CLEARANCE,
		Math.max( enter, leave ) + WIRE_CLEARANCE,
	];
};

/**
 * Each column strictly between `c1` and `c2`, with the rise `riseOver` gives
 * a wire run between them over that column.
 *
 * @param c1  The wire's one end's column.
 * @param c2  The other end's column.
 * @param xOf Canvas x of a column.
 * @return Each column and its rise.
 */
const risesBetween = (
	c1: number,
	c2: number,
	xOf: ( c: number ) => number
) => {
	const [ from, run ] = [ xOf( c1 ), xOf( c2 ) - xOf( c1 ) ];
	const out: [ number, [ number, number ] ][] = [];
	for ( let x = Math.min( c1, c2 ) + 1; x < Math.max( c1, c2 ); x++ ) {
		out.push( [ x, riseOver( run, xOf( x ) - from ) ] );
	}
	return out;
};

/**
 * Canvas x of a column, from column 0, one `X_STEP` apiece: the measure a band
 * laid out on its own has, since it cannot know the half steps the rest of
 * its block opens.
 *
 * @param c A column index, from 0.
 * @return Its canvas x, from column 0's.
 */
const evenColumns = ( c: number ) => c * X_STEP;

/**
 * Cards grouped by the column each holds.
 *
 * @param ids The cards to group, each once.
 * @param col Every card's column.
 * @return Each column's cards.
 */
const cardsByColumn = (
	ids: Iterable< string >,
	col: Record< string, number >
) => {
	const byCol: Record< number, string[] > = {};
	for ( const id of ids ) {
		( byCol[ col[ id ] ] ??= [] ).push( id );
	}
	return byCol;
};

/**
 * Move every card off the wires that cross its column.
 *
 * A wire spanning two or more columns is drawn as one cubic from its source
 * to its sink, so a card whose centre lies within half a card of the rows
 * that curve holds across the card's width — `wireRows` — is drawn over.
 * Through one column that is nearly the whole rise; through three, the curve
 * is near its ends' rows at the columns beside them. The placeholders put
 * such a card on the right SIDE of its wires; this pass puts it the right
 * DISTANCE from them, nudging it to the nearest half row outside every span
 * crossing its column and clear of every card sharing it.
 *
 * Each sweep reads the spans once, from the rows as they stand, and moves
 * every card off them. A nudged card ends wires of its own, whose spans move
 * with it, so a second sweep catches most of what the first uncovered; an
 * unbounded repeat would not converge, since two columns' wires can push
 * each other's cards down the canvas without end, so two is the budget. What
 * it leaves is a card the nudge of its own neighbour put back on a wire.
 *
 * The curve's shape follows its run, so the pass reads each column's canvas x
 * off `xOf`. A band's own pass has only `evenColumns`, blind to the half
 * steps its block opens, and its block passes again with every one in place.
 *
 * A nudge stays strictly inside the rows `slotOf` gives the card, so a card
 * of a stacked band never moves into the rows of the band above or below it;
 * one with no clear row there stays where it is.
 *
 * A nudge carries the card `followerOf` names for the mover — the card only
 * it feeds, from the column before — onto the same row wherever that row is
 * clear for it, and on down the chain, so a nudge never bends a chain.
 *
 * @param ids   The cards to move.
 * @param wires The through wires, as `[from, to]`.
 * @param col   Every card's column; a nudge moves only rows.
 * @param row   Rows, mutated in place.
 * @param opts  How the pass reads the canvas.
 */
const clearWires = (
	ids: string[],
	wires: [ string, string ][],
	col: Record< string, number >,
	row: Record< string, number >,
	{
		others = ids,
		xOf = evenColumns,
		shared = undefined,
		followerOf = () => undefined,
		slotOf = () => ANY_ROW,
		wired = () => [],
	}: {
		/** Cards a nudge must also keep clear of; the movers by default. */
		others?: string[];
		/** Canvas x of a column. */
		xOf?: ( c: number ) => number;
		/** The movers and `others` by column, built once for passes that share them. */
		shared?: Record< number, string[] >;
		/** The card a nudge carries along with a mover; none by default. */
		followerOf?: ( id: string ) => string | undefined;
		/** The rows, exclusive, a mover's nudge stays between; any by default. */
		slotOf?: ( id: string ) => Readonly< [ number, number ] >;
		/** The cards a mover's own wires reach, whose side a tie takes; none by default. */
		wired?: ( id: string ) => string[];
	} = {}
) => {
	if ( ! wires.length ) {
		return;
	}
	const byCol =
		shared ?? cardsByColumn( new Set( [ ...ids, ...others ] ), col );
	// One sorted list of disjoint spans, so `inside` is a binary search.
	const merged = ( list: [ number, number ][] ) => {
		const out: [ number, number ][] = [];
		for ( const [ lo, hi ] of [ ...list ].sort(
			( a, b ) => a[ 0 ] - b[ 0 ]
		) ) {
			const last = out[ out.length - 1 ];
			if ( last && lo + 1e-9 < last[ 1 ] - 1e-9 ) {
				last[ 1 ] = Math.max( last[ 1 ], hi );
			} else {
				out.push( [ lo, hi ] );
			}
		}
		return out;
	};
	const inside = ( r: number, list: [ number, number ][] ) => {
		let [ at, end ] = [ -1, list.length - 1 ];
		while ( at < end ) {
			const mid = ( at + end + 1 ) >> 1;
			if ( list[ mid ][ 0 ] + 1e-9 < r ) {
				at = mid;
			} else {
				end = mid - 1;
			}
		}
		return at >= 0 && r < list[ at ][ 1 ] - 1e-9;
	};
	const sorted = new Map< number, string[] >();
	// Column `c`'s cards by row, kept in order as the pass nudges them.
	const ordered = ( c: number ) =>
		memo( sorted, c, () =>
			byCol[ c ]
				.filter( ( o ) => row[ o ] !== undefined )
				.sort( ( a, b ) => row[ a ] - row[ b ] )
		);
	const rowAt = ( o: string ) => row[ o ];
	// What `cardsWithin` counts in column `c` around `id`, by binary search.
	const holding = ( c: number, lo: number, hi: number, id: string ) =>
		countHeld( ordered( c ), rowAt, lo, hi ) -
		( pastLow( row[ id ], lo ) && ! reachesHigh( row[ id ], hi ) ? 1 : 0 );
	// Move `id` to row `r`, and the card it alone feeds with it where clear.
	const carry = (
		id: string,
		r: number,
		spans: Record< number, [ number, number ][] >
	) => {
		const next = followerOf( id );
		const order = ordered( col[ id ] );
		order.splice( order.indexOf( id ), 1 );
		row[ id ] = r;
		insertByRow( order, id, row );
		if (
			next !== undefined &&
			row[ next ] !== r &&
			! inside( r, spans[ col[ next ] ] ) &&
			! holding( col[ next ], r - 1, r + 1, next )
		) {
			carry( next, r, spans );
		}
	};
	// Only the columns of the movers and the chains they carry are read.
	const read = new Set< number >();
	const walked = new Set< string >();
	for ( const mover of ids ) {
		for (
			let id: string | undefined = mover;
			id !== undefined && ! walked.has( id );
			id = followerOf( id )
		) {
			walked.add( id );
			read.add( col[ id ] );
		}
	}
	for ( let sweep = 0; sweep < 2; sweep++ ) {
		const spans: Record< number, [ number, number ][] > = {};
		for ( const c of read ) {
			spans[ c ] = merged(
				wires
					.filter(
						( [ a, b ] ) =>
							Math.min( col[ a ], col[ b ] ) < c &&
							c < Math.max( col[ a ], col[ b ] )
					)
					.map( ( [ a, b ] ) =>
						wireRows(
							xOf( col[ b ] ) - xOf( col[ a ] ),
							xOf( c ) - xOf( col[ a ] ),
							row[ a ],
							row[ b ]
						)
					)
			);
		}
		let moved = false;
		for ( const id of ids ) {
			const c = col[ id ];
			const list = spans[ c ];
			if ( ! list.length || ! inside( row[ id ], list ) ) {
				continue;
			}
			const [ above, below ] = slotOf( id );
			// Past the spans' extent plus the column's cards, a row is clear.
			const reach = Math.min(
				2 *
					( Math.max( ...list.map( ( [ , hi ] ) => hi ) ) -
						Math.min( ...list.map( ( [ lo ] ) => lo ) ) +
						byCol[ c ].length +
						1 ),
				2 * Math.max( row[ id ] - above, below - row[ id ] )
			);
			const clear = ( r: number ) =>
				r > above &&
				r < below &&
				! inside( r, list ) &&
				! holding( c, r - 1, r + 1, id );
			// The nearest clear row in its slot, toward its wires on a tie.
			const ends = rowsOf( row, wired( id ) );
			const up = ends.length > 0 && midMinMax( ends ) < row[ id ];
			let found;
			for ( let k = 1; k <= reach && found === undefined; k++ ) {
				const near = [ row[ id ] + k / 2, row[ id ] - k / 2 ];
				const ok = near.filter( clear );
				found = up ? ok[ ok.length - 1 ] : ok[ 0 ];
			}
			if ( found !== undefined ) {
				carry( id, found, spans );
				moved = true;
			}
		}
		if ( ! moved ) {
			return;
		}
	}
};

/**
 * Seat each source whose column is a choice last, once every card and wire
 * around it is placed.
 *
 * Only a source whose successors all sit in one column, two or more columns
 * on, has a column to choose; it is laid out without its wires and seated
 * here. Any other is laid out with its band: beside its first successor it has
 * nowhere to go, and a wire to a further column crosses the ones between
 * wherever it sits, so its wires keep their placeholders. Its seat stays left of every node
 * it feeds that is not a hub, and right of any hub it feeds from further left, so
 * no wire of its runs backward but one into a hub. The candidates are its
 * current seat and each column in that range, at rows within `SEAT_ROWS` of
 * the midpoint of what it feeds. A seat is clear when its column holds no card
 * within a row of it, every other wire's span misses it, each of its own wires
 * passes no card in the columns between, and it is not PARKED: right of the
 * column its band gave it, every card between the seat and that midpoint
 * shares a target with it, so a source never moves right to tuck behind
 * the middle tier with its wire rising back past a card. A seat costs the
 * rows it sits off that midpoint plus a quarter per column of wire beyond the
 * shortest, and the cheapest clear one wins, the largest fans choosing first.
 * A source an earlier pass seated on a cut keeps that seat while it stays
 * clear. With none clear, a source keeps its band's first column and the
 * band CUTS a row open for it: every card at or below the row moves down by
 * the least whole `step`s that leave no card within a row of the seat, or by
 * up to a row more where that clears the wires, so the band grows by no more
 * than the seat needs. Of the rows nearest that midpoint, least move first,
 * it takes the first where its own wires pass no card and the cut puts no
 * card under a wire it stretches, or else the one where the two pass
 * fewest, keeping within `SEAT_ROWS` of the midpoint once any row is free.
 * The row never rises past `floor`, which a cut on trial leaves where the
 * stack put it, so a band grows down into the bands stacked beneath, never
 * up onto the band above. A source whose range holds no column keeps the
 * one it holds and chooses only its row.
 *
 * A wire's clearance reads canvas x off the half steps `gaps` counts, as
 * `clearWires` reads `xOf`, with the source in the column each seat would put
 * it: its own wires can open or close a half step where three or more meet
 * one card, so a seat is measured on the boundaries it leaves, and each later
 * seat on those every earlier seat left; with no `gaps`, off `evenColumns`.
 *
 * @param sources The sources to seat.
 * @param next    Each source's real successors.
 * @param hubs    The block's hubs.
 * @param cards   Every card a seat must clear.
 * @param wires   Long wires, extended in place by each seated source's own.
 * @param col     Columns, mutated in place.
 * @param row     Rows, mutated in place.
 * @param seating Where each source's band bounds its seat.
 * @return The sources this pass seated on a cut.
 */
const seatSources = (
	sources: string[],
	next: Adjacency,
	hubs: Set< string >,
	cards: string[],
	wires: [ string, string ][],
	col: Record< string, number >,
	row: Record< string, number >,
	{
		floor,
		bandStart,
		step,
		cutSeats = new Set(),
		gaps,
	}: {
		/** Topmost row the seat may take; its band's own top is fixed by the stack. */
		floor: ( id: string ) => number;
		/** The first column of the source's band, the column a late source keeps. */
		bandStart: ( id: string ) => number;
		/** Least rows a cut moves: half inside one band, whole across a block. */
		step: number;
		/** Sources an earlier pass seated on a cut, each kept while clear; read only. */
		cutSeats?: Set< string >;
		/** The adjacency the half steps count over `cards`; none measures `evenColumns`. */
		gaps?: Wires;
	}
): Set< string > => {
	const steps = gaps && halfSteps( cards, col, gaps.succ, gaps.pred );
	const rows = cards.map( ( id ) => row[ id ] );
	// Half-row steps that walk a search past every card in the block.
	const reach = 2 * ( Math.max( ...rows ) - Math.min( ...rows ) ) + 8;
	const below = ( o: string, at: number ) => reachesHigh( row[ o ], at );
	// The cut on trial: every card at or below `cutAt` reads `cutBy` lower.
	let [ cutAt, cutBy ] = [ Infinity, 0 ];
	const rowOf = ( o: string ) =>
		below( o, cutAt ) ? row[ o ] + cutBy : row[ o ];
	// The seat a source would take: its column, then its row.
	type Seat = [ number, number ];
	const withCut = < T >( at: number, by: number, fn: () => T ) => {
		[ cutAt, cutBy ] = [ at, by ];
		try {
			return fn();
		} finally {
			[ cutAt, cutBy ] = [ Infinity, 0 ];
		}
	};
	const byCol = cardsByColumn(
		cards.filter( ( id ) => row[ id ] !== undefined ),
		col
	);
	for ( const list of Object.values( byCol ) ) {
		list.sort( ( a, b ) => row[ a ] - row[ b ] );
	}
	// How many cards of column `c` hold the rows between `lo` and `hi`.
	const near = ( c: number, lo: number, hi: number ) =>
		countHeld( byCol[ c ] ?? [], rowOf, lo, hi );
	// Each column's long wires, so a seat reads only those that cross it.
	const across: Record< number, [ string, string ][] > = {};
	const lay = ( [ a, b ]: [ string, string ] ) => {
		const far = Math.max( col[ a ], col[ b ] );
		for ( let c = Math.min( col[ a ], col[ b ] ) + 1; c < far; c++ ) {
			( across[ c ] ??= [] ).push( [ a, b ] );
		}
	};
	wires.forEach( lay );
	// A wire holds no row past its ends' rows and their clearance.
	const bounds = ( [ a, b ]: [ string, string ] ): [ number, number ] => {
		const [ from, to ] = [ rowOf( a ), rowOf( b ) ];
		return from < to
			? [ from - WIRE_CLEARANCE, to + WIRE_CLEARANCE ]
			: [ to - WIRE_CLEARANCE, from + WIRE_CLEARANCE ];
	};
	// Cards a wire from row `r1` to `r2` passes over the columns given.
	const passed = (
		spans: [ number, [ number, number ] ][],
		r1: number,
		r2: number
	) =>
		spans.reduce(
			( sum, [ x, rise ] ) =>
				sum + near( x, ...rowsAlong( rise, r1, r2 ) ),
			0
		);
	const cutFor = new Set< string >();
	const order = stableSort(
		[ ...sources ].sort( byId ),
		( id ) => -next[ id ].length
	);
	for ( const id of order ) {
		const fed = next[ id ];
		if ( ! fed.length ) {
			continue;
		}
		const fedSet = new Set( fed );
		const want = snapHalf( midMinMax( fed.map( ( k ) => row[ k ] ) ) );
		const top = floor( id );
		const was = col[ id ];
		byCol[ was ] = ( byCol[ was ] ?? [] ).filter( ( o ) => o !== id );
		const maps = new Map< number, ( c: number ) => number >();
		// Canvas x of every column with the source seated in column `at`.
		const xIn = ( at: number ) =>
			memo( maps, at, () => {
				if ( ! steps ) {
					return evenColumns;
				}
				steps.move( id, at );
				const x = steps.xOf();
				steps.move( id, was );
				return x;
			} );
		// Every row a candidate seat takes, its current seat and the window.
		const [ low, high ] = [
			Math.min( want - SEAT_ROWS, row[ id ] ),
			Math.max( want + SEAT_ROWS, row[ id ] ),
		];
		const nearAt = new Map< number, [ string, string ][] >();
		// The long wires across column `c` whose bounds reach the window.
		const wiresNear = ( c: number ) =>
			memo( nearAt, c, () =>
				( across[ c ] ?? [] ).filter( ( w ) => {
					const [ lo, hi ] = bounds( w );
					return pastLow( high, lo ) && ! reachesHigh( low, hi );
				} )
			);
		// Whether a long wire across column `c` holds row `r`.
		const onWire = ( c: number, r: number ) =>
			( cutAt === Infinity && r >= low && r <= high
				? wiresNear( c )
				: across[ c ] ?? []
			).some( ( w ) => {
				const [ lo, hi ] = bounds( w );
				if ( ! pastLow( r, lo ) || reachesHigh( r, hi ) ) {
					return false;
				}
				const xOf = xIn( c );
				const [ a, b ] = w;
				const held = rowsAlong(
					riseOver(
						xOf( col[ b ] ) - xOf( col[ a ] ),
						xOf( c ) - xOf( col[ a ] )
					),
					rowOf( a ),
					rowOf( b )
				);
				return pastLow( r, held[ 0 ] ) && ! reachesHigh( r, held[ 1 ] );
			} );
		const free = ( c: number, r: number ) =>
			reachesHigh( r, top ) &&
			! near( c, r - 1, r + 1 ) &&
			! onWire( c, r );
		// The columns each wire from column `c` to what it feeds passes.
		const toFed = ( c: number ) =>
			fed.map( ( k ) => risesBetween( c, col[ k ], xIn( c ) ) );
		// Cards between a seat at `c`, `r` and what it feeds, on those wires.
		const crossings = ( c: number, r: number, spans = toFed( c ) ) =>
			fed.reduce(
				( sum, k, i ) => sum + passed( spans[ i ], r, rowOf( k ) ),
				0
			);
		const cost = ( c: number, r: number ) =>
			Math.abs( r - want ) +
			fed.reduce( ( sum, k ) => sum + Math.abs( col[ k ] - c ) - 1, 0 ) /
				4;
		// Left of all it feeds but a hub, right of a hub it feeds from behind.
		const ahead = fed.filter( ( k ) => ! hubs.has( k ) );
		const last =
			Math.min(
				...( ahead.length ? ahead : fed ).map( ( k ) => col[ k ] )
			) - 1;
		const behind = fed
			.map( ( k ) => col[ k ] )
			.filter( ( c ) => c <= last );
		const first = behind.length ? Math.max( ...behind ) + 1 : 0;
		const stay = first > last;
		const own = stay ? was : bandStart( id );
		const parked = ( c: number, r: number ) => {
			if ( c === own ) {
				return false;
			}
			const list = byCol[ c ] ?? [];
			const [ start, stop ] = heldSlice(
				list,
				rowOf,
				Math.min( r, want ),
				Math.max( r, want )
			);
			for ( let k = start; k < stop; k++ ) {
				if ( ! next[ list[ k ] ].some( ( n ) => fedSet.has( n ) ) ) {
					return true;
				}
			}
			return false;
		};
		const columns: number[] = [];
		for ( let c = stay ? was : first; c <= ( stay ? was : last ); c++ ) {
			columns.push( c );
		}
		const candidates: Seat[] = columns.includes( was )
			? [ [ was, row[ id ] ] ]
			: [];
		for ( const c of columns ) {
			for ( let d = -SEAT_ROWS; d <= SEAT_ROWS; d += 0.5 ) {
				candidates.push( [ c, want + d ] );
			}
		}
		const kept: Seat[] = cutSeats.has( id ) ? [ [ was, row[ id ] ] ] : [];
		// @longform The wires a cut at `at` stretches, each with its rises,
		// less any whose rows, their bottom widened by the deepest cut `most`,
		// hold no card in a column it crosses: a cut moves cards only down,
		// so under any cut it passes none.
		const stretchedBy = ( at: number, most: number ) =>
			wires
				.filter( ( [ a, b ] ) => {
					if ( below( a, at ) === below( b, at ) ) {
						return false;
					}
					const [ lo, hi ] = bounds( [ a, b ] );
					const far = Math.max( col[ a ], col[ b ] );
					for (
						let x = Math.min( col[ a ], col[ b ] ) + 1;
						x < far;
						x++
					) {
						if ( near( x, lo, hi + most ) > 0 ) {
							return true;
						}
					}
					return false;
				} )
				.map(
					( [ a, b ] ): [
						string,
						string,
						[ number, [ number, number ] ][],
					] => [
						a,
						b,
						risesBetween( col[ a ], col[ b ], xIn( own ) ),
					]
				);
		const covered = ( list: ReturnType< typeof stretchedBy > ) =>
			list.reduce(
				( sum, [ a, b, spans ] ) =>
					sum + passed( spans, rowOf( a ), rowOf( b ) ),
				0
			);
		// The least move, in `step`s, that frees row `at` in its own column.
		const gap = ( at: number ) => {
			const list = byCol[ own ] ?? [];
			const k = lowerBound( list, ( o ) => row[ o ], reachesHigh, at );
			const short = k < list.length ? at + 1 - row[ list[ k ] ] : 0;
			return Math.max( 0, Math.ceil( short / step - 1e-9 ) * step );
		};
		const openRow = () => {
			let ownSpans: [ number, [ number, number ] ][][] | undefined;
			let best: Seat | undefined;
			let fewest = Infinity;
			for ( const at of rowsOutward( want, reach ) ) {
				if ( best && Math.abs( at - want ) > SEAT_ROWS ) {
					return best;
				}
				if ( ! reachesHigh( at, top ) ) {
					continue;
				}
				const least = gap( at );
				let stretched:
					| [ string, string, [ number, [ number, number ] ][] ][]
					| undefined;
				let before: number | undefined;
				for ( let by = least; by <= least + 1; by += step ) {
					const mine = withCut( at, by, () =>
						free( own, at )
							? crossings(
									own,
									at,
									( ownSpans ??= toFed( own ) )
							  )
							: -1
					);
					if ( mine < 0 ) {
						continue;
					}
					const pulled = ( stretched ??= stretchedBy(
						at,
						least + 1
					) );
					const base = ( before ??= covered( pulled ) );
					// Past a card, a trial scores at least `mine - base`.
					if ( mine && mine - base >= fewest ) {
						continue;
					}
					// Cards under its wires, and under wires the cut moves.
					const added =
						withCut( at, by, () => covered( pulled ) ) - base;
					if ( mine + added < fewest ) {
						fewest = mine + added;
						best = [ at, by ];
					}
					if ( ! mine && added <= 0 ) {
						return [ at, by ];
					}
				}
			}
			return best;
		};
		let seat = [
			...kept,
			...stableSort( candidates, ( [ c, r ] ) => cost( c, r ) ),
		].find(
			( [ c, r ] ) =>
				free( c, r ) && ! parked( c, r ) && ! crossings( c, r )
		);
		if ( ! seat ) {
			const open = openRow();
			if ( ! open ) {
				throw new Error( 'autoLayout: open row missing' );
			}
			const [ at, by ] = open;
			for ( const o of cards ) {
				if ( o !== id && below( o, at ) ) {
					row[ o ] += by;
				}
			}
			seat = [ own, at ];
			if ( by > 0 ) {
				cutFor.add( id );
			}
		}
		steps?.move( id, seat[ 0 ] );
		[ col[ id ], row[ id ] ] = seat;
		insertByRow( ( byCol[ col[ id ] ] ??= [] ), id, row );
		for ( const k of fed ) {
			if ( Math.abs( col[ k ] - col[ id ] ) >= 2 ) {
				wires.push( [ id, k ] );
				lay( [ id, k ] );
			}
		}
	}
	return cutFor;
};

/**
 * The nodes every slice is wired into: the backbone a single layering would
 * stretch the whole graph around.
 *
 * Fan-in is the predecessor count over the non-dangling edges. The floor
 * keeps a sparse graph's busiest node ordinary, and the median multiple keeps
 * a uniformly dense graph from declaring most of itself a hub — a backbone is
 * only a backbone when it stands well clear of what it serves. The median is
 * taken over the nodes anything feeds, since every source's zero would
 * otherwise drag it to nothing.
 *
 * @param ids  Every node.
 * @param pred The whole graph's predecessors, read for each node's in-degree.
 * @return The hub ids, empty when the graph has no backbone.
 */
const hubIds = ( ids: string[], pred: Adjacency ): Set< string > => {
	const fed = ids.filter( ( id ) => pred[ id ].length > 0 );
	const cut = Math.max(
		HUB_MIN_FAN_IN,
		HUB_MEDIAN_FACTOR * median( fed.map( ( id ) => pred[ id ].length ) )
	);
	return new Set( fed.filter( ( id ) => pred[ id ].length >= cut ) );
};

/**
 * Weakly-connected components of an id set, each sorted.
 *
 * `ids` arrives alphabetical and is walked in that order, so the first unvisited
 * node of a component IS that component's lowest-sorting id and the components
 * come out alphabetically — which is what puts one subject's slices together on
 * the canvas. A node whose every edge leaves the set is a component of one.
 *
 * @param ids  The id set to partition.
 * @param succ Walked with `pred` as one undirected graph.
 * @param pred Walked with `succ` as one undirected graph.
 * @return Each component's sorted members.
 */
const componentsOf = (
	ids: string[],
	succ: Adjacency,
	pred: Adjacency
): string[][] => {
	const inside = new Set( ids );
	const seen = new Set< string >();
	const out: string[][] = [];
	for ( const start of ids ) {
		if ( seen.has( start ) ) {
			continue;
		}
		const members: string[] = [];
		const stack = [ start ];
		seen.add( start );
		while ( stack.length ) {
			const id = stack.pop();
			if ( undefined === id ) {
				throw new Error( 'autoLayout: stacked node missing' );
			}
			members.push( id );
			for ( const n of [ ...succ[ id ], ...pred[ id ] ] ) {
				if ( inside.has( n ) && ! seen.has( n ) ) {
					seen.add( n );
					stack.push( n );
				}
			}
		}
		out.push( members.sort( byId ) );
	}
	return out;
};

/**
 * The id of a long wire's placeholder in one column it crosses, led by a NUL
 * that node ids never carry, so it never names a card.
 *
 * @param from The wire's source.
 * @param to   The wire's sink.
 * @param c    The column the placeholder stands in.
 */
const placeholderId = ( from: string, to: string, c: number ) =>
	`\0${ from }\u2192${ to }@${ c }`;

/** Passes `transpose` makes, alternating strict and level swaps. */
const TRANSPOSE_PASSES = 8;

/**
 * Swap neighbouring members of a column wherever that uncrosses wires,
 * counting EVERY wire between adjacent columns.
 *
 * The sweeps key a node on its least-shared neighbour, so a wire from a
 * neighbour two cards share never weighs in their order: two cards one source
 * feeds keep whichever order the first sweep gave them, even where the shared
 * neighbour's wire then crosses the other card's. Swapping two neighbours
 * changes only the crossings among their own wires, so each swap is weighed
 * by those alone. Odd passes also take a level swap among wires that cross:
 * uncrossing that pair takes a swap in each of two columns, and the first
 * gains nothing alone. The pass ending on the fewest crossings wins, and the
 * sweeps' order stands unless one has strictly fewer. Fewer here is fewer
 * between adjacent columns' indices, not on the drawn rows, which is why
 * `layoutBands` weighs each block against the sweeps' order once drawn.
 *
 * @param columns Each column's members in order, rewritten in place.
 * @param col     Every card's column, placeholders included.
 * @param pred    Predecessors, placeholders included.
 * @param succ    Successors, placeholders included.
 * @param pos     Index within its column, rewritten in place.
 * @return Whether it kept an order other than the sweeps'.
 */
const transpose = (
	columns: string[][],
	col: Record< string, number >,
	pred: Adjacency,
	succ: Adjacency,
	pos: Record< string, number >
) => {
	// Crossings among `u`'s and `v`'s wires to either side, `u` above `v`.
	const crossings = ( u: string, v: string ) => {
		let k = 0;
		for ( const [ adj, side ] of [
			[ pred, col[ u ] - 1 ],
			[ succ, col[ u ] + 1 ],
		] satisfies [ Adjacency, number ][] ) {
			for ( const a of adj[ u ] ) {
				if ( col[ a ] !== side ) {
					continue;
				}
				for ( const b of adj[ v ] ) {
					if ( col[ b ] === side && pos[ a ] > pos[ b ] ) {
						k++;
					}
				}
			}
		}
		return k;
	};
	let gain = 0;
	let best = 0;
	let kept = columns.map( ( c ) => [ ...c ] );
	for ( let pass = 0; pass < TRANSPOSE_PASSES; pass++ ) {
		const level = pass % 2 === 1;
		for ( const column of columns ) {
			for ( let i = 0; i + 1 < column.length; i++ ) {
				const [ u, v ] = [ column[ i ], column[ i + 1 ] ];
				const was = crossings( u, v );
				const now = crossings( v, u );
				if ( now < was || ( level && was > 0 && now === was ) ) {
					[ column[ i ], column[ i + 1 ] ] = [ v, u ];
					[ pos[ v ], pos[ u ] ] = [ i, i + 1 ];
					gain += now - was;
				}
			}
		}
		if ( gain < best ) {
			best = gain;
			kept = columns.map( ( c ) => [ ...c ] );
		}
	}
	kept.forEach( ( c, k ) => {
		columns[ k ] = c;
		c.forEach( ( id, i ) => ( pos[ id ] = i ) );
	} );
	return best < 0;
};

/**
 * The card one card alone feeds, when that card feeds it alone, from the
 * column right before it.
 *
 * @param succ The follower must be the card's only successor here.
 * @param pred The card must be the follower's only predecessor here.
 * @param col  Columns, read live.
 * @return The follower of `id`, if any.
 */
const soleFollower =
	( succ: Adjacency, pred: Adjacency, col: Record< string, number > ) =>
	( id: string ): string | undefined => {
		const [ next, ...more ] = succ[ id ];
		return next !== undefined &&
			! more.length &&
			1 === pred[ next ].length &&
			col[ next ] === col[ id ] + 1
			? next
			: undefined;
	};

/**
 * Bring each chain a stretched sink dragged right back beside its feeders.
 *
 * A card sits in the column right after the cards feeding it. One that feeds
 * others and sits further right, every card it feeds fed by it alone and seated
 * in the column after it, moves left with all of them until it is there, each
 * keeping its row, wherever every other card sits more than a row from where
 * one lands. A late source chooses its own column, so it holds no card back,
 * and a pinned card holds the column its pin asks for. A sink stays where it
 * sits unless its feeder moves: its column is the seat the layering gives it.
 *
 * @param ids    The seated cards.
 * @param inBand The band's own wires.
 * @param later  The sources seated last.
 * @param pin    Columns pinned by name.
 * @param col    Columns, mutated in place.
 * @param row    Every card's row, which a pull keeps.
 * @return Whether any chain moved.
 */
const pullBeside = (
	ids: string[],
	inBand: Wires,
	later: Set< string >,
	pin: Record< string, number >,
	col: Record< string, number >,
	row: Record< string, number >
) => {
	// `id` and every card it alone feeds, each a column right of its feeder.
	const chainOf = ( id: string ) => {
		const chain = [ id ];
		for ( const k of chain ) {
			for ( const s of inBand.succ[ k ] ) {
				if (
					1 !== inBand.pred[ s ].length ||
					col[ s ] !== col[ k ] + 1
				) {
					return [];
				}
				chain.push( s );
			}
		}
		return chain;
	};
	let moved = false;
	const byCol = cardsByColumn( ids, col );
	for ( const id of stableSort( ids, ( n ) => col[ n ] ) ) {
		const feeds = inBand.pred[ id ].filter( ( p ) => ! later.has( p ) );
		if ( ! feeds.length || ! inBand.succ[ id ].length ) {
			continue;
		}
		const by =
			col[ id ] - Math.max( ...feeds.map( ( p ) => col[ p ] ) ) - 1;
		const chain = by > 0 ? chainOf( id ) : [];
		const moving = new Set( chain );
		const lands = ( k: string ) =>
			pin[ k ] === undefined &&
			! cardsWithin(
				byCol[ col[ k ] - by ] ?? [],
				row,
				row[ k ] - 1,
				row[ k ] + 1,
				( o ) => moving.has( o )
			);
		if ( chain.length && chain.every( lands ) ) {
			for ( const k of chain ) {
				byCol[ col[ k ] ] = byCol[ col[ k ] ].filter(
					( o ) => o !== k
				);
				col[ k ] -= by;
				( byCol[ col[ k ] ] ??= [] ).push( k );
			}
			moved = true;
		}
	}
	return moved;
};

/**
 * Lay ONE component out in grid units, using the layering described at the top.
 *
 * `layoutBands` calls this on each band, so a band is sized by its own depth
 * rather than the graph's. It reads the band's own wires out of `graph`, and
 * every id has an edge inside the band: a lone node never gets here.
 *
 * @param ids   The component's nodes, alphabetical.
 * @param graph The whole graph's wires.
 * @param pin   A column each named sink seats in at the least, once the rest
 *              are relaxed without it.
 * @param twins Whether each order also settles unpulled, for the block to
 *              judge the pull. A pin trial takes none: its pinned band is
 *              judged pulled.
 * @return Grid units, rows normalised so the topmost is 0, the wires spanning
 * two or more columns, whether `pullBeside` moved a chain, the sources
 * `seatSources` seats last, and — where `transpose` changed the sweeps' order
 * — the grid units for that order too, and where a chain moved, those with
 * every chain left where the sweeps put it, so the block can judge each on
 * its drawing.
 */
const layoutComponent = (
	ids: string[],
	graph: Wires,
	pin: Record< string, number > = {},
	twins = false
) => {
	let succ = restrictAdjacency( ids, graph.succ );
	let pred = restrictAdjacency( ids, graph.pred );
	const declIdx: Record< string, number > = {};
	ids.forEach( ( id, i ) => ( declIdx[ id ] = i ) );

	const isSource = ( id: string ) => pred[ id ].length === 0;
	const isSink = ( id: string ) => succ[ id ].length === 0;

	// Longest path from the sources, and to the sinks — the feasibility band.
	const { next: forward, prev: backward } = breakLoops(
		ids,
		succ,
		graph.pred
	);
	const depth = longestPath( ids, forward, backward );
	const height = longestPath( ids, backward, forward );
	let maxDepth = 0;
	for ( const id of ids ) {
		maxDepth = Math.max( maxDepth, depth[ id ] );
	}

	// @longform Coffman-Graham: sources pinned, interior relaxed, and a sink
	// seated within reach of what feeds it — pinned to the band's far column
	// instead, a shallow sink drags its wire across every card between. The
	// stretch is taste, one column of slack to read as terminal, counted from
	// one past its deepest feeder. A sink that shares a feeder and feeds
	// nothing past its band takes none. The rise to a sibling consumer is not
	// taste, since it keeps a source's successors in one column, which is the
	// seat `seatSources` needs to hold the two level. It aligns on where a
	// sibling SEATS: an interior sibling the relaxation below moves right
	// leaves the sink a column shy of it.
	const SINK_STRETCH = 1;
	const seat: Record< string, number > = {};
	for ( const id of ids ) {
		seat[ id ] = depth[ id ];
		if ( ! isSink( id ) ) {
			continue;
		}
		const shares = pred[ id ].some( ( p ) => forward[ p ].length > 1 );
		const beside = shares && ! graph.succ[ id ].length;
		if ( ! beside ) {
			seat[ id ] = Math.min( maxDepth, seat[ id ] + SINK_STRETCH );
		}
	}
	// @longform The two furthest seats among each feeder's successors, so a
	// sink reads one number per feeder rather than re-walking every sibling:
	// one feeder of k sinks costs O(k), not O(k²), and an argument list
	// never grows with the fan-out. The runner-up covers the sink that IS the
	// furthest.
	const furthest: Record<
		string,
		{ first: number; firstId: string | null; second: number }
	> = {};
	for ( const p of ids ) {
		let first = -Infinity;
		let firstId = null;
		let second = -Infinity;
		for ( const s of forward[ p ] ) {
			const at = seat[ s ];
			if ( at > first ) {
				second = first;
				first = at;
				firstId = s;
			} else if ( at > second ) {
				second = at;
			}
		}
		furthest[ p ] = { first, firstId, second };
	}
	const col: Record< string, number > = {};
	for ( const id of ids ) {
		if ( isSource( id ) ) {
			col[ id ] = 0;
		} else if ( isSink( id ) ) {
			// Seats read off `depth`, so the id order never sets a column.
			let peer = -Infinity;
			for ( const p of pred[ id ] ) {
				const f = furthest[ p ];
				peer = Math.max( peer, f.firstId === id ? f.second : f.first );
			}
			col[ id ] = Math.max( seat[ id ], peer );
		} else {
			col[ id ] = depth[ id ];
		}
	}
	// @longform Under its longest-path ceiling, an interior card relaxes no
	// further right than the column before the nearest card it feeds, a sink
	// beside its feeder included, save across a loop's closing wire.
	for ( let pass = 0; pass < 20; pass++ ) {
		for ( const id of ids ) {
			if ( isSource( id ) || isSink( id ) ) {
				continue;
			}
			const lo = depth[ id ];
			let hi = maxDepth - height[ id ];
			for ( const n of forward[ id ] ) {
				hi = Math.min( hi, col[ n ] - 1 );
			}
			if ( lo >= hi ) {
				col[ id ] = lo;
				continue;
			}
			const nb = [ ...pred[ id ], ...succ[ id ] ].map(
				( n ) => col[ n ]
			);
			const bary = nb.reduce( ( a, b ) => a + b, 0 ) / nb.length;
			col[ id ] = Math.max( lo, Math.min( hi, Math.round( bary ) ) );
		}
	}
	for ( const [ id, at ] of Object.entries( pin ) ) {
		col[ id ] = Math.max( col[ id ], at );
		maxDepth = Math.max( maxDepth, col[ id ] );
	}

	// Seated last: a source feeding one column, two or more columns on.
	const later = new Set(
		ids.filter(
			( id ) =>
				! graph.pred[ id ].length &&
				new Set( succ[ id ].map( ( n ) => col[ n ] ) ).size === 1 &&
				Math.min( ...succ[ id ].map( ( n ) => col[ n ] ) ) -
					col[ id ] >=
					2
		)
	);

	// @longform A sink pinned past its depth rows with its nearest feeder, so
	// the chain into it runs level; its farther feeds are long wires already,
	// and clearing them is `clearWires`' work.
	const nearFeeds: Adjacency = {};
	for ( const id of Object.keys( pin ) ) {
		const near = Math.max( ...pred[ id ].map( ( p ) => col[ p ] ) );
		nearFeeds[ id ] = pred[ id ]
			.filter( ( p ) => col[ p ] === near )
			.map( ( p ) =>
				col[ id ] - col[ p ] < 2 || later.has( p )
					? p
					: placeholderId( p, id, col[ id ] - 1 )
			);
	}

	// @longform Sugiyama's virtual nodes: a wire spanning two or more columns
	// takes a placeholder in every column between, so the ordering sweeps
	// count the crossings it makes with real cards there and the row spread
	// keeps those cards off the rows it runs through. The wire is still drawn
	// as one cubic from source to sink; the placeholders only shape the rows.
	// The wires of a source seated last take none; `seatSources` places it.
	const laid = [ ...ids ];
	const wires: [ string, string ][] = [];
	const inBand = { succ, pred };
	succ = { ...succ };
	pred = { ...pred };
	for ( const id of ids ) {
		succ[ id ] = [ ...succ[ id ] ];
		pred[ id ] = [ ...pred[ id ] ];
	}
	for ( const from of ids ) {
		for ( const to of [ ...succ[ from ] ] ) {
			if ( col[ to ] - col[ from ] < 2 || later.has( from ) ) {
				continue;
			}
			wires.push( [ from, to ] );
			let tail = from;
			for ( let c = col[ from ] + 1; c < col[ to ]; c++ ) {
				const v = placeholderId( from, to, c );
				laid.push( v );
				declIdx[ v ] = laid.length - 1;
				col[ v ] = c;
				succ[ v ] = [ to ];
				pred[ v ] = [ tail ];
				succ[ tail ] = succ[ tail ].map( ( x ) =>
					x === to ? v : x
				);
				tail = v;
			}
			pred[ to ] = pred[ to ].map( ( x ) => ( x === from ? tail : x ) );
		}
	}

	// @longform The placeholders lead each column: the sweeps below start
	// from a through wire hugging the top and a card falling clear of it, and
	// the barycenter heuristic settles where it starts when two orders tie.
	const columns: string[][] = [];
	for ( let c = 0; c <= maxDepth; c++ ) {
		columns[ c ] = [];
	}
	for ( const id of laid.slice( ids.length ).concat( ids ) ) {
		columns[ col[ id ] ].push( id );
	}

	// @longform A card takes a row, a placeholder none: `clearWires` clears
	// the span. A late source still in column 0 takes none either, or a
	// spread would push its neighbours off rows it is about to leave.
	const real = new Set( ids );
	const unseated = new Set( later );
	const footprint = ( id: string ) =>
		real.has( id ) && ! unseated.has( id ) ? 1 : 0;
	const cards = ( c: number ) =>
		columns[ c ].filter( ( id ) => real.has( id ) ).length;

	// Anchor = the column of most cards; rows propagate outward from it.
	let anchor = 0;
	for ( let c = 0; c <= maxDepth; c++ ) {
		if ( cards( c ) > cards( anchor ) ) {
			anchor = c;
		}
	}
	const sinkSide = anchor > maxDepth / 2;

	// Barycenter crossing-reduction in index space (alternating sweeps).
	const pos: Record< string, number > = {};
	const reindex = () =>
		columns.forEach( ( a ) => a.forEach( ( id, i ) => ( pos[ id ] = i ) ) );
	reindex();
	const baryIndex = ( id: string, nb: string[] ) => {
		const a = nb.filter( ( x ) => pos[ x ] !== undefined );
		return a.length
			? a.reduce( ( s, x ) => s + pos[ x ], 0 ) / a.length
			: pos[ id ];
	};

	// Columns are fixed by now, so a node's spread over them is counted once.
	const spreadOver = ( adj: Adjacency ) => {
		const over: Record< string, Record< number, number > > = {};
		for ( const id of laid ) {
			const k: Record< number, number > = {};
			for ( const n of adj[ id ] ) {
				k[ col[ n ] ] = ( k[ col[ n ] ] ?? 0 ) + 1;
			}
			over[ id ] = k;
		}
		return over;
	};
	const succOver = spreadOver( succ );
	const predOver = spreadOver( pred );

	// @longform A neighbour serving several of one column keys every one of
	// them alike, so two slices sharing a tee interleave. The neighbour serving
	// fewest of the column is the one that tells them apart, and an all-round
	// tie keys on the whole set, as an unshared graph always did. A through
	// wire's placeholder serves one card by construction, so this prefers a
	// long feed of a node's own over a short one it shares — the sweeps read
	// index space, and the row-median passes below need none of it, keying on
	// rows these sweeps have already pulled apart.
	const leastShared = (
		nb: string[],
		over: ReturnType< typeof spreadOver >,
		c: number
	) => {
		const served = ( n: string ) => over[ n ][ c ] ?? 0;
		const min = Math.min( ...nb.map( served ) );
		return nb.filter( ( n ) => served( n ) === min );
	};

	// @longform A node is sorted only in its own column, so its key never
	// varies. An index compares only within one column, so a sweep keys on the
	// column it just ordered, reaching further only for a node with no
	// neighbour there.
	const keyedBy = (
		adj: Adjacency,
		over: ReturnType< typeof spreadOver >,
		step: number
	) => {
		const keyed: Adjacency = {};
		for ( const id of laid ) {
			const near = adj[ id ].filter(
				( n ) => col[ n ] === col[ id ] + step
			);
			keyed[ id ] = leastShared(
				near.length ? near : adj[ id ],
				over,
				col[ id ]
			);
		}
		return keyed;
	};
	const predKeyed = keyedBy( pred, succOver, -1 );
	const succKeyed = keyedBy( succ, predOver, 1 );
	for ( let s = 0; s < 12; s++ ) {
		for ( let c = 1; c <= maxDepth; c++ ) {
			columns[ c ] = stableSort( columns[ c ], ( id ) =>
				baryIndex( id, predKeyed[ id ] )
			);
			reindex();
		}
		for ( let c = maxDepth - 1; c >= 0; c-- ) {
			columns[ c ] = stableSort( columns[ c ], ( id ) =>
				baryIndex( id, succKeyed[ id ] )
			);
			reindex();
		}
	}
	const swept = columns.map( ( c ) => [ ...c ] );
	const exchanged = transpose( columns, col, pred, succ, pos );
	const kept = columns.map( ( c ) => [ ...c ] );
	const sweptCol = { ...col };
	// @longform Where each late source waits: the column before what it feeds,
	// so the row spread straddles it with a card fanning to the same column.
	// Only left of the anchor: right of it, rows seat from the left, and
	// re-spreading a column once the next has centred on it bends chains.
	const waits: Record< string, number > = {};
	for ( const id of later ) {
		const at = sweptCol[ succ[ id ][ 0 ] ] - 1;
		if ( at < anchor ) {
			waits[ id ] = at;
		}
	}
	// @longform The fans as the late sources wait: the cards each card fans
	// into, and the cards that alone fan into targets a late source never
	// feeds, whose seat would take the row the fan leaves.
	const waiting = { ...sweptCol, ...waits };
	const fans = new Map< string, string[] >();
	for ( const id of ids ) {
		const to = fanInto(
			succ[ id ].filter( ( n ) => real.has( n ) ),
			waiting,
			waiting[ id ] + 1
		);
		if ( to.length ) {
			fans.set( id, to );
		}
	}
	const fansAlone = new Map(
		[ ...fans ].filter( ( [ id, to ] ) =>
			to.every( ( n ) =>
				pred[ n ].every(
					( p ) =>
						p === id ||
						( ! later.has( p ) && ! fans.get( p )?.includes( n ) )
				)
			)
		)
	);
	// @longform The anchor in `ranked`, each fan's targets one unbroken run
	// where the first of them sits, the cards between them moved past it, so
	// a fan reads as one.
	const runs = [ ...fans.values() ]
		.filter( ( to ) => waiting[ to[ 0 ] ] === anchor )
		.map( ( to ) => new Set( to ) );
	const gathered = ( ranked: string[] ) =>
		runs.reduce( ( list, fan ) => {
			const first = list.findIndex( ( id ) => fan.has( id ) );
			if ( first < 0 ) {
				return list;
			}
			const rest = list.slice( first );
			return [
				...list.slice( 0, first ),
				...rest.filter( ( id ) => fan.has( id ) ),
				...rest.filter( ( id ) => ! fan.has( id ) ),
			];
		}, ranked );
	// Each entry's long wires: its placeholders, the wires crossing a column.
	const longOf: Adjacency = {};
	for ( const id of laid ) {
		longOf[ id ] = succ[ id ].filter( ( n ) => ! real.has( n ) );
	}
	// Rows for one column order, from the late sources to the wire clearing.
	const settle = ( order: string[][], pull = true ) => {
		order.forEach( ( c, k ) => ( columns[ k ] = [ ...c ] ) );
		for ( const id of Object.keys( col ) ) {
			delete col[ id ];
		}
		Object.assign( col, sweptCol );
		unseated.clear();
		later.forEach( ( id ) => unseated.add( id ) );
		// A late source sweeps from column 0, then waits beside what it feeds.
		for ( const [ id, at ] of Object.entries( waits ) ) {
			columns[ col[ id ] ] = columns[ col[ id ] ].filter(
				( x ) => x !== id
			);
			col[ id ] = at;
			columns[ at ].push( id );
			unseated.delete( id );
		}
		reindex();

		// Spread what a sweep seated; a card with no row has none to spread.
		const spreadSet = ( members: string[], r: Record< string, number > ) =>
			spreadColumn(
				members.filter( ( id ) => r[ id ] !== undefined ),
				r,
				declIdx,
				footprint
			);

		// Stack the anchor; spring the rest to neighbour midpoints.
		const assignRows = ( spread = false ) => {
			const r: Record< string, number > = {};
			let stacked = 0;
			for ( const id of columns[ anchor ] ) {
				r[ id ] = stacked;
				stacked += footprint( id );
			}
			for ( let c = anchor + 1; c <= maxDepth; c++ ) {
				for ( const id of columns[ c ] ) {
					const nb = rowsOf( r, nearFeeds[ id ] ?? pred[ id ] );
					if ( nb.length ) {
						r[ id ] = midMinMax( nb );
					}
				}
				if ( spread ) {
					spreadSet( columns[ c ], r );
				}
			}
			// @longform Left of the anchor a card seats level with its long
			// wires where it has any; else one alone in fanning into its
			// targets seats between the first two.
			for ( let c = anchor - 1; c >= 0; c-- ) {
				for ( const id of columns[ c ] ) {
					const long = rowsOf( r, longOf[ id ] );
					const alone = fansAlone.get( id );
					const fan =
						! long.length && alone ? rowsOf( r, alone ) : [];
					if ( fan.length > 1 ) {
						const [ first, second ] = fan.sort( ( a, z ) => a - z );
						r[ id ] = ( first + second ) / 2;
						continue;
					}
					const nb = long.length ? long : rowsOf( r, succ[ id ] );
					if ( nb.length ) {
						r[ id ] = midMinMax( nb );
					}
				}
				if ( spread ) {
					spreadSet( columns[ c ], r );
				}
			}
			// @longform A card fed only from left of the anchor had no feeder
			// row when the forward sweep reached it; it seats from them now, on
			// the nearest row its column leaves free, moving no card already
			// placed.
			for ( let c = anchor + 1; c <= maxDepth; c++ ) {
				for ( const id of columns[ c ] ) {
					const nb = rowsOf( r, pred[ id ] );
					if ( r[ id ] !== undefined || ! nb.length ) {
						continue;
					}
					const want = snapHalf( midMinMax( nb ) );
					const skip = ( o: string ) => o === id || ! footprint( o );
					r[ id ] = nearestRow(
						want,
						( at ) =>
							! cardsWithin(
								columns[ c ],
								r,
								at - 1,
								at + 1,
								skip
							)
					);
				}
			}
			// @longform A card neither sweep seats — a sink left of the anchor,
			// or one of a component that never reaches the anchor column —
			// stacks past the rows its column's cards and through-wires hold,
			// on the edge nearer its feeders, in the order of their feeders'
			// midpoints, so a wire from one feeder crosses none of the others.
			// A card left without a row renders off-graph, silently.
			for ( let c = 0; c <= maxDepth; c++ ) {
				const loose = columns[ c ].filter(
					( id ) => r[ id ] === undefined
				);
				if ( ! loose.length ) {
					continue;
				}
				const taken = rowsOf( r, columns[ c ] );
				const mid = midMinMax( taken );
				// Where a card's feeders sit; past every row when it has none.
				const fedAt = ( id: string ) => {
					const fed = rowsOf( r, pred[ id ] );
					return fed.length ? midMinMax( fed ) : Infinity;
				};
				const byFeeder = stableSort( loose, fedAt );
				const split = byFeeder.filter(
					( id ) => fedAt( id ) < mid
				).length;
				let up = Math.min( ...taken ) - 1;
				for ( const id of byFeeder.slice( 0, split ).reverse() ) {
					r[ id ] = up--;
				}
				let down = taken.length ? Math.max( ...taken ) + 1 : 0;
				for ( const id of byFeeder.slice( split ) ) {
					r[ id ] = down++;
				}
			}
			return r;
		};
		let row = assignRows();

		// Orient the anchor: the lowest-index node sits on the flow-from side.
		const anchorKey = ( id: string ) =>
			median( rowsOf( row, ( sinkSide ? pred : succ )[ id ] ) );
		const buildOrder = ( sign: number ) =>
			gathered(
				stableSort(
					columns[ anchor ],
					( id ) => sign * anchorKey( id )
				)
			);
		const firstAtTop = ( ord: string[] ) => {
			const first = ord
				.slice()
				.sort( ( a, b ) => declIdx[ a ] - declIdx[ b ] )[ 0 ];
			return ord.indexOf( first ) <= ( ord.length - 1 ) / 2;
		};
		let chosen = buildOrder( 1 );
		for ( const sign of [ 1, -1 ] ) {
			const ord = buildOrder( sign );
			if ( firstAtTop( ord ) === sinkSide ) {
				chosen = ord;
				break;
			}
		}
		columns[ anchor ] = chosen;
		row = assignRows();
		// @longform Rows derive from the anchor's order and that order from the
		// rows, so the pass above sorted on rows the sweep order laid. Refine
		// until it holds. The rows now carry the chosen orientation, so a
		// refinement sorts ascending: sorting descending again would flip the
		// column back.
		for ( let i = 0; i < 6; i++ ) {
			const ord = buildOrder( 1 );
			if ( ord.every( ( id, k ) => id === columns[ anchor ][ k ] ) ) {
				break;
			}
			columns[ anchor ] = ord;
			row = assignRows();
		}

		// @longform Settle the other columns by neighbour-row median. The last
		// pass spreads same-column overlaps symmetrically (PAV) so a fan-out
		// straddles, each column before the next one out reads it: a chain
		// centred on a card the spread then moved would bend half a row.
		const passes = 6;
		for ( let it = 0; it < passes; it++ ) {
			for ( let c = anchor + 1; c <= maxDepth; c++ ) {
				columns[ c ] = stableSort( columns[ c ], ( id ) =>
					median( rowsOf( row, pred[ id ] ) )
				);
			}
			for ( let c = anchor - 1; c >= 0; c-- ) {
				columns[ c ] = stableSort( columns[ c ], ( id ) =>
					median( rowsOf( row, succ[ id ] ) )
				);
			}
			row = assignRows( it === passes - 1 );
		}

		// The placeholders have done their work; only the cards leave here.
		for ( const id of laid ) {
			if ( ! real.has( id ) ) {
				delete col[ id ];
				delete row[ id ];
			}
		}
		const stays = ids.filter( ( id ) => ! unseated.has( id ) );
		const pulled =
			pull && pullBeside( stays, inBand, later, pin, col, row );
		const long = wires.filter(
			( [ a, b ] ) => Math.abs( col[ b ] - col[ a ] ) >= 2
		);
		clearWires( stays, long, col, row, {
			followerOf: soleFollower( inBand.succ, inBand.pred, col ),
			wired: ( id ) => [ ...inBand.pred[ id ], ...inBand.succ[ id ] ],
		} );
		normalizeRows( ids, row );
		return { col: { ...col }, row, wires: long, pulled };
	};
	// Rows for one order, with its unpulled twin where `twins` asks for it.
	const paired = ( order: string[][] ) => {
		const laidOut = settle( order );
		return {
			...laidOut,
			still: twins && laidOut.pulled ? settle( order, false ) : undefined,
		};
	};
	const band = paired( kept );
	const plain = exchanged ? paired( swept ) : undefined;
	return { ...band, deferred: [ ...later ], plain };
};

/**
 * The backbone: the hubs plus every BRIDGE, a node whose every neighbour is a
 * hub. A bridge stacked as a loner would put `_http`, which only joins
 * `_shell` to `_output`, in the band column with both its edges running back
 * across the canvas; placed with the hubs it takes its place in their chain.
 *
 * @param hubs In the backbone, with each node all of whose neighbours they are.
 * @param ids  Every node, alphabetical.
 * @param succ The whole graph's successors.
 * @param pred The whole graph's predecessors.
 * @return The backbone ids, alphabetical.
 */
const backboneOf = (
	hubs: Set< string >,
	ids: string[],
	succ: Adjacency,
	pred: Adjacency
) =>
	ids.filter( ( id ) => {
		if ( hubs.has( id ) ) {
			return true;
		}
		const nb = [ ...succ[ id ], ...pred[ id ] ];
		return nb.length > 0 && nb.every( ( n ) => hubs.has( n ) );
	} );

/**
 * Column and row for the backbone, appended to the maps the bands filled.
 * Columns come from the longest path among the backbone's own nodes, offset by
 * `baseCol`, so `settings:consumer → settings-sync → spoke → null` reads left
 * to right past the bands. A row is the midpoint of the band rows the node
 * serves; a node serving no band centres on the backbone neighbours already
 * placed, which is why band-serving nodes are placed first. A head, fed by
 * nothing, takes no part in that longest path, so it pushes no hub right: it
 * sits in the column before the hub it feeds, on the hub's row, or among a
 * band's cards on the free row nearest it. Same-column collisions spread as a
 * band column's do.
 *
 * @param backbone Backbone ids, alphabetical.
 * @param succ     Whole-graph successors.
 * @param pred     Whole-graph predecessors.
 * @param baseCol  The first column the chain may take.
 * @param col      Column map, extended in place.
 * @param row      Row map, extended in place.
 */
const placeBackbone = (
	backbone: string[],
	succ: Adjacency,
	pred: Adjacency,
	baseCol: number,
	col: Record< string, number >,
	row: Record< string, number >
) => {
	const inside = new Set( backbone );
	// A card fed by nothing feeds only hubs, and pushes none of them right.
	const heads: string[] = [];
	const chain: string[] = [];
	for ( const id of backbone ) {
		( pred[ id ].length ? chain : heads ).push( id );
	}
	const { next, prev } = breakLoops(
		chain,
		restrictAdjacency( chain, succ ),
		pred
	);
	const depth = longestPath( chain, next, prev );
	// A head takes the column before its hub, so the chain starts past one.
	const start = heads.length ? Math.max( baseCol, 1 ) : baseCol;
	const order: Record< string, number > = {};
	backbone.forEach( ( id, i ) => ( order[ id ] = i ) );

	// One partition pass: band-serving nodes first, then the bridges.
	const serving: string[] = [];
	const bridges: string[] = [];
	for ( const id of chain ) {
		const neighbours = [ ...pred[ id ], ...succ[ id ] ];
		( neighbours.some( ( n ) => ! inside.has( n ) )
			? serving
			: bridges
		).push( id );
	}
	// A node whose served rows lie in another block waits for the rest.
	const later: string[] = [];
	for ( const id of [ ...serving, ...bridges ] ) {
		col[ id ] = start + depth[ id ];
		const served = rowsOf(
			row,
			[ ...pred[ id ], ...succ[ id ] ].filter(
				( n ) => ! inside.has( n )
			)
		);
		if ( served.length ) {
			row[ id ] = snapHalf( midMinMax( served ) );
		} else {
			later.push( id );
		}
	}
	for ( const id of later ) {
		const rows = rowsOf( row, [ ...pred[ id ], ...succ[ id ] ] );
		row[ id ] = rows.length ? snapHalf( midMinMax( rows ) ) : 0;
	}
	// A head sits before its hub, on the hub's row or the nearest free one.
	const bandCards = cardsByColumn(
		Object.keys( col ).filter( ( n ) => ! inside.has( n ) ),
		col
	);
	const byCol = cardsByColumn( chain, col );
	for ( const id of heads ) {
		const c = Math.min( ...succ[ id ].map( ( n ) => col[ n ] ) ) - 1;
		col[ id ] = c;
		const want = snapHalf( midMinMax( rowsOf( row, succ[ id ] ) ) );
		const mates = bandCards[ c ];
		if ( ! mates ) {
			row[ id ] = want;
			( byCol[ c ] ??= [] ).push( id );
			continue;
		}
		row[ id ] = nearestRow(
			want,
			( r ) => ! cardsWithin( mates, row, r - 1, r + 1 )
		);
		mates.push( id );
	}
	for ( const members of Object.values( byCol ) ) {
		spreadColumn( members, row, order );
	}
};

/**
 * The blocks a graph lays out as: one per hub group, one per hub-less band.
 *
 * A band is one weakly-connected component of the graph minus its backbone.
 * Each band picks the hub it is wired to that has the fewest feeder bands —
 * the publication's own hub over the fleet-wide one — and the bands that
 * picked one hub form its group, with the hub beside them. A hub that went
 * unpicked, because every band wired to it had a closer hub, attaches to the
 * group holding most of its feeders; a bridge, whose every neighbour is a
 * hub, follows the first of them. A hubless band is a block of its own.
 * Blocks a wire joins are then one block: each is packed on its own, so a wire
 * crossing between two of them has nothing holding its direction.
 *
 * @param ids  Every node, alphabetical.
 * @param succ The whole graph's successors.
 * @param pred The whole graph's predecessors.
 * @param hubs The backbone's core, which each block's bands wire to.
 * @return The blocks, each with its backbone ids and its bands in
 * alphabetical order, the tie-break when `layoutBands` stacks them by the
 * hubs they wire to.
 */
const blocksOf = (
	ids: string[],
	succ: Adjacency,
	pred: Adjacency,
	hubs: Set< string >
): HubBlock[] => {
	const backbone = backboneOf( hubs, ids, succ, pred );
	const inside = new Set( backbone );
	const bands = componentsOf(
		ids.filter( ( id ) => ! inside.has( id ) ),
		succ,
		pred
	);

	// The hubs each band is wired to, and how many bands each hub serves.
	const wired = bands.map( ( band ) => {
		const set = new Set< string >();
		for ( const id of band ) {
			for ( const n of [ ...succ[ id ], ...pred[ id ] ] ) {
				if ( hubs.has( n ) ) {
					set.add( n );
				}
			}
		}
		return [ ...set ].sort( byId );
	} );
	const feeders: Record< string, number > = {};
	for ( const set of wired ) {
		for ( const h of set ) {
			feeders[ h ] = ( feeders[ h ] ?? 0 ) + 1;
		}
	}

	const blocks: Record< string, HubBlock > = {};
	const block = ( key: string ) =>
		( blocks[ key ] ??= { key, bands: [], hubs: [] } );
	const groupOfHub: Record< string, string > = {};
	bands.forEach( ( band, i ) => {
		const set = wired[ i ];
		if ( ! set.length ) {
			block( band[ 0 ] ).bands.push( band );
			return;
		}
		const home = stableSort( set, ( h ) => feeders[ h ] )[ 0 ];
		block( home ).bands.push( band );
		groupOfHub[ home ] = home;
	} );
	// An unpicked hub goes where most of its feeder bands went.
	for ( const h of backbone ) {
		if ( groupOfHub[ h ] || ! hubs.has( h ) ) {
			continue;
		}
		const votes: Record< string, number > = {};
		bands.forEach( ( band, i ) => {
			if ( wired[ i ].includes( h ) ) {
				const home = stableSort(
					wired[ i ],
					( x ) => feeders[ x ]
				)[ 0 ];
				votes[ home ] = ( votes[ home ] ?? 0 ) + 1;
			}
		} );
		const homes = stableSort(
			Object.keys( votes ).sort( byId ),
			( k ) => -votes[ k ]
		);
		if ( homes.length ) {
			groupOfHub[ h ] = homes[ 0 ];
		}
	}
	// A bridge or a hub fed only by hubs follows its first settled neighbour.
	for ( let settled = true; settled;  ) {
		settled = false;
		const before = { ...groupOfHub };
		for ( const id of backbone ) {
			if ( before[ id ] ) {
				continue;
			}
			const near = [ ...pred[ id ], ...succ[ id ] ]
				.filter( ( n ) => inside.has( n ) && before[ n ] )
				.sort( byId );
			if ( near.length ) {
				groupOfHub[ id ] = before[ near[ 0 ] ];
				settled = true;
			}
		}
	}
	// Each connected run wired to nothing settled is a block, keyed by hub.
	const left = backbone.filter( ( id ) => ! groupOfHub[ id ] );
	for ( const run of componentsOf( left, succ, pred ) ) {
		const key = run.find( ( id ) => hubs.has( id ) ) ?? run[ 0 ];
		for ( const id of run ) {
			groupOfHub[ id ] = key;
		}
	}
	for ( const id of backbone ) {
		block( groupOfHub[ id ] ).hubs.push( id );
	}
	// One block, then: the grouping above only breaks ties in band order.
	const keyOf: Record< string, string > = {};
	for ( const b of Object.values( blocks ) ) {
		for ( const band of b.bands ) {
			for ( const id of band ) {
				keyOf[ id ] = b.key;
			}
		}
		for ( const id of b.hubs ) {
			keyOf[ id ] = b.key;
		}
	}
	const joined: Adjacency = {};
	for ( const k of Object.keys( blocks ) ) {
		joined[ k ] = [];
	}
	for ( const id of ids ) {
		for ( const n of succ[ id ] ) {
			if ( keyOf[ id ] && keyOf[ n ] && keyOf[ id ] !== keyOf[ n ] ) {
				joined[ keyOf[ id ] ].push( keyOf[ n ] );
				joined[ keyOf[ n ] ].push( keyOf[ id ] );
			}
		}
	}
	const home: Record< string, string > = {};
	for ( const run of componentsOf(
		Object.keys( blocks ).sort( byId ),
		joined,
		joined
	) ) {
		for ( const k of run ) {
			home[ k ] = run[ 0 ];
		}
	}
	const merged: Record< string, HubBlock > = {};
	for ( const b of Object.values( blocks ) ) {
		const into = ( merged[ home[ b.key ] ] ??= {
			key: home[ b.key ],
			bands: [],
			hubs: [],
		} );
		into.bands.push( ...b.bands );
		into.hubs.push( ...b.hubs );
	}
	for ( const b of Object.values( merged ) ) {
		b.hubs.sort( byId );
	}
	return Object.values( merged );
};

/**
 * Widen one column's row interval to take in another.
 *
 * @param spans Column to its top and bottom rows, mutated.
 * @param c     The column whose interval widens.
 * @param lo    Top row to take in.
 * @param hi    Bottom row to take in.
 */
const widen = (
	spans: Record< number, [ number, number ] >,
	c: number,
	lo: number,
	hi: number
) => {
	const was = spans[ c ];
	spans[ c ] = was
		? [ Math.min( was[ 0 ], lo ), Math.max( was[ 1 ], hi ) ]
		: [ lo, hi ];
};

/**
 * Widen every column strictly between a wire's two ends to take in the rows
 * the wire spans.
 *
 * @param spans Column to its top and bottom rows, mutated.
 * @param c1    One end's column.
 * @param r1    That end's row.
 * @param c2    The other end's column.
 * @param r2    That end's row.
 */
const coverWire = (
	spans: Record< number, [ number, number ] >,
	c1: number,
	r1: number,
	c2: number,
	r2: number
) => {
	for ( let c = Math.min( c1, c2 ) + 1; c < Math.max( c1, c2 ); c++ ) {
		widen( spans, c, Math.min( r1, r2 ), Math.max( r1, r2 ) );
	}
};

/**
 * Spans over a block's columns, moved onto the half columns it draws them at.
 *
 * A column takes two half columns; `halves` picks which, so a card's left face
 * lands on its first and its right face on its second. A half column opened
 * between two columns holds nothing of either.
 *
 * @param spans   Column to its top and bottom rows.
 * @param halfCol Each column's first half column.
 * @param halves  Which halves take a column's span.
 * @return Half column to its top and bottom rows.
 */
const halved = (
	spans: Record< number, [ number, number ] >,
	halfCol: Record< number, number >,
	halves: number[]
) => {
	const out: Record< number, [ number, number ] > = {};
	for ( const [ c, [ lo, hi ] ] of Object.entries( spans ) ) {
		for ( const h of halves ) {
			widen( out, halfCol[ Number( c ) ] + h, lo, hi );
		}
	}
	return out;
};

/**
 * A block with the empty rows that part it from the next block below: its
 * footprint, and its hull's every column, reach `BLOCK_GAP` rows further.
 *
 * @param b A block, its height and hull in rows.
 * @return The block, padded.
 */
const padded = <
	B extends { height: number; hull: Record< number, [ number, number ] > },
>(
	b: B
): B & { footprint: number } => ( {
	...b,
	footprint: b.height + BLOCK_GAP,
	hull: Object.fromEntries(
		Object.entries( b.hull ).map( ( [ c, [ lo, hi ] ] ) => [
			c,
			[ lo, hi + BLOCK_GAP ],
		] )
	),
} );

/**
 * Rows a stack fills before the next opens: the height of a square holding
 * every block's footprint, each with its gap column.
 *
 * @param blocks The blocks, in half columns.
 */
const stackRows = ( blocks: { width: number; footprint: number }[] ) => {
	let area = 0;
	for ( const b of blocks ) {
		area += ( b.width / 2 + 1 ) * b.footprint;
	}
	return Math.ceil( Math.sqrt( ( area * X_STEP ) / Y_STEP ) );
};

/**
 * Canvas x of each column: one `X_STEP` apiece, plus the half step that opens
 * at every boundary three or more wires meet one node across.
 *
 * @param ids  The cards whose wires count.
 * @param col  Their columns; a neighbour with none counts for nothing.
 * @param succ Each card's wires out, counted at a boundary.
 * @param pred Each card's wires in, counted at a boundary.
 * @return Column to canvas x.
 */
const columnX = (
	ids: string[],
	col: Record< string, number >,
	succ: Adjacency,
	pred: Adjacency
) => halfSteps( ids, col, succ, pred ).xOf();

/**
 * The half steps `columnX` opens, kept as a count of the cards opening each
 * boundary, so one card moving re-counts only itself and its neighbours.
 *
 * @param ids  The cards whose wires count.
 * @param col  Their columns, read live.
 * @param succ Each card's wires out, counted at a boundary.
 * @param pred Each card's wires in, counted at a boundary.
 * @return Canvas x of each column as the columns stand, and a move that keeps
 * count.
 */
const halfSteps = (
	ids: string[],
	col: Record< string, number >,
	succ: Adjacency,
	pred: Adjacency
): {
	xOf: () => ( c: number ) => number;
	move: ( id: string, at: number ) => void;
} => {
	const counted = new Set( ids );
	const opening = new Map< number, number >();
	// Add `by` at each boundary card `id` opens, as `columnX` tests it.
	const tally = ( id: string, by: number ) => {
		const c = col[ id ];
		if ( fanInto( pred[ id ], col, c - 1 ).length ) {
			opening.set( c, ( opening.get( c ) ?? 0 ) + by );
		}
		if ( fanInto( succ[ id ], col, c + 1 ).length ) {
			opening.set( c + 1, ( opening.get( c + 1 ) ?? 0 ) + by );
		}
	};
	ids.forEach( ( id ) => tally( id, 1 ) );
	return {
		xOf() {
			const gaps = [ ...opening ]
				.filter( ( [ , n ] ) => n > 0 )
				.map( ( [ g ] ) => g )
				.sort( ( a, b ) => a - b );
			return ( c ) =>
				X_PAD +
				( c + lowerBound( gaps, ( g ) => g, exceeds, c ) / 2 ) * X_STEP;
		},
		move( id, at ) {
			const near = [
				...new Set( [ id, ...succ[ id ], ...pred[ id ] ] ),
			].filter( ( n ) => counted.has( n ) );
			near.forEach( ( n ) => tally( n, -1 ) );
			col[ id ] = at;
			near.forEach( ( n ) => tally( n, 1 ) );
		},
	};
};

/**
 * Canvas position of every card in a block drawn in grid units.
 *
 * @param d The block's half columns and rows.
 * @return Position by card id.
 */
const drawnAt = ( d: {
	halfOf: Record< string, number >;
	row: Record< string, number >;
} ) => {
	const at: Record< string, Position > = {};
	for ( const id of Object.keys( d.halfOf ) ) {
		at[ id ] = {
			x: X_PAD + d.halfOf[ id ] * HALF_X,
			y: d.row[ id ] * Y_STEP,
		};
	}
	return at;
};

/**
 * The wires drawn among a block's cards.
 *
 * @param within Any map keyed by the block's cards.
 * @param succ   Each card's successors, kept where the map holds both ends.
 * @return Each wire whose both ends are in the block.
 */
const wiresWithin = (
	within: Record< string, unknown >,
	succ: Adjacency
): Wire[] =>
	Object.keys( within ).flatMap( ( from ) =>
		succ[ from ]
			.filter( ( to ) => within[ to ] !== undefined )
			.map( ( to ) => ( { from, to } ) )
	);

/**
 * A wire's label in a drawing's account, `from→to`.
 *
 * @param w Any wire; only its ends are read.
 */
const wireLabel = ( w: Wire ) => `${ w.from }\u2192${ w.to }`;

/**
 * A wire's run over a card in a drawing's account, `from→to over id`.
 *
 * @param w  Any wire; only its ends are read.
 * @param id The card it runs over.
 */
const overLabel = ( w: Wire, id: string ) => `${ wireLabel( w ) } over ${ id }`;

/**
 * Each card's half column with every chain's head stepped into the half step
 * before its follower's column: a card that alone feeds its one successor
 * sits a column's step before that column, so a half step opening between
 * their columns opens before the chain, not inside it, and a card never reaches
 * past its own column's half step. A card stays where its step would run a
 * wire over a card the block drawn column by column keeps clear.
 *
 * @param d       The block, each card in its column's first half column, unstepped.
 * @param drawing Where its cards stand so, and its columns.
 * @param succ    The block's wires out, which find each chain's follower.
 * @param pred    The block's wires in, which find each chain's follower.
 * @return Each card's half column as drawn.
 */
const stepChains = (
	{
		col,
		row,
		halfOf: unstepped,
	}: {
		col: Record< string, number >;
		row: Record< string, number >;
		halfOf: Record< string, number >;
	},
	drawing: {
		at: Record< string, Position >;
		index: ReturnType< typeof columnIndex >;
	},
	succ: Adjacency,
	pred: Adjacency
): Record< string, number > => {
	const follows = soleFollower( succ, pred, col );
	const held = new Set< string >();
	// Rebuilt, never rewritten: rewriting an entry slows every later layout.
	const place = () => {
		const at: Record< string, number > = {};
		for ( const id of Object.keys( col ) ) {
			const next = follows( id );
			at[ id ] =
				next === undefined || held.has( id )
					? unstepped[ id ]
					: unstepped[ next ] - 2;
		}
		return at;
	};
	let halfOf = place();
	const stepped = () =>
		Object.keys( col ).filter( ( id ) => halfOf[ id ] !== unstepped[ id ] );
	let check = stepped();
	if ( ! check.length ) {
		return unstepped;
	}
	// Each column's wires, every wire under each column it reaches.
	const reaching = new Map< number, Wire[] >();
	for ( const w of wiresWithin( col, succ ) ) {
		const [ lo, hi ] = [ col[ w.from ], col[ w.to ] ].sort(
			( m, n ) => m - n
		);
		for ( let c = lo; c <= hi; c++ ) {
			memo( reaching, c, () => [] ).push( w );
		}
	}
	// Only a wire reaching a stepped card's column can change.
	const wires = ( ids: string[] ) => [
		...new Set(
			[ ...new Set( ids.map( ( id ) => col[ id ] ) ) ].flatMap(
				( c ) => reaching.get( c ) ?? []
			)
		),
	];
	// Each wire over a card among `list`, by label, with its three cards.
	const overs = (
		list: Wire[],
		at = drawnAt( { halfOf, row } ),
		index = columnIndex( at )
	) => {
		const found = new Map< string, string[] >();
		for ( const w of list ) {
			cardsUnder( at, index, w, ( _, o ) =>
				found.set( overLabel( w, o ), [ w.from, w.to, o ] )
			);
		}
		return found;
	};
	const before = overs( wires( check ), drawing.at, drawing.index );
	while ( check.length ) {
		const back = new Set< string >();
		for ( const [ key, ends ] of overs( wires( check ) ) ) {
			for ( const id of before.has( key ) ? [] : ends ) {
				if ( halfOf[ id ] !== unstepped[ id ] ) {
					back.add( id );
				}
			}
		}
		if ( ! back.size ) {
			break;
		}
		back.forEach( ( id ) => held.add( id ) );
		halfOf = place();
		check = [ ...stepped(), ...back ];
	}
	return halfOf;
};

/**
 * What a block drawn at `at` costs to read, as `drawnCost` counts it.
 *
 * @param at    Canvas position of every card in the block.
 * @param succ  The wires to draw, kept where `at` holds both ends.
 * @param index The block's columns.
 * @return The wires crossing, then the cards a wire runs over.
 */
const drawingCost = (
	at: Record< string, Position >,
	succ: Adjacency,
	index: ReturnType< typeof columnIndex >
) => walkDrawing( at, wiresWithin( at, succ ), undefined, undefined, index );

/**
 * Lay a graph out as packed blocks: each hub group's bands stacked with the
 * hub in the column right after them, and the blocks filling side-by-side
 * stacks toward a canvas about as wide as it is tall.
 *
 * Each band is laid out on its own, so its width is its own depth, and rises
 * under the band above it until a card of it would sit less than a row below a
 * card above it in the same column, its top half a row clear of every card
 * above: bands feeding one hub stack with no gap. The blocks pack widest first,
 * so a narrow block never sits under empty columns, and alphabetically among
 * equals; a stack takes blocks until it reaches the square's height,
 * `BLOCK_GAP` empty rows between one block and the next, then the next opens
 * one gap column to the right. One-row blocks of one width pack as one run,
 * chains `BLOCK_GAP` rows apart and lone cards a row apart, so the chains of
 * one length stack together; a run stacks where all but its last block fit. A
 * block whose lead starts a row past the height waits, and so does every block
 * after it, until the stacks are down. Each waiting block then looks for room
 * above or below what the waiting blocks placed before it hold, then for room
 * the stacks leave inside the canvas, in the leftmost columns that fit and on
 * the row nearest the canvas's middle, then for the first of those two rooms as
 * deep as a stack may grow — the square's height, which a run's last block may
 * pass — and opens a stack only when it fits none of them, so a small block
 * sits beside the rows a tall block's feeders leave before it widens the canvas
 * or drops into the corner under the tall block, and opens no stack where it
 * would have stacked. Room needs no card in the column either side to show it
 * an unwired port, nor a wire to run through that column, across its rows, and
 * every wire of a block lands inside it, so the room it takes crosses nothing.
 * A small graph fills one stack. Blocks pack in half columns, by the width each
 * draws: a card takes two, and each half step a block opens takes one more.
 *
 * @param ids  Every node, alphabetical.
 * @param succ The whole graph's successors.
 * @param pred The whole graph's predecessors.
 * @param hubs The backbone's core, which the blocks stack by.
 * @return Half columns and rows, rows normalised so the topmost is 0.
 */
const layoutBands = (
	ids: string[],
	succ: Adjacency,
	pred: Adjacency,
	hubs: Set< string >
) => {
	const col: Record< string, number > = {};
	const row: Record< string, number > = {};

	const graph = { succ, pred };
	const blocks = blocksOf( ids, succ, pred, hubs ).map( ( b ) => {
		const hubSet = new Set( b.hubs );
		// @longform A band a hub feeds continues the chain past it, so it
		// goes right of the hubs; every other band feeds them from the left.
		const fed = ( members: string[] ) =>
			members.some( ( id ) =>
				pred[ id ].some( ( n ) => hubSet.has( n ) )
			);
		// Each band laid out once; `plain` keeps the sweeps' order apart.
		const laid = new Map(
			b.bands.map( ( members ): [ string[], LaidBand ] => [
				members,
				members.length === 1
					? {
							col: { [ members[ 0 ] ]: 0 },
							row: { [ members[ 0 ] ]: 0 },
							wires: [],
							deferred: pred[ members[ 0 ] ].length
								? []
								: members,
							plain: undefined,
							still: undefined,
					  }
					: layoutComponent( members, graph, {}, true ),
			] )
		);
		const laidOf = ( members: string[] ) => {
			const band = laid.get( members );
			if ( ! band ) {
				throw new Error( 'autoLayout: band layout missing' );
			}
			return band;
		};
		// @longform A band's last card feeding a hub may sit short of the
		// column the deeper bands' feeders share, and its wire to the hub then
		// crosses theirs. Each such band pins that card to the feeders' column,
		// for the block to lay out again and keep where it draws cleaner.
		const feeding = b.bands.filter( ( m ) => ! fed( m ) );
		let feedCol = -1;
		for ( const members of feeding ) {
			for ( const id of members ) {
				feedCol = Math.max( feedCol, laidOf( members ).col[ id ] );
			}
		}
		// @longform Bands stack by the hubs they wire to, each wire pulling
		// its band toward its hub's rank by the columns it runs, so a band
		// wired to both hubs stacks between those wired to one, nearer the hub
		// its longer wire reaches.
		const rank = Object.fromEntries( b.hubs.map( ( h, i ) => [ h, i ] ) );
		const byHubs = (
			bands: string[][],
			adj: Adjacency,
			run: ( c: number ) => number
		) =>
			stableSort( bands, ( members ) => {
				const at = laidOf( members ).col;
				let pull = 0;
				let weight = 0;
				for ( const id of members ) {
					const w = run( at[ id ] );
					for ( const n of adj[ id ] ) {
						if ( hubSet.has( n ) ) {
							pull += w * rank[ n ];
							weight += w;
						}
					}
				}
				return weight ? pull / weight : 0;
			} );
		const feeders = byHubs( feeding, succ, ( c ) => feedCol + 1 - c );
		const consumers = byHubs( b.bands.filter( fed ), pred, ( c ) => c + 1 );
		const pins = new Map< string[], Record< string, number > >();
		for ( const members of feeders ) {
			const band = laidOf( members );
			const pin: Record< string, number > = {};
			for ( const id of members ) {
				const out = succ[ id ];
				if (
					band.col[ id ] < feedCol &&
					out.length &&
					out.every( ( n ) => hubSet.has( n ) )
				) {
					pin[ id ] = feedCol;
				}
			}
			if ( members.length > 1 && Object.keys( pin ).length ) {
				pins.set( members, pin );
			}
		}
		const bandSeats = new Map<
			LaidBand,
			LaidBand & { cuts: Set< string > }
		>();
		// @longform A late source seats inside its band before the band below
		// stacks against it: laid out with no footprint, the row its band
		// leaves it is the one row between two packed bands, and where a flat
		// wire holds that row a block-level seat walks past the next band.
		// Seated here, the band's height covers it, and it grows downward
		// only: the band's top is the row the stack gave it. The wires it lays
		// stay out of the band's wires, which the block-level pass reads before
		// it reseats the source against every wire the block holds, or the
		// source's own wire would refuse it. One seating serves every draw.
		const seatBand = ( members: string[], grid: LaidBand ) =>
			memo( bandSeats, grid, () => {
				const band = {
					...grid,
					col: { ...grid.col },
					row: { ...grid.row },
				};
				const cuts = band.deferred.length
					? seatSources(
							band.deferred,
							restrictAdjacency( members, succ ),
							hubSet,
							members,
							[ ...band.wires ],
							band.col,
							band.row,
							{ floor: () => 0, bandStart: () => 0, step: 0.5 }
					  )
					: new Set< string >();
				return { ...band, cuts };
			} );
		// The bands' grids one drawing reads, chosen per band.
		type Pick = ( band: LaidBand ) => LaidBand;
		// @longform The block drawn from the bands' grids `pick` chooses; with
		// `seated` false its late sources stay where their bands seated them.
		const draw = ( pick: Pick, seated = true ) => {
			const bc: Record< string, number > = {};
			const br: Record< string, number > = {};

			const bandWires: [ string, string ][] = [];
			const deferred: string[] = [];
			const bandOf: Record<
				string,
				{ members: string[]; atCol: number; under: boolean }
			> = {};
			const cutSeats = new Set< string >();
			// Stack bands from `atCol`: the stack's size and each band's rows.
			const stack = ( bands: string[][], atCol: number ) => {
				const lowest: Record< number, number > = {};
				let height = 0;
				let width = 0;
				const spans: [ number, number ][] = [];
				for ( const members of bands ) {
					const band = seatBand( members, pick( laidOf( members ) ) );
					// @longform A band rises until a card of it would sit less
					// than a row below a card above it in the same column, its
					// top half a row clear of every card above.
					let top = Math.max( 0, height - 0.5 );
					for ( const id of members ) {
						top = Math.max(
							top,
							( lowest[ band.col[ id ] ] ?? -Infinity ) +
								1 -
								band.row[ id ]
						);
					}
					let bottom = top;
					for ( const id of members ) {
						bc[ id ] = atCol + band.col[ id ];
						br[ id ] = band.row[ id ] + top;
						bottom = Math.max( bottom, br[ id ] );
						width = Math.max( width, band.col[ id ] + 1 );
						height = Math.max( height, br[ id ] + 1 );
						lowest[ band.col[ id ] ] = Math.max(
							lowest[ band.col[ id ] ] ?? -Infinity,
							br[ id ]
						);
					}
					bandWires.push( ...band.wires );
					deferred.push( ...band.deferred );
					for ( const id of band.deferred ) {
						bandOf[ id ] = {
							members,
							atCol,
							under: spans.length > 0,
						};
					}
					band.cuts.forEach( ( id ) => cutSeats.add( id ) );
					spans.push( [ top, bottom ] );
				}
				return { width, height, spans };
			};

			const left = stack( feeders, 0 );
			placeBackbone( b.hubs, succ, pred, left.width, bc, br );
			let hubRight = left.width;
			for ( const h of b.hubs ) {
				hubRight = Math.max( hubRight, bc[ h ] + 1 );
			}
			// The consumers hang level with the hubs that feed them.
			const right = stack( consumers, hubRight );
			const hubRows = consumers.flatMap( ( members ) =>
				members.flatMap( ( id ) =>
					pred[ id ].filter( ( n ) => hubSet.has( n ) )
				)
			);
			const shift = consumers.length
				? snapHalf(
						midMinMax( hubRows.map( ( n ) => br[ n ] ) ) -
							( right.height - 1 ) / 2
				  )
				: 0;
			for ( const members of consumers ) {
				for ( const id of members ) {
					br[ id ] += shift;
				}
			}
			// A card's slot: the rows between the bands stacked either side.
			const slotRows: Record< string, [ number, number ] > = {};
			const slotOf = ( id: string ) => slotRows[ id ] ?? ANY_ROW;
			// Each band's slot, its stack's rows moved down by `by`.
			const slotsOf = (
				bands: string[][],
				spans: [ number, number ][],
				by: number
			) =>
				bands.forEach( ( members, k ) => {
					const rows: [ number, number ] = [
						( spans[ k - 1 ]?.[ 1 ] ?? -Infinity ) + by,
						( spans[ k + 1 ]?.[ 0 ] ?? Infinity ) + by,
					];
					members.forEach( ( id ) => ( slotRows[ id ] = rows ) );
				} );
			slotsOf( feeders, left.spans, 0 );
			slotsOf( consumers, right.spans, shift );
			// @longform A wire to a hub is not a wire inside a band, so the band's
			// own pass cannot see it: a chain's head feeding the hub directly
			// runs its wire along the chain's row, through the chain. Each band
			// clears its cards off its own hub wires here. Only its own: a
			// hub's fan-in crosses every band between, and clearing those would
			// scatter each band's sinks away from their sources for wires that
			// are not theirs. The backbone clears off every hub wire: a bridge
			// seated on its hub's row sits in the path of everything feeding
			// that hub. A source seated last leaves its hub wire out, placed
			// clear of all.
			const seatedLast = new Set( deferred );
			const hubWires: [ string, string ][] = [];
			for ( const id of Object.keys( bc ) ) {
				for ( const to of succ[ id ] ) {
					if (
						! seatedLast.has( id ) &&
						( hubSet.has( to ) || hubSet.has( id ) ) &&
						bc[ to ] !== undefined &&
						Math.abs( bc[ to ] - bc[ id ] ) >= 2
					) {
						hubWires.push( [ id, to ] );
					}
				}
			}
			const all = Object.keys( bc );
			// The block's columns stand, so a wire's run takes its half steps.
			const xOf = columnX( all, bc, succ, pred );
			// Farthest from the hubs first, so each half cascades outward.
			const hubMid = b.hubs.length
				? midMinMax( b.hubs.map( ( h ) => br[ h ] ) )
				: 0;
			const farFirst = stableSort(
				b.bands,
				( m ) =>
					-Math.abs(
						midMinMax( m.map( ( id ) => br[ id ] ) ) - hubMid
					)
			);
			const followerOf = soleFollower( succ, pred, bc );
			const wired = ( id: string ) => [ ...pred[ id ], ...succ[ id ] ];
			// Every pass below moves rows only, so one column index serves all.
			const allByCol = cardsByColumn( all, bc );
			for ( const members of farFirst ) {
				const mine = new Set( members );
				clearWires(
					members,
					hubWires.filter(
						( [ from, to ] ) => mine.has( from ) || mine.has( to )
					),
					bc,
					br,
					{
						others: all,
						xOf,
						shared: allByCol,
						slotOf,
						followerOf,
						wired,
					}
				);
			}
			clearWires( b.hubs, hubWires, bc, br, {
				others: all,
				xOf,
				shared: allByCol,
				followerOf,
				wired,
			} );
			// @longform Last, once every card and wire a seat must clear is
			// placed, and still downward only under a band: above its band's
			// top a source takes the one row between two stacked bands. A row
			// opened for a source belongs to its band, and may be the band's
			// top. A stack's first band has no band above it, nor that row.
			const top = ( id: string ) => {
				if ( ! bandOf[ id ].under ) {
					return -Infinity;
				}
				const rest = bandOf[ id ].members.filter(
					( m ) => ! seatedLast.has( m ) || cutSeats.has( m )
				);
				return rest.length
					? Math.min( ...rest.map( ( m ) => br[ m ] ) )
					: -Infinity;
			};
			if ( seated ) {
				seatSources(
					deferred,
					succ,
					hubSet,
					all,
					[ ...bandWires, ...hubWires ],
					bc,
					br,
					{
						floor: top,
						bandStart: ( id ) => bandOf[ id ].atCol,
						step: 1,
						cutSeats,
						gaps: { succ, pred },
					}
				);
			}
			normalizeRows( Object.keys( br ), br );
			let widest = 0;
			let bottom = 0;
			for ( const id of Object.keys( bc ) ) {
				widest = Math.max( widest, bc[ id ] );
				bottom = Math.max( bottom, br[ id ] );
			}
			// Each column's first half column, its block's half steps taken.
			const drawnX = columnX( Object.keys( bc ), bc, succ, pred );
			const halfCol: Record< number, number > = {};
			for ( let c = 0; c <= widest; c++ ) {
				halfCol[ c ] = Math.round( ( drawnX( c ) - X_PAD ) / HALF_X );
			}
			// Each card's half column as drawn, its block's half steps taken.
			const halfOf: Record< string, number > = {};
			for ( const id of all ) {
				halfOf[ id ] = halfCol[ bc[ id ] ];
			}
			const hull: Record< number, [ number, number ] > = {};
			// Only a seated drawing is ever packed, so only it takes a hull.
			for ( const id of seated ? Object.keys( bc ) : [] ) {
				widen( hull, bc[ id ], br[ id ], br[ id ] );
				for ( const to of succ[ id ] ) {
					if ( bc[ to ] !== undefined ) {
						coverWire(
							hull,
							bc[ id ],
							br[ id ],
							bc[ to ],
							br[ to ]
						);
					}
				}
			}
			// @longform The rows each wire holds in a half step it runs through,
			// which the hull leaves out: a half step holds no card for a block
			// to land beside, only wires for one to keep clear of.
			const crossed: Record< number, [ number, number ] > = {};
			for ( const id of seated ? Object.keys( bc ) : [] ) {
				for ( const to of succ[ id ] ) {
					if ( bc[ to ] !== undefined ) {
						const [ lo, hi ] = [ bc[ id ], bc[ to ] ].sort(
							( a, z ) => a - z
						);
						coverWire(
							crossed,
							halfCol[ lo ] + 1,
							br[ id ],
							halfCol[ hi ],
							br[ to ]
						);
					}
				}
			}
			for ( const c of Object.values( halfCol ) ) {
				delete crossed[ c ];
				delete crossed[ c + 1 ];
			}
			return {
				col: bc,
				halfCol,
				halfOf,
				row: br,
				hull: halved( hull, halfCol, [ 0, 1 ] ),
				crossed,
				width: halfCol[ widest ] + 2,
				height: bottom + 1,
			};
		};
		// @longform The block with its chains stepped. Its hull holds each
		// column whole, so a step into a half step leaves no room there.
		const stepped = ( {
			drawn,
			at,
			index,
		}: ReturnType< typeof judge > ) => ( {
			...drawn,
			halfOf: stepChains( drawn, { at, index }, succ, pred ),
		} );
		// Whether cost `a` beats `z`: fewer wires crossing, then cards covered.
		const fewer = ( a: [ number, number ], z: [ number, number ] ) =>
			a[ 0 ] < z[ 0 ] || ( a[ 0 ] === z[ 0 ] && a[ 1 ] < z[ 1 ] );
		// The block `pick` draws, where its cards stand, and what it costs.
		const judge = ( pick: Pick, seated: boolean ) => {
			const drawn = draw( pick, seated );
			const at = drawnAt( drawn );
			const index = columnIndex( at );
			return {
				pick,
				drawn,
				at,
				index,
				cost: drawingCost( at, succ, index ),
			};
		};
		// @longform The exchange counts crossings between column indices, and
		// the rows the band and block passes settle can cross more, so it is
		// judged on the block as drawn. The sweeps' order wins a tie.
		let best = judge( ( band ) => band, true );
		if ( b.bands.some( ( members ) => laidOf( members ).plain ) ) {
			const plains = new Map< LaidBand, LaidBand >();
			const plain = judge(
				( band ) =>
					band.plain
						? memo( plains, band, () => ( {
								...band,
								...band.plain,
						  } ) )
						: band,
				true
			);
			if ( ! fewer( best.cost, plain.cost ) ) {
				best = plain;
			}
		}
		// @longform A chain brought back beside its feeder stays there unless
		// the block, drawn with every band's chains where its sweeps left
		// them, crosses fewer wires.
		const picked = best.pick;
		if (
			b.bands.some( ( members ) => picked( laidOf( members ) ).still )
		) {
			const stills = new Map< LaidBand, LaidBand >();
			const still = judge( ( band ) => {
				const chosen = picked( band );
				return chosen.still
					? memo( stills, chosen, () => ( {
							...chosen,
							...chosen.still,
					  } ) )
					: chosen;
			}, true );
			if ( fewer( still.cost, best.cost ) ) {
				best = still;
			}
		}
		if ( ! pins.size ) {
			return { ...b, ...stepped( best ) };
		}
		// @longform One band at a time, each against the block as drawn so
		// far, and only one whose wire to a hub runs over a card of any band;
		// the move stays only where the whole block then draws cheaper. A
		// first pass judges the moves on drawings that leave the late sources
		// where their bands seated them, and its moves stand only where the
		// block seated in full draws cheaper; every move it did not keep is
		// then tried again in full, and a pin clear at its turn is tried again
		// after each pass that moves one, so each pin whose wire covers a card
		// in the drawing at its turn, or once a later move stands, gets a full
		// trial.
		const trials = (
			list: Trial[],
			seated: boolean,
			from: ReturnType< typeof judge >
		) => {
			let now = from;
			const left: Trial[] = [];
			const untried: Trial[] = [];
			for ( const entry of list ) {
				const [ members, pin ] = entry;
				const covered = Object.keys( pin ).some( ( id ) =>
					succ[ id ].some(
						( to ) =>
							cardsUnder( now.at, now.index, { from: id, to } ) >
							0
					)
				);
				if ( ! covered ) {
					left.push( entry );
					untried.push( entry );
					continue;
				}
				const reach = ( entry[ 2 ] ??= layoutComponent(
					members,
					graph,
					pin
				) );
				const band = laidOf( members );
				const prior = now.pick;
				const next = judge(
					( e ) => prior( e === band ? reach : e ),
					seated
				);
				if ( fewer( next.cost, now.cost ) ) {
					now = next;
				} else {
					left.push( entry );
				}
			}
			return { now, left, untried };
		};
		const all: Trial[] = [ ...pins ].map( ( [ members, pin ] ) => [
			members,
			pin,
			null,
		] );
		const rough = trials( all, false, judge( best.pick, false ) );
		let retry = all;
		if ( rough.now.pick !== best.pick ) {
			const full = judge( rough.now.pick, true );
			if ( fewer( full.cost, best.cost ) ) {
				[ best, retry ] = [ full, rough.left ];
			}
		}
		for ( let list = retry; list.length;  ) {
			const pass = trials( list, true, best );
			if ( pass.now === best ) {
				break;
			}
			[ best, list ] = [ pass.now, pass.untried ];
		}
		return { ...b, ...stepped( best ) };
	} );

	type Block = ( typeof blocks )[ number ];
	// A block as it packs: its drawing, its lead rows and its padded height.
	type Unit = Pick<
		Block,
		| 'key'
		| 'col'
		| 'halfCol'
		| 'halfOf'
		| 'row'
		| 'hull'
		| 'crossed'
		| 'width'
		| 'height'
	> & { lead: number; footprint: number };
	// A lone card forms no group of its own: it takes one row and no gap.
	const lone = ( b: Block ) => 2 === b.width && 1 === b.height;
	const limit = stackRows(
		blocks.map( ( b ) =>
			lone( b ) ? { ...b, footprint: 1 } : padded( b )
		)
	);
	// @longform One-row blocks of one width — chains of one length, or lone
	// cards — pack as one run in alphabetical order, so like reads with like.
	// A run is never split: it stacks where all but its last block fit. A run
	// of chains taller than the square packs block by block instead, and a
	// run of lone cards in pieces as tall as the square.
	const runs = new Map< number, Block[] >();
	const units: Unit[] = [];
	for ( const b of [ ...blocks ].sort( ( a, z ) => byId( a.key, z.key ) ) ) {
		if ( 1 === b.height ) {
			runs.set( b.width, [ ...( runs.get( b.width ) ?? [] ), b ] );
		} else {
			units.push( padded( { ...b, lead: b.height } ) );
		}
	}
	// One unit of a run's blocks, `step` rows apart.
	const runUnit = ( run: Block[], step: number ) => {
		const height = ( run.length - 1 ) * step + 1;
		const rc: Record< string, number > = {};
		const rr: Record< string, number > = {};
		const rh: Record< string, number > = {};
		run.forEach( ( b, k ) => {
			for ( const id of Object.keys( b.col ) ) {
				rc[ id ] = b.col[ id ];
				rr[ id ] = k * step;
				rh[ id ] = b.halfOf[ id ];
			}
		} );
		const hull: Record< number, [ number, number ] > = {};
		for ( let c = 0; c < run[ 0 ].width; c++ ) {
			hull[ c ] = [ 0, height - 1 ];
		}
		return padded( {
			key: run[ 0 ].key,
			col: rc,
			halfCol: run[ 0 ].halfCol,
			halfOf: rh,
			row: rr,
			hull,
			crossed: {},
			width: run[ 0 ].width,
			height,
			lead: Math.max( 1, height - step ),
		} );
	};
	for ( const run of runs.values() ) {
		const step = lone( run[ 0 ] ) ? 1 : padded( run[ 0 ] ).footprint;
		// Blocks of the run one unit holds within the square's height.
		const fits = Math.floor( ( limit - 1 ) / step ) + 1;
		if ( run.length > fits && ! lone( run[ 0 ] ) ) {
			units.push( ...run.map( ( b ) => padded( { ...b, lead: 1 } ) ) );
			continue;
		}
		for ( let k = 0; k < run.length; k += fits ) {
			units.push( runUnit( run.slice( k, k + fits ), step ) );
		}
	}
	const order = stableSort(
		units.sort( ( a, z ) => byId( a.key, z.key ) ),
		( b ) => -b.width
	);
	// Each canvas column's rows, top to bottom, that cards and wires take.
	const taken: Record< number, [ number, number ] > = {};
	// Each half step's rows, top to bottom, that the wires through it take.
	const through: Record< number, [ number, number ] > = {};
	// @longform The rows each column shows a room on its left or its right:
	// a card whose port on that side holds no wire, and a wire running through.
	const faces: {
		left: Record< number, [ number, number ] >;
		right: Record< number, [ number, number ] >;
	} = { left: {}, right: {} };
	// The columns the waiting blocks' cards hold.
	const filled = new Set< number >();
	// The columns the hubs placed so far hold.
	const hubCols = new Set< number >();
	let rows = 0;
	// Spans in a block's half columns, laid onto the canvas where it lands.
	const lay = (
		into: Record< number, [ number, number ] >,
		spans: Record< number, [ number, number ] >,
		atCol: number,
		atRow: number
	) => {
		for ( const [ c, [ lo, hi ] ] of Object.entries( spans ) ) {
			widen( into, atCol + Number( c ), lo + atRow, hi + atRow );
		}
	};
	const place = ( b: Unit, atCol: number, atRow: number ) => {
		for ( const id of Object.keys( b.col ) ) {
			col[ id ] = atCol + b.halfOf[ id ];
			row[ id ] = atRow + b.row[ id ];
			if ( hubs.has( id ) ) {
				hubCols.add( col[ id ] ).add( col[ id ] + 1 );
			}
		}
		lay( taken, b.hull, atCol, atRow );
		lay( through, b.crossed, atCol, atRow );
		// The block's faces in its own columns, then on the halves facing out.
		const left: Record< number, [ number, number ] > = {};
		const right: Record< number, [ number, number ] > = {};
		for ( const id of Object.keys( b.col ) ) {
			const [ c, r ] = [ b.col[ id ], b.row[ id ] ];
			if ( ! pred[ id ].length ) {
				widen( left, c, r, r );
			}
			if ( ! succ[ id ].length ) {
				widen( right, c, r, r );
			}
			for ( const n of [ ...succ[ id ], ...pred[ id ] ] ) {
				if ( b.col[ n ] !== undefined ) {
					coverWire( left, c, r, b.col[ n ], b.row[ n ] );
					coverWire( right, c, r, b.col[ n ], b.row[ n ] );
				} else if ( col[ n ] !== undefined ) {
					// A wire to a block already down crosses what lies between.
					for ( const s of [ taken, faces.left, faces.right ] ) {
						coverWire(
							s,
							col[ id ],
							row[ id ],
							col[ n ],
							row[ n ]
						);
					}
				}
			}
		}
		lay( faces.left, halved( left, b.halfCol, [ 0 ] ), atCol, atRow );
		lay( faces.right, halved( right, b.halfCol, [ 1 ] ), atCol, atRow );
		rows = Math.max( rows, atRow + b.height );
	};
	// Whether a block at `top` starts its lead's last row past the square.
	const pastSquare = ( top: number, b: Unit ) => top + b.lead - 1 >= limit;
	// The first row clear below what a block's columns hold at `atCol`.
	const clearBelow = ( b: Unit, atCol: number ) =>
		Math.max(
			-Infinity,
			...Object.entries( b.hull )
				.filter( ( [ c ] ) => taken[ atCol + Number( c ) ] )
				.map(
					( [ c, h ] ) =>
						taken[ atCol + Number( c ) ][ 1 ] + 1 - h[ 0 ]
				)
		);
	// @longform Room for a block in the canvas drawn so far, or with `grow`
	// as deep as the square lets a stack grow: its padded hull clear of what
	// each column it covers holds, above it or below, in the leftmost columns
	// `within` admits that fit, nearest the canvas's middle row. Every column
	// it covers must already hold something, so it never lands in the gap
	// column between two stacks, and a hub may not own one, where a card would
	// read as one more wire into the hub. The column either side must show it
	// no unwired port and no wire across its rows, so a card beside it never
	// reads as wired to it.
	const roomFor = (
		b: Unit,
		width: number,
		within: ( c: number ) => boolean,
		grow: boolean
	) => {
		const mid = ( rows - 1 ) / 2;
		const span: [ number, number ] = [ 0, b.height - 1 ];
		for ( let at = 0; at + b.width <= width; at += 2 ) {
			const covers = Object.entries( b.hull );
			if (
				covers.some(
					( [ c ] ) =>
						! within( at + Number( c ) ) ||
						! taken[ at + Number( c ) ]
				) ||
				Object.keys( b.hull ).some( ( c ) =>
					hubCols.has( at + Number( c ) )
				)
			) {
				continue;
			}
			const pairs: [ [ number, number ], [ number, number ] ][] =
				covers.map( ( [ c, h ] ) => [ taken[ at + Number( c ) ], h ] );
			// A wire through a half step bars its rows to any block.
			for ( const [ c, h ] of Object.entries( b.hull ) ) {
				if ( through[ at + Number( c ) ] ) {
					pairs.push( [ through[ at + Number( c ) ], h ] );
				}
			}
			for ( const [ c, h ] of Object.entries( b.crossed ) ) {
				if ( taken[ at + Number( c ) ] ) {
					pairs.push( [ taken[ at + Number( c ) ], h ] );
				}
			}
			for ( const facing of [
				faces.right[ at - 1 ],
				faces.left[ at + b.width ],
			] ) {
				if ( facing ) {
					pairs.push( [ facing, span ] );
				}
			}
			const above = Math.min(
				...pairs.map( ( [ t, h ] ) => t[ 0 ] - 1 - h[ 1 ] )
			);
			const below = Math.max(
				...pairs.map( ( [ t, h ] ) => t[ 1 ] + 1 - h[ 0 ] )
			);
			const fits = [ above, below ].filter(
				( r ) =>
					r >= 0 &&
					( grow ? ! pastSquare( r, b ) : r + b.height <= rows )
			);
			if ( fits.length ) {
				const off = ( r: number ) =>
					Math.abs( r + ( b.height - 1 ) / 2 - mid );
				return { col: at, row: stableSort( fits, off )[ 0 ] };
			}
		}
		return null;
	};
	let stackCol = 0;
	let stackWidth = 0;
	let stackRow = 0;
	const stackOn = ( b: Unit ) => {
		let at = Math.max( stackRow, clearBelow( b, stackCol ) );
		if ( stackRow > 0 && pastSquare( at, b ) ) {
			stackCol += stackWidth + 2;
			stackWidth = 0;
			at = 0;
		}
		place( b, stackCol, at );
		stackWidth = Math.max( stackWidth, b.width );
		stackRow = at + b.footprint;
	};
	// @longform A block's every wire lands inside it, so size alone decides
	// who waits, and every block after one that waits waits too: it is no
	// wider, so it fills room before it stacks under a block in a corner.
	const later: Unit[] = [];
	for ( const b of order ) {
		if ( later.length || ( stackRow > 0 && pastSquare( stackRow, b ) ) ) {
			later.push( b );
			continue;
		}
		stackOn( b );
	}
	// @longform A waiting block packs beside the waiting blocks placed before
	// it, then in room the stacks leave, then in room a stack may grow into —
	// the square's height, which a block's last row may pass as `stackOn`
	// lets it — and opens a stack only past all three.
	for ( const b of later ) {
		const width = stackCol + stackWidth;
		let room: ReturnType< typeof roomFor > = null;
		for ( const grow of [ false, true ] ) {
			for ( const within of [
				( c: number ) => filled.has( c ),
				() => true,
			] ) {
				room ??= roomFor( b, width, within, grow );
			}
		}
		if ( room ) {
			place( b, room.col, room.row );
		} else {
			stackOn( b );
		}
		// Each card's column whole, as its hull holds it, a stepped card's too.
		for ( const id of Object.keys( b.col ) ) {
			const h = col[ id ] - b.halfOf[ id ] + b.halfCol[ b.col[ id ] ];
			filled.add( h ).add( h + 1 );
		}
	}

	normalizeRows( ids, row );
	return { col, row };
};

/**
 * What a laid-out graph costs to read: the pairs of wires that cross, then
 * each card a wire runs over. It is the layout's own judge —
 * `layoutBands` keeps a block's exchange only when this scores the block as
 * drawn cheaper than the sweeps' order — and it is exported so the layout
 * tests judge by the same rule.
 *
 * Crossings count on straight segments and coverage on the drawn cubic. Two
 * wires cross where the straight lines between their cards' positions do,
 * and two wires whose ends meet at one point never cross. A card runs under
 * a wire when its column lies strictly between the wire's ends and it sits
 * within the rows `wireRows` gives the drawn curve across that card, the
 * margin `clearWires` and `seatSources` keep. A block's passes measure that curve
 * over the block's own half steps, as this does; a band laid out alone
 * cannot see them. A wire whose ends share a column counts for neither.
 *
 * @param    at    Canvas position of every card.
 * @param    wires The wires drawn between them.
 * @return `a→b × c→d` for each crossing pair, in the order the wires' left
 * ends sort, and `a→b over id` for each card a wire runs over, by wire, then
 * column left to right, then card top to bottom.
 * @testonly The export alone; the layout counts through `walkDrawing`.
 */
export function drawnCost( at: Record< string, Position >, wires: Wire[] ) {
	const crossings: string[] = [];
	const over: string[] = [];
	walkDrawing(
		at,
		wires,
		( a, b ) =>
			crossings.push( `${ wireLabel( a ) } \u00d7 ${ wireLabel( b ) }` ),
		( w, id ) => over.push( overLabel( w, id ) )
	);
	return { crossings, over };
}

/**
 * The walk behind `drawnCost` and the layout's own count: the pairs of wires
 * that cross, then each card a wire runs over, each handed to its callback
 * when one is given, so the layout counts what the tests label.
 *
 * @param at      Canvas position of every card.
 * @param wires   The wires drawn between them.
 * @param onCross Called once per crossing pair, in the order the wires' left ends sort; absent to count only.
 * @param onOver  Called once per card a wire runs over, by wire, then column left to right, then card top to bottom; absent to count only.
 * @param index   The drawing's columns, when the caller already holds them.
 * @return The wires crossing, then the cards a wire runs over.
 */
const walkDrawing = (
	at: Record< string, Position >,
	wires: Wire[],
	onCross?: ( a: Wire, b: Wire ) => void,
	onOver?: ( w: Wire, id: string ) => void,
	index = columnIndex( at )
): [ number, number ] => {
	const segs: {
		w: Wire;
		p: Position;
		q: Position;
	}[] = [];
	for ( const w of wires ) {
		const [ p, q ] = [ at[ w.from ], at[ w.to ] ].sort(
			( a, b ) => a.x - b.x
		);
		if ( p.x !== q.x ) {
			segs.push( { w, p, q } );
		}
	}
	segs.sort( ( a, b ) => a.p.x - b.p.x );
	const pairs: [ number, number ][] = [];
	const crossings = countCrossings(
		segs,
		onCross ? ( i, j ) => pairs.push( i < j ? [ i, j ] : [ j, i ] ) : null
	);
	if ( onCross ) {
		pairs
			.sort( ( a, b ) => a[ 0 ] - b[ 0 ] || a[ 1 ] - b[ 1 ] )
			.forEach( ( [ i, j ] ) => onCross( segs[ i ].w, segs[ j ].w ) );
	}
	let over = 0;
	for ( const { w } of segs ) {
		over += cardsUnder( at, index, w, onOver );
	}
	return [ crossings, over ];
};

/**
 * A drawing's canvas columns, left to right, each with its cards top first.
 *
 * @param at Canvas position of every card.
 * @return The cards by column, the columns' canvas x, and a card's row.
 */
const columnIndex = (
	at: Record< string, Position >
): {
	byX: Record< number, string[] >;
	xs: number[];
	rowAt: ( id: string ) => number;
} => {
	const byX: Record< number, string[] > = {};
	for ( const [ id, { x } ] of Object.entries( at ) ) {
		( byX[ x ] ??= [] ).push( id );
	}
	for ( const column of Object.values( byX ) ) {
		column.sort( ( m, n ) => at[ m ].y - at[ n ].y );
	}
	return {
		byX,
		xs: Object.keys( byX )
			.map( Number )
			.sort( ( a, b ) => a - b ),
		rowAt: ( id ) => at[ id ].y / Y_STEP,
	};
};

/**
 * How many cards one wire runs over in a drawing, each handed to `onOver`.
 *
 * @param at     Canvas position of every card.
 * @param index  The drawing's columns.
 * @param w      The wire whose run over cards is counted.
 * @param onOver Called once per card it runs over, column left to right, card top to bottom.
 * @return The cards it runs over.
 */
const cardsUnder = (
	at: Record< string, Position >,
	{ byX, xs, rowAt }: ReturnType< typeof columnIndex >,
	w: Wire,
	onOver?: ( w: Wire, id: string ) => void
) => {
	const [ a, b ] = [ at[ w.from ], at[ w.to ] ];
	const [ left, right ] = a.x < b.x ? [ a.x, b.x ] : [ b.x, a.x ];
	let over = 0;
	for (
		let k = lowerBound( xs, ( x ) => x, exceeds, left );
		k < xs.length && xs[ k ] < right;
		k++
	) {
		const [ top, bottom ] = wireRows(
			b.x - a.x,
			xs[ k ] - a.x,
			a.y / Y_STEP,
			b.y / Y_STEP
		);
		const column = byX[ xs[ k ] ];
		const [ start, stop ] = heldSlice( column, rowAt, top, bottom );
		over += stop - start;
		if ( onOver ) {
			for ( let c = start; c < stop; c++ ) {
				onOver( w, column[ c ] );
			}
		}
	}
	return over;
};

/**
 * How many pairs of segments cross: those whose vertical order flips strictly
 * between the ends of the span both run. Two segments sharing a card meet at
 * an end of that span, where neither runs above the other, so never cross.
 *
 * Segments group by the columns they start and end in, and every pair drawn
 * from two groups shares one span, so each segment's rows at that span's ends
 * are read once per pair of groups, and each pair of segments compares four
 * numbers.
 *
 * @param segs  Segments, left end first.
 * @param visit Called with the indices of each crossing pair, in no set order, or null.
 * @return The pairs that cross.
 */
const countCrossings = (
	segs: { p: Position; q: Position }[],
	visit: ( ( i: number, j: number ) => void ) | null
) => {
	// Exact at both ends, so two segments meeting at a card tie there.
	const yAt = ( { p, q }: { p: Position; q: Position }, x: number ) =>
		x === q.x ? q.y : p.y + ( ( q.y - p.y ) * ( x - p.x ) ) / ( q.x - p.x );
	const byEnds: Record< string, number[] > = {};
	segs.forEach( ( { p, q }, i ) =>
		( byEnds[ `${ p.x }:${ q.x }` ] ??= [] ).push( i )
	);
	// Keyed in order of first sight, so the groups run in order of left end.
	const groups = Object.values( byEnds );
	let count = 0;
	for ( let g = 0; g < groups.length; g++ ) {
		const a = segs[ groups[ g ][ 0 ] ];
		for ( let h = g; h < groups.length; h++ ) {
			const b = segs[ groups[ h ][ 0 ] ];
			const lo = b.p.x;
			// Groups run by left end, so a later one never shares a span.
			if ( lo >= a.q.x ) {
				break;
			}
			const hi = Math.min( a.q.x, b.q.x );
			const read = ( group: number[] ) =>
				group.map( ( i ) => ( {
					i,
					enter: yAt( segs[ i ], lo ),
					leave: yAt( segs[ i ], hi ),
				} ) );
			const ones = read( groups[ g ] );
			const others = g === h ? ones : read( groups[ h ] );
			ones.forEach( ( e, u ) => {
				for ( let v = g === h ? u + 1 : 0; v < others.length; v++ ) {
					const o = others[ v ];
					if ( ( e.enter - o.enter ) * ( e.leave - o.leave ) < 0 ) {
						count++;
						visit?.( e.i, o.i );
					}
				}
			} );
		}
	}
	return count;
};

/**
 * Lay a parsed graph out on the grid, as the bands described at the top.
 *
 * `parsed` is `{ nodes: [ { id } ], edges: [ { from, to } ] }`; null, or either
 * key missing, reads as empty. An edge whose endpoints are not both in `nodes`
 * is skipped, so a graph carrying a dangling edge lays out rather than throwing.
 * A graph with no edge whose both ends are present becomes an alphabetical,
 * roughly square grid.
 *
 * @param parsed The graph to lay out.
 * @return Every input node copied with a `position` added, and `edges` passed
 * straight through. Neither input array nor any input node is mutated.
 */
export function autoLayout< N extends { id: string }, E extends Wire >(
	parsed: { nodes?: N[]; edges?: E[] } | null
) {
	const nodes = parsed?.nodes ?? [];
	const edges = parsed?.edges ?? [];

	// Alpha-canonical ids, so the live graph lays out like its .tsl.
	const ids = [ ...nodes ].map( ( n ) => n.id ).sort( byId );
	const succ: Adjacency = {};
	const pred: Adjacency = {};
	for ( const id of ids ) {
		succ[ id ] = [];
		pred[ id ] = [];
	}
	const nodeSet = new Set( ids );
	const seen = new Set();
	for ( const e of edges ) {
		// Skip a dangling edge, a wire to itself, and a wire declared twice.
		const key = wireLabel( e );
		if (
			! nodeSet.has( e.from ) ||
			! nodeSet.has( e.to ) ||
			e.from === e.to ||
			seen.has( key )
		) {
			continue;
		}
		seen.add( key );
		succ[ e.from ].push( e.to );
		pred[ e.to ].push( e.from );
	}

	// No wire with both ends drawn would stack every node in column 0: grid.
	if ( 0 === seen.size && nodes.length > 0 ) {
		const sorted = [ ...nodes ].sort( ( a, b ) =>
			a.id.localeCompare( b.id )
		);
		const rowCount = Math.max( 1, Math.ceil( Math.sqrt( sorted.length ) ) );
		const positioned = sorted.map( ( n, i ) => ( {
			...n,
			position: {
				x: X_PAD + Math.floor( i / rowCount ) * X_STEP,
				y: Y_PAD + ( i % rowCount ) * Y_STEP,
			},
		} ) );
		return { nodes: positioned, edges };
	}

	const hubs = hubIds( ids, pred );
	// @longform A pure sink several SLICES drain is the egress a wide fan-in
	// makes, and the count alone misses it: three slices sit under the cut, so
	// one band held all three and the sweep against the flow keyed every feeder
	// alike. It costs the corpus wires — 30,452 to 31,273 through cards — and
	// buys a slice reading as a slice on every console page. Walk out from each
	// feeder rather than parting the whole graph: a part over SLICE_MAX is
	// disqualified anyway, so the walk abandons there.
	const partFrom = ( from: string, sink: string ) => {
		const part = new Set( [ from ] );
		const queue = [ from ];
		while ( queue.length ) {
			const at = queue.pop();
			if ( undefined === at ) {
				throw new Error( 'autoLayout: queued part missing' );
			}
			if ( hubs.has( at ) ) {
				return null; // Another hub packs this part into its own block.
			}
			for ( const n of [ ...succ[ at ], ...pred[ at ] ] ) {
				if ( n === sink || part.has( n ) ) {
					continue;
				}
				if ( part.size >= SLICE_MAX ) {
					return null; // A sheet of its own, not a slice.
				}
				part.add( n );
				queue.push( n );
			}
		}
		return part;
	};
	for ( const id of ids ) {
		if ( succ[ id ].length || pred[ id ].length < 2 || hubs.has( id ) ) {
			continue;
		}
		// @longform A part another hub serves, or one too big to be a slice,
		// disqualifies the sink outright — promoting it anyway packs that part
		// into the other block and bends its wire backward. A part too SMALL
		// is nobody else's business: one lone node wired to the egress would
		// otherwise collapse every slice on the page back into one band.
		const claimed = new Set();
		let slices = 0;
		let refused = false;
		for ( const p of pred[ id ] ) {
			if ( claimed.has( p ) ) {
				continue;
			}
			const part = partFrom( p, id );
			if ( ! part ) {
				refused = true;
				break;
			}
			for ( const n of part ) {
				claimed.add( n );
			}
			if ( part.size >= SLICE_MIN ) {
				slices++;
			}
		}
		if ( ! refused && slices >= 2 ) {
			hubs.add( id );
		}
	}
	const { col, row } = layoutBands( ids, succ, pred, hubs );
	const positioned = nodes.map( ( n ) => ( {
		...n,
		position: {
			x: X_PAD + ( col[ n.id ] ?? 0 ) * HALF_X,
			y: Y_PAD + ( row[ n.id ] ?? 0 ) * Y_STEP,
		},
	} ) );

	return { nodes: positioned, edges };
}
