import { Node } from '../../runtime/node';
import {
	VALUE,
	TO,
	FROM,
	TYPE,
	TM_STRUCT,
	newMessage,
} from '../../runtime/message';
import type { Message } from '../../runtime/message';
import { isDumpGraph, reconstructWorkers } from './reconstructWorkers';
import type {
	DumpGraph,
	LiveLog,
	LiveSample,
	RateMap,
	WorkerRow,
} from './reconstructWorkers';
import type { Segment } from '../SegmentBar';
import type { SourceState } from '@newspack-nodes/shared/sources/useSource';
import { isRecord, isString, nullable } from '../../runtime/guards';

/**
 * The enriched render model the Worker Status view publishes: the joined
 * rows and rates, the live logs, the sticky scalars, and the segment deltas.
 */
export interface WorkerStatusModel
	extends Pick< SourceState, 'error' | 'loading' > {
	workers: WorkerRow[];
	logs: LiveLog[];
	graph: DumpGraph[ 'graph' ];
	byteRates: RateMap;
	writeRates: RateMap;
	logPartitions: number;
	unparseableLines: DumpGraph[ 'unparseable_lines' ];
	unreadable: DumpGraph[ 'unreadable' ];
	refusedProducers: DumpGraph[ 'refused_producers' ];
	segmentSize: number;
	currentTime: number;
	heartbeatIntervalS: number;
	/** The PRIOR snapshot's segment ids per log, flagging new segments. */
	prevSegments: Record< string, Set< number > >;
	/** Each log's segments that left since the prior snapshot. */
	removingSegments: Record< string, Segment[] >;
}

/**
 * Whether a value is the render model, read off the fields it is told apart
 * by; its rows are this transform's own, so their shapes go unchecked.
 *
 * @param value What the Worker Status view publishes.
 * @return Whether it is the render model.
 */
export function isWorkerStatusModel(
	value: unknown
): value is WorkerStatusModel {
	return (
		isRecord( value ) &&
		Array.isArray( value.workers ) &&
		Array.isArray( value.logs ) &&
		isRecord( value.graph ) &&
		isRecord( value.byteRates ) &&
		isRecord( value.writeRates ) &&
		[
			value.logPartitions,
			value.segmentSize,
			value.currentTime,
			value.heartbeatIntervalS,
		].every( ( one ) => 'number' === typeof one ) &&
		isRecord( value.prevSegments ) &&
		isRecord( value.removingSegments ) &&
		nullable( isString )( value.error ) &&
		'boolean' === typeof value.loading
	);
}

/**
 * Heartbeat intervals of silence that mean the tab was hidden, not the fleet
 * slow.
 *
 * Every segment rotated away during a gap that long would animate out at once,
 * so `_emitModel` drops the prior segments and starts from this snapshot. The
 * rates need no such reset: each divides a window its own probe timed, and
 * an unprobed log's live samples span the gap per segment, so retention
 * during it subtracts nothing.
 */
const GAP_INTERVALS = 6;

/**
 * `worker-status:transform` — turns a `dump_graph` reply into the enriched
 * render model the Worker Status view publishes.
 *
 * `addSliceFetcher` mounts it in the worker slice's `transform` slot, so the
 * join sits on the `worker-status:in` → `worker-status:view` edge rather than
 * inside the view: the Fetcher mints `dump_graph` under the receiver Tee's
 * name, the server replies TO=FROM, and the Tee fans that reply here. `target`
 * is the view. A reply arrives as VALUE = `{ name, payload }`, and only a
 * `dump_graph` one is transformed — `restart`, `activate` and `deactivate`
 * mint under the view's own name, so their replies land there instead.
 *
 * The payload is LEAN and POSITIONAL. PHP ships four independent sections —
 * `graph` (the `.tsl` structure), `workers` (liveness), `consumers` (per-reader
 * probe state) and `logs` (live segment lists) — and pre-joins no worker
 * attribution, because one command answering from one atomic snapshot is what
 * keeps the four coherent. `reconstructWorkers` joins them here into the rich
 * `workers[]` array that `topologyGraph.buildTopologySections`, `TreeEntity`
 * and `SegmentBar` read, so the join lives in one place and the lean shape
 * never travels downstream.
 *
 * `reconstructWorkers` is stateless, so this node carries everything spanning
 * two polls: the live samples of the logs it hands back on every call,
 * the prior snapshot's segment ids and data, the last sample timestamp, and
 * the sticky scalars a poll may omit. Both rates divide a window the probe
 * timed itself — a reader's bytes read, a log's bytes grown — so a sweep
 * slower than the poll never divides its work by the poll's interval. Reads
 * are keyed by reader and writes by concrete partition name, which is how
 * `TreeEntity` already reads them.
 *
 * The model's `prevSegments` is the PRIOR snapshot's segment ids, which is what
 * lets the render path tell a genuinely new segment from one already drawn;
 * `_prevSegments` advances to this snapshot for the next delta.
 */
export class WorkerStatusTransformNode extends Node {
	/** One path: the view this model goes to. */
	declare target: string;

	/**
	 * The prior snapshot's segment ids per concrete partition name. A
	 * segment absent from its entry is new, and animates in.
	 */
	declare _prevSegments: WorkerStatusModel[ 'prevSegments' ];

	/**
	 * The prior snapshot's segments themselves, per concrete partition
	 * name. Ids alone say a segment left; the record is what draws it
	 * while it animates out.
	 */
	declare _prevSegmentData: Record< string, Map< number, Segment > >;

	/** Live sample per log-partition name. */
	declare _prevLive: Record< string, LiveSample >;

	/**
	 * The last snapshot's `data.timestamp`, the clock the hidden-tab gap
	 * is measured against. Null until the first reply arrives.
	 */
	declare _lastSampleTs: number | null;

	/**
	 * Segment size in bytes, scaling the segment bars. Sticky: a poll
	 * that omits the field keeps the last good value.
	 */
	declare _segmentSize: number;

	/**
	 * The server's clock at the last snapshot, in seconds — what the
	 * render path ages heartbeats and uptimes against. Sticky.
	 */
	declare _currentTime: number;

	/**
	 * The fleet's heartbeat interval in seconds
	 * (`Worker_Base::HEARTBEAT_INTERVAL_S`), the unit `GAP_INTERVALS`
	 * multiplies into the hidden-tab gap threshold. Sticky.
	 */
	declare _heartbeatIntervalS: number;

	/**
	 * On-disk log-partition count, which the Overview's Partitions tile shows.
	 * Sticky.
	 */
	declare _logPartitions: number;

	/**
	 * Seeds every piece of cross-poll state, since `reconstructWorkers` keeps
	 * none of its own. The sticky scalars start at the values the substrate
	 * ships as defaults, so a render before the first reply is shaped rather
	 * than blank.
	 */
	constructor() {
		super();
		this._prevSegments = {};
		this._prevSegmentData = {};
		this._prevLive = {};
		this._lastSampleTs = null;
		this._segmentSize = 64 * 1024 * 1024;
		this._currentTime = Math.floor( Date.now() / 1000 );
		this._heartbeatIntervalS = 10;
		this._logPartitions = 0;
	}

	/**
	 * Absorb one poll reply and emit the render model.
	 *
	 * A `dump_graph` reply is transformed and anything else dropped. A refusal
	 * never arrives: the slice's gate sends it to the view, around this node.
	 *
	 * @param message The 7-field positional message; VALUE is `{ name,
	 *                payload }` where `payload` is the snapshot.
	 */
	fill( message: Message ) {
		// Base fill() counts; this override never calls it, so count here.
		this.counter += 1;
		const value = message[ VALUE ];
		if ( ! isRecord( value ) ) {
			return;
		}
		// Only act on dump_graph replies; the view handles restart/error.
		if ( 'dump_graph' !== value.name ) {
			return;
		}
		this._emitModel( isDumpGraph( value.payload ) ? value.payload : {} );
	}

	/**
	 * Rebuild the rich render model from the lean `dump_graph` payload and send
	 * it to the target as `{ action: 'model', model }`.
	 *
	 * The order matters. The gap check runs first, against the PREVIOUS
	 * snapshot's heartbeat interval, so a stale segment set is discarded
	 * before this snapshot is compared with it. The model then reads the
	 * prior segment ids, and only afterwards does this node advance its own
	 * state — reversed, every segment would look already-seen and nothing
	 * would ever animate in.
	 *
	 * @param data The lean `dump_graph` payload: `graph`, `workers`,
	 *             `consumers`, `logs`, `logs_at`, `timestamp`, the sticky
	 *             scalars (`segment_size`, `heartbeat_interval_s`,
	 *             `log_partitions`), `unparseable_lines`, the lines the
	 *             probe-log read skipped, and `unreadable` and
	 *             `refused_producers`, each name the snapshot left out with
	 *             why. Those three are measurements of this poll, never
	 *             sticky.
	 */
	_emitModel( data: DumpGraph ) {
		const newPrevSegments: WorkerStatusModel[ 'prevSegments' ] = {};
		const newPrevSegmentData: WorkerStatusTransformNode[ '_prevSegmentData' ] =
			{};
		const newRemoving: WorkerStatusModel[ 'removingSegments' ] = {};

		// Hidden-tab gap (> GAP_INTERVALS): drop the prior segment set.
		const ts = data.timestamp;
		const maxGapS = this._heartbeatIntervalS * GAP_INTERVALS;
		if (
			null !== this._lastSampleTs &&
			ts !== undefined &&
			ts - this._lastSampleTs > maxGapS
		) {
			this._prevSegments = {};
			this._prevSegmentData = {};
		}
		this._lastSampleTs = ts !== undefined ? ts : this._lastSampleTs;

		// Join graph, liveness, probe state and live segments into workers[].
		const rebuilt = reconstructWorkers( data, this._prevLive );
		const richWorkers = rebuilt.workers;
		// FULL live per-partition segments; the bar derives regions itself.
		const liveLogs = rebuilt.logs;
		const newByteRates = rebuilt.byteRates;
		const newWriteRates = rebuilt.writeRates;

		// Every log a row draws, read or not, by the name its row keys on.
		liveLogs.forEach( ( log ) => {
			const logKey = log.name;
			const segments = new Map(
				( log.partitions?.[ 0 ]?.segments || [] ).map( ( seg ) => [
					seg.id,
					seg,
				] )
			);
			const currentIds = new Set( segments.keys() );
			newPrevSegments[ logKey ] = currentIds;
			newPrevSegmentData[ logKey ] = segments;

			const prevIds = this._prevSegments[ logKey ];
			const prevData = this._prevSegmentData[ logKey ];
			if ( prevIds && prevData ) {
				const removed: Segment[] = [];
				for ( const id of prevIds ) {
					if ( ! currentIds.has( id ) ) {
						const segData = prevData.get( id );
						if ( segData ) {
							removed.push( segData );
						}
					}
				}
				if ( removed.length > 0 ) {
					newRemoving[ logKey ] = removed;
				}
			}
		} );

		// model.prevSegments is the PRIOR snapshot, flagging new segments.
		const modelPrevSegments = this._prevSegments;

		// Sticky scalars: update only when present (else keep last good).
		if ( data.segment_size ) {
			this._segmentSize = data.segment_size;
		}
		if ( data.timestamp ) {
			this._currentTime = data.timestamp;
		}
		if ( data.heartbeat_interval_s ) {
			this._heartbeatIntervalS = data.heartbeat_interval_s;
		}
		if ( data.log_partitions !== undefined ) {
			this._logPartitions = data.log_partitions;
		}

		const model: WorkerStatusModel = {
			workers: richWorkers,
			logs: liveLogs,
			graph: data.graph ?? {},
			byteRates: newByteRates,
			writeRates: newWriteRates,
			logPartitions: this._logPartitions,
			unparseableLines: data.unparseable_lines,
			unreadable: data.unreadable ?? {},
			refusedProducers: data.refused_producers ?? {},
			segmentSize: this._segmentSize,
			currentTime: this._currentTime,
			heartbeatIntervalS: this._heartbeatIntervalS,
			prevSegments: modelPrevSegments,
			removingSegments: newRemoving,
			error: null,
			loading: false,
		};

		// Advance the segment + live-sample prev-state for the next snapshot.
		this._prevSegments = newPrevSegments;
		this._prevSegmentData = newPrevSegmentData;
		this._prevLive = rebuilt.nextLive;

		if ( ! this.sink ) {
			return;
		}
		const out = newMessage();
		out[ TYPE ] = TM_STRUCT;
		// A mint: stamp FROM with our name, TO with the target, for Router.
		out[ FROM ] = this.name;
		out[ TO ] = this.target;
		out[ VALUE ] = { action: 'model', model };
		this.sink.fill( out );
	}
}
