/**
 * The browse model the log-stream dashboards share, expressed as the SSE
 * `positions` seed their transport already carries. Every log browses
 * segments: a file source is one, its inode at the file's size.
 *
 * A seek needs no transport of its own.
 * `RemoteLink.attachView( <sub>, <target>, positions )` puts the seed on the
 * stream URL as `&positions=`, the controller narrows each entry through
 * `SSE_Out::position_arg`, and the Consumer opens there through
 * `next_offset()`. Four seeds cover every control:
 *
 * - Live and follow attach their view with `null` positions, which `seekMap()`
 *   states as the tail sentinel, `SEEK_END`.
 * - Browsing a segment sends `{ [sub]: { segment, offset: 0 } }`. For a file
 *   source the segment slot holds the file's inode.
 * - An offset jump sends that same pair carrying the offset that was typed.
 * - Replay sends `{ [sub]: 'start' }`, the token the server resolves to the
 *   earliest retained record.
 *
 * The rail rides `dump_log`, so browsing costs no command of its own.
 *
 * `useSegmentBrowse`, at the foot of the file, composes all of this into the
 * one controller a dashboard mounts: rail maintenance, the seek handlers, and
 * the rail itself.
 */

import {
	useState,
	useEffect,
	useCallback,
	useMemo,
	useRef,
} from '@wordpress/element';
import { __, sprintf } from '@wordpress/i18n';
import type { ReactElement } from 'react';

import LogBrowser from '../components/LogBrowser';
import { formatBytes } from '../utils/formatters';
import parseOffsetJump from '../utils/parseOffsetJump';
import { formatPosition } from '../../runtime/log-position';
import type { PositionSeed, ReadPosition } from '../../runtime/log-position';
import { isRecord } from '../../runtime/message';
import type { RemoteLinkNode } from '../../runtime/remote-link-node';
import { isSegment } from '../nodes/seekTracker';
import type { Segment } from '../nodes/seekTracker';
import useRouterTick from './useRouterTick';
import { useCommandOnce } from './useCommandOnce';
import type { SourceRow, StreamGraph } from './useStreamGraph';

/**
 * The one thing `stepPosition` asks of a RemoteLink — where its stream has
 * read to — named so a caller holding any cursor source can supply it.
 */
type CursorSource = Pick< RemoteLinkNode, 'cursor' >;

/** The substrate service CI that catalogs and reads the on-disk logs. */
export const RAW_LOGS_CI = 'raw-logs';

/**
 * How often the rail re-catalogs, in milliseconds. Segments rotate and grow
 * under a dashboard left open, so a rail that is never refreshed lists the
 * past.
 */
const SEGMENTS_REFRESH_MS = 10000;

/** A rail with nothing to re-catalog still needs a callable for the tick. */
const NOOP = () => {};

/** One array, so "no segments" is the same value every render. */
const NO_SEGMENTS: Segment[] = [];

/** One object, so an empty footprint keeps its identity across renders. */
const NO_FOOTPRINT: SourceRow = { segments: NO_SEGMENTS };

/**
 * The live-tail positions: none at all. Sending no position for a
 * subscription is what makes the server default its seek to 'end'.
 *
 * @return Always null — the absent seek IS the tail.
 */
function tailPositions(): null {
	return null;
}

/**
 * Seek a subscription to the head of one concrete segment.
 *
 * @param sub       The subscription (partition dir or log-source name).
 * @param segmentId The segment to open; a file source's inode.
 * @return Positions keyed by
 *   subscription, holding a `{segment, offset}` seek.
 */
export function segmentPositions(
	sub: string,
	segmentId: number
): Record< string, Required< ReadPosition > > {
	return { [ sub ]: { segment: segmentId, offset: 0 } };
}

/**
 * Seek a subscription to the earliest retained record, through the 'start'
 * token the server resolves for itself. The token beats naming the oldest
 * segment: retention can drop that segment between the catalog reply and the
 * seek, and 'start' is resolved at the moment the reader opens.
 *
 * @param sub The subscription (partition dir or log-source name).
 * @return Positions keyed by subscription, holding the
 *   'start' token.
 */
export function replayPositions( sub: string ): Record< string, string > {
	return { [ sub ]: 'start' };
}

/**
 * The read-command position a Step should ask for: the pending seek if there is
 * one, else wherever the live stream left off. A token ('start' from Replay)
 * rides through verbatim, because the read commands speak the same position
 * vocabulary as the seek transport; an explicit cursor formats as
 * `<segment>:<offset>`, or `:<offset>` when the generation is unknown.
 *
 * @param link      The RemoteLink, for the cursor its stream has reached.
 * @param sub       The subscription being stepped.
 * @param positions The pending target's positions, if any.
 * @return The position argument, or null when there is no cursor, or a seek
 *   sentinel stands pending.
 */
export function stepPosition(
	link: CursorSource,
	sub: string,
	positions?: PositionSeed | null
): string | null {
	const cursor = positions?.[ sub ] ?? link.cursor( sub );
	if ( 'string' === typeof cursor ) {
		return cursor;
	}
	if ( cursor && 'object' === typeof cursor ) {
		return formatPosition( cursor.segment ?? null, cursor.offset, null );
	}
	return null;
}

/**
 * The clicked-segment state, plus the actions that move it. Each action RETURNS
 * the SSE positions seed it just selected, because every caller needs that seed
 * in the same tick to hand to `seek()`; derived state arrives a render too late.
 *
 * The displayed Live/Replay mode belongs to the VIEW (`SeekTracker.mode`), not
 * this hook — one concept, one state machine.
 *
 * @param sub The subscription (partition dir or log-source name).
 * @return The clicked segment and the three actions, each returning its seed.
 */
export default function useLogPositions( sub: string ) {
	// A number seeks that segment; 'start' replays; null tails.
	const [ segmentId, setSegmentId ] = useState< number | string | null >(
		null
	);

	// Switching subscriptions drops any browse cursor back to the live tail.
	useEffect( () => {
		setSegmentId( null );
	}, [ sub ] );

	const follow = useCallback( () => {
		setSegmentId( null );
		return tailPositions();
	}, [] );

	const browseSegment = useCallback(
		( id: number ) => {
			setSegmentId( id );
			return segmentPositions( sub, id );
		},
		[ sub ]
	);

	const replay = useCallback( () => {
		setSegmentId( 'start' );
		return replayPositions( sub );
	}, [ sub ] );

	return { segmentId, follow, browseSegment, replay };
}

/**
 * One log's footprint, resolved from `dump_log` and re-resolvable on demand —
 * the `source` half of `useSegmentBrowse`. `segments` is the rail and the
 * replay boundary alike; a file source lists itself as one segment.
 *
 * The answer NAMES the dir it is about, so a selection that moved on while the
 * reply was in flight is dropped without a cancellation flag (ADR-7).
 *
 * @param o Rail inputs.
 * @return The source row for `useSegmentBrowse`, and the re-catalog its rail
 *   timer drives.
 */
export function useLogStatusSegments( {
	sub,
	scope,
	graph,
}: {
	/** The partition dir or `sources:<name>`; '' empties the rail and asks nothing. */
	sub: string;
	/** Names this read's own nodes. */
	scope: string;
	/** The `useStreamGraph` handle the rail browses, whose group's Tap `dump_log` passes. */
	graph: Pick< StreamGraph, 'group' >;
} ): { source: SourceRow; refresh: () => void } {
	const [ footprint, setFootprint ] = useState( NO_FOOTPRINT );
	const subRef = useRef( sub );
	subRef.current = sub;

	const { run } = useCommandOnce( {
		group: groupOf( graph, 'useLogStatusSegments' ),
		ci: RAW_LOGS_CI,
		command: 'dump_log',
		scope,
		retry: true,
		onDone: ( { result, subject } ) => {
			if ( subRef.current === subject ) {
				setFootprint( {
					segments:
						isRecord( result ) && Array.isArray( result.segments )
							? result.segments.filter( isSegment )
							: NO_SEGMENTS,
				} );
			}
		},
	} );

	const refresh = useCallback( () => {
		if ( subRef.current ) {
			run( [ subRef.current ] );
		}
	}, [ run ] );

	useEffect( () => {
		// The previous log's footprint is not this one's boundary.
		setFootprint( NO_FOOTPRINT );
		if ( sub ) {
			refresh();
		}
	}, [ sub, refresh ] );

	return { source: footprint, refresh };
}

/**
 * Whether the catalog names a segment's id and size, which the rail draws and
 * seeks by; one it does not is left off the rail.
 *
 * @param s A cataloged segment.
 * @return Whether the rail can draw it.
 */
const isDrawn = ( s: Segment ): s is Required< Segment > =>
	'number' === typeof s.id && 'number' === typeof s.size;

/**
 * The group a graph's own reads pass, which a plain tail may leave unnamed.
 *
 * @param  graph  The graph read through.
 * @param  reader The hook reading, for the refusal.
 * @return The group.
 * @throws {Error} When the graph names no group.
 */
export function groupOf(
	graph: Pick< StreamGraph, 'group' >,
	reader: string
): string {
	if ( ! graph.group ) {
		throw new Error( `${ reader }: the graph names no group` );
	}
	return graph.group;
}

/**
 * The whole browse controller for a segmented stream: it keeps the rail fresh,
 * turns Live / Replay / segment-click / offset-jump into `seek()` calls, and
 * renders the rail. The source row comes from `useLogStatusSegments`, which
 * fetches `dump_log` for the selected log.
 *
 * Every seek that STATES positions carries the source row, because the
 * `browse` control carries its segments, out of which `SeekTracker.browse()`
 * reads the replay boundary. A follow
 * states no positions and needs no row.
 *
 * @param o Controller inputs.
 * @return The offset-input handler, answering why it refuses a jump, and the
 *   rail, one object until one of them moves.
 */
export function useSegmentBrowse( {
	sub,
	source,
	refresh,
	railName,
	mode,
	lastReceivedSegment,
	seek,
	setPaused,
	step,
}: {
	/** The subscription; '' disarms the rail. */
	sub: string;
	/** The source row. */
	source: SourceRow;
	/**
	 * Re-catalog the rail, for a source whose segment list is not itself
	 * polled. Omit it and the hook arms no rail timer.
	 */
	refresh?: () => void;
	/** Timer node name for the refresh tick; only a rail with a `refresh` arms one. */
	railName?: string;
	/** The view's mode, as displayed. */
	mode: 'live' | 'replay';
	/** Segment the last record arrived from. */
	lastReceivedSegment: number | null;
	/** Moves the stream, and tells the view. */
	seek: StreamGraph[ 'seek' ];
	/** Pause the stream for time travel. */
	setPaused: ( paused: boolean ) => void;
	/** Deliver one record while paused. */
	step: () => void;
} ): { jump: ( text: string ) => string | null; sidebar: ReactElement } {
	const segments = source.segments ?? NO_SEGMENTS;
	const rail = useMemo(
		() =>
			segments.every( isDrawn ) ? segments : segments.filter( isDrawn ),
		[ segments ]
	);
	const { segmentId, follow, browseSegment, replay } = useLogPositions( sub );

	useRouterTick( {
		name: railName ?? 'log-rail:timer',
		onTick: refresh ?? NOOP,
		intervalMs: SEGMENTS_REFRESH_MS,
		enabled: Boolean( sub ) && Boolean( refresh ),
	} );

	// An unknown segment means rotation; re-catalog once, never in a loop.
	const staleSegmentRef = useRef< number | null >( null );
	useEffect( () => {
		if (
			! refresh ||
			null === lastReceivedSegment ||
			staleSegmentRef.current === lastReceivedSegment ||
			0 === segments.length ||
			segments.some( ( s ) => s.id === lastReceivedSegment )
		) {
			return;
		}
		staleSegmentRef.current = lastReceivedSegment;
		refresh?.();
	}, [ lastReceivedSegment, segments, refresh ] );

	// An empty `sub` would point the stream at an empty subscription.
	const seekWithin = useCallback(
		( positions: PositionSeed | null, row?: SourceRow ) =>
			sub && seek( sub, positions, row ),
		[ sub, seek ]
	);

	// Time-travel: a past segment pauses; Step walks it, Play streams.
	const handleBrowseSegment = useCallback(
		( segment: Required< Segment > ) => {
			if ( ! sub ) {
				return;
			}
			setPaused( true );
			seekWithin( browseSegment( segment.id ), source );
		},
		[ sub, setPaused, seekWithin, browseSegment, source ]
	);

	// A full ID or a bare offset pauses and steps that one message.
	const jump = useCallback(
		( text: string ) => {
			if ( ! sub ) {
				return __( 'Pick a source to jump within.', 'newspack-nodes' );
			}
			const position = parseOffsetJump(
				text,
				lastReceivedSegment ??
					( 'number' === typeof segmentId ? segmentId : null )
			);
			if ( ! position ) {
				return __(
					'Nothing to jump to: paste a message ID (seg:offset:len), or a bare offset once a segment is streaming.',
					'newspack-nodes'
				);
			}
			setPaused( true );
			// browseSegment lights the rail; the jump carries its own offset.
			browseSegment( position.segment );
			seekWithin( { [ sub ]: position }, source );
			step();
			return null;
		},
		[
			sub,
			lastReceivedSegment,
			segmentId,
			setPaused,
			browseSegment,
			seekWithin,
			source,
			step,
		]
	);

	const sidebar = useMemo(
		() => (
			<LogBrowser
				mode={ mode }
				onFollow={ () => seekWithin( follow() ) }
				onReplay={ () => seekWithin( replay(), source ) }
				items={ rail }
				selectedKey={ segmentId }
				activeKey={ lastReceivedSegment }
				onSelectItem={ handleBrowseSegment }
				itemKey={ ( s ) => s.id }
				itemLabel={ ( s ) =>
					sprintf(
						// translators: %d: log segment number.
						__( 'Segment %d', 'newspack-nodes' ),
						s.id
					)
				}
				itemMeta={ ( s ) => formatBytes( s.size ) }
				title={ __( 'Segments', 'newspack-nodes' ) }
				emptyLabel={ __( 'No segments', 'newspack-nodes' ) }
			/>
		),
		[
			mode,
			seekWithin,
			follow,
			replay,
			source,
			rail,
			segmentId,
			lastReceivedSegment,
			handleBrowseSegment,
		]
	);

	return useMemo( () => ( { jump, sidebar } ), [ jump, sidebar ] );
}
