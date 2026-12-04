/**
 * Draws a topology's node/log tree: what each worker is doing, and how far
 * behind each log's readers are.
 *
 * `topologyGraph.buildTopologySections` builds the entity tree; this component
 * renders one entity of it and recurses into that entity's children, so
 * `TopologySection`'s call on a root paints the whole subtree. A `node` entity
 * draws a status strip of per-partition worker pills. A `log` entity draws one
 * row per partition, carrying that partition's write rate and its segment
 * bars, one `SegmentBar` each.
 *
 * The caller owns the fold state and passes it in as a `collapsed` Set plus an
 * `onToggle` callback. Overview keeps ONE Set across every topology and
 * persists it, so fold state has to outlive any tree rendered here.
 */

import {
	memo,
	useCallback,
	useEffect,
	useRef,
	useState,
} from '@wordpress/element';
import { __ } from '@wordpress/i18n';
import { SegmentBar, segmentRegions } from './SegmentBar';
import {
	formatByteRate,
	formatBytes,
	formatEta,
} from '@newspack-nodes/shared/utils/formatters';
import type { ComponentProps } from 'react';
import type { Segment } from './SegmentBar';
import type { LogEntity, NodeEntity, TreeEntityModel } from './topologyGraph';
import type { WorkerStatusModel } from './nodes/worker-status-transform-node';

/**
 * The slices of the worker-status model a log's rows draw from, all keyed by
 * the CONCRETE partition name (`firehose.p0`) that `reconstructWorkers`
 * records against, never the logical name the entity displays.
 */
interface LogSlices {
	/** Bytes written per second. */
	writeRates: WorkerStatusModel[ 'writeRates' ];
	/**
	 * Fleet-wide segment size in bytes, scaling the bars of a log that
	 * declares none of its own.
	 */
	segmentSize: number;
	/**
	 * The prior snapshot's segment ids; a segment missing from it animates
	 * in. A fresh object each poll, and missing a partition when the
	 * transform holds no baseline for it.
	 */
	prevSegments: WorkerStatusModel[ 'prevSegments' ];
	/**
	 * This poll's departed segments, drawn until they finish animating out.
	 */
	removingSegments: WorkerStatusModel[ 'removingSegments' ];
}

/** Props for the status strip of a `node` entity. */
interface NodeRowProps {
	/**
	 * A `node` entity from `buildTopologySections`, its `workers` array
	 * already narrowed to the rows this branch owns. Dead partitions are among
	 * them, and a row that a consumer probe never reached carries no
	 * `read_rate`, which reads as 0 B/s.
	 */
	entity: NodeEntity;
}

/**
 * The status strip of a `node` entity: one pill per partition, carrying that
 * worker's read rate, its backlog and ETA once it falls behind, and a marker
 * while a restart is pending.
 *
 * The pills sort by partition number so the strip reads P0, P1, … whatever
 * order the worker rows arrive in.
 *
 * The rate comes off the worker row itself. The model's `byteRates` map is
 * keyed by READER id, which a tree entity never carries, so reading the rate
 * there would mean rebuilding a key the row already answers.
 *
 * A pill flags its own trouble through three modifier classes the stylesheet
 * colors: `stopped` strikes a non-live rate through, a backlog past 1 MB adds `warning`,
 * and a read rate of zero adds `stalled` to the ETA.
 */
const NodeRow = memo( function NodeRow( { entity }: NodeRowProps ) {
	const sorted = [ ...entity.workers ].sort(
		( a, b ) => a.partition - b.partition
	);
	return (
		<span className="tree-node-row">
			{ sorted.map( ( wkr ) => {
				const rate = wkr.read_rate ?? 0;
				// An unmeasured backlog draws none.
				const behind = wkr.behind ?? 0;
				return (
					<span key={ wkr.partition } className="connector-partition">
						<span
							className={ `newspack-nodes-status-badge worker-status-badge compact ${ wkr.state }` }
						>
							P{ wkr.partition }
						</span>
						<span
							className={ `connector-rate ${
								'live' === wkr.state ? '' : 'stopped'
							}` }
						>
							R { formatByteRate( rate ) }
						</span>
						{ behind > 0 && (
							<span
								className={ `connector-behind ${
									behind > 1024 * 1024 ? 'warning' : ''
								}` }
							>
								{ formatBytes( behind ) }
							</span>
						) }
						{ behind > 0 && (
							<span
								className={ `connector-eta ${
									! rate || rate <= 0 ? 'stalled' : ''
								}` }
							>
								{ formatEta( behind, rate ) }
							</span>
						) }
						{ wkr.restart_pending && (
							<span
								className="connector-restart-pending"
								title={ __(
									'Restart pending',
									'newspack-nodes'
								) }
							>
								⟳
							</span>
						) }
					</span>
				);
			} ) }
		</span>
	);
} );

/** Props for the per-partition rows of a `log` entity. */
interface LogRowsProps extends LogSlices {
	/**
	 * A `log` entity from `buildTopologySections`; its `partitions` array
	 * holds one entry per concrete catalog partition, and `hasCursor` says
	 * whether any reader reported a position. The flag is OR'd across the
	 * partitions, so a partition without a consumer still draws gray bars.
	 */
	entity: LogEntity;
}

/** What one bar last drew: its size, and its regions as one comparable key. */
interface DrawnBar {
	size: number;
	key: string;
}

/** What a log's rows drew, by concrete partition name, then by segment id. */
type DrawnRows = Map< string, Map< number, DrawnBar > >;

/**
 * The motion baseline: what the rows drew before the poll `poll` names, and
 * what they have drawn since. It advances once per poll, never per render.
 */
interface Baseline {
	/** The `prevSegments` object of the poll last committed. */
	poll: WorkerStatusModel[ 'prevSegments' ] | null;
	/** What the rows drew before it. */
	before: DrawnRows;
	/** What they drew at its commit. */
	drawn: DrawnRows;
}

/**
 * One bar's regions and how it moves on this render: the props `SegmentBar`
 * takes beyond the segment and the scale.
 */
type BarPlan = Required<
	Omit<
		ComponentProps< typeof SegmentBar >,
		'segment' | 'maxSize' | 'onSlidOut'
	>
>;

/**
 * Every bar of one partition row, in id order, with its regions and motion.
 *
 * The tail is the newest live segment; every other bar has a newer one to its
 * right. A bar snaps to its final widths when it is not the tail and either
 * arrived since the baseline or changed size, because it rotated: its growth
 * happened between polls and replaying it would show an empty track where the
 * data is full. Every other change animates, and the cascade counts from the
 * first animated bar, so a change confined to the tail starts at once. With
 * no baseline — a first draw, or the poll after a hidden-tab gap — nothing
 * moves. A departing bar keeps its place by id and only slides out.
 *
 * @param p         One entry of a log entity's `partitions`.
 * @param hasCursor Whether any reader of the log reported a position.
 * @param leaving   The row's departed segments.
 * @param [prior]   The prior snapshot's ids for the row, and what the row drew
 *                  before this poll; undefined, or without `drawn`, when there
 *                  is no baseline.
 * @return The row's bars, and what this render draws.
 */
function planRow(
	p: LogEntity[ 'partitions' ][ number ],
	hasCursor: boolean,
	leaving: readonly Segment[],
	prior?: { ids: Set< number >; drawn?: Map< number, DrawnBar > }
): {
	bars: Array< { segment: Segment; plan: BarPlan } >;
	next: Map< number, DrawnBar >;
} {
	// Cursor and end travel together; no cursor means a gray row.
	const cursor =
		hasCursor && p.cursor_segment !== undefined && p.cursor_segment !== null
			? {
					segment: p.cursor_segment,
					offset: p.cursor_offset,
					endSegment: p.end_segment,
					endSize: p.end_size,
			  }
			: undefined;
	const live = [ ...( p.segments || [] ) ].sort( ( a, b ) => a.id - b.id );
	const tailId = live.length > 0 ? live[ live.length - 1 ].id : null;
	const next = new Map< number, DrawnBar >();
	const planned = live.map( ( segment ) => {
		const regions = segmentRegions( segment, cursor );
		const now = {
			size: segment.size,
			key: `${ segment.size }:${ regions.read }:${ regions.recorded }`,
		};
		next.set( segment.id, now );
		const before = prior?.drawn?.get( segment.id );
		const isNew =
			undefined !== prior?.drawn &&
			! before &&
			! prior.ids.has( segment.id );
		const snap =
			segment.id !== tailId &&
			( isNew || ( !! before && before.size !== now.size ) );
		const animated =
			! snap && ( isNew || ( !! before && before.key !== now.key ) );
		return { segment, regions, isNew, snap, animated };
	} );
	const first = planned.findIndex( ( b ) => b.animated );
	const bars = [
		...leaving.map( ( segment ) => ( {
			segment,
			plan: {
				...segmentRegions( segment, cursor ),
				stagger: 0,
				snap: false,
				isNew: false,
				isRemoving: true,
			},
		} ) ),
		...planned.map( ( b, i ) => ( {
			segment: b.segment,
			plan: {
				...b.regions,
				stagger: b.animated ? i - first : 0,
				snap: b.snap,
				isNew: b.isNew,
				isRemoving: false,
			},
		} ) ),
	].sort( ( a, b ) => a.segment.id - b.segment.id );
	return { bars, next };
}

/** A departure in flight: the row it leaves, and the segment it draws. */
interface Departure {
	row: string;
	segment: Segment;
}

/**
 * The departed bars `LogRows` holds, both keyed `row#id`, so one departure
 * offered by any number of renders is one entry.
 */
interface Departures {
	/** Departures still sliding out. */
	held: Map< string, Departure >;
	/**
	 * Offered departures that already slid out, which an offer must not
	 * revive.
	 */
	gone: Set< string >;
}

/**
 * The key one departure is held and retired under.
 *
 * @param row Concrete partition name.
 * @param id  Segment id.
 * @return `row#id`.
 */
const departureKey = ( row: string, id: number ) => `${ row }#${ id }`;

/**
 * The departures `removingSegments` offers the partitions drawn here, by key.
 * A row this component does not draw offers none, so nothing accumulates off
 * screen.
 *
 * @param incoming This poll's departures, by row.
 * @param rows     The partitions drawn here.
 * @return The offered departures.
 */
function offeredDepartures(
	incoming: LogSlices[ 'removingSegments' ],
	rows: LogEntity[ 'partitions' ]
) {
	const offered = new Map< string, Departure >();
	rows.forEach( ( { name } ) =>
		( incoming[ name ] || [] ).forEach( ( segment ) =>
			offered.set( departureKey( name, segment.id ), {
				row: name,
				segment,
			} )
		)
	);
	return offered;
}

/**
 * Join the offered departures to the held ones, idempotently by key. An offer
 * already held or already gone adds nothing, and a gone key no longer offered
 * is forgotten, because the transform reports a departure in one poll only.
 *
 * @param state   What the row holds now.
 * @param offered What `removingSegments` offers.
 * @return The joined state, or null when nothing changed.
 */
function joinDepartures(
	state: Departures,
	offered: Map< string, Departure >
): Departures | null {
	const gone = new Set(
		[ ...state.gone ].filter( ( key ) => offered.has( key ) )
	);
	const held = new Map( state.held );
	offered.forEach( ( departure, key ) => {
		if ( ! held.has( key ) && ! gone.has( key ) ) {
			held.set( key, departure );
		}
	} );
	return held.size !== state.held.size || gone.size !== state.gone.size
		? { held, gone }
		: null;
}

/**
 * One `log` entity's per-partition rows: the partition's write rate and its
 * segment bars, departed segments included so they can animate out.
 *
 * The rows sort by partition number, and a departed segment sorts back among
 * the live ones by id, so it holds its place in the row while it animates out.
 *
 * The departed bars are this component's own state. Every render joins what
 * `removingSegments` offers, keyed by row and segment id, so an equal object
 * rebuilt each render adds nothing, and a bar leaves when its own slide-out
 * ends. A folded row unmounts and takes its departures with it, and a
 * remounted one ignores what was offered before it mounted, so nothing waits
 * on a bar that is not drawn.
 *
 * This component owns the motion baseline too, because the cursor belongs to
 * this topology and earlier stages of the graph never hold THIS tree's widths.
 * It advances once per poll, keyed by `prevSegments`, so a re-render between
 * polls plans against the same baseline as the poll's own render.
 *
 * Memoized on its five props, so a log skips re-rendering its bars when the
 * parent re-renders for another reason — a fold toggling, or the per-poll
 * `currentTime` that reaches `TreeEntity` and stops there.
 */
const LogRows = memo( function LogRows( {
	entity,
	writeRates,
	segmentSize,
	prevSegments,
	removingSegments,
}: LogRowsProps ) {
	// A departure offered before this row mounted is not for this row to draw.
	const [ departures, setDepartures ] = useState< Departures >( () => ( {
		held: new Map(),
		gone: new Set(
			offeredDepartures( removingSegments, entity.partitions ).keys()
		),
	} ) );
	const joined = joinDepartures(
		departures,
		offeredDepartures( removingSegments, entity.partitions )
	);
	if ( joined ) {
		setDepartures( joined );
	}
	const leaving = [ ...( joined ?? departures ).held.values() ];
	const slidOut = useCallback(
		( row: string, id: number ) =>
			setDepartures( ( { held, gone } ) => {
				const key = departureKey( row, id );
				const left = new Map( held );
				left.delete( key );
				return { held: left, gone: new Set( gone ).add( key ) };
			} ),
		[]
	);

	const baseline = useRef< Baseline >( {
		poll: null,
		before: new Map(),
		drawn: new Map(),
	} );
	const { poll, before, drawn } = baseline.current;
	const base = poll === prevSegments ? before : drawn;
	const drawnNow: DrawnRows = new Map();
	useEffect( () => {
		const last = baseline.current;
		baseline.current =
			last.poll === prevSegments
				? { ...last, drawn: drawnNow }
				: { poll: prevSegments, before: last.drawn, drawn: drawnNow };
	} );

	const sorted = [ ...entity.partitions ].sort(
		( a, b ) => a.partition - b.partition
	);
	return sorted.map( ( p ) => {
		const rateKey = p.name;
		const prevIds = prevSegments?.[ rateKey ];
		const { bars, next } = planRow(
			p,
			entity.hasCursor,
			leaving
				.filter( ( d ) => d.row === rateKey )
				.map( ( d ) => d.segment ),
			prevIds && { ids: prevIds, drawn: base.get( rateKey ) }
		);
		drawnNow.set( rateKey, next );
		return (
			<div key={ p.partition } className="log-partition-row">
				<div className="log-partition-info">
					<span className="partition-label-inline">
						P{ p.partition }
					</span>
					<span className="log-write-rate">
						{ /* A log shows the WRITE rate, not a read rate. */ }W{ ' ' }
						{ formatByteRate( writeRates[ rateKey ] ) }
					</span>
				</div>
				<div className="partition-segments">
					{ bars.map( ( { segment, plan } ) => (
						<SegmentBar
							key={ segment.id }
							segment={ segment }
							maxSize={ entity.segment_size || segmentSize }
							{ ...plan }
							onSlidOut={
								plan.isRemoving
									? ( id ) => slidOut( rateKey, id )
									: undefined
							}
						/>
					) ) }
					{ bars.length === 0 && (
						<div className="no-segments-h">
							{ __( 'No segments', 'newspack-nodes' ) }
						</div>
					) }
				</div>
			</div>
		);
	} );
} );

/**
 * Props for one entity of a topology tree. Everything but `entity` and `depth`
 * passes straight down to the children, so one call renders a whole subtree;
 * the four model slices reach `LogRows`.
 */
export interface TreeEntityProps extends LogSlices {
	/**
	 * The entity to render: its `kind` is `node` or `log`, its `children` are
	 * the entities beneath it, and a joined node also carries `names`, the
	 * members it stands for.
	 */
	entity: TreeEntityModel;
	/** Nesting level; the row's left margin is `depth * 14` pixels. */
	depth: number;
	/**
	 * Keys of the folded entities, owned by the caller.
	 * `buildTopologySections` scopes every key to its topology, so one Set
	 * shared across topologies folds each of them independently.
	 */
	collapsed: ReadonlySet< string >;
	/** Called with an entity key to fold or unfold it. */
	onToggle: ( key: string ) => void;
}

/**
 * One foldable tree entity plus, unless it is collapsed, its children.
 *
 * Folding hides the children and a log's partition rows. A node's status strip
 * stays, so a folded branch still reports whether its workers run. Every entity
 * carries a caret, leaves included, because a leaf log still has partition rows
 * to fold.
 */
const TreeEntity = memo( function TreeEntity( props: TreeEntityProps ) {
	const {
		entity,
		depth,
		collapsed,
		onToggle,
		writeRates,
		segmentSize,
		prevSegments,
		removingSegments,
	} = props;
	const isCollapsed = collapsed.has( entity.key );
	const hasChildren = entity.children.length > 0;
	return (
		<div className={ `tree-branch ${ isCollapsed ? 'collapsed' : '' }` }>
			<div className="tree-ent" style={ { marginLeft: depth * 14 } }>
				<div className="row">
					<span
						className="newspack-nodes-disclosure caret"
						role="button"
						tabIndex={ 0 }
						onClick={ () => onToggle( entity.key ) }
						onKeyDown={ ( e ) => {
							if ( e.key === 'Enter' || e.key === ' ' ) {
								onToggle( entity.key );
							}
						} }
					>
						▾
					</span>
					{ entity.kind === 'log' ? (
						<span className="log-name">{ entity.name }</span>
					) : (
						<span className="connector-name">
							{ entity.names
								? entity.names.join( ', ' )
								: entity.name }
						</span>
					) }
					{ entity.kind === 'node' && <NodeRow entity={ entity } /> }
				</div>
				{ ! isCollapsed && entity.kind === 'log' && (
					<LogRows
						entity={ entity }
						writeRates={ writeRates }
						segmentSize={ segmentSize }
						prevSegments={ prevSegments }
						removingSegments={ removingSegments }
					/>
				) }
			</div>
			{ ! isCollapsed && hasChildren && (
				<div className="tree-kids">
					{ entity.children.map( ( child ) => (
						<TreeEntity
							key={ child.key }
							entity={ child }
							depth={ depth + 1 }
							collapsed={ collapsed }
							onToggle={ onToggle }
							writeRates={ writeRates }
							segmentSize={ segmentSize }
							prevSegments={ prevSegments }
							removingSegments={ removingSegments }
						/>
					) ) }
				</div>
			) }
		</div>
	);
} );

export default TreeEntity;
