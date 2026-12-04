/**
 * The `dump_metadata` snapshot: writing one from a live registry, reading one
 * back as the `{ nodes, edges }` graph the canvas draws, and the `_metadata`
 * Node that keeps a remote worker's graph in step with the browser's.
 *
 * Producer and parser sit together because they are one wire shape with two
 * ends, and a field taught to one but not the other stays invisible until the
 * canvas draws the graph wrong. `coreToGraph()` composes the pair directly, so
 * an in-process console renders exactly what a remote one does with no round
 * trip. The other producer of this shape is PHP
 * `Command_Interpreter_Node::cmd_dump_metadata()`.
 */

import { Core } from './core';
import { isHidden, targetsOf } from './node';
import type { Node, NodeSchemaRecord, ShellNamed } from './node';
import type { NodeRegistry } from './node-registry';
import { LIVE_POLL_INTERVAL_MS, PollerNode } from './poller-node';
import {
	VALUE,
	isRecord,
	isStringList,
	optionalIs,
	payloadOf,
} from './message';
import type { Message } from './message';
import type { ReadPosition } from './log-position';
import { RouterNode } from './router-node';
import reservedNames from './reserved-node-names.json';

/**
 * The shell name a row reports: a stub's declared one, else the class name
 * less its `Node` suffix.
 *
 * @param node Any registered node.
 * @return The class the catalog matches.
 */
function classOf( node: Node & ShellNamed ): string {
	const ctorName = node.constructor?.name ?? 'Node';
	return node.shellName || ctorName.replace( /Node$/, '' ) || ctorName;
}

/** A sidecar as its owner's row lists it. */
interface SidecarEntry {
	/** Its registered name. */
	name: string;
	/** Its class, as `classOf()` names it. */
	class: string;
}

/** Each owner's sidecars, keyed by the owner node. */
type SidecarsByOwner = Map< Node, SidecarEntry[] >;

/** `dump_metadata` rows keyed by node name, `_header` included. */
type MetadataRows = Record< string, MetadataEntry >;

/**
 * Each owner's sidecars: every node naming it its patron, sorted by code unit
 * as `strcmp` sorts, but its `:config` interpreter and a hidden one. PHP
 * `Node::sidecars()` walks the owner's published siblings and keeps those
 * with a patron instead. The two agree on a browser graph, which keeps no
 * sibling map: a node building another sets the child's patron, as
 * `RemoteLink` does for each Tee, so the nodes naming an owner their patron
 * are exactly the siblings it built.
 *
 * @param registry The name table to read.
 * @param only     The one owner to list for; null lists every owner's sidecars.
 * @return Sidecars by owner.
 */
function sidecarsByOwner(
	registry: NodeRegistry,
	only: Node | null = null
): SidecarsByOwner {
	const out: SidecarsByOwner = new Map();
	for ( const [ name, node ] of registry.nodes ) {
		const owner = node.patron;
		if (
			! owner ||
			( only && owner !== only ) ||
			name === `${ owner.name }:config` ||
			isHidden( node.constructor?.nodeSchema?.() )
		) {
			continue;
		}
		const list = out.get( owner ) ?? [];
		list.push( { name, class: classOf( node ) } );
		out.set( owner, list );
	}
	for ( const list of out.values() ) {
		list.sort( ( a, b ) => {
			if ( a.name === b.name ) {
				return 0;
			}
			return a.name < b.name ? -1 : 1;
		} );
	}
	return out;
}

/**
 * Snapshot the registry into a dump_metadata-shaped object keyed by node
 * name, as PHP `Command_Interpreter_Node::cmd_dump_metadata()` does. A full
 * snapshot skips every node with a patron, which opens from its owner's
 * `sidecars`, before building its schema, then every `hidden` one; a node
 * named alone answers unless `hidden`. A JS node has no publisher, so its
 * patron alone makes it owned, as PHP `Node::owned()` decides.
 *
 * Every entry carries `class`, `counter`, `sink`, `target`, `targets`,
 * `debug_state`, `arguments`, `lgst_msg`, `bytes_read`, `bytes_written`,
 * `accepts_fill`, `has_target` and `has_config`; `registrations` rides along
 * when the node has node-name listeners, `sidecars` when it owns any, and a
 * full snapshot adds `_header`. Both `target` and `targets` ship because a
 * flattened list cannot express a Tee fan-out (ADR-19): `target` is the
 * routing value a console mutation patches, `targets` the display union the
 * edges are drawn from. An owned node adds `owner`, its patron's name,
 * because the server refuses to remove or rename it. With `sidecars`, a full
 * snapshot adds the row of every node reachable through the `sidecars` it
 * lists, breadth first and each once, as PHP answers `dump_metadata -s`.
 *
 * @param only             Single node name to snapshot; '' = all nodes.
 * @param registry         The name table to read; defaults to Core's.
 * @param options          What a full snapshot adds.
 * @param options.sidecars Whether to add every sidecar's row.
 * @return Map of node name to its metadata entry.
 */
export function dumpMetadataPayload(
	only = '',
	registry: NodeRegistry = Core.registry,
	{ sidecars = false }: { sidecars?: boolean } = {}
) {
	if ( only ) {
		const node = registry.nodes.get( only );
		const schema = node?.constructor?.nodeSchema?.() ?? null;
		if ( ! node || isHidden( schema ) ) {
			return {};
		}
		const byOwner = sidecarsByOwner( registry, node );
		return {
			[ only ]: metadataRow( only, node, schema, registry, byOwner ),
		};
	}
	const out: MetadataRows = {};
	const nodes = new Set< Node >();
	const byOwner = sidecarsByOwner( registry );
	for ( const [ name, node ] of registry.nodes ) {
		if ( node.patron ) {
			continue;
		}
		// Per-node port flags from the node's schema; default true without one.
		const schema = node.constructor?.nodeSchema?.() ?? null;
		if ( ! isHidden( schema ) ) {
			out[ name ] = metadataRow( name, node, schema, registry, byOwner );
			nodes.add( node );
		}
	}
	if ( sidecars ) {
		// A Set iterates what the walk adds, each once: breadth first.
		for ( const owner of nodes ) {
			const added = addSidecarRows( out, owner, registry, byOwner );
			added.forEach( ( node ) => nodes.add( node ) );
		}
	}
	// FULL-snapshot header: reverse_cwd + router profiling-toggle truth.
	out._header = {
		pwd: reservedNames.OUTPUT,
		profiling: null !== RouterNode.profiles(),
	};
	return out;
}

/**
 * Each named node's `dump_metadata -o` rows, as PHP answers them: the node's
 * own, then each sidecar it lists, so an owner's sidecars are asked for by
 * the owner's name alone. A node gone or `hidden` answers nothing.
 *
 * @param names    The owners to snapshot.
 * @param registry The name table to read; defaults to Core's.
 * @return Map of node name to its metadata entry.
 */
export function dumpOwnedPayload(
	names: string[],
	registry: NodeRegistry = Core.registry
): MetadataRows {
	const out: MetadataRows = {};
	const byOwner = sidecarsByOwner( registry );
	for ( const name of names ) {
		const node = registry.nodes.get( name );
		const schema = node?.constructor?.nodeSchema?.() ?? null;
		if ( ! node || isHidden( schema ) ) {
			continue;
		}
		out[ name ] = metadataRow( name, node, schema, registry, byOwner );
		addSidecarRows( out, node, registry, byOwner );
	}
	return out;
}

/**
 * Add the row of each sidecar a node lists.
 *
 * @param out      The rows so far, added to in place.
 * @param owner    The node whose sidecars to add.
 * @param registry The name table it is registered in.
 * @param byOwner  Sidecars by owner.
 * @return The nodes added.
 */
function addSidecarRows(
	out: MetadataRows,
	owner: Node,
	registry: NodeRegistry,
	byOwner: SidecarsByOwner
): Node[] {
	return ( byOwner.get( owner ) ?? [] ).map( ( { name } ) => {
		const node = registry.nodes.get( name );
		if ( undefined === node ) {
			throw new Error( 'metadata-node: sidecar missing' );
		}
		const schema = node.constructor?.nodeSchema?.() ?? null;
		out[ name ] = metadataRow( name, node, schema, registry, byOwner );
		return node;
	} );
}

/**
 * One node's `dump_metadata` row.
 *
 * @param name     The node's registered name.
 * @param node     The node.
 * @param schema   What its class's `nodeSchema()` returned.
 * @param registry The name table it is registered in.
 * @param sidecars Sidecars by owner.
 * @return The row.
 */
function metadataRow(
	name: string,
	node: Node,
	schema: NodeSchemaRecord | null,
	registry: NodeRegistry,
	sidecars: SidecarsByOwner
): MetadataEntry {
	const row: MetadataEntry = {
		// A stub declares the class it STANDS FOR, so the catalog matches.
		class: classOf( node ),
		counter: node.counter ?? 0,
		sink: node.sink && node.sink.name ? node.sink.name : '',
		target: node.target ?? '',
		// Routing value vs display union; JS nodes declare no extras.
		targets: targetsOf( node ),
		debug_state: node.debugState ?? 0,
		arguments: node.arguments ?? [],
		lgst_msg: node.largestMsgSent ?? 0,
		bytes_read: node.bytesRead ?? 0,
		bytes_written: node.bytesWritten ?? 0,
		accepts_fill: schema?.accepts_fill ?? true,
		has_target: schema?.has_target ?? true,
		// Has a `:config` interpreter iff that node is registered.
		has_config: registry.nodes.has( `${ name }:config` ),
	};
	// The console withholds delete and rename from an owned node.
	if ( node.patron ) {
		row.owner = node.patron.name;
	}
	if ( sidecars.has( node ) ) {
		row.sidecars = sidecars.get( node );
	}
	// Emit registrations only when non-empty (PHP-parity: `[]` vs `{}`).
	const registrations = node.registeredListeners();
	if ( Object.keys( registrations ).length ) {
		row.registrations = registrations;
	}
	return row;
}

/**
 * Canonicalize a reply path to the SHELL's tail (`…/_output`). The
 * `_header.pwd` arrives ending in the POLLING node's reply segment
 * (`…/_sse:{session}/_metadata`), but a Tee tail target (from a shell `connect_node`)
 * ends in `_output` — so the Connect/Disconnect toggle and its optimistic patch
 * must both compare on this canonical form. A bare (slash-less) or empty reply
 * path is returned unchanged, and one that is not a string reads as empty.
 *
 * @param rawPwd The raw reply path from `_header.pwd`.
 * @return The reply path with its final reply-node segment forced to `_output`.
 */
export function canonicalReverseCwd( rawPwd: unknown ): string {
	const pwd = 'string' === typeof rawPwd ? rawPwd : '';
	return pwd.replace( /\/[^/]+$/, `/${ reservedNames.OUTPUT }` );
}

/**
 * Node names `parseMetadata()` drops by default. Only the backbone hides:
 * `_router` and `_command_interpreter` sit in every graph and say nothing
 * about the topology being drawn. Everything else shows, TSL-declared probes
 * included.
 */
const SCAFFOLDING = new Set( [
	reservedNames.COMMAND_INTERPRETER,
	reservedNames.ROUTER,
] );

/**
 * One verb's counters as `Table_Node::stats()` reports them.
 */
export interface VerbStats {
	/** Calls since the Table was built or reset. */
	calls: number;
	/** Keys or rows asked. */
	asked: number;
	/** Keys or rows answered or written. */
	answered: number;
	/** Bytes a durable arm encoded or decoded; a Row_Table's rows carry none. */
	bytes?: number;
	/** Time across every call, in milliseconds. */
	total_ms: number;
	/** The longest call, in milliseconds. */
	max_ms: number;
	/** Requests answered with a TM_ERROR. */
	errors: number;
}

/** One offsetlog segment a consumer reports: its id and byte size. */
interface Keyframe {
	id: number;
	size: number;
}

/**
 * One canvas node parsed out of a `dump_metadata` entry. Every field up to
 * `target` is always present (the parser defaults anything the payload omits);
 * the trailing fields appear only when the source node reported them.
 */
export interface MetadataGraphNode {
	/** Node name. */
	id: string;
	/** Messages the node has handled. */
	count: number;
	/** Name of the physical sink node, '' when unwired. */
	sink: string;
	/** Shell class name; 'Node' when unreported. */
	class: string;
	/** Trace level; 0 is off. */
	debugState: number;
	/** The node's `make_node` argument tokens. */
	arguments: string[];
	/** Largest message sent, in bytes. */
	lgstMsg: number;
	/** Bytes read at this node's I/O boundary. */
	bytesRead: number;
	/** Bytes written at this node's I/O boundary. */
	bytesWritten: number;
	/** Whether the canvas draws an input port. */
	accepts_fill: boolean;
	/** Whether the canvas draws an output port. */
	has_target: boolean;
	/** Whether a `:config` interpreter is registered. */
	has_config: boolean;
	/** Display union — routing target plus declared extras, before head-collapse. */
	targets: string[];
	/** Routing value: an array for a Tee fan-out, else a string. */
	target: string | string[];
	/** Consumer read surface: offsetlog frames. */
	frames?: Keyframe[];
	/** Consumer read cursor; `time_travel_metadata()` sends both halves. */
	cursor?: Required< ReadPosition >;
	/** Dead-letter segment count (Triage badge). */
	deadletter_segments?: number;
	/** A Table's per-verb `VerbStats`, keyed by verb. */
	verb_stats?: Record< string, VerbStats >;
	/** The node that owns it; the console offers no delete or rename. */
	owner?: string;
	/** The owned nodes its Inspector's "…" opens. */
	sidecars?: SidecarEntry[];
	/** Consumer poll state: `INIT`, `ACTIVE`, or `PAUSED`. */
	polling?: string;
	/** Frame the cursor sits on; null when unset. */
	at_frame?: number | null;
	/** Whether the cursor is parked on a frame. */
	on_frame?: boolean;
}

/**
 * One edge of a canvas graph: a parsed `dump_metadata` link, or one a draft
 * or the virtual-edge pass adds.
 */
export interface MetadataGraphEdge {
	/** Source name. */
	from: string;
	/** Target name. */
	to: string;
	/** Whether the target listens to an event. */
	registration?: boolean;
	/** The event. */
	event?: string;
	/** Whether a command argument names the target. */
	virtual?: boolean;
	/** What wires it; absent on a plain connection. */
	roles?: string[];
	/** The `set_*target` slots a config-role edge stands for. */
	config_slots?: string[];
}

/**
 * @param value An edge a server answer carries.
 * @return Whether it is a `MetadataGraphEdge`.
 */
export function isMetadataGraphEdge(
	value: unknown
): value is MetadataGraphEdge {
	if ( ! isRecord( value ) ) {
		return false;
	}
	const { roles } = value;
	return (
		'string' === typeof value.from &&
		'string' === typeof value.to &&
		optionalIs( value.registration, 'boolean' ) &&
		optionalIs( value.event, 'string' ) &&
		optionalIs( value.virtual, 'boolean' ) &&
		( undefined === roles || isStringList( roles ) ) &&
		( undefined === value.config_slots ||
			isStringList( value.config_slots ) )
	);
}

/**
 * A parsed `dump_metadata` payload, ready for the canvas.
 */
export interface MetadataGraph {
	/** Every shown node, the hidden names excluded. */
	nodes: MetadataGraphNode[];
	/** `{ from, to }` links, plus `registration`/`event` for listener edges. */
	edges: MetadataGraphEdge[];
	/** Canonical reply path from `_header.pwd`. */
	pwd: string;
	/** Whether the router is profiling. */
	profiling: boolean;
}

/**
 * One `dump_metadata` entry as it arrives: wire data, so every scalar is read
 * defensively and none is trusted to hold the shape `metadataRow()` writes.
 * The nested fields pass through as PHP's `time_travel_metadata()`,
 * `Table_Node::stats()` and `Node::sidecars()` write them. The `_header`
 * entry carries `pwd` and `profiling` instead.
 */
interface MetadataEntry {
	pwd?: unknown;
	profiling?: unknown;
	counter?: unknown;
	sink?: unknown;
	class?: unknown;
	debug_state?: unknown;
	arguments?: unknown;
	lgst_msg?: unknown;
	bytes_read?: unknown;
	bytes_written?: unknown;
	accepts_fill?: unknown;
	has_target?: unknown;
	has_config?: unknown;
	target?: string | string[];
	targets?: unknown;
	frames?: Keyframe[];
	cursor?: Required< ReadPosition >;
	deadletter_segments?: unknown;
	owner?: unknown;
	sidecars?: SidecarEntry[];
	verb_stats?: Record< string, VerbStats >;
	polling?: unknown;
	at_frame?: unknown;
	on_frame?: unknown;
	registrations?: unknown;
}

/**
 * Whether a reply is a `dump_metadata` map: an object whose every entry is
 * one.
 *
 * @param value The unwrapped reply.
 * @return True for a name→entry map.
 */
function isMetadataMap(
	value: unknown
): value is Record< string, MetadataEntry > {
	return isRecord( value ) && Object.values( value ).every( isRecord );
}

/**
 * Parse a `dump_metadata` payload (object keyed by node name) into
 * { nodes, edges }. `target` is a string or array (Tee fan-out); the names in
 * `hidden`, the backbone by default, are dropped and everything else is shown.
 *
 * @param payload dump_metadata reply payload.
 * @param hidden  The node names to drop.
 * @return Canvas-ready graph.
 */
export function parseMetadata(
	payload: Record< string, MetadataEntry > | null,
	hidden: Set< string > = SCAFFOLDING
): MetadataGraph {
	if ( ! payload || typeof payload !== 'object' ) {
		return { nodes: [], edges: [], pwd: '', profiling: false };
	}

	// `_header` reserved key: `pwd` = reply path, `profiling` = router state.
	const rawPwd =
		payload._header && typeof payload._header.pwd === 'string'
			? payload._header.pwd
			: '';
	const pwd = canonicalReverseCwd( rawPwd );
	const profiling = payload._header?.profiling === true;

	const nodes: MetadataGraphNode[] = [];
	const edges: MetadataGraphEdge[] = [];
	for ( const [ name, meta ] of Object.entries( payload ) ) {
		if ( hidden.has( name ) || '_header' === name ) {
			continue;
		}
		// Display union; an optimistic patch sets `target` alone (ADR-19).
		const targets = (
			Array.isArray( meta.targets ) ? meta.targets : targetsOf( meta )
		).filter( ( t ): t is string => typeof t === 'string' && t !== '' );
		nodes.push( {
			id: name,
			count: typeof meta.counter === 'number' ? meta.counter : 0,
			sink: typeof meta.sink === 'string' ? meta.sink : '',
			class: typeof meta.class === 'string' ? meta.class : 'Node',
			debugState:
				typeof meta.debug_state === 'number' ? meta.debug_state : 0,
			arguments: Array.isArray( meta.arguments ) ? meta.arguments : [],
			lgstMsg: typeof meta.lgst_msg === 'number' ? meta.lgst_msg : 0,
			bytesRead:
				typeof meta.bytes_read === 'number' ? meta.bytes_read : 0,
			bytesWritten:
				typeof meta.bytes_written === 'number' ? meta.bytes_written : 0,
			// Per-node port flags; default true (canvas draws both ports).
			accepts_fill:
				typeof meta.accepts_fill === 'boolean'
					? meta.accepts_fill
					: true,
			has_target:
				typeof meta.has_target === 'boolean' ? meta.has_target : true,
			// Whether the node has a `:config` interpreter; default false.
			has_config: meta.has_config === true,
			targets,
			// Raw target: array for a Tee fan-out, else string.
			target: meta.target ?? '',
		} );
		const node = nodes[ nodes.length - 1 ];
		// Consumer read surface: offsetlog frames + cursor, when present.
		if ( Array.isArray( meta.frames ) ) {
			node.frames = meta.frames;
		}
		if ( meta.cursor && typeof meta.cursor === 'object' ) {
			node.cursor = meta.cursor;
		}
		// Dead-letter segment count (Triage badge); only when present.
		if ( typeof meta.deadletter_segments === 'number' ) {
			node.deadletter_segments = meta.deadletter_segments;
		}
		// The node's owner, whose own delete or rename carries it.
		if ( typeof meta.owner === 'string' ) {
			node.owner = meta.owner;
		}
		// The owned nodes its "…" opens; only when present.
		if ( Array.isArray( meta.sidecars ) ) {
			node.sidecars = meta.sidecars.filter(
				( c ) =>
					typeof c?.name === 'string' && typeof c?.class === 'string'
			);
		}
		// A Table's per-verb counters; only when present.
		if ( meta.verb_stats && typeof meta.verb_stats === 'object' ) {
			node.verb_stats = meta.verb_stats;
		}
		// Consumer poll state (`INIT`|`ACTIVE`|`PAUSED`); only when present.
		if ( typeof meta.polling === 'string' ) {
			node.polling = meta.polling;
		}
		// Cursor position; `null` is meaningful — test presence with `in`.
		if ( 'at_frame' in meta ) {
			node.at_frame =
				typeof meta.at_frame === 'number' ? meta.at_frame : null;
		}
		if ( 'on_frame' in meta ) {
			node.on_frame = !! meta.on_frame;
		}
		// Edge connects to the HEAD of the target path (`_router` peels).
		const headOf = ( t: string ) => {
			const slash = t.indexOf( '/' );
			return -1 === slash ? t : t.slice( 0, slash );
		};
		for ( const t of targets ) {
			edges.push( { from: name, to: headOf( t ) } );
		}
		// Registration edges: emitter → each event listener (dashed).
		const regs = meta.registrations;
		if ( regs && typeof regs === 'object' ) {
			for ( const [ event, listeners ] of Object.entries( regs ) ) {
				if ( ! Array.isArray( listeners ) ) {
					continue;
				}
				for ( const listener of listeners ) {
					if ( typeof listener === 'string' && listener !== '' ) {
						edges.push( {
							from: name,
							to: headOf( listener ),
							registration: true,
							event,
						} );
					}
				}
			}
		}
	}
	return { nodes, edges, pwd, profiling };
}

/** The `_metadata` cadences under a minute, fastest first. */
const METADATA_RUNGS_MS = [ LIVE_POLL_INTERVAL_MS, 5000, 10000, 30000 ];

/** A minute: past the rungs, a cadence is a whole number of these. */
const MINUTE_MS = 60000;

/**
 * Self-managed poll cadence for `_metadata`, scaled to graph size: a big graph
 * is expensive to dump + re-render, so back off. The first rung of
 * `METADATA_RUNGS_MS` at least `nodeCount * 10`ms, else that cost rounded up
 * to whole minutes.
 *
 * @param nodeCount Node count of the last parsed graph.
 * @return Poll interval in milliseconds.
 */
export function computePollIntervalMs( nodeCount: number ): number {
	const cost = nodeCount * 10;
	return (
		METADATA_RUNGS_MS.find( ( rung ) => rung >= cost ) ??
		Math.ceil( cost / MINUTE_MS ) * MINUTE_MS
	);
}

/**
 * Metadata — `_metadata`. A Poller on `dump_metadata`: it rides the `_router`
 * TIMER, mints the command at the live cwd, and publishes the parsed graph for the
 * canvas ( useNodeField( '_metadata', isMetadataNode, 'metadata' ) ). It holds
 * no throttle of its own — the base times it on the shared grid (ADR-17), so this poll leaves
 * in the same POST as everything else due that tick — and a cwd change repaints
 * at once because the console `markDue()`s it where it repoints `_cwd`.
 */
export class MetadataNode extends PollerNode {
	/** The parsed graph, its poll snapshot and its raw map: the worker graph. */
	static dumpOmits = [ 'metadata', 'snapshot', 'rawMap' ];

	/** The parsed graph the canvas draws, null until a reply or a seed. */
	declare metadata: MetadataGraph | null;

	/**
	 * The graph the last poll reply carried. The optimistic patchers leave it
	 * alone, so a rate sampled off it measures real counter movement.
	 */
	declare snapshot: MetadataGraph | null;

	/**
	 * The last raw `dump_metadata` name→meta map, which the optimistic
	 * patchers rewrite; null until the first reply.
	 */
	declare rawMap: Record< string, MetadataEntry > | null;

	/** The node names a poll's graph drops; assigned on the prototype below. */
	declare hidden: Set< string >;

	/**
	 * Seed the `metadata` publish slot. The cadence starts at one tick and
	 * `publish()` rescales it to the graph it receives.
	 */
	constructor() {
		super();
		this.registrations.metadata = {};
		this.registrations.snapshot = {};
		this.verb = 'dump_metadata';
		this.pollIntervalMs = 1000;
		this.metadata = null;
		this.snapshot = null;
		this.rawMap = null;
	}

	/**
	 * Reply leg. `dump_metadata` answers BARE as often as enveloped — the map
	 * itself, with no `payload` key — and the base unwrap returns null for
	 * that, deliberately, so a payload-less ack cannot blank a poller's grid.
	 * Here the bare object IS the answer.
	 *
	 * @param message The 7-field positional message.
	 */
	fill( message: Message ): void {
		this.counter++;
		const value = message[ VALUE ];
		if ( this.answersSubject( message ) ) {
			this.publish( payloadOf( value, value ) );
		}
	}

	/**
	 * Take the `dump_metadata` reply — `fill()` has already unwrapped the
	 * envelope — keep the raw name→meta map on `rawMap`, which the console's
	 * connect and disconnect handlers read and the two optimistic patchers
	 * rewrite, rescale the cadence to the graph size, and publish the parsed
	 * graph as both `snapshot` and `metadata`. Anything but an object is
	 * dropped.
	 *
	 * @param meta The unwrapped payload: a name→meta object.
	 */
	publish( meta: unknown ): void {
		if ( ! isMetadataMap( meta ) ) {
			return;
		}
		this.rawMap = meta;
		const parsed = parseMetadata( meta, this.hidden );
		this.pollIntervalMs = computePollIntervalMs( this.sizeOf( parsed ) );
		// Re-arm only when the cadence moved; the recurring timer stays armed.
		if (
			'inactive' !== this.mode &&
			this.pollIntervalMs !== this.interval_ms
		) {
			this.setTimer( this.pollIntervalMs );
		}
		this.setField( 'snapshot', parsed );
		this.setField( 'metadata', parsed );
	}

	/**
	 * How many nodes of a graph the poll is paced on.
	 *
	 * @param graph The parsed graph.
	 * @return All of them.
	 */
	sizeOf( graph: MetadataGraph ): number {
		return graph.nodes.length;
	}

	/**
	 * Optimistic local edit: merge `patch` into one entry of the raw map and
	 * re-publish, so the canvas reflects a command before its reply lands. The
	 * next poll reconciles. Does nothing without a node name.
	 *
	 * @param name  Node name to patch.
	 * @param patch Raw `dump_metadata` fields to merge; null removes the entry.
	 */
	optimisticPatch( name: string, patch: MetadataEntry | null ): void {
		if ( ! name ) {
			return;
		}
		const map = { ...( this.rawMap || {} ) };
		if ( null === patch ) {
			delete map[ name ];
		} else {
			map[ name ] = { ...( map[ name ] || {} ), ...patch };
		}
		this.rawMap = map;
		this.setField( 'metadata', parseMetadata( map ) );
	}

	/**
	 * Fan one patch across every non-header entry in a SINGLE publish — what a
	 * whole-graph command such as `trace *` needs, so the canvas repaints once
	 * instead of once per node.
	 *
	 * @param patch Raw `dump_metadata` fields to merge into every node.
	 */
	optimisticPatchAll( patch: MetadataEntry ): void {
		const map = { ...( this.rawMap || {} ) };
		for ( const name of Object.keys( map ) ) {
			if ( '_header' !== name ) {
				map[ name ] = { ...map[ name ], ...patch };
			}
		}
		this.rawMap = map;
		this.setField( 'metadata', parseMetadata( map ) );
	}

	/**
	 * Console palette entry — hidden, takes no arguments, and accepts no
	 * user-routed fill (its only input is its own poll reply).
	 *
	 * @return The node schema.
	 */
	static nodeSchema(): NodeSchemaRecord {
		return {
			category: 'Hidden',
			description:
				'Receives `dump_metadata` poll reply; publishes for the canvas.',
			accepts_fill: false,
			arguments: [],
			commands: [],
		};
	}
}

/**
 * The node names a poll's graph drops; a subclass that shows more declares its
 * own. `publish()` alone reads it.
 */
MetadataNode.prototype.hidden = SCAFFOLDING;
