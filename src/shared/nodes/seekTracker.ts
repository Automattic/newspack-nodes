/**
 * The node-side seek and position tracking behind every log-stream view node.
 *
 * A view node streaming a segmented log owes its UI two feedback signals as
 * records arrive: which segment the last record came FROM, which the rail
 * highlights, and whether a replay has caught up to the live tail, which flips
 * the view from Replay back to Live. Both derive from each record's
 * `segment:offset:length` ID breadcrumb, and this module owns that derivation so
 * the Log Viewer and the ELN Request / Error Log view nodes share ONE implementation instead of three.
 *
 * `SeekTracker` is deliberately not a React hook. It is plain node-side state,
 * and the view node keeps ownership of publishing: `track()` reports whether
 * anything the view publishes changed, so the view publishes on change instead
 * of once per record.
 */

import { parseCrumb } from '../../runtime/log-position';
import { isRecord, optionalIs } from '../../runtime/message';

/** The mode value for a view tailing the live head. */
export const LIVE = 'live';

/**
 * The mode value for a view replaying history, held until a record reaches the
 * boundary `browse()` captured.
 */
export const REPLAY = 'replay';

/** One segment of a source's footprint (`dump_log.segments`). */
export interface Segment {
	/** The segment id, a file source's inode. */
	id?: number;
	/** Its byte size. */
	size?: number;
}

/**
 * A control `LogStreamViewNode._control()` applies: `action` picks it, and the
 * rest are that control's arguments.
 */
export interface StreamControl {
	action?: string;
	/** `pause`: whether to hold the stream. */
	paused?: boolean;
	/** `step`: the records to let through. */
	frames?: number;
	/** `connection`: whether the transport is down. */
	connectionError?: boolean;
	/** `browse`: the source's footprint. */
	segments?: Segment[];
	/** `filter`: the text a row must hold. */
	term?: string;
	/** `select`: the partition directory, `''` for a glob. */
	dir?: string;
	/** `select`: the log a Log Viewer tails. */
	log?: string;
}

/**
 * Whether a value is a control `LogStreamViewNode._control()` applies: each
 * field it carries has the type `StreamControl` declares.
 *
 * @param value A control message's VALUE.
 * @return True for a stream control.
 */
export function isStreamControl( value: unknown ): value is StreamControl {
	if ( ! isRecord( value ) ) {
		return false;
	}
	const { segments } = value;
	return (
		optionalIs( value.action, 'string' ) &&
		optionalIs( value.paused, 'boolean' ) &&
		optionalIs( value.frames, 'number' ) &&
		optionalIs( value.connectionError, 'boolean' ) &&
		optionalIs( value.term, 'string' ) &&
		optionalIs( value.dir, 'string' ) &&
		optionalIs( value.log, 'string' ) &&
		( undefined === segments ||
			( Array.isArray( segments ) && segments.every( isSegment ) ) )
	);
}

/**
 * @param value A footprint entry.
 * @return Whether it is a `Segment`.
 */
export function isSegment( value: unknown ): value is Segment {
	return (
		isRecord( value ) &&
		optionalIs( value.id, 'number' ) &&
		optionalIs( value.size, 'number' )
	);
}

/**
 * Derive the whole `browse` control for a source, in the shape
 * `LogStreamViewNode._control()` accepts: the source's footprint, from which
 * `SeekTracker.browse()` reads the boundary — the newest segment, its byte
 * size, and every segment id listed, which a replayed record must leave or
 * reach the end of to count as caught up. A file source lists itself as one
 * segment, its inode at the file's size, which is the slot a Tail over the
 * file stamps its breadcrumbs with.
 *
 * This builder is where a footprint is validated, because the view applies
 * the control from `fill()`, where a throw would go uncaught.
 *
 * @param  source          The source row.
 * @param  source.segments Segment list.
 * @return A `browse` control, or `follow` when the segments carry no numeric
 *   id, so there is no boundary to catch up to.
 * @throws {TypeError} When the newest segment carries no numeric size: the
 *   boundary offset IS the catch-up test, so a guessed 0 would flip the replay
 *   to live on its first record.
 */
export function browseControl( {
	segments = [],
}: {
	segments?: Segment[];
} ): Pick< StreamControl, 'action' | 'segments' > {
	const boundary = endPosition( segments );
	if ( null === boundary ) {
		return { action: 'follow' };
	}
	if ( 'number' !== typeof boundary.offset ) {
		throw new TypeError(
			`segment ${ boundary.segment } carries no numeric size`
		);
	}
	return { action: 'browse', segments };
}

/**
 * The live boundary a replay must reach to be "caught up": the newest segment's
 * id and its byte size, from a segment list (`dump_log.segments`). Null when
 * the segments carry no numeric id.
 *
 * Module-private: `browseControl()` validates through it, and
 * `SeekTracker.browse()` reads the boundary of the control it built.
 *
 * @param segments The `{id, size}` segments.
 * @return The boundary, or null; the offset is the newest segment's size as
 *   listed.
 */
function endPosition(
	segments: Segment[]
): { segment: number; offset: number | undefined } | null {
	let newest: { segment: number; offset: number | undefined } | null = null;
	for ( const s of segments ) {
		if (
			'number' === typeof s?.id &&
			( null === newest || s.id > newest.segment )
		) {
			newest = { segment: s.id, offset: s.size };
		}
	}
	return newest;
}

/**
 * The seek state one log-stream view node keeps: the segment the last record
 * arrived from, and whether a replay has caught up to the live tail.
 *
 * A view node composes one (`this.seek = new SeekTracker()`) and drives
 * `track()` from `fill()`. `mode` holds `LIVE` or `REPLAY`; `browse()`,
 * `follow()` and `select()` move between them, and `track()` leaves replay on
 * its own once a record reaches the captured boundary.
 */
export class SeekTracker {
	declare mode: typeof LIVE | typeof REPLAY;

	declare lastReceivedSegment: number | null;

	declare endSegment: number | null;

	declare endOffset: number;

	declare knownSegments: Set< number >;

	/**
	 * Start live at the head, with no received segment and no catch-up boundary.
	 */
	constructor() {
		this.select();
	}

	/**
	 * Reset for a fresh subscription: live from a clean slate. Unlike `follow()`,
	 * this also forgets the last received segment, so the rail highlight clears.
	 */
	select(): void {
		this.follow();
		this.lastReceivedSegment = null;
	}

	/**
	 * Record where one arriving record sits, from its `segment:offset:length` ID
	 * breadcrumb, and leave replay once that position reaches the boundary
	 * `browse()` captured. An ID in any other shape carries no position and
	 * changes nothing.
	 *
	 * @param id The record's Message ID; a non-breadcrumb ID is ignored.
	 * @return True when the received segment changed or the mode flipped,
	 *   which is the caller's publish-on-change gate.
	 */
	track( id: unknown ): boolean {
		const crumb = parseCrumb( id );
		if ( ! crumb ) {
			return false;
		}
		const segment = crumb.segment;
		const offsetEnd = crumb.offset + crumb.length;
		const segmentChanged = segment !== this.lastReceivedSegment;
		this.lastReceivedSegment = segment;
		// At or past the seek boundary, the record is live tail: go live.
		let modeChanged = false;
		if ( REPLAY === this.mode && this._caughtUp( segment, offsetEnd ) ) {
			this.follow();
			modeChanged = true;
		}
		return segmentChanged || modeChanged;
	}

	/**
	 * Return to the live tail, dropping the catch-up boundary. The last received
	 * segment survives, so the rail highlight stays where the records are.
	 *
	 * This method is the ONE cleared shape: `select()` is this plus forgetting
	 * the breadcrumb, the constructor is `select()`, and `track()`'s flip out of
	 * replay calls it. Four hand-maintained copies would leave a new field out of
	 * three of them.
	 */
	follow(): void {
		this.mode = LIVE;
		this.endSegment = null;
		this.endOffset = 0;
		this.knownSegments = new Set();
	}

	/**
	 * Whether a replayed record has reached the boundary captured at `browse()`:
	 * it comes from a segment the footprint did not list, which is a newer one
	 * or a file's next generation, since ids do not order a file's inodes; or
	 * it reaches the end segment's captured size.
	 *
	 * @param segment   The record's segment id (a file source's inode).
	 * @param offsetEnd The record's end byte, `offset + length`.
	 * @return True once the record is at or past the live boundary.
	 */
	_caughtUp( segment: number, offsetEnd: number ): boolean {
		return (
			null !== this.endSegment &&
			( ! this.knownSegments.has( segment ) ||
				( segment === this.endSegment && offsetEnd >= this.endOffset ) )
		);
	}

	/**
	 * Enter replay, capturing the boundary a replayed record must reach to count
	 * as caught up, read once from the footprint: every segment id it lists, the
	 * newest of which is the end segment, and that segment's byte size — for a
	 * file source its inode and its size. A footprint without a segment enters
	 * a replay that never auto-flips, leaving the flip to the caller.
	 *
	 * @param segments The validated footprint.
	 */
	browse( segments: Segment[] = [] ): void {
		const boundary = endPosition( segments );
		this.mode = REPLAY;
		// Pre-seek breadcrumb is stale: highlight falls to the clicked item.
		this.lastReceivedSegment = null;
		this.endSegment = boundary?.segment ?? null;
		this.endOffset = boundary?.offset ?? 0;
		this.knownSegments = new Set(
			segments
				.map( ( s ) => s?.id )
				.filter( ( id ) => 'number' === typeof id )
		);
	}
}
