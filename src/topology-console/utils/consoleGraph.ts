/**
 * consoleGraph — the graph transforms the Topology Console's two modes share.
 *
 * Every function here READS a graph and returns a new one: whether an edge is
 * a removable physical connection, the fold of a document's `set_*target`
 * lines into config-role edges, the canvas's reserved `_repl` anchors, and the
 * unique name a palette drop takes. None of them mutates a document. Mutation
 * belongs to the draft interpreter, where a TSL command can reach it, so a
 * transform here that DECIDED something would be in the wrong place.
 */

import names from '../../runtime/reserved-node-names.json';
import type { Invocation } from '../../runtime/draft-interpreter-node';
import type {
	MetadataGraphEdge,
	MetadataGraphNode,
} from '../../runtime/metadata-node';

/** A command invocation on a canvas node; `seeded` marks one from an include. */
export type NodeInvocation = Invocation & { seeded?: boolean };

/**
 * An invocation the Inspector writes back. One it has just added records no
 * `:config` spelling, which the writer then decides from the class schema.
 */
export type EditedInvocation = Omit< NodeInvocation, 'viaConfig' > &
	Partial< Pick< NodeInvocation, 'viaConfig' > >;

/** A borrowed node's `set_*target` setter, which folds into an edge. */
export interface ConfigOverride {
	/** The borrowed node. */
	from: string;
	/** The setter's verb. */
	slot: string;
	/** Its target as written; empty vacates the slot. */
	to: string;
}

/**
 * A canvas node, live or draft. Every node has an id and a class; each other
 * field is one that a `dump_metadata` row, a draft record or a reserved anchor
 * carries, so a reader of it tests that it is there.
 */
export interface CanvasNode
	extends Partial< Omit< MetadataGraphNode, 'id' | 'class' > > {
	/** Node name. */
	id: string;
	/** Shell class name. */
	class: string;
	/** Node name again, on a draft record or an anchor. */
	name?: string;
	/** A worker's own anchor, which every document leaves undeclared. */
	reserved?: boolean;
	/** The draft's fan-out targets after the first. */
	also?: string[];
	/** The draft's constructor arguments, as spans. */
	ctorArgs?: string[];
	/** The draft's invocations, an include's first. */
	commandInvocations?: NodeInvocation[];
	/** On a borrowed node: the top-level includes that supplied it. */
	origin?: string[];
	/** On a borrowed node: the include chain down to its declaring file. */
	via?: string[];
	/** On a borrowed node: whether its class fans out. */
	fansOut?: boolean;
	/** A live row's listeners by event; absent when it has none. */
	registrations?: Record< string, string[] >;
}

/**
 * A canvas graph, live or draft, as far as the transforms read it. A draft's
 * other fields ride through, which is why each transform is generic over it.
 */
export interface CanvasGraph {
	nodes: CanvasNode[];
	edges: MetadataGraphEdge[];
	/** A borrowed node's config target setters, in source order. */
	configOverrides?: ConfigOverride[];
	/** The server's answer for `<ns:key>` config targets; null for none. */
	resolvedConfigEdges?: MetadataGraphEdge[] | null;
	/** A live graph's canonical reply path. */
	pwd?: string;
	/** Whether a live graph's router is profiling. */
	profiling?: boolean;
}

/**
 * True when an edge is a physical `connect_node` connection — the only kind
 * the editor may remove.
 *
 * Removing an edge issues `disconnect_node`, which undoes nothing else: a
 * config-role edge exists because a `set_*target` command named its destination,
 * and that line would outlive the gesture. An edge carrying no `roles` array
 * is physical — the live graph and the virtual-edge pass both emit bare edges,
 * and the config fold below is the only thing that ever labels one.
 *
 * @param edge Graph edge; `roles` is absent on a plain connection.
 * @return True when the edge carries a connect role.
 */
export function edgeHasConnectRole( edge: MetadataGraphEdge ) {
	return ! Array.isArray( edge?.roles ) || edge.roles.includes( 'connect' );
}

/** A whole-argument `<ns:key>` token; char classes mirror PHP Core::resolve_config_tokens. */
export const CONFIG_TOKEN_RE = /^<[a-zA-Z_]\w*:[a-zA-Z_]\w*>$/;

/** The commands whose argument names a config TARGET, so it folds into an edge. */
export const CONFIG_TARGET_VERB_RE = /^set_\w*target$/;

/**
 * Attach the server-resolved config edge contract to a parsed topology.
 *
 * A `<ns:key>` target names nothing client-side — only the server resolves the
 * token — so a document carrying one that arrives without the list would wire
 * an edge to the literal token text. Refusing is the loud half of that: the
 * missing contract is a server response the console cannot paint. A
 * token-free document needs no list and passes through untouched.
 *
 * @param  graph Parsed topology graph.
 * @param  edges `topologies get.resolved_config_edges`; anything but an array
 *               counts as no contract at all.
 * @return Graph carrying the resolved edge list.
 * @throws {Error} When a token target has no resolved-edge list to name it.
 */
export function withResolvedConfigEdges< G extends CanvasGraph >(
	graph: G,
	edges: unknown
): G {
	if ( Array.isArray( edges ) ) {
		return { ...graph, resolvedConfigEdges: edges };
	}
	const ownTokenTarget = ( graph.nodes || [] ).some( ( node ) =>
		( node.commandInvocations || [] ).some(
			( invocation ) =>
				CONFIG_TARGET_VERB_RE.test( invocation.verb ) &&
				( invocation.args || [] ).some( ( arg ) =>
					CONFIG_TOKEN_RE.test( arg )
				)
		)
	);
	const borrowedTokenTarget = ( graph.configOverrides || [] ).some(
		( override ) => CONFIG_TOKEN_RE.test( override.to )
	);
	if ( ownTokenTarget || borrowedTokenTarget ) {
		throw new Error(
			'Missing resolved_config_edges in topologies get response.'
		);
	}
	return graph;
}

/**
 * Fold `configOverrides` into the edge list as config-role edges.
 *
 * The last step of composing a document with its expansion: a `set_*target`
 * command produces an edge, and a `<ns:key>` token in one has to be resolved
 * against the server's answer before it names anything. An endpoint without a
 * providing node is skipped, so a setter pointing at a node the composed graph
 * lacks draws nothing rather than a dangling edge.
 *
 * @param graph Graph carrying `configOverrides` + `resolvedConfigEdges`.
 * @return The graph with config edges folded in.
 */
export function withConfigEdges< G extends CanvasGraph >( graph: G ): G {
	const alive = new Set< string >(
		( graph.nodes || [] ).map( ( n ) => n.id )
	);
	return {
		...graph,
		edges: applyConfigOverrides(
			graph.edges || [],
			resolveConfigOverrideTargets(
				graph.configOverrides,
				graph.resolvedConfigEdges
			),
			alive
		),
	};
}

/**
 * The nodes every worker mounts on its own, as reserved canvas nodes: the
 * REPL Partition, and the Consumer reading the worker's IPC input, whose
 * quarantine the `dl_*` commands reach. No `.tsl` declares either, and the
 * document never gains a line that does.
 */
const REPL_ANCHORS = [
	{ id: names.REPL, name: names.REPL, class: 'Partition', reserved: true },
	{
		id: names.REPL_INPUT,
		name: names.REPL_INPUT,
		class: 'Consumer',
		reserved: true,
	},
];

/**
 * Add the reserved REPL anchors, so the graph drawn from a `.tsl` carries
 * them before the first `dump_metadata` answers with the live graph, and the
 * canvas can draw edges a topology points at `_repl`. Idempotent: an anchor
 * the graph already carries is not added again.
 *
 * @param graph Graph whose `nodes` list receives the anchors.
 * @return Graph carrying both anchors.
 */
export function withReplAnchor< G extends CanvasGraph >(
	graph: G
): Omit< G, 'nodes' > & {
	nodes: Array< G[ 'nodes' ][ number ] | CanvasNode >;
} {
	const held = new Set( graph.nodes.map( ( n ) => n.id ) );
	const missing = REPL_ANCHORS.filter(
		( anchor ) => ! held.has( anchor.id )
	);
	return missing.length
		? { ...graph, nodes: [ ...graph.nodes, ...missing ] }
		: graph;
}

/**
 * The `set_*target` slots an edge stands for.
 *
 * @param edge Any edge, its slots read only when it holds an array.
 * @return The slot list, empty on an edge with no config role.
 */
export const configSlotsOf = ( edge: MetadataGraphEdge ): string[] =>
	Array.isArray( edge?.config_slots ) ? edge.config_slots : [];

/**
 * An edge's roles, reading a bare edge as a physical connection — the same
 * default the server's expansion and the draft interpreter apply.
 *
 * @param edge Any edge; one with no `roles` array is a plain connection.
 * @return The role list.
 */
const edgeRolesOf = ( edge: MetadataGraphEdge ): string[] =>
	Array.isArray( edge?.roles ) ? edge.roles : [ 'connect' ];

/**
 * Fold top-level config setters over an expanded include baseline.
 *
 * Each setter vacates its own slot wherever that slot currently sits, then
 * claims its new endpoint. Slots are independent: retargeting errors routing
 * must not erase completed routing, and vacating an edge's last config slot
 * must not erase a physical connect role the same edge carries. A setter with
 * an empty target only vacates.
 *
 * @param edges     Current explicit-role edge state.
 * @param overrides Ordered borrowed-node config target setters.
 * @param alive     Optional node-name set for drawable endpoints.
 * @return Edge state after all setters run in source order.
 */
function applyConfigOverrides(
	edges: MetadataGraphEdge[],
	overrides: ConfigOverride[] | undefined,
	alive: Set< string > | null = null
) {
	let next = edges;
	for ( const override of overrides || [] ) {
		next = next
			.map( ( edge ) => {
				const roles = edgeRolesOf( edge );
				if (
					edge.from !== override.from ||
					! roles.includes( 'config' ) ||
					! configSlotsOf( edge ).includes( override.slot )
				) {
					return edge;
				}
				const configSlots = configSlotsOf( edge ).filter(
					( slot ) => slot !== override.slot
				);
				const updated = { ...edge };
				if ( configSlots.length > 0 ) {
					updated.config_slots = configSlots;
				} else {
					updated.roles = roles.filter(
						( role ) => 'config' !== role
					);
					delete updated.config_slots;
				}
				return updated;
			} )
			.filter( ( edge ) => edgeRolesOf( edge ).length > 0 );

		if (
			! override.to ||
			( alive &&
				( ! alive.has( override.from ) || ! alive.has( override.to ) ) )
		) {
			continue;
		}
		const index = next.findIndex(
			( edge ) => edge.from === override.from && edge.to === override.to
		);
		if ( index < 0 ) {
			next.push( {
				from: override.from,
				to: override.to,
				roles: [ 'config' ],
				config_slots: [ override.slot ],
			} );
			continue;
		}
		const edge = next[ index ];
		const roles = edgeRolesOf( edge );
		const rolesWithConfig = roles.includes( 'config' )
			? roles
			: [ ...roles, 'config' ];
		next[ index ] = {
			...edge,
			roles: rolesWithConfig,
			config_slots: [ ...configSlotsOf( edge ), override.slot ],
		};
	}
	return next;
}

/**
 * Resolve tokenized override targets for graph folding without changing the
 * raw overrides that serialize back into the topology file.
 *
 * A token the server's list does not answer resolves to an empty target, which
 * vacates the slot instead of drawing an edge to the token text.
 *
 * @param overrides     Raw parsed config overrides.
 * @param resolvedEdges Server-resolved config edges.
 * @return Overrides carrying concrete graph targets.
 */
function resolveConfigOverrideTargets(
	overrides: ConfigOverride[] | undefined,
	resolvedEdges: MetadataGraphEdge[] | null | undefined
) {
	return ( overrides || [] ).map( ( override ) => {
		if ( ! CONFIG_TOKEN_RE.test( override.to ) ) {
			return override;
		}
		const resolved = ( resolvedEdges || [] ).find(
			( edge ) =>
				edge.from === override.from &&
				configSlotsOf( edge ).includes( override.slot )
		);
		return { ...override, to: resolved?.to || '' };
	} );
}

/**
 * Produce a unique name for a new `shellName` instance (`echo`, `echo-2`, …).
 *
 * The first instance takes the bare lowercased class, so a one-of-a-kind node
 * reads as `echo` rather than `echo-1`.
 *
 * @param graph     Graph to search for collisions.
 * @param shellName Class name (e.g. 'Echo').
 * @return Unique node name.
 */
export function generateNodeName(
	graph: Pick< CanvasGraph, 'nodes' >,
	shellName: string
) {
	const base = shellName.toLowerCase();
	const taken = new Set( graph.nodes.map( ( n ) => n.id ) );
	if ( ! taken.has( base ) ) {
		return base;
	}
	let i = 2;
	while ( taken.has( `${ base }-${ i }` ) ) {
		i++;
	}
	return `${ base }-${ i }`;
}
