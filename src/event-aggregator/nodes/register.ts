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

import { isRecord, nullableIs, optionalIs } from '@newspack-nodes/runtime';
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
	/** A status snapshot per partition, keyed by partition number. */
	partitions?: Readonly< Record< string, PartitionStatus > >;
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
		nullableIs( value.serverNow, 'number' ) &&
		isRecord( value.unreadable ) &&
		nullableIs( value.error, 'string' ) &&
		'boolean' === typeof value.loading &&
		nullableIs( value.lastRefresh, 'number' )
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
		nullableIs( value.error, 'string' ) &&
		'boolean' === typeof value.loading
	);
}

/**
 * @param body A `list_servers` reply.
 * @return Whether it is a list of server rows.
 */
function isServerList( body: unknown ): body is ServerRow[] {
	return Array.isArray( body ) && body.every( isServerRow );
}

/**
 * @param value One row of a `list_servers` reply.
 * @return Whether it is a server row.
 */
function isServerRow( value: unknown ): value is ServerRow {
	return (
		isRecord( value ) &&
		'string' === typeof value.id &&
		'string' === typeof value.url &&
		'string' === typeof value.vault_id &&
		( undefined === value.partitions ||
			( isRecord( value.partitions ) &&
				Object.values( value.partitions ).every(
					isPartitionStatus
				) ) ) &&
		( undefined === value.readers ||
			( Array.isArray( value.readers ) &&
				value.readers.every( isServerReader ) ) )
	);
}

/**
 * @param value One partition's snapshot.
 * @return Whether every reading it holds is of its declared type.
 */
function isPartitionStatus( value: unknown ): value is PartitionStatus {
	return (
		isRecord( value ) &&
		optionalIs( value.connected, 'boolean' ) &&
		optionalIs( value.connecting, 'boolean' ) &&
		[
			value.scheduled_reconnect_at,
			value.last_connection_attempt,
			value.last_sse_heartbeat,
			value.last_response,
			value.last_rtt,
			value.last_http_code,
		].every(
			( one ) => undefined === one || nullableIs( one, 'number' )
		) &&
		( undefined === value.last_error ||
			nullableIs( value.last_error, 'string' ) )
	);
}

/**
 * @param value One stream reader.
 * @return Whether it is one.
 */
function isServerReader( value: unknown ): value is ServerReader {
	return (
		isRecord( value ) &&
		'string' === typeof value.stamp &&
		'number' === typeof value.partition &&
		'string' === typeof value.cursor &&
		nullableIs( value.distance, 'number' )
	);
}

/**
 * @param body A `summary` reply.
 * @return Whether it is the command's struct.
 */
function isSummaryBody( body: unknown ): body is SummaryBody {
	return (
		isRecord( body ) &&
		optionalIs( body.connected, 'number' ) &&
		optionalIs( body.idle, 'number' ) &&
		optionalIs( body.total, 'number' ) &&
		( undefined === body.server_now ||
			nullableIs( body.server_now, 'number' ) ) &&
		( undefined === body.unreadable || isFailures( body.unreadable ) )
	);
}

/**
 * @param value A failure map; PHP encodes an empty one as `[]`.
 * @return Whether every failure it names is a message.
 */
function isFailures( value: unknown ): value is Record< string, string > {
	return (
		isRecord( value ) &&
		Object.values( value ).every( ( why ) => 'string' === typeof why )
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
