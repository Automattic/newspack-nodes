/**
 * The force graph's model: the bodies a layout moves and the links that pull
 * them together, built once from the host's nodes, links and groups.
 *
 * A body is a leaf (one node) or a branch (a group that draws a hull). Bodies
 * nest, and siblings part only where one draws a hull or both are solid
 * leaves, so the model hands the layout its sibling lists and each body's
 * neighbors outside itself.
 */

/** Half the height of a label rect, in pixels. */
export const LABEL_HALF_H = 12;

/** Pixels per label character in the label rect. */
const LABEL_CHAR_W = 7;

/** Padding around a label's text within its rect. */
const LABEL_PAD = 16;

/** Narrowest label rect. */
const LABEL_MIN_W = 60;

/** Pixels between a circle's detail and its ring. */
const DETAIL_PAD = 3;

/** Child groups that make a group without nodes a branch. */
const MEETING_CHILDREN = 2;

/** A point in the graph's own units. */
export interface Point {
	x: number;
	y: number;
}

/** A canvas's size in pixels. */
export interface Size {
	width: number;
	height: number;
}

/**
 * A node: a labelled rect, or with a `size` a circle of that radius, or wide
 * enough for its detail where that is wider, its label above it and its detail
 * in it.
 */
export interface GraphNode {
	/** Unique among nodes. */
	id: string;
	/** Its text. */
	label: string;
	/** Id of the group holding it. */
	group?: string | null;
	/** The host's classes. */
	className?: string;
	/** Least circle radius; absent for a label body. */
	size?: number;
	/** Radius the layout keeps for the circle, whatever its detail; the drawn radius without one. */
	room?: number;
	/** What its label is drawn at, box and text; 1 without one. */
	scale?: number;
	/** Whether the layout holds it at the centre of the canvas. */
	center?: boolean;
	/** What it carries, live or not, negative to repel; -1000 without one. */
	charge?: number;
	/** Whether its label shows at every scale, at one size on screen times its `scale`. */
	landmark?: boolean;
	/** Whether its label shows only under the pointer, selected or at `NEAR_ZOOM`. */
	quiet?: boolean;
	/** Whether the layout pins it in a row under the rest, unless it is centred or grouped. */
	dock?: boolean;
	/** Whether it parts, as a hull does, from a sibling node that is solid too; never while docked. */
	solid?: boolean;
	/** Text in the circle. */
	detail?: string;
	/** Messages a second; above zero it is live. */
	rate?: number;
	/** Native tooltip. */
	title?: string;
}

/** A line between two nodes. */
export interface GraphLink {
	/** Unique among links. */
	id: string;
	/** Id of a node. */
	source: string;
	/** Id of a node. */
	target: string;
	/** The host's classes. */
	className?: string;
	/** What its base width is drawn from. */
	weight?: number;
	/** Messages a second; with one it lights and fades. */
	rate?: number;
	/** Native tooltip. */
	title?: string;
	/** Whether it ends in an arrowhead. */
	directed?: boolean;
	/** Whether it is drawn as the Catmull-Rom segment through the curved lines that carry it on. */
	curved?: boolean;
	/** False lets a press through to what is beneath. */
	pressable?: boolean;
	/** Pixels it pulls its ends' centres to; without one, its gap between their edges. */
	distance?: number;
	/** Pixels between its ends' edges it pulls them to; 60 without one. */
	gap?: number;
	/**
	 * Share of its error it corrects each tick, per alpha; without one, one
	 * over the pulling lines its less joined end holds, as d3's default.
	 */
	strength?: number;
	/** Whether it pulls nothing, its ends not counted as neighbors. */
	loose?: boolean;
	/** Whether d3 holds it to its length 32 times a tick rather than once. */
	tight?: boolean;
}

/** A group of nodes, drawn as a hull around them. */
export interface GraphGroup {
	/** Opaque, unique among groups. */
	id: string;
	/** Its text. */
	label: string;
	/** Id of the enclosing group. */
	parent?: string | null;
	/** The host's classes, worn by its hull. */
	className?: string;
}

/** The host's nodes, lines and groups, as the model is built from them. */
export interface HostGraph {
	/** The nodes. */
	nodes: GraphNode[];
	/** The lines; one whose end is not a node is not drawn. */
	links: GraphLink[];
	/** The groups, a tree by `parent`. */
	groups: GraphGroup[];
}

/** What a leaf and a branch both carry. */
interface BodyBase {
	/** The node's id, or `group:<group id>`. */
	id: string;
	/** Distance from centre to corner, or the hull's radius. */
	radius: number;
	/** Leaves in the body: one for a leaf. */
	population: number;
	/** Enclosing branch. */
	parent: Branch | null;
	/** Every enclosing branch. */
	ancestors: Set< Branch >;
	/** Every leaf in the body: a leaf's is itself. */
	leafNodes: Leaf[];
	/** Far ends of the lines leaving the body. */
	neighbors: Leaf[];
	/** Centre. */
	x: number;
	/** Centre. */
	y: number;
}

export interface Leaf extends BodyBase {
	/** Body kind. */
	type: 'leaf';
	/** The host node. */
	node: GraphNode;
	/** Half the body's width. */
	halfW: number;
	/** Half the body's height. */
	halfH: number;
	/** Velocity. */
	vx: number;
	/** Velocity. */
	vy: number;
	/** Where the layout holds it. */
	fx?: number;
	/** Where the layout holds it. */
	fy?: number;
	/** The rect `boxLeaves` boxes it by, as siblings meet it. */
	boxMinX: number;
	/** The rect `boxLeaves` boxes it by. */
	boxMaxX: number;
	/** The rect `boxLeaves` boxes it by. */
	boxMinY: number;
	/** The rect `boxLeaves` boxes it by. */
	boxMaxY: number;
}

export interface Branch extends BodyBase {
	/** Body kind. */
	type: 'branch';
	/** The host group. */
	group: GraphGroup;
	/** Child branches, then leaves. */
	children: Body[];
	/** Enclosing branches. */
	depth: number;
	/** Hull box. */
	boxMinX: number;
	/** Hull box. */
	boxMaxX: number;
	/** Hull box. */
	boxMinY: number;
	/** Hull box. */
	boxMaxY: number;
	/** The mass centre `updateBoxes` fits. */
	massX: number;
	/** The mass centre `updateBoxes` fits. */
	massY: number;
}

export type Body = Leaf | Branch;

export interface Link {
	/** The link's source leaf. */
	source: Leaf;
	/** The link's target leaf. */
	target: Leaf;
	/** The host link. */
	link: GraphLink;
}

export interface Model {
	/** One for each node. */
	leaves: Leaf[];
	/** One for each group that draws a hull, deepest first. */
	branches: Branch[];
	/** Leaves by node id. */
	byId: Map< string, Leaf >;
	/** Top-level bodies, then each branch's children. */
	siblings: Body[][];
	/** Every drawable link. */
	links: Link[];
	/** The links whose ends share a parent, loose ones aside. */
	pulls: Link[];
}

/**
 * Half the width of a label's rect.
 *
 * @param label The node's label.
 * @return Half width in pixels.
 */
export const labelHalfW = ( label: string ): number =>
	Math.max( label.length * LABEL_CHAR_W + LABEL_PAD, LABEL_MIN_W ) / 2;

/**
 * The least radius a circle holds a detail in, the detail set as a label is.
 *
 * @param detail Text in the circle.
 * @return Radius in pixels.
 */
export const detailRadius = ( detail: string ): number =>
	( detail.length * LABEL_CHAR_W ) / 2 + DETAIL_PAD;

/**
 * The radius a sized node's circle is drawn at: its size, or wide enough for
 * its detail.
 *
 * @param node A node with a size.
 * @return Radius in pixels.
 */
export const circleRadius = ( { size, detail = '' }: GraphNode ): number => {
	if ( undefined === size ) {
		throw new Error( 'circleRadius: the node has no size' );
	}
	return Math.max( size, detailRadius( detail ) );
};

/**
 * Whether a leaf lies within a body.
 *
 * @param body Leaf or branch.
 * @param leaf Leaf to place.
 * @return True when the leaf is the body or one of its descendants.
 */
const holds = ( body: Body, leaf: Leaf ): boolean =>
	'leaf' === body.type ? body === leaf : leaf.ancestors.has( body );

/**
 * Whether the layout docks a node: one asking to, neither centred nor grouped.
 *
 * @param node Host node.
 * @return Whether it docks.
 */
export const docks = ( node: GraphNode ): boolean =>
	!! node.dock && ! node.center && ! node.group;

/**
 * Whether the layout parts a node from a solid sibling as it parts a hull: one
 * asking to, not docked, since its row holds it nearer than the gap.
 *
 * @param node Host node.
 * @return Whether it is solid.
 */
export const solid = ( node: GraphNode ): boolean =>
	!! node.solid && ! docks( node );

/**
 * A leaf for one node: a sized node's circle, at its room where it has one,
 * its label left out of the layout, else its label's rect at its scale.
 *
 * @param node Host node.
 * @return Leaf at the origin.
 */
const makeLeaf = ( node: GraphNode ): Leaf => {
	const { size, scale = 1 } = node;
	const ring = size ? node.room ?? circleRadius( node ) : 0;
	const halfW = size ? ring : labelHalfW( node.label ) * scale;
	const halfH = size ? ring : LABEL_HALF_H * scale;

	return {
		type: 'leaf',
		id: node.id,
		node,
		halfW,
		halfH,
		radius: Math.hypot( halfW, halfH ),
		population: 1,
		parent: null,
		ancestors: new Set(),
		leafNodes: [],
		neighbors: [],
		x: 0,
		y: 0,
		vx: 0,
		vy: 0,
		boxMinX: -halfW,
		boxMaxX: halfW,
		boxMinY: -halfH,
		boxMaxY: halfH,
	};
};

/**
 * A branch for one group.
 *
 * @param group Host group.
 * @return Empty branch at the origin.
 */
const makeBranch = ( group: GraphGroup ): Branch => ( {
	type: 'branch',
	id: `group:${ group.id }`,
	group,
	children: [],
	population: 0,
	depth: 0,
	parent: null,
	ancestors: new Set(),
	leafNodes: [],
	neighbors: [],
	x: 0,
	y: 0,
	radius: 0,
	boxMinX: 0,
	boxMaxX: 0,
	boxMinY: 0,
	boxMaxY: 0,
	massX: 0,
	massY: 0,
} );

/**
 * Whether a group names a parent.
 *
 * @param group Host group.
 * @return False for a null or absent parent.
 */
const hasParent = (
	group: GraphGroup
): group is GraphGroup & { parent: string } =>
	null !== group.parent && undefined !== group.parent;

/**
 * Index the groups by id, refusing a duplicate id, a parent that names no
 * group, and a parent chain that returns to a group it left.
 *
 * @param groups Host groups.
 * @return Host groups by id.
 */
const indexGroups = ( groups: GraphGroup[] ): Map< string, GraphGroup > => {
	const groupById = new Map();
	for ( const group of groups ) {
		if ( groupById.has( group.id ) ) {
			throw new Error( `force graph: duplicate group "${ group.id }"` );
		}
		groupById.set( group.id, group );
	}
	for ( const group of groups ) {
		if ( hasParent( group ) && ! groupById.has( group.parent ) ) {
			throw new Error(
				`force graph: unknown parent group "${ group.parent }"`
			);
		}
	}

	// A chain reaching a cleared group ends cleanly: each is walked once.
	const cleared = new Set();
	for ( const start of groups ) {
		const walking = new Set();
		let group = start;
		while ( group && ! cleared.has( group.id ) ) {
			if ( walking.has( group.id ) ) {
				throw new Error(
					`force graph: group parent cycle at "${ group.id }"`
				);
			}
			walking.add( group.id );
			group = hasParent( group )
				? groupById.get( group.parent )
				: undefined;
		}
		walking.forEach( ( id ) => cleared.add( id ) );
	}

	return groupById;
};

/**
 * The groups that draw a branch: those holding a node, and those where two
 * child groups meet. A group with no node anywhere beneath it draws nothing
 * and is not counted where child groups meet.
 *
 * @param nodes     Host nodes.
 * @param groups    Host groups.
 * @param groupById Host groups by id.
 * @return Groups in host order.
 */
const branchGroups = (
	nodes: GraphNode[],
	groups: GraphGroup[],
	groupById: Map< string, GraphGroup >
): GraphGroup[] => {
	const held = new Set( nodes.flatMap( ( node ) => node.group ?? [] ) );
	const populated = new Set();
	for ( const id of held ) {
		for (
			let group: GraphGroup | null | undefined = groupById.get( id );
			group && ! populated.has( group.id );
			group = hasParent( group ) ? groupById.get( group.parent ) : null
		) {
			populated.add( group.id );
		}
	}
	const childCount = new Map();
	for ( const { id, parent } of groups ) {
		if ( populated.has( id ) ) {
			childCount.set( parent, ( childCount.get( parent ) ?? 0 ) + 1 );
		}
	}

	return groups.filter(
		( { id } ) =>
			held.has( id ) || ( childCount.get( id ) ?? 0 ) >= MEETING_CHILDREN
	);
};

/**
 * Nest the bodies: each branch under its nearest enclosing branch, each leaf
 * under its group's branch, with ancestors, depth, population and leaf lists.
 *
 * @param leaves    Leaves, in node order.
 * @param branches  Branches, in group order; left deepest first.
 * @param groupById Host groups by id.
 * @param branchOf  Branches by group id.
 */
const nest = (
	leaves: Leaf[],
	branches: Branch[],
	groupById: Map< string, GraphGroup >,
	branchOf: Map< string | null | undefined, Branch >
): void => {
	const enclosing = ( group: GraphGroup ): Branch | null => {
		let id = group.parent;
		while ( null !== id && undefined !== id ) {
			const found = branchOf.get( id );
			if ( found ) {
				return found;
			}
			const outer = groupById.get( id );
			if ( ! outer ) {
				throw new Error( `nest: no group ${ id }` );
			}
			id = outer.parent;
		}
		return null;
	};

	for ( const branch of branches ) {
		branch.parent = enclosing( branch.group );
	}

	const place = ( body: Body ) => {
		for ( let p = body.parent; p; p = p.parent ) {
			body.ancestors.add( p );
		}
		body.parent?.children.push( body );
	};
	branches.forEach( place );
	leaves.forEach( place );

	// Deepest first, so a branch reads its children after they are finished.
	for ( const branch of branches ) {
		branch.depth = branch.ancestors.size;
	}
	branches.sort( ( a, b ) => b.depth - a.depth );
	for ( const leaf of leaves ) {
		leaf.leafNodes = [ leaf ];
	}
	for ( const branch of branches ) {
		branch.population = branch.children.reduce(
			( sum, child ) => sum + child.population,
			0
		);
		branch.leafNodes = branch.children.flatMap(
			( child ) => child.leafNodes
		);
	}
};

/**
 * Give every body the leaves its lines reach outside it, walking each line up
 * its two ends' ancestors once.
 *
 * @param lines One link for each linked pair.
 */
const reach = ( lines: Link[] ): void => {
	for ( const { source, target } of lines ) {
		for ( const [ end, other ] of [
			[ source, target ],
			[ target, source ],
		] ) {
			for ( const body of [ end, ...end.ancestors ] ) {
				if ( ! holds( body, other ) ) {
					body.neighbors.push( other );
				}
			}
		}
	}
};

/**
 * Build the model a force layout moves.
 *
 * A group id is opaque: parentage is a group's `parent`, never read from its
 * id. A group draws a branch when it holds a node or where two child groups
 * meet; a node without a group is a top-level sibling.
 *
 * @param graph Host data.
 * @return The model.
 */
export const buildModel = ( { nodes, links, groups }: HostGraph ): Model => {
	const groupById = indexGroups( groups );
	for ( const { group } of nodes ) {
		if (
			null !== group &&
			undefined !== group &&
			! groupById.has( group )
		) {
			throw new Error( `force graph: unknown group "${ group }"` );
		}
	}

	const leaves = nodes.map( makeLeaf );
	const nodeIds = new Set();
	for ( const { id } of nodes ) {
		if ( nodeIds.has( id ) ) {
			throw new Error( `force graph: duplicate node "${ id }"` );
		}
		nodeIds.add( id );
	}
	const branches = branchGroups( nodes, groups, groupById ).map( makeBranch );
	// Keyed loosely, so a node without a group finds no branch.
	const branchOf = new Map< string | null | undefined, Branch >(
		branches.map( ( b ) => [ b.group.id, b ] )
	);
	const byId = new Map( leaves.map( ( leaf ) => [ leaf.id, leaf ] ) );

	for ( const leaf of leaves ) {
		leaf.parent = branchOf.get( leaf.node.group ) ?? null;
	}
	nest( leaves, branches, groupById, branchOf );

	const drawn = links.flatMap( ( link ) => {
		const source = byId.get( link.source );
		const target = byId.get( link.target );
		// A line from a node to itself draws nothing and pulls nothing.
		return source && target && source !== target
			? [ { source, target, link } ]
			: [];
	} );

	// A pair linked many times is one line; a loose line joins no neighbors.
	const pairs = new Map();
	for ( const link of drawn ) {
		if ( ! link.link.loose ) {
			const key = JSON.stringify(
				[ link.source.id, link.target.id ].sort()
			);
			pairs.set( key, pairs.get( key ) ?? link );
		}
	}
	reach( [ ...pairs.values() ] );

	const pulls = drawn.filter(
		( { source, target, link } ) =>
			! link.loose && source.parent === target.parent
	);

	const siblings = [
		[ ...branches, ...leaves ].filter( ( body ) => ! body.parent ),
		...branches.map( ( branch ) => branch.children ),
	];

	return {
		leaves,
		branches,
		byId,
		siblings,
		links: drawn,
		pulls,
	};
};
