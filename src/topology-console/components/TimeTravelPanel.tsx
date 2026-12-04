/**
 * TimeTravelPanel — read-and-drive view over a Consumer's offsetlog keyframes.
 * Reads `frames` ([{id,size}], oldest→newest by id) straight from the inspected
 * node's dump_metadata; no fetch, no request.
 *
 * Position is a CLIENT-SIDE model, but each piece is SEEDED from and RECONCILED to
 * a consumer-reported signal (dump_metadata) so the panel reflects the real
 * consumer and survives a remount — transport clicks drive it optimistically for
 * instant feedback, and the next poll's signal reconciles. Three pieces of state:
 *   - `paused`   — pause gates the whole transport. While !paused the only live
 *                  button is ⏸ Pause; the consumer is following the head and you can
 *                  only stop it. The metadata `paused` signal is the source of truth;
 *                  an `optimistic` override (null = defer to the signal) gives the
 *                  click instant feedback until the next signal reconciles it.
 *   - `atFrame`  — id | null. The keyframe the cursor is at-or-just-past — its
 *                  current checkpoint. While live it tracks the newest frame (the
 *                  cursor reads forward from its last checkpoint); seeked, it's the
 *                  keyframe scrubbed to. null only when there are no frames yet.
 *                  Seeded from / reconciled to `atFrameSignal`. An atFrame that ages
 *                  out of the retained window clamps to the newest frame.
 *   - `onFrame`  — whether the cursor sits EXACTLY on atFrame's committed position or
 *                  has advanced past it. Off the frame means between keyframes, so the
 *                  next rewind SNAPS onto atFrame rather than the one before it. Seeded
 *                  from / reconciled to `onFrameSignal`. A quiet live consumer is
 *                  onFrame (reads "on frame N"); an actively-reading one is off it.
 *
 * Selection is NEVER derived from the live source `cursor` — a frame id is its
 * OFFSETLOG segment id (monotonic, climbs forever), an independent number space
 * from `cursor.segment` (the SOURCE partition segment), so matching them only
 * coincides near zero. The live `cursor` ({segment,offset}) is DISPLAYED as the source
 * read position, nothing more.
 *
 * The transport bar drives the consumer's `:config` commands through the inspector's
 * invoke path via onTransport( verb, args ): pause / play / step send the
 * bare verb; rewind / fast-forward send seek_frame --segment=<id> for the snapped
 * keyframe (a paused keyframe scrub among the retained frames — there is no
 * fast-forward into the unknown).
 */

import { useEffect, useState } from '@wordpress/element';
import { __, sprintf } from '@wordpress/i18n';
import type { ReadPosition } from '../../runtime/log-position';
import type { Segment } from '../../shared/nodes/seekTracker';

/**
 * One offsetlog keyframe: a segment of the offsetlog, `id` its segment id and
 * `size` its byte count.
 */
type Keyframe = Required< Segment >;

/**
 * A consumer's read position in its SOURCE partition; the server always
 * sends both halves.
 */
type ConsumerCursor = Required< ReadPosition >;

/**
 * The consumer's live read position in the SOURCE partition, rendered as
 * `segment:offset`. Display only: a frame id is an OFFSETLOG segment id, a
 * separate number space, so selecting a keyframe by this segment would pick the
 * wrong one everywhere except near zero.
 *
 * @param props The read position.
 * @return The cursor row, or null when the consumer reported no cursor.
 */
function Cursor( {
	cursor,
}: {
	/** Read position. */
	cursor: ConsumerCursor | null;
} ) {
	if ( ! cursor ) {
		return null;
	}
	const { segment, offset } = cursor;
	return (
		<div className="topology-field-row">
			<span className="topology-field-row__key">
				{ __( 'cursor', 'newspack-nodes' ) }
			</span>
			<span className="newspack-nodes-stat-value is-accent topology-field-row__val topology-field-row__val--num">
				{ `${ segment }:${ offset }` }
			</span>
		</div>
	);
}

/**
 * The keyframe ruler: one marker per retained frame, spaced by INDEX rather than
 * by id or byte size. Ordinal spacing keeps every marker clickable-wide however
 * far the ids have climbed and however much retention has pruned; proportional
 * spacing would crush the markers toward one end as soon as the window skewed.
 * The selected marker carries `--current`, and `--stepped` as well once the
 * cursor has advanced past that keyframe.
 *
 * @param props The frames, the selected one, and whether the cursor is past it.
 * @return The ruler, or the empty state while nothing is retained.
 */
function Ruler( {
	frames,
	selectedFrameId,
	offFrame,
}: {
	/** Retained keyframes, oldest to newest by id. */
	frames: Keyframe[];
	/** Id of the keyframe the cursor is at-or-just-past. */
	selectedFrameId: number | null;
	/** The cursor has advanced past that keyframe. */
	offFrame: boolean;
} ) {
	if ( ! frames.length ) {
		return (
			<div className="newspack-nodes-empty-state topology-tt__empty">
				{ __( 'No keyframes yet.', 'newspack-nodes' ) }
			</div>
		);
	}
	const step = frames.length > 1 ? 100 / ( frames.length - 1 ) : 0;
	return (
		<div className="topology-tt__ruler">
			{ frames.map( ( f, i ) => {
				const isCurrent = f.id === selectedFrameId;
				const cls = [
					'topology-tt__marker',
					isCurrent && 'topology-tt__marker--current',
					isCurrent && offFrame && 'topology-tt__marker--stepped',
				]
					.filter( Boolean )
					.join( ' ' );
				return (
					<span
						key={ f.id }
						data-frame-id={ f.id }
						className={ cls }
						style={ { left: `${ i * step }%` } }
						title={ `frame segment ${ f.id } · ${ f.size } B` }
					/>
				);
			} ) }
		</div>
	);
}

/**
 * One transport-bar button. A gated-off button renders disabled rather than
 * hidden, so the five glyphs hold their positions as the gating changes and a
 * button never slides under the pointer between two clicks.
 *
 * @param props The button's name, face, state and action.
 * @return The button.
 */
function TransportButton( {
	label,
	glyph,
	disabled,
	onClick,
}: {
	/** Accessible name, also the tooltip. */
	label: string;
	/** Transport glyph shown as the button face. */
	glyph: string;
	/** Renders the button inert. */
	disabled: boolean;
	/** Runs the transport action. */
	onClick: () => void;
} ) {
	return (
		<button
			type="button"
			className="button button-small topology-tt__transport-btn"
			aria-label={ label }
			title={ label }
			disabled={ disabled }
			onClick={ onClick }
		>
			{ glyph }
		</button>
	);
}

/**
 * The cursor position in words, under the ruler. Three phrasings, because how
 * tightly the position can be bracketed differs: on a keyframe it is exact;
 * paused between two retained keyframes it is bounded on both sides; live it is
 * bounded below only, since the consumer is moving and the frame ahead of it
 * does not exist yet.
 *
 * @param args Position pieces.
 * @return The translated label.
 */
function positionLabel( {
	onFrame,
	paused,
	selectedFrameId,
	nextId,
}: {
	/** The cursor sits exactly on the selected keyframe. */
	onFrame: boolean;
	/** The consumer is held rather than following the head. */
	paused: boolean;
	/** Id of the keyframe the cursor is at-or-just-past. */
	selectedFrameId: number;
	/** Id of the next retained keyframe; null at the newest. */
	nextId: number | null;
} ) {
	if ( onFrame ) {
		return sprintf(
			// translators: %d is an offsetlog frame id.
			__( 'on frame %d', 'newspack-nodes' ),
			selectedFrameId
		);
	}
	// Off-frame: paused reads "between X and Y", live reads "after X".
	if ( paused && null !== nextId ) {
		return sprintf(
			// translators: %1$d and %2$d are adjacent offsetlog frame ids.
			__( 'between frame %1$d and %2$d', 'newspack-nodes' ),
			selectedFrameId,
			nextId
		);
	}
	return sprintf(
		// translators: %d is an offsetlog frame id.
		__( 'after frame %d', 'newspack-nodes' ),
		selectedFrameId
	);
}

/**
 * Keyframe ruler plus transport bar for the inspected Consumer.
 *
 * Every signal prop is what the consumer last reported through `dump_metadata`;
 * the panel seeds its client-side position from them and reconciles on each
 * poll, so a click reads instantly and a remount lands where the consumer is.
 *
 * @param props The consumer's reported signals, and the transport.
 * @return The Time Travel panel.
 */
export default function TimeTravelPanel( {
	frames = [],
	cursor = null,
	paused: pausedSignal = false,
	atFrameSignal = null,
	onFrameSignal = false,
	onTransport,
}: {
	/** Offsetlog keyframes, oldest to newest by id. */
	frames?: Keyframe[];
	/**
	 * Read position in the SOURCE partition — displayed only, never used to
	 * pick a keyframe.
	 */
	cursor?: ConsumerCursor | null;
	/**
	 * Consumer-reported pause signal. While false the consumer follows the
	 * head and only Pause is live.
	 */
	paused?: boolean;
	/**
	 * Consumer-reported keyframe id the cursor is at-or-just-past; null when
	 * there are no retained frames.
	 */
	atFrameSignal?: number | null;
	/**
	 * Consumer-reported flag: the cursor sits exactly on that keyframe rather
	 * than past it.
	 */
	onFrameSignal?: boolean;
	/**
	 * Drives the consumer's `:config` commands through the inspector's invoke
	 * path.
	 */
	onTransport?: ( verb: string, args: string[] ) => void;
} ) {
	// Optimistic override: null defers to metadata; bool = instant feedback.
	const [ optimistic, setOptimistic ] = useState< boolean | null >( null );
	useEffect( () => setOptimistic( null ), [ pausedSignal ] );
	const paused = null !== optimistic ? optimistic : !! pausedSignal;
	// Seed from consumer signals; clicks drive optimistically, polls reconcile.
	const [ atFrame, setAtFrame ] = useState( atFrameSignal );
	const [ onFrame, setOnFrame ] = useState( onFrameSignal );
	useEffect( () => setAtFrame( atFrameSignal ), [ atFrameSignal ] );
	useEffect( () => setOnFrame( onFrameSignal ), [ onFrameSignal ] );

	const newestId = frames.length ? frames[ frames.length - 1 ].id : null;
	// An atFrame aged out of the retained window clamps to the newest frame.
	const selectedFrameId = frames.some( ( f ) => f.id === atFrame )
		? atFrame
		: newestId;

	const currentIdx = frames.findIndex( ( f ) => f.id === selectedFrameId );
	const nextId =
		currentIdx >= 0 && currentIdx < frames.length - 1
			? frames[ currentIdx + 1 ].id
			: null;
	const onOldest = currentIdx <= 0;
	const onNewest = null === nextId;

	// Enable/disable: pause gates everything. While !paused only Pause is live.
	const canPause = ! paused;
	const canPlay = paused;
	const canStep = paused;
	// Rewind needs an earlier landing point; oldest on-frame has none.
	const canRewind = paused && frames.length > 0 && ! ( onFrame && onOldest );
	// Fast-forward walks retained keyframes ahead of atFrame — never newest.
	const canForward = paused && ! onNewest;

	const seekTo = ( id: number | null ) => {
		if ( null === id ) {
			throw new Error( 'TimeTravelPanel: seek frame missing' );
		}
		setAtFrame( id );
		setOnFrame( true );
		if ( onTransport ) {
			onTransport( 'seek_frame', [ `--segment=${ id }` ] );
		}
	};

	const rewind = () => {
		if ( ! canRewind ) {
			return;
		}
		if ( ! onFrame ) {
			seekTo( selectedFrameId ); // snap onto the current keyframe
		} else {
			seekTo( frames[ currentIdx - 1 ].id ); // previous keyframe
		}
	};

	const forward = () => {
		if ( ! canForward ) {
			return;
		}
		seekTo( nextId );
	};

	const step = () => {
		if ( ! canStep ) {
			return;
		}
		setOnFrame( false ); // optimistic: the cursor advances off the frame
		if ( onTransport ) {
			onTransport( 'step', [] );
		}
	};

	const pause = () => {
		if ( ! canPause ) {
			return;
		}
		setOptimistic( true ); // instant feedback; leave the position untouched
		if ( onTransport ) {
			onTransport( 'pause', [] );
		}
	};

	const play = () => {
		if ( ! canPlay ) {
			return;
		}
		setOptimistic( false ); // resume following head; next signal reconciles
		if ( onTransport ) {
			onTransport( 'play', [] );
		}
	};

	return (
		<div className="topology-tt">
			<Cursor cursor={ cursor } />
			<Ruler
				frames={ frames }
				selectedFrameId={ selectedFrameId }
				offFrame={ ! onFrame }
			/>
			{ null !== selectedFrameId && (
				<div className="topology-tt__position">
					{ positionLabel( {
						onFrame,
						paused,
						selectedFrameId,
						nextId,
					} ) }
				</div>
			) }
			<div className="topology-tt__transport">
				<TransportButton
					label={ __( 'Rewind to previous frame', 'newspack-nodes' ) }
					glyph="⏮"
					disabled={ ! canRewind }
					onClick={ rewind }
				/>
				<TransportButton
					label={ __( 'Pause', 'newspack-nodes' ) }
					glyph="⏸"
					disabled={ ! canPause }
					onClick={ pause }
				/>
				<TransportButton
					label={ __( 'Step one message', 'newspack-nodes' ) }
					glyph="▌▶"
					disabled={ ! canStep }
					onClick={ step }
				/>
				<TransportButton
					label={ __( 'Play', 'newspack-nodes' ) }
					glyph="▶"
					disabled={ ! canPlay }
					onClick={ play }
				/>
				<TransportButton
					label={ __(
						'Fast-forward to next frame',
						'newspack-nodes'
					) }
					glyph="⏭"
					disabled={ ! canForward }
					onClick={ forward }
				/>
			</div>
		</div>
	);
}
