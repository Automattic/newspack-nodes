/**
 * LogViewerViewNode — the Log Viewer's ring and view model.
 */

import {
	FROM,
	KEY,
	VALUE,
	ID,
	TYPE,
	TIMESTAMP,
	TO,
} from '../../runtime/message';
import { parseCrumb } from '../../runtime/log-position';
import { LogStreamViewNode } from '../../shared/nodes/log-stream-view-node';
import type { LogStreamView } from '../../shared/nodes/log-stream-view-node';
import type { StreamControl } from '../../shared/nodes/seekTracker';
import { kindGuard } from '../../runtime/node';
import type { Message } from '../../runtime/message';
import type { NodeSchemaRecord } from '../../runtime/node';

/** One catalog row the log dropdown lists. */
interface CatalogLog {
	/** The log it names; a row with none names no log. */
	key?: string;
	label: string;
	available: boolean;
}

/**
 * Whether a catalog row names a log. The server leaves `key` out of a row
 * that names none.
 *
 * @param row One catalog row.
 * @return Whether it names a log.
 */
export const namesLog = (
	row: CatalogLog
): row is CatalogLog & { key: string } => undefined !== row.key;

/**
 * Longest `content` and `value` a row keeps, past which both are clipped with
 * an ellipsis. A table cell shows one line, so the rest would never be read
 * there; Debug mode renders `raw` instead and clips far later.
 */
const MAX_LINE_LENGTH = 1000;

/**
 * Longest `raw` a row keeps — the payload Debug mode renders. Well past
 * PIPE_BUF on purpose: a non-lifted partition caps a record at 4096 bytes
 * (ADR-4), so this clips only large-write records, the ones Debug mode is the
 * only way to read. The ring holds `raw` per row, which makes this a per-row
 * ceiling on that memory rather than a typical size.
 */
const MAX_RAW_LENGTH = 262144;

/**
 * Cut a string to `max` characters, marking a cut with an ellipsis.
 *
 * @param s   The text.
 * @param max The longest it may stay.
 * @return `s`, or its first `max` characters and `...`.
 */
const clip = ( s: string, max: number ) =>
	s.length > max ? s.substring( 0, max ) + '...' : s;

/**
 * One Log Viewer row: the seven message fields, plus its payload's text,
 * clipped at MAX_RAW_LENGTH. A ring holds far more rows than the list ever
 * shows, and a struct payload costs a `JSON.stringify` to render, so a struct
 * is encoded the first time a reader asks, unless its breadcrumb says it is
 * too large to hold until then; a text payload is clipped as it arrives.
 * Once read, a row holds its clipped text alone.
 */
class LogViewerRow {
	/** Stamped by the ring: the row's monotonic React key. */
	declare id?: number;

	/** Stamped by the ring: the row's stripe. */
	declare isEven?: boolean;

	declare type: number;

	/** Null where a composer forged a string. */
	declare timestamp: number | null;

	declare from: string;

	declare to: string;

	declare msgId: string;

	declare key: string;

	/** The payload is a struct rather than text. */
	declare struct: boolean;

	/** The struct not yet encoded; null once it is, or for text. */
	declare _payload: unknown;

	/** The clipped text; null until a struct is first read. */
	declare _raw: string | null;

	/**
	 * @param message The 7-field positional message, its VALUE non-empty.
	 */
	constructor( message: Message ) {
		const value = message[ VALUE ];
		this.type = message[ TYPE ];
		const stamp = message[ TIMESTAMP ];
		this.timestamp = 'number' === typeof stamp ? stamp : null;
		this.from = 'string' === typeof message[ FROM ] ? message[ FROM ] : '';
		this.to = 'string' === typeof message[ TO ] ? message[ TO ] : '';
		this.msgId = 'string' === typeof message[ ID ] ? message[ ID ] : '';
		this.key = 'string' === typeof message[ KEY ] ? message[ KEY ] : '';
		this.struct = 'string' !== typeof value;
		const large =
			( parseCrumb( message[ ID ] )?.length ?? 0 ) > MAX_RAW_LENGTH;
		this._payload = this.struct && ! large ? value : null;
		this._raw =
			null === this._payload
				? clip(
						'string' === typeof value
							? value
							: JSON.stringify( value ),
						MAX_RAW_LENGTH
				  )
				: null;
	}

	/** @return The payload Debug mode renders, clipped at MAX_RAW_LENGTH. */
	get raw() {
		if ( null === this._raw ) {
			this._raw = clip( JSON.stringify( this._payload ), MAX_RAW_LENGTH );
			this._payload = null;
		}
		return this._raw;
	}

	/** @return The bare payload, clipped at MAX_LINE_LENGTH. */
	get value() {
		return clip( this.raw, MAX_LINE_LENGTH );
	}

	/** @return The `KEY: VALUE` line the ingest filter matches on. */
	get content() {
		return '' === this.key ? this.value : `${ this.key }: ${ this.value }`;
	}
}

export type { LogViewerRow };

/** The Log Viewer's render model: the shared fields, the catalog and pick. */
export interface LogViewerView extends LogStreamView {
	/** The catalog the log dropdown lists. */
	logs: CatalogLog[];
	/** The log being tailed; `''` before the first pick. */
	selected: string;
}

/**
 * `log-viewer:view` — owns the Log Viewer's view model.
 *
 * `LogStreamViewNode` holds everything the log-stream dashboards share: the
 * ring, the paused belt and step budget, the decaying lps readout, seek
 * tracking, and the `pause`, `step`, `connection`, `browse`, `follow`,
 * `clear`, `filter` and `select` controls. This class adds what belongs
 * to the Log Viewer alone:
 *
 * - `shapeRow()`, which shapes a raw SSE envelope into a row carrying all
 *   seven positional message fields (ADR-2) — a record IS a Message, so the
 *   Cols picker draws a cell per field — plus the debug trio (`msgId`, `key`,
 *   `raw`);
 * - the `select` and `logs` controls, and the `{ logs, selected }` model
 *   fields the toolbar's log dropdown renders from.
 *
 * The node is terminal: it publishes a model and forwards nothing, which is
 * what `has_target: false` in the schema says.
 */
export class LogViewerViewNode extends LogStreamViewNode< LogViewerRow > {
	/** The published model, null until the first publish. */
	declare view: LogViewerView | null;

	/** The catalog the log dropdown lists. */
	declare logs: CatalogLog[];

	/** The log being tailed; `''` before the first pick. */
	declare selected: string;

	/**
	 * Seed the two fields this view adds to the base model: the catalog the
	 * log dropdown lists, and the log being tailed. `useLogViewerGraph`
	 * reads `selected` off the node to tell whether an arriving catalog just
	 * produced the first selection, and opens a stream only then.
	 *
	 * @param [maxLines] Ring cap; the base's default when omitted, and what a
	 *                   test shrinks to force eviction.
	 */
	constructor( maxLines?: number ) {
		super( maxLines );
		this.logs = [];
		this.selected = '';
	}

	/**
	 * Shape a raw SSE log envelope into a Log Viewer row.
	 *
	 * `value` carries the bare payload clipped at MAX_LINE_LENGTH, and
	 * `content` the `KEY: VALUE` line the ingest filter matches on, which
	 * prefixes the clipped payload so the KEY survives whole; `raw` carries
	 * the whole payload Debug mode renders, clipped at the far higher
	 * MAX_RAW_LENGTH. A struct VALUE reaches all three JSON-encoded, on the
	 * first read of any of them (`LogViewerRow`).
	 *
	 * An empty VALUE returns null: there is no payload to render, and the base
	 * then drops the envelope without moving the seek breadcrumb.
	 *
	 * @param message The 7-field positional message.
	 * @return The row, or null when the VALUE is empty.
	 */
	shapeRow( message: Message ): LogViewerRow | null {
		const value = message[ VALUE ];
		if ( value === '' || value === null || value === undefined ) {
			return null;
		}
		return new LogViewerRow( message );
	}

	/**
	 * Handle the Log Viewer's own controls, deferring every shared
	 * one (`pause`, `step`, `connection`, `browse`, `follow`, `clear`,
	 * `filter`, `select`) to the base.
	 *
	 * `select` records the log now tailed, then takes the base's `select`,
	 * which re-arms breadcrumb tracking, resets the seek tracker and empties
	 * the ring: a fresh log tails live rather than from the browse cursor the
	 * last one left.
	 *
	 * `logs` publishes the catalog and, when nothing is selected yet, adopts
	 * its first AVAILABLE row that names a log, else its first such row,
	 * which is the only way a fresh dashboard reaches a selection.
	 * `useLogViewerGraph` opens the stream only when this adoption is what
	 * produced the selection, so a later catalog cannot yank a reader out of
	 * a replay.
	 *
	 * @param value The control payload; `action` picks the control.
	 */
	_control( value: ( StreamControl & { logs?: CatalogLog[] } ) | null ) {
		if ( 'logs' === value?.action && value.logs ) {
			this.logs = value.logs;
			const keyed = value.logs.filter( namesLog );
			if ( ! this.selected && keyed.length > 0 ) {
				this.selected = (
					keyed.find( ( l ) => l.available ) ?? keyed[ 0 ]
				).key;
			}
			return;
		}
		if ( 'select' === value?.action && undefined !== value.log ) {
			this.selected = value.log;
		}
		super._control( value );
	}

	/**
	 * The published low-frequency model: the shared fields plus the log
	 * catalog and the selected log the picker renders from.
	 *
	 * @return The render model.
	 */
	viewModel(): LogViewerView {
		return {
			...super.viewModel(),
			logs: this.logs,
			selected: this.selected,
		};
	}

	/**
	 * Node metadata behind `help <Type>` and the console's node palette. Keeps
	 * the base's Hidden category, absent target and empty argument list, and
	 * overrides the description alone — otherwise the palette would label this
	 * node the generic log-stream sink.
	 *
	 * @return The node schema.
	 */
	static nodeSchema(): NodeSchemaRecord {
		return {
			...super.nodeSchema(),
			description: 'Log Viewer render-model sink (the React view node).',
		};
	}
}

/** The guard telling the Log Viewer's view node from any other node. */
export const isLogViewerViewNode = kindGuard< LogViewerViewNode >( 'logs' );
