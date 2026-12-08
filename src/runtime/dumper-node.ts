/* global requestAnimationFrame, cancelAnimationFrame */
/**
 * Dumper — the `_output` node. `_router` delivers typed-command replies here;
 * it renders each positional Message into the shared REPL transcript, mirroring
 * the substrate cli Dumper. Transcript-only — canvas metadata + uptime are
 * their own nodes (`_metadata` / `_uptime`).
 *
 * Flood-safe: a console connected to a firehose Tee can receive thousands of
 * frames/sec (a full-speed segment replay). Per-message work is O(1) — write
 * into a bounded ring and queue one flush — and the expensive publish (React
 * render + localStorage persist, both hung off the `transcript` field) is
 * COALESCED to a single frame-scheduled flush. Writes past the ring cap between
 * flushes are overwritten and announced as one rate-limited count, a MemorySieve
 * degrade in place of an OOM tab.
 */

import { Node } from './node';
import type { NodeSchemaRecord } from './node';
import { ReactBridge } from './react-bridge';

/**
 * Highest debug-render level. The Shell's `debug_level` builtin refuses
 * anything above it and `setDebugLevel()` clamps to it. Mirrors PHP
 * `Dumper_Node::MAX_DEBUG_LEVEL`, so the browser REPL and the cli offer an
 * operator the same levels.
 */
export const MAX_DEBUG_LEVEL = 2;
import {
	TYPE,
	TIMESTAMP,
	FROM,
	TO,
	ID,
	KEY,
	VALUE,
	TM_BATCH,
	TM_BYTESTREAM,
	TM_EOF,
	TM_PING,
	TM_COMMAND,
	TM_RESPONSE,
	TM_ERROR,
	TM_INFO,
	TM_STRUCT,
	TM_REQUEST,
	typeLabels,
} from './message';
import type { Message } from './message';
import { isRecord } from './guards';

/**
 * Entries the transcript holds. It bounds the ring, the flood accounting and
 * the persisted snapshot alike, so a restored session shows exactly what a live
 * flush would have published.
 */
export const TRANSCRIPT_MAX = 200;

/** Shortest gap between two flood drop notices, in milliseconds. */
const DROP_NOTICE_INTERVAL_MS = 1000;

/**
 * Frame scheduler behind the coalesced publish: `requestAnimationFrame` where
 * the host has one, a ~60Hz timeout everywhere else (jsdom, a worker). The
 * constructor copies it onto `_schedule`, and that property is the seam a test
 * reassigns to publish synchronously.
 *
 * @param cb Runs on the next frame.
 * @return Handle to hand `cancelFrame`.
 */
const scheduleFrame =
	'function' === typeof requestAnimationFrame
		? ( cb: () => void ) => requestAnimationFrame( cb )
		: ( cb: () => void ) => setTimeout( cb, 16 );

/** What `scheduleFrame` returns: a frame id, or a timeout. */
type FrameHandle = ReturnType< typeof scheduleFrame >;

/**
 * Cancel a queued frame through whichever branch `scheduleFrame` took.
 *
 * @param handle What `scheduleFrame` returned.
 */
const cancelFrame =
	'function' === typeof cancelAnimationFrame
		? ( handle: FrameHandle ): void =>
				cancelAnimationFrame( Number( handle ) )
		: ( handle: FrameHandle ): void => clearTimeout( handle );

/**
 * Test one TYPE flag. TYPE is a bitmask carrying several concerns at once, so
 * every dispatch below asks about a flag rather than comparing the field.
 *
 * @param type Message TYPE bitmask.
 * @param flag The `TM_*` flag to look for.
 * @return Whether that flag is set.
 */
const has = ( type: number, flag: number ): boolean => ( type & flag ) !== 0;

/**
 * Human-readable TYPE: every set flag named, joined, with the unmatched bits in
 * hex when it matches no flag. The Dumper's header and the Log Viewer's TYPE
 * column are the same rendering.
 *
 * @param type The TYPE bitmask.
 * @return The flag names, or `TM_UNKNOWN(0x…)`.
 */
export function formatTypeLabel( type: number ): string {
	const flags = typeLabels( type );
	return flags.length
		? flags.join( ' | ' )
		: `TM_UNKNOWN(0x${ type.toString( 16 ) })`;
}

/**
 * Render a Message VALUE as transcript text. An object or an array becomes
 * pretty JSON, a string passes through untouched, and null or undefined becomes
 * the empty string, which is what lets a caller treat an empty render as falsy.
 * A value JSON refuses — a cycle, say — falls back to its `String()` form
 * rather than throwing mid-render.
 *
 * @param value Any VALUE, of any shape.
 * @return The text to put in the transcript.
 */
function stringifyValue( value: unknown ): string {
	if ( typeof value === 'string' ) {
		return value;
	}
	if ( value === null || value === undefined ) {
		return '';
	}
	try {
		return JSON.stringify( value, null, 2 );
	} catch ( _e ) {
		return String( value );
	}
}

/**
 * The `debug_level 1` header, written ahead of the payload render. It names
 * every TYPE flag and the sender, so the operator sees what KIND of message
 * produced the next line without the render repeating any of it.
 *
 * @param message Positional Message array.
 * @return `<TM_FLAGS> from <FROM>:`.
 */
function buildDebugHeader1( message: Message ): string {
	return `${ formatTypeLabel( message[ TYPE ] ) } from ${
		message[ FROM ] || ''
	}:`;
}

/**
 * The whole positional envelope as a multi-line `Message { … }` block: what
 * `debug_level 2` renders in place of the payload, and what the Triage view
 * shows for a single captured message. Exported so every surface displaying one
 * whole message renders it identically rather than inventing its own shape.
 *
 * @param message Positional Message array.
 * @return The `Message { … }` block, without a trailing newline.
 */
export function formatMessageEnvelope( message: Message ): string {
	const ts = message[ TIMESTAMP ] ?? '';
	// A forged TIMESTAMP might not name an instant; then it renders raw.
	const date = new Date( Number( ts ) * 1000 );
	const tsHuman =
		typeof ts === 'number' && ! Number.isNaN( date.getTime() )
			? ` (${ date
					.toISOString()
					.replace( 'T', ' ' )
					.replace( /\.\d+Z$/, ' UTC' ) })`
			: '';
	// Trim the value's trailing newline (else a blank line precedes `}`).
	const indented = stringifyValue( message[ VALUE ] )
		.replace( /\n+$/, '' )
		.split( '\n' )
		.map( ( line, i ) => ( i === 0 ? line : '               ' + line ) )
		.join( '\n' );
	return [
		'Message {',
		'    type:      ' + formatTypeLabel( message[ TYPE ] ),
		'    timestamp: ' + ts + tsHuman,
		'    from:      ' + ( message[ FROM ] ?? '' ),
		'    to:        ' + ( message[ TO ] ?? '' ),
		'    id:        ' + ( message[ ID ] ?? '' ),
		'    key:       ' + ( message[ KEY ] ?? '' ),
		'    value:     ' + indented,
		'}',
	].join( '\n' );
}

/**
 * Render one positional Message into a transcript entry, dispatching on the
 * TYPE flags. A command reply carries `{ name, payload }` in VALUE, so the
 * payload is unwrapped before rendering; every structured payload goes through
 * `stringifyValue`, which is what makes a `dump_node` struct read as JSON rather
 * than `[object Object]`. TM_EOF renders nothing — it ends a stream rather than
 * carrying anything to show.
 *
 * @param message Positional Message array.
 * @return The entry, or null to render nothing.
 */
function renderMessage(
	message: Message
): { kind: string; text: string } | null {
	const type = message[ TYPE ];
	const value = message[ VALUE ];
	if ( has( type, TM_EOF ) ) {
		return null;
	}
	// Command reply's VALUE is `{name, payload}`; payload may be structured.
	if ( has( type, TM_COMMAND ) ) {
		const unwrap = () =>
			isRecord( value )
				? stringifyValue( value.payload )
				: stringifyValue( value );
		if ( has( type, TM_RESPONSE ) ) {
			const payload = unwrap();
			return payload ? { kind: 'recv', text: payload } : null;
		} else if ( has( type, TM_ERROR ) ) {
			return { kind: 'error', text: unwrap() };
		}
	}
	if ( has( type, TM_ERROR ) ) {
		return { kind: 'error', text: stringifyValue( value ) };
	}
	if ( has( type, TM_PING ) ) {
		const rtt = (
			( Date.now() / 1000 - parseFloat( String( value ) ) ) *
			1000
		).toFixed( 2 );
		return { kind: 'info', text: `round trip time: ${ rtt } ms` };
	}
	// A raw block, a partition's packed lines included, shows as its bytes.
	if (
		has( type, TM_BATCH ) ||
		has( type, TM_BYTESTREAM ) ||
		has( type, TM_STRUCT ) ||
		has( type, TM_INFO ) ||
		has( type, TM_REQUEST ) ||
		has( type, TM_COMMAND )
	) {
		return { kind: 'recv', text: stringifyValue( value ) };
	}
	return null;
}

/**
 * One transcript line: the style its `kind` selects ('sent', 'recv', 'info',
 * 'error'), its text, the prompt an echo renders ahead of it (absent, the
 * REPL's current prompt stands in), and the `ts` `_stamp()` keeps when the
 * entry already carries one.
 */
export interface TranscriptEntry {
	kind: string;
	text: string;
	prompt?: string;
	ts?: number;
}

/** A transcript line `_stamp()` has given a `ts` and a React list `key`. */
export type StampedEntry = TranscriptEntry & { ts: number; key: string };

/**
 * Whether a stored value is a transcript line: string `kind` and `text`, and
 * a `prompt` and `ts` of their own types when present.
 *
 * @param value One entry as storage held it.
 * @return True for a line the transcript can render.
 */
function isTranscriptEntry( value: unknown ): value is TranscriptEntry {
	return (
		isRecord( value ) &&
		'string' === typeof value.kind &&
		'string' === typeof value.text &&
		( undefined === value.prompt || 'string' === typeof value.prompt ) &&
		( undefined === value.ts || 'number' === typeof value.ts )
	);
}

/**
 * Whether a line already carries the `ts` and `key` `_stamp()` gives it.
 *
 * @param entry A transcript line.
 * @return True when it needs no stamp.
 */
function isStamped( entry: TranscriptEntry ): entry is StampedEntry {
	return (
		'number' === typeof entry.ts &&
		'key' in entry &&
		'string' === typeof entry.key
	);
}

/**
 * The `_output` node: owns the `transcript` field React subscribes to, the
 * bounded ring that backs it, and the coalesced publish that holds a flood of
 * frames to one render per animation frame.
 */
export class DumperNode extends ReactBridge( Node ) {
	/** The transcript and its ring: 200 rendered lines apiece, too bulky to print. */
	static dumpOmits = [ 'transcript', '_ring' ];

	declare debugLevelRef: { current: number };

	declare debugUi: boolean;

	declare _ring: StampedEntry[];

	declare _head: number;

	declare _count: number;

	/**
	 * The published transcript, oldest first: a fresh array each flush,
	 * because React re-renders on a new identity.
	 */
	declare transcript: StampedEntry[];

	declare _sinceFlush: number;

	declare _droppedPending: number;

	declare _lastDropNoticeAt: number;

	declare _flushScheduled: boolean;

	declare _flushHandle: FrameHandle | null;

	declare _schedule: ( cb: () => void ) => FrameHandle;

	declare _cancelSchedule: ( handle: FrameHandle ) => void;

	/**
	 * Tachikoma-parity: no-arg ctor. The `debugLevelRef` is a programmatic
	 * dependency (a React useRef object) — callers assign it as a public
	 * property after construction: `const d = new DumperNode(); d.debugLevelRef = ref;`
	 */
	constructor() {
		super();
		// Safe default: a fresh ref reading `verbosity 0`; callers assign one.
		this.debugLevelRef = { current: 0 };
		// Whether UI-button traffic (the `_ui` relay's) reaches the transcript.
		this.debugUi = false;
		// Bounded ring: newest TRANSCRIPT_MAX entries; O(1) overwrite write.
		this._ring = [];
		this._head = 0;
		this._count = 0;
		this.transcript = [];
		// Flood accounting: writes since the last flush, and un-noticed drops.
		this._sinceFlush = 0;
		this._droppedPending = 0;
		this._lastDropNoticeAt = 0;
		// Coalesced-publish state + the injectable frame scheduler (test seam).
		this._flushScheduled = false;
		this._flushHandle = null;
		this._schedule = scheduleFrame;
		this._cancelSchedule = cancelFrame;
		// React reads `transcript` as a field, the two dials as state.
		this.registrations.transcript = {};
		this.registrations.debug_level = {};
		this.registrations.debug_ui = {};
	}

	/**
	 * Render one delivered Message into the transcript. `debugLevelRef.current`
	 * picks the form: level 2 replaces the render with the full envelope dump,
	 * level 1 prefixes a type-and-FROM header, level 0 renders the payload
	 * alone. A command reply publishes immediately because it answers a typed
	 * statement; every other frame is floodable, so it coalesces to a frame.
	 *
	 * @param message The 7-field positional message.
	 */
	fill( message: Message ): void {
		this.counter++;
		const type = message[ TYPE ];
		const level = this.debugLevelRef.current;
		if ( level >= 2 ) {
			this._write( {
				kind: 'info',
				text: formatMessageEnvelope( message ),
			} );
		} else {
			if ( level >= 1 ) {
				this._write( {
					kind: 'info',
					text: buildDebugHeader1( message ),
				} );
			}
			const rendered = renderMessage( message );
			if ( rendered ) {
				this._write( {
					...rendered,
					text: rendered.text.replace( /\n+$/, '' ),
				} );
			}
		}
		// Replies publish now; floodable data frames coalesce to a frame.
		if ( has( type, TM_COMMAND ) ) {
			this._flushNow();
		} else {
			this._scheduleFlush();
		}
	}

	/**
	 * Queue one publish for the next frame, coalescing a burst of writes into a
	 * single flush. A no-op while a flush is already queued.
	 */
	_scheduleFlush(): void {
		if ( this._flushScheduled ) {
			return;
		}
		this._flushScheduled = true;
		this._flushHandle = this._schedule( () => {
			this._flushScheduled = false;
			this._flush();
		} );
	}

	/**
	 * Append a written text chunk as one `recv` entry per line — what the
	 * browser's `_stdout` stream hands over. A terminal takes bytes; the
	 * transcript takes lines, so this is where the two meet.
	 *
	 * @param text Chunk as written, trailing newline included; a value that is
	 *             not a string writes nothing.
	 */
	appendText( text: string ): void {
		if ( '' === text || 'string' !== typeof text ) {
			return;
		}
		const lines = text.split( '\n' );
		if ( '' === lines[ lines.length - 1 ] ) {
			lines.pop();
		}
		lines.forEach( ( line ) =>
			this._write( { kind: 'recv', text: line } )
		);
		this._flushNow();
	}

	/**
	 * Seed the transcript from a persisted snapshot — the console and the debug
	 * overlay both restore last session's lines this way. A stamped entry is
	 * taken as-is, one without a key is stamped, anything that is not a
	 * transcript line is dropped, and the oldest beyond TRANSCRIPT_MAX go.
	 *
	 * @param entries What storage held, oldest first; anything but an array
	 *                restores an empty transcript.
	 */
	restore( entries: unknown ): void {
		const list = Array.isArray( entries )
			? entries.filter( isTranscriptEntry )
			: [];
		this._resetRing();
		const start = Math.max( 0, list.length - TRANSCRIPT_MAX );
		for ( let i = start; i < list.length; i++ ) {
			const entry = list[ i ];
			this._writeRing(
				isStamped( entry ) ? entry : this._stamp( entry )
			);
		}
		this._cancelPendingFlush();
		this.setField( 'transcript', this._materialize() );
	}

	/**
	 * Empty the transcript — the REPL's `clear` builtin. Publishes a fresh empty
	 * array, which also clears the persisted snapshot through the subscriber.
	 */
	clear(): void {
		this._resetRing();
		this._droppedPending = 0;
		this._cancelPendingFlush();
		this.setField( 'transcript', [] );
	}

	/**
	 * Drop every buffered entry and the flood accounting that goes with it.
	 * Leaves the drop-notice rate limit alone — that paces notices, not lines.
	 */
	_resetRing(): void {
		this._ring = [];
		this._head = 0;
		this._count = 0;
		this._sinceFlush = 0;
	}

	/**
	 * A node owns its teardown: cancel any queued flush before unregistering, so
	 * a frame callback never fires against a node that has left the registry.
	 */
	removeNode(): void {
		this._cancelPendingFlush();
		super.removeNode();
	}

	/**
	 * Append a UI button's echo, but only while `debug_ui` is on — the one gate
	 * every button sending a command through `_ui` echoes through.
	 *
	 * @param entry Transcript entry, in the Dumper's own shape.
	 */
	appendUi( entry: TranscriptEntry ): void {
		if ( this.debugUi ) {
			this.append( entry );
		}
	}

	/**
	 * Append a locally-produced entry — the REPL's echo of a typed statement, or
	 * a local info/error line — and publish at once. These are user-driven and
	 * low-frequency, so they never need the frame coalescing `fill()` uses.
	 *
	 * @param entry Transcript entry: `text`, a `kind` selecting the line's style
	 *              ('sent', 'recv', 'info', 'error'), and an optional `prompt`
	 *              an echo renders ahead of its text.
	 */
	append( entry: TranscriptEntry ): void {
		this._write( entry );
		this._flushNow();
	}

	/**
	 * Buffer one entry into the ring in O(1) and count it toward this flush's
	 * flood accounting. The caller picks the flush cadence.
	 *
	 * @param entry Unstamped transcript entry.
	 */
	_write( entry: TranscriptEntry ): void {
		this._writeRing( this._stamp( entry ) );
		this._sinceFlush += 1;
	}

	/**
	 * Publish synchronously: supersede any queued frame flush and emit now.
	 */
	_flushNow(): void {
		this._cancelPendingFlush();
		this._flush();
	}

	/**
	 * Materialize the ring and publish it once. Writes past the ring cap since
	 * the previous flush are already gone; they are counted and announced as a
	 * single rate-limited drop notice rather than one line per loss.
	 */
	_flush(): void {
		const dropped = Math.max( 0, this._sinceFlush - TRANSCRIPT_MAX );
		this._sinceFlush = 0;
		if ( dropped > 0 ) {
			this._droppedPending += dropped;
			const now = Date.now();
			if ( now - this._lastDropNoticeAt >= DROP_NOTICE_INTERVAL_MS ) {
				this._writeRing(
					this._stamp( {
						kind: 'info',
						text: `… ${ this._droppedPending } lines dropped (console flooding)`,
					} )
				);
				this._droppedPending = 0;
				this._lastDropNoticeAt = now;
			}
		}
		this.setField( 'transcript', this._materialize() );
	}

	/**
	 * Stamp an entry with a timeline `ts` in seconds (an entry that already
	 * carries one keeps it) and a `key` that serves as the React list key.
	 *
	 * @param entry Unstamped transcript entry.
	 * @return A copy carrying `ts` and `key`.
	 */
	_stamp( entry: TranscriptEntry ): StampedEntry {
		return {
			...entry,
			ts: entry.ts ?? Date.now() / 1000,
			key: `${ Date.now() }-${ Math.random()
				.toString( 36 )
				.slice( 2, 7 ) }`,
		};
	}

	/**
	 * Write into the ring at the head, overwriting the oldest entry once full.
	 * O(1) — no shifting, which is what keeps per-message work constant.
	 *
	 * @param entry Stamped transcript entry.
	 */
	_writeRing( entry: StampedEntry ): void {
		this._ring[ this._head ] = entry;
		this._head = ( this._head + 1 ) % TRANSCRIPT_MAX;
		this._count = Math.min( this._count + 1, TRANSCRIPT_MAX );
	}

	/**
	 * Unroll the ring into a fresh array, oldest first. Fresh each flush so
	 * React sees a new identity and re-renders.
	 *
	 * @return The live transcript entries, oldest first.
	 */
	_materialize(): StampedEntry[] {
		const out = new Array( this._count );
		const start =
			( this._head - this._count + TRANSCRIPT_MAX ) % TRANSCRIPT_MAX;
		for ( let i = 0; i < this._count; i++ ) {
			out[ i ] = this._ring[ ( start + i ) % TRANSCRIPT_MAX ];
		}
		return out;
	}

	/**
	 * Drop a queued frame flush. Teardown, `clear`, `restore`, and every
	 * synchronous publish supersede it.
	 */
	_cancelPendingFlush(): void {
		if ( this._flushScheduled ) {
			if ( null !== this._flushHandle ) {
				this._cancelSchedule( this._flushHandle );
			}
			this._flushScheduled = false;
			this._flushHandle = null;
		}
	}

	/**
	 * Move the verbosity dial and publish it in one step, so the ref `fill()`
	 * reads and the React toggle that displays it can never disagree. Callers are
	 * the Shell's `debug_level` builtin and the overlay's mount, which publishes
	 * 0. A level outside the range is clamped rather than refused, because
	 * the Shell has already refused anything above MAX_DEBUG_LEVEL.
	 *
	 * @param level Requested level, clamped to 0..MAX_DEBUG_LEVEL.
	 */
	setDebugLevel( level: number ): void {
		this.debugLevelRef.current = Math.max(
			0,
			Math.min( MAX_DEBUG_LEVEL, level )
		);
		this.setState( 'debug_level', this.debugLevelRef.current );
	}

	/**
	 * Show or hide UI-button traffic, and publish the choice. The `_ui` relay
	 * copies a button's reply here, and `appendUi` echoes its command, only
	 * while this is on; the Shell's `debug_ui` builtin and a host's restore of a
	 * persisted choice are the callers.
	 *
	 * @param on True to show button commands and replies.
	 */
	setDebugUi( on: boolean ): void {
		this.debugUi = !! on;
		this.setState( 'debug_ui', this.debugUi ? 1 : 0 );
	}

	/**
	 * Console-palette entry. Hidden because the REPL graph wires this node
	 * itself, and its one dependency (`debugLevelRef`) is a programmatic
	 * assignment, so there is no positional config to round-trip.
	 *
	 * @return The node schema.
	 */
	static nodeSchema(): NodeSchemaRecord {
		return {
			category: 'Hidden',
			description: 'REPL transcript renderer (the `_output` node).',
			// The `_output` terminal renders to the transcript; never forwards.
			has_target: false,
			arguments: [],
			commands: [],
		};
	}
}
