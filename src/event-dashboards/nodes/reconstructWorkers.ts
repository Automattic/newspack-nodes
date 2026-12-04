/**
 * Join the lean `dump_graph` payload into the rich `workers[]` array that
 * `topologyGraph.buildTopologySections`, `TreeEntity` and `SegmentBar` read.
 *
 * `Workers_CI::cmd_dump_graph` answers four unjoined views, because PHP does no
 * worker attribution; the browser walks the graph once per poll instead.
 *
 * - `graph` is the declared `.tsl` structure, one `{nodes,edges}` per topology.
 *   A `consumer` node carries `reads`, its source-log template, and `reader`,
 *   its offsetlog template. A broker carries `sources`; its readers are runtime
 *   children with no node of their own, so their rows hang under the broker.
 * - `workers` carries liveness alone, one row per (type, partition): its
 *   `state` (`CLI::worker_states()`'s word), heartbeat and start times.
 * - `consumers` carries each reader's probe state: its cursor, the partition
 *   end it recorded, how far behind that leaves it, and the bytes it read over
 *   the window its newest record covers.
 * - `logs` carries the live per-partition segment lists, each beside the
 *   growth window of its newest fresh Partition record, and `logs_at` the
 *   instant after their stat.
 *
 * A template still holds its `{partition}` and `<topology>` tokens, and
 * `topologyGraph.substituteTokens` is the one thing that resolves them, so a
 * match never parses a concrete name by position.
 *
 * `SegmentBar` receives the UNTRIMMED live segments plus each consumer's
 * recorded `(end_segment, end_size)` and derives its three regions from the two
 * together: what the reader has consumed, what it still owes, and what the
 * writer appended after the reader's last probe. Trimming the segments to the
 * recorded end here would erase that third region for every tree at once.
 */

import { workerId } from '@newspack-nodes/shared/utils/workerId';
import { Node } from '../../runtime/node';
import { remoteOf } from '../../runtime/log-stamp';
import { isRecord } from '../../runtime/message';
import { contractTees, substituteTokens } from '../topologyGraph';
import type { Segment } from '../SegmentBar';
import type { DeclaredSource } from '../../runtime/broker-sources';

/** One vertex of a topology's declared `.tsl` graph. */
export interface GraphNode {
	name: string;
	/** `consumer`, `logic`, `tee`, `log` and the rest. */
	kind: string;
	/** A consumer's source-log template. */
	reads?: string;
	/** A consumer's offsetlog template, which names its reader. */
	reader?: string;
	/** A producer's log template. */
	writes?: string;
	/** A broker's sources; its readers have no node of their own. */
	sources?: DeclaredSource[];
}

/** One topology's declared graph: its vertices and `[ from, to ]` edges. */
export interface GraphTopology {
	nodes?: GraphNode[];
	edges?: string[][];
}

/** One (type, partition) slot's liveness, `CLI::worker_states()`'s word. */
interface LivenessRow {
	/** The topology. */
	type: string;
	partition: number;
	state: string;
	restart_pending: boolean;
	/** Seconds since the last heartbeat; null before the first. */
	heartbeat_age: number | null;
	/** Epoch seconds the process started; null when unrecorded. */
	started_at: number | null;
}

/** One reader's probe state. */
interface ProbeRow {
	reader: string;
	source: string;
	partition: number;
	/** Null before the reader has a cursor. */
	cursor_segment: number | null;
	cursor_offset: number;
	/** The partition end the reader recorded; null before its first. */
	end_segment: number | null;
	end_size: number | null;
	/** How far behind that end leaves it, in bytes; null unmeasured. */
	distance: number | null;
	/** Bytes read over the window its newest record covers. */
	bytes_read: number;
	elapsed_ms: number;
}

/** One partition of a log in the live catalog. */
export interface LiveSlot {
	partition: number;
	segments?: Segment[];
	/** Its newest fresh Partition record's growth window; null for none. */
	probe?: { grown: number; elapsed_ms: number } | null;
}

/** One log in the live catalog: its partitions' segment lists. */
export interface LiveLog {
	name: string;
	partitions?: LiveSlot[];
	/** Its rotation size in bytes, the fleet default or its override. */
	segment_size?: number;
}

/**
 * The lean `dump_graph` payload: the four unjoined views, the stat instant
 * of `logs`, and what the transform node carries across polls.
 */
export interface DumpGraph {
	graph?: Record< string, GraphTopology >;
	workers?: LivenessRow[];
	consumers?: ProbeRow[];
	logs?: LiveLog[];
	/** The instant after the `logs` stat, in seconds. */
	logs_at?: number;
	/** The server's clock at the snapshot, in seconds. */
	timestamp?: number;
	/** Segment size in bytes. */
	segment_size?: number;
	/** `Worker_Base::HEARTBEAT_INTERVAL_S`. */
	heartbeat_interval_s?: number;
	/** On-disk log-partition count. */
	log_partitions?: number;
	/** Lines the probe-log read skipped. */
	unparseable_lines?: number;
	/** Each name the snapshot left out unread, with why. */
	unreadable?: Record< string, string >;
	/** Each producer the snapshot refused, with why. */
	refused_producers?: Record< string, string >;
}

/**
 * Is a reply's payload a `dump_graph` snapshot? A record whose `graph` is a
 * record and whose `workers`, `consumers` and `logs` are lists, each where
 * present. The rows inside are `Workers_CI::cmd_dump_graph()`'s own.
 *
 * @param value The reply's payload.
 * @return True for a snapshot `reconstructWorkers` can join.
 */
export function isDumpGraph( value: unknown ): value is DumpGraph {
	return (
		isRecord( value ) &&
		( undefined === value.graph || isRecord( value.graph ) ) &&
		[ value.workers, value.consumers, value.logs ].every(
			( list ) => undefined === list || Array.isArray( list )
		)
	);
}

/**
 * One live sample of a log: when its segments were stat'd, and each one's
 * size, the baseline its write rate falls back on when there is no probe.
 * `reconstructWorkers` computes these and hands them back; the transform
 * node only carries them between polls.
 */
export interface LiveSample {
	at: number;
	sizes: Record< number, number >;
}

/** A reader's place in one log partition, the bar's `inputs_status`. */
export type InputStatus = {
	name: string;
	partition: number;
	segments: Segment[];
	total_size: number;
} & Pick<
	ProbeRow,
	'cursor_segment' | 'cursor_offset' | 'end_segment' | 'end_size'
>;

/** One rich worker row: a handler's slot, joined from the four views. */
export interface WorkerRow
	extends LivenessRow,
		Partial< Pick< ProbeRow, 'cursor_segment' | 'cursor_offset' > > {
	handler: string;
	/** The concrete log it reads; `''` for a slot with no reader. */
	source: string;
	/** Bytes behind the recorded end; null unmeasured. */
	behind: number | null;
	/** Bytes per second; absent on a slot with no reader. */
	read_rate?: number;
	inputs: string[];
	inputs_status: InputStatus[];
}

/** One consumer node, or broker, and the handlers its worker rows attach to. */
interface ConsumerHandlers {
	name: string;
	/** True for a broker, whose readers have no node of their own. */
	broker?: boolean;
	/** Its source-log template; `''` for a broker. */
	sourceTemplate: string;
	/** Its offsetlog template, which names its reader; `''` for a broker. */
	readerTemplate: string;
	handlers: string[];
}

/** A rate per reader id or per concrete log-partition name. */
export type RateMap = Record< string, number >;

/**
 * Does a probe row's reader id belong to the named consumer?
 *
 * A reader id is the consumer's own name, or that name followed by a separator
 * and a suffix — `prereq.p0`, `prereq-0`. Demanding the `.`, `_` or `-` is what
 * stops `prereq` from claiming `prereq2.p0`.
 *
 * @param reader Reader id carried by a probe row.
 * @param name   Consumer node name from the graph.
 * @return True when the reader id names that consumer.
 */
const readerIsHandler = ( reader: string, name: string ) =>
	reader === name ||
	( reader.startsWith( name ) &&
		/^[._-]/.test( reader.slice( name.length ) ) );

/**
 * The id a broker's reader reports under on the probe log: its name,
 * `<broker>:<stamp>`, scoped by the topology and spelled as a worker id at the
 * partition. The twin of PHP `Remote_Broker_Node::reader_id()`, held to it by
 * `tests/fixtures/log-remotes.json`.
 *
 * @param    topology  The topology the broker sits in.
 * @param    broker    The broker's node name.
 * @param    stamp     The reader's stamp.
 * @param    partition The worker partition.
 * @return The reader id.
 * @testonly Exported so the parity test can pin it to the PHP twin.
 */
export const brokerReaderId = (
	topology: string,
	broker: string,
	stamp: string,
	partition: number
) =>
	workerId(
		`${ topology }.${ Node.siblingNameOf( broker, stamp ) }`,
		partition
	);

/**
 * Is a probe row one of a broker's readers?
 *
 * Its SOURCE names a spoke's log, `remote:<vault_id>:<stamp>`, and its reader
 * id is the one `brokerReaderId()` gives that stamp under this broker.
 *
 * @param row      A `consumers[]` probe row.
 * @param topology The topology the broker sits in.
 * @param broker   The broker's node name.
 * @return True when the row is that broker's reader.
 */
const brokerReads = ( row: ProbeRow, topology: string, broker: string ) => {
	const remote = remoteOf( row.source );
	return (
		null !== remote &&
		brokerReaderId( topology, broker, remote.stamp, row.partition ) ===
			row.reader
	);
};

/**
 * Resolve every logic handler each `consumer` node feeds.
 *
 * `contractTees` replaces the pair `x→tee`, `tee→y` with the direct edge `x→y`,
 * which lands a consumer on the same collapsed vertices
 * `topologyGraph.collapseGraph` renders. Both readers of a `.tsl` graph share
 * that ONE implementation, because a worker row attributed to a vertex the tree
 * never draws is a row that never shows.
 *
 * A consumer that fans through a tee to several processors — a firehose feeding
 * both the request-builder and the job-router — yields one handler EACH, so
 * every processor's vertex gets its own worker row. Taking only the first
 * silently drops the other processors' tree rows. A consumer feeding a log
 * directly, with no logic node between, falls back to its own name. A broker
 * yields an entry too, flagged `broker`, whose handler is itself.
 *
 * @param graphTopo One topology's graph.
 * @return One entry per consumer node: its name, its source-log template,
 *   the offsetlog template that names its reader, and every handler its rows
 *   attach to. Both templates still carry their `{partition}`/`<topology>`
 *   tokens.
 */
function consumerHandlers( graphTopo: GraphTopology ): ConsumerHandlers[] {
	const nodes = Array.isArray( graphTopo?.nodes ) ? graphTopo.nodes : [];
	const rawEdges = Array.isArray( graphTopo?.edges ) ? graphTopo.edges : [];
	const kindOf = new Map( nodes.map( ( n ) => [ n.name, n.kind ] ) );

	// Same collapsed vertices `buildTopologySections` renders (raw names).
	const edges = contractTees(
		rawEdges,
		( name ) => 'tee' === kindOf.get( name )
	);

	const outAdj = new Map< string, string[] >();
	edges.forEach( ( [ a, b ] ) => {
		const outs = outAdj.get( a ) ?? [];
		outs.push( b );
		outAdj.set( a, outs );
	} );

	const out: ConsumerHandlers[] = [];
	nodes.forEach( ( node ) => {
		if ( Array.isArray( node.sources ) ) {
			out.push( {
				name: node.name,
				broker: true,
				sourceTemplate: '',
				readerTemplate: '',
				handlers: [ node.name ],
			} );
			return;
		}
		if ( 'consumer' !== node.kind ) {
			return;
		}
		// Distinct Tee branches can legitimately converge on one handler.
		const downstream = [
			...new Set(
				( outAdj.get( node.name ) || [] ).filter(
					( n ) => 'logic' === kindOf.get( n )
				)
			),
		];
		out.push( {
			name: node.name,
			sourceTemplate: node.reads || '',
			// Offsetlog basename = UNIQUE reader id; match probes by it.
			readerTemplate: node.reader || '',
			handlers: downstream.length > 0 ? downstream : [ node.name ],
		} );
	} );
	return out;
}

/**
 * Total bytes the live segments hold — the partition's full size on disk.
 *
 * @param segments One partition's live segment list.
 * @return Sum of every segment's size.
 */
const liveTotal = ( segments: readonly Segment[] ) =>
	segments.reduce( ( acc, seg ) => acc + ( seg.size || 0 ), 0 );

/**
 * Bytes per second over a window the measuring node timed itself.
 *
 * Every rate here divides a probe's own window — never two positions
 * differenced over the poll clock, which divides a 15-second sweep's work by
 * however long the 5-second poll waited for it: after a hidden tab, a third
 * of the sweep and a threefold spike.
 *
 * @param bytes     Bytes moved during the window.
 * @param elapsedMs The window, in milliseconds.
 * @return Bytes per second; 0 for a window covering no time.
 */
const perSecond = ( bytes: number, elapsedMs: number ) =>
	elapsedMs > 0 ? ( bytes * 1000 ) / elapsedMs : 0;

/**
 * Bytes a log grew between two segment lists: each surviving segment's gain
 * plus every new segment whole. A segment retention deleted is simply absent,
 * so it subtracts nothing, and one smaller than it was is a log wiped and
 * rewritten under a reused id, so it counts whole. The twin of
 * `Partition_Node::drain_growth_window()`.
 *
 * @param before Segment id to size, as last seen.
 * @param after  The live segments now.
 * @return Bytes grown.
 */
const grownBytes = (
	before: LiveSample[ 'sizes' ],
	after: readonly Segment[]
) =>
	after.reduce( ( acc, seg ) => {
		const was = before[ seg.id ] ?? 0;
		return acc + ( seg.size < was ? seg.size : seg.size - was );
	}, 0 );

/**
 * The write rate of an unprobed log, from its live segments against
 * the previous poll's, over the stat clock `logs_at` stamps after the stat.
 *
 * A poll carrying no clock measures nothing and keeps the old baseline, so
 * the next poll spans both. A clock no later than the baseline's does not
 * make a span either: it reads 0 and becomes the baseline.
 *
 * @param prev     The previous poll's sample.
 * @param segments The live segments now.
 * @param at       When they were stat'd, in seconds.
 * @return The rate, and the sample to carry.
 */
function liveRate(
	prev: LiveSample | undefined,
	segments: readonly Segment[],
	at: number | undefined
): { rate: number; next: LiveSample | undefined } {
	if ( undefined === at || ! Number.isFinite( at ) ) {
		return { rate: 0, next: prev };
	}
	const next = {
		at,
		sizes: Object.fromEntries( segments.map( ( s ) => [ s.id, s.size ] ) ),
	};
	if ( ! prev || at <= prev.at ) {
		return { rate: 0, next };
	}
	return {
		rate: grownBytes( prev.sizes, segments ) / ( at - prev.at ),
		next,
	};
}

/**
 * Join the four lean inputs into the rich `workers[]` array plus the two rate
 * maps `globalRates` sums.
 *
 * Both rates divide ONE probe window: a reader's `bytes_read` over its
 * `elapsed_ms`, and a log's `probe`, the bytes it grew over its newest
 * Partition record's window. Neither needs the last poll. An unprobed log
 * is the one exception, rated from its live segments against the
 * previous poll's, so the caller passes those samples and gets the next ones
 * back; the state stays in the transform node, and the join stays a plain
 * function a test can call twice. Every log's sample is carried, probed or
 * not, so a probe that lapses — a recycled prober's first window is too short
 * to stand — falls back to a baseline rather than reading 0. The `logs` come back untouched, so the
 * segment bar still sees the full live data.
 *
 * @param data      The `dump_graph` payload: `graph`, `workers`, `consumers`,
 *                  `logs`, `logs_at`.
 * @param priorLive Previous poll's live samples, keyed by log-partition name.
 * @return `{ workers, logs, byteRates, writeRates, nextLive }` — the rich
 *   rows, the live logs, read rate per reader, write rate per log partition,
 *   and the live samples for the next poll.
 */
export function reconstructWorkers(
	data: DumpGraph,
	priorLive: Record< string, LiveSample >
) {
	const graph = data.graph || {};
	const liveness = data.workers || [];
	const consumers = data.consumers || [];
	const logs = data.logs || [];

	// Live per-(name, partition) segment lists, indexed by concrete source.
	const liveByName = new Map();
	logs.forEach( ( log ) => {
		( log.partitions || [] ).forEach( ( p ) => {
			liveByName.set(
				`${ log.name }#${ p.partition }`,
				p.segments || []
			);
		} );
	} );

	// Liveness indexed by `type#partition`.
	const liveByKey = new Map();
	liveness.forEach( ( w ) =>
		liveByKey.set( `${ w.type }#${ w.partition }`, w )
	);

	const workers: WorkerRow[] = [];
	const byteRates: RateMap = {};
	const writeRates: RateMap = {};
	const nextLive: Record< string, LiveSample > = {};

	logs.forEach( ( log ) => {
		( log.partitions || [] ).forEach( ( p ) => {
			const live = liveRate(
				priorLive[ log.name ],
				p.segments || [],
				data.logs_at
			);
			writeRates[ log.name ] = p.probe
				? perSecond( p.probe.grown, p.probe.elapsed_ms )
				: live.rate;
			if ( live.next ) {
				nextLive[ log.name ] = live.next;
			}
		} );
	} );

	consumers.forEach( ( row ) => {
		// @longform Key by READER, which is what a fleet-wide sum needs.
		// A handler key counts a reader fanning through a Tee once per
		// downstream handler, and a source key merges two topologies
		// reading that one source into a single last-write-wins entry.
		byteRates[ row.reader ] = perSecond( row.bytes_read, row.elapsed_ms );
	} );

	Object.entries( graph ).forEach( ( [ topology, graphTopo ] ) => {
		const handlers = consumerHandlers( graphTopo );

		// One worker per probe row; resolve handler by its reads-template.
		consumers.forEach( ( row ) => {
			// Match by READER (unique); without a reader, fall back to source.
			const bindings = { partition: row.partition, topology };
			const matching = handlers.filter( ( h ) => {
				if ( h.broker ) {
					return brokerReads( row, topology, h.name );
				}
				return h.readerTemplate
					? substituteTokens( h.readerTemplate, bindings ) ===
							row.reader
					: substituteTokens( h.sourceTemplate, bindings ) ===
							row.source;
			} );
			if ( 0 === matching.length ) {
				return;
			}
			const chosen =
				matching.find( ( h ) =>
					readerIsHandler( String( row.reader ), h.name )
				) || matching[ 0 ];
			const concrete = row.source;

			const live =
				liveByName.get( `${ concrete }#${ row.partition }` ) || [];
			const status = liveByKey.get( `${ topology }#${ row.partition }` );

			// Drop a ghost reader: undeclared partition AND no live worker.
			if (
				! liveByName.has( `${ concrete }#${ row.partition }` ) &&
				'live' !== status?.state
			) {
				return;
			}

			// One worker row per downstream handler (fan-out: each vertex).
			const inputsStatus = {
				name: concrete,
				partition: row.partition,
				segments: live,
				total_size: liveTotal( live ),
				cursor_segment: row.cursor_segment,
				cursor_offset: row.cursor_offset,
				end_segment: row.end_segment,
				end_size: row.end_size,
			};

			chosen.handlers.forEach( ( handler ) => {
				workers.push( {
					type: topology,
					handler,
					source: concrete,
					partition: row.partition,
					state: status ? status.state : 'down',
					restart_pending: status ? status.restart_pending : false,
					heartbeat_age: status ? status.heartbeat_age : null,
					started_at: status ? status.started_at : null,
					cursor_segment: row.cursor_segment,
					cursor_offset: row.cursor_offset,
					behind: row.distance,
					read_rate: byteRates[ row.reader ],
					inputs: [ concrete ],
					inputs_status: [ inputsStatus ],
				} );
			} );
		} );

		// A liveness row with no consumer row still emits a worker row.
		const emitted = new Set(
			workers
				.filter( ( w ) => w.type === topology )
				.map( ( w ) => w.partition )
		);
		liveness.forEach( ( w ) => {
			if ( w.type !== topology || emitted.has( w.partition ) ) {
				return;
			}
			emitted.add( w.partition );
			workers.push( {
				type: topology,
				handler: topology,
				source: '',
				partition: w.partition,
				state: w.state,
				restart_pending: w.restart_pending,
				heartbeat_age: w.heartbeat_age,
				started_at: w.started_at,
				cursor_segment: undefined,
				cursor_offset: undefined,
				behind: 0,
				inputs: [],
				inputs_status: [],
			} );
		} );
	} );

	return {
		workers,
		logs,
		byteRates,
		writeRates,
		nextLive,
	};
}
