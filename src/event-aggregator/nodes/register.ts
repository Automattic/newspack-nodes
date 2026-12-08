/**
 * The Aggregator station tab's two slice views, declared rather than
 * subclassed.
 *
 * Each owns one command of the hub-side `aggregator` interpreter and publishes it
 * on its own `view` state for a React widget: `summary` feeds the header strip,
 * `list_servers` feeds the server cards. Two views rather than one give each
 * slice its own reply path, so a card list that fails leaves the header counts
 * on screen. Each parse takes the command's struct and refuses any other shape,
 * keeping the slice already on screen.
 */

import {
	arrayOf,
	isBoolean,
	isNumber,
	isRecord,
	isString,
	nullable,
	optional,
	recordOf,
	shaped,
} from '@newspack-nodes/runtime';
import { registerSliceViews } from '@newspack-nodes/shared/nodes/slice-view-node';

/** The header strip's slice: the counts, the server's clock, what will not read. */
export interface AggregatorSummary {
	connected: number;
	idle: number;
	total: number;
	/** Seconds, and the clock the cards' "ago" strings use. */
	serverNow: number | null;
	/** Each active topology that will not read, name => why. */
	unreadable: Readonly< Record< string, string > >;
	error: string | null;
	loading: boolean;
	/** Browser ms: when the reply landed, not the snapshot. */
	lastRefresh: number | null;
}

/**
 * One partition's status snapshot, empty while the reader has published
 * nothing for it: its connection flags and the Unix seconds of each reading,
 * null for a reading not taken.
 */
export interface PartitionStatus {
	connected?: boolean;
	connecting?: boolean;
	/** When a stream the server closed at EOF reopens. */
	scheduled_reconnect_at?: number | null;
	last_connection_attempt?: number | null;
	last_sse_heartbeat?: number | null;
	last_response?: number | null;
	/** Round-trip time in milliseconds. */
	last_rtt?: number | null;
	last_error?: string | null;
	last_http_code?: number | null;
}

/** One of the broker's stream readers on a spoke. */
export interface ServerReader {
	stamp: string;
	partition: number;
	/** Its `segment:offset` cursor. */
	cursor: string;
	/** Bytes behind; null until the spoke first reports one. */
	distance: number | null;
}

/** One row of the servers slice. */
export interface ServerRow {
	id: string;
	url: string;
	vault_id: string;
	/** A status snapshot per partition, each at its partition number. */
	partitions?: readonly PartitionStatus[];
	readers?: readonly ServerReader[];
}

/** The cards' slice: the snapshot the summary counts. */
export interface AggregatorServers {
	servers: readonly ServerRow[] | null;
	error: string | null;
	loading: boolean;
}

/** The `summary` command's struct, each field optional. */
interface SummaryBody {
	connected?: number;
	idle?: number;
	total?: number;
	server_now?: number | null;
	unreadable?: Readonly< Record< string, string > >;
}

/** A reading's time or a count, null for a reading the snapshot lacks. */
const isTime = nullable( isNumber );

/** A slice's error, null for none. */
const isError = nullable( isString );

/** A reading a snapshot may leave out. */
const isReading = optional( isTime );

/** One stream reader. */
const isServerReader = shaped< ServerReader >( {
	stamp: isString,
	partition: isNumber,
	cursor: isString,
	distance: isTime,
} );

/** One partition's snapshot, each reading of its declared type. */
const isPartitionStatus = shaped< PartitionStatus >( {
	connected: optional( isBoolean ),
	connecting: optional( isBoolean ),
	scheduled_reconnect_at: isReading,
	last_connection_attempt: isReading,
	last_sse_heartbeat: isReading,
	last_response: isReading,
	last_rtt: isReading,
	last_error: optional( isError ),
	last_http_code: isReading,
} );

/** A `list_servers` reply: its server rows. */
const isServerList = arrayOf(
	shaped< ServerRow >( {
		id: isString,
		url: isString,
		vault_id: isString,
		partitions: optional( arrayOf( isPartitionStatus ) ),
		readers: optional( arrayOf( isServerReader ) ),
	} )
);

/** A `summary` reply: the command's struct, each field optional. */
const isSummaryBody = shaped< SummaryBody >( {
	connected: optional( isNumber ),
	idle: optional( isNumber ),
	total: optional( isNumber ),
	server_now: optional( isTime ),
	unreadable: optional( recordOf( isString ) ),
} );

/**
 * Whether a value is the summary slice, read off its scalars; the parse
 * already checked its failure map.
 *
 * @param value What the summary view publishes.
 * @return Whether it is the summary slice.
 */
export function isAggregatorSummary(
	value: unknown
): value is AggregatorSummary {
	return (
		isRecord( value ) &&
		'number' === typeof value.connected &&
		'number' === typeof value.idle &&
		'number' === typeof value.total &&
		isTime( value.serverNow ) &&
		isRecord( value.unreadable ) &&
		isError( value.error ) &&
		'boolean' === typeof value.loading &&
		isTime( value.lastRefresh )
	);
}

/**
 * Whether a value is the cards' slice; the parse already checked its rows.
 *
 * @param value What the servers view publishes.
 * @return Whether it is the cards' slice.
 */
export function isAggregatorServers(
	value: unknown
): value is AggregatorServers {
	return (
		isRecord( value ) &&
		( null === value.servers || Array.isArray( value.servers ) ) &&
		isError( value.error ) &&
		'boolean' === typeof value.loading
	);
}

/**
 * The view classes. The `nodes/aggregator-summary` and
 * `nodes/aggregator-servers` sources in `aggregatorSources.ts` hand
 * `makeNode` the class itself rather than the name, because the station
 * mounts this tab against
 * an interpreter from another bundle and `includeNodes` is a per-bundle static
 * ([ADR-16](../../../docs/architecture-decisions.md)). Registering the names
 * still serves TSL and the console palette.
 */
export const views = registerSliceViews( {
	// Counts come from the server, so the header needs no card payload.
	AggregatorSummaryView: {
		empty: {
			connected: 0,
			idle: 0,
			total: 0,
			serverNow: null,
			unreadable: {},
			error: null,
			loading: true,
			lastRefresh: null,
		},
		parse: ( body ): AggregatorSummary | null =>
			isSummaryBody( body )
				? {
						connected: body.connected || 0,
						idle: body.idle || 0,
						total: body.total || 0,
						serverNow: body.server_now ?? null,
						unreadable: body.unreadable ?? {},
						error: null,
						loading: false,
						lastRefresh: Date.now(),
				  }
				: null,
	},

	// The cards: the snapshot the summary counts, as a sequential array.
	AggregatorServersView: {
		empty: { servers: null, error: null, loading: true },
		parse: ( body ): AggregatorServers | null =>
			isServerList( body )
				? { servers: body, error: null, loading: false }
				: null,
	},
} );
