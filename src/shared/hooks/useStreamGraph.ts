/**
 * useStreamGraph — the whole life of a streaming dashboard's node graph: the
 * two nodes it is made of, when it rides the page's stream, and where it
 * resumes.
 *
 * Every SSE dashboard mounts the same two nodes, so they are declared here
 * rather than written out per dashboard:
 *
 *   <prefix>:stream  Pass-through Tee; copies frames to the view, is where a
 *                    debug-overlay `connect` taps the live stream, and is the
 *                    view this graph attaches on the page link.
 *   <prefix>:view    `viewClass`, the view-model React reads. It trusts controls
 *                    from its own name, which is what `control()` stamps.
 *
 * The graph opens no connection of its own. It rides the page's one stream
 * link, the backbone's `_stream`, by attaching `<prefix>:stream` as a view on
 * each subscription. The link declares one source per stamp, aimed at the
 * stamp's Tee, `_stream:<stamp>`, whose targets are the graphs attached to
 * it, so every stream graph on a page shares one EventSource.
 *
 * A graph rides only while the tab is visible AND the user hasn't paused.
 * Pause takes the SAME path as the visibility gate — it is just "inactive" —
 * and parks the graph's views: they leave their Tees but keep their claim, so
 * another graph never seeks or forgets their stamps, and Play resumes where it
 * stopped. Pause outranks a refocus: a paused graph stays parked through
 * hide → show. An unmount detaches the views and `forget`s their
 * subscriptions, so a later graph on them tails.
 *
 * Every control that re-points the stream goes through `resubscribe`: it RECORDS
 * the intended `{ subscribe, positions }` and only touches the link while
 * active, so a selection or seek made WHILE PAUSED can never ride. Play and
 * refocus re-apply the recorded target. A `null` position tails; an omitted
 * one resumes.
 *
 * An explicit seek is SINGLE-USE: the instant it is delivered the recorded
 * target loses its positions, so a later pause/play resumes from wherever the
 * live tail actually reached. A Replay's catch-up-to-live flip is a
 * display-only signal that never re-calls `resubscribe` — without single-use
 * consumption, every later pause would jump back to the original replay start.
 *
 * A dashboard whose subscription is CHOSEN rather than declared passes no
 * `subscribe` at all: the graph rides nothing until a catalog names one
 * through `resubscribe`.
 *
 * `useSteppedRead`, `useLogCatalog` and `useGlobBrowse` sit beside it because
 * they are the same graph's other halves: the single record a paused stream
 * steps by, the polled list its subscription is named from, and the partition
 * pick a glob subscription browses by.
 */

import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from '@wordpress/element';
import { __ } from '@wordpress/i18n';
import {
	CommandInterpreterNode,
	Core,
	TeeNode,
	isMessage,
	isRecord,
	mountExospine,
	useNodeField,
} from '@newspack-nodes/runtime';
import usePageVisibility from './usePageVisibility';
import { useCommandOnce } from './useCommandOnce';
import { useBatchedPoll } from './useBatchedPoll';
import { addSliceFetcher } from '../helpers/addSliceFetcher';
import { egressPath } from '../helpers/egressPath';
import { CatalogListViewNode } from '../nodes/catalog-list-view-node';
import { holdsSlice, isSliceViewNode } from '../nodes/slice-view-node';
import { isLogStreamViewNode } from '../nodes/log-stream-view-node';
import {
	RAW_LOGS_CI,
	groupOf,
	stepPosition,
	useLogStatusSegments,
	useSegmentBrowse,
} from './useLogPositions';
import { controlMsg } from '../helpers/controlMsg';
import { LIVE, browseControl } from '../nodes/seekTracker';
import type { StreamControl } from '../nodes/seekTracker';
import type { ExospineBuild } from '../../runtime/exospine';
import type { PositionSeed, ReadPosition } from '../../runtime/log-position';
import type { Message } from '../../runtime/message';
import type { Node, NodeClass } from '../../runtime/node';
import type { LogStreamViewNode } from '../nodes/log-stream-view-node';
import type { RemoteLinkNode } from '../../runtime/remote-link-node';

/** A control payload; `action` picks the control. */
type ControlValue = Parameters< typeof controlMsg >[ 1 ];

/**
 * A log's footprint, the source row a seek carries: its segments, the rail
 * and the replay boundary.
 */
export type SourceRow = Pick< StreamControl, 'segments' >;

/** A `list_logs` row a picker offers: the log it names, and its label. */
interface CatalogRow {
	key: string;
	label: string;
}

/** The view-model node a graph drives, and where a paused one resumes. */
export type StreamView = Node &
	Partial< Pick< LogStreamViewNode, 'resumeAt' > >;

/** One dashboard's stream declaration. */
export interface StreamGraphOptions {
	/** Names the two nodes this graph owns. */
	prefix: string;
	/**
	 * The dashboard's group, whose Tap the graph's reads pass; handed back on
	 * the handle for them.
	 */
	group?: string;
	/**
	 * What the stream carries; omit it or pass null to open nothing until
	 * `resubscribe` names one.
	 */
	subscribe?: string | null;
	/** The view-model node's class, handed over rather than named (ADR-16). */
	viewClass: NodeClass;
	/** View ring cap; omit to keep the view's own. */
	maxEntries?: number;
	/**
	 * The seek each build's first ride states, read as the link reads one:
	 * omitted states none, null tails.
	 */
	openAt?: PositionSeed | null;
	/**
	 * Empty the view before every open, for a model whose rows go stale across
	 * a gap.
	 */
	clearOnOpen?: boolean;
}

/** Where the next ride opens: its subscriptions, and any seek it states. */
interface RideTarget {
	subscribe: string[];
	positions?: PositionSeed | null;
}

/** The handle `useStreamGraph` answers. */
export type StreamGraph = ReturnType< typeof useStreamGraph >;

/** Segments, sizes and partitions move slowly; ten seconds is often enough. */
const CATALOG_POLL_MS = 10000;

/** One array, so an empty catalog keeps its identity across renders. */
const NO_ROWS: unknown[] = [];

/**
 * Attach this graph to the link on each subscription, all or none: every one
 * is checked before any is attached, so a refusal leaves the link as it
 * found it.
 *
 * @param  link      The page link.
 * @param  subs      The subscriptions.
 * @param  tee       The graph's `<prefix>:stream`.
 * @param  positions The seek, as `attachView()` reads one.
 * @throws {Error} What `checkView()` refused.
 */
function attachViews(
	link: RemoteLinkNode,
	subs: string[],
	tee: string,
	positions?: PositionSeed | null
): void {
	for ( const sub of subs ) {
		link.checkView( sub, tee, positions );
	}
	for ( const sub of subs ) {
		link.attachView( sub, tee, positions );
	}
}

CommandInterpreterNode.registerNodeClasses( {
	CatalogListView: CatalogListViewNode,
} );

/**
 * Mount one dashboard's stream graph and own its connection lifecycle. See the
 * module docblock for the backbone and the gating contract.
 *
 * @param o The dashboard's declaration.
 * @return The live handles — `linkRef` holds the page's `_stream` — the
 *   gate's state and the controls the dashboard drives.
 *   `UnparseableLinesNotice` reads this graph's skipped lines off the link by
 *   its subscriptions.
 */
export function useStreamGraph( {
	prefix,
	group,
	subscribe,
	viewClass,
	maxEntries = 0,
	openAt,
	clearOnOpen = false,
}: StreamGraphOptions ) {
	// The view this graph attaches on the page link, which names it there.
	const tee = `${ prefix }:stream`;
	const linkRef = useRef< RemoteLinkNode | null >( null );
	const viewRef = useRef< StreamView | null >( null );
	const [ buildGen, bumpBuild ] = useState( 0 );

	const isPageVisible = usePageVisibility();
	const [ isPaused, setIsPaused ] = useState( false );
	const isPausedRef = useRef( isPaused );
	isPausedRef.current = isPaused;
	const isPageVisibleRef = useRef( isPageVisible );
	isPageVisibleRef.current = isPageVisible;
	const isActive = isPageVisible && ! isPaused;
	// Same-tick truth: a click that pauses AND seeks must see the new gate.
	const isActiveNow = useCallback(
		() => isPageVisibleRef.current && ! isPausedRef.current,
		[]
	);

	// The intended {subscribe, positions}: the source every ride reads.
	const targetRef = useRef< RideTarget | null >( null );
	// The subscriptions this graph last attached to, kept through a pause.
	const ridingRef = useRef< string[] | null >( null );

	// Read the latest declaration inside the once-only build and the effect.
	const declared = {
		subscribe,
		viewClass,
		maxEntries,
		openAt,
		clearOnOpen,
	};
	const declRef = useRef( declared );
	declRef.current = declared;

	// The ONE control minter: everything the dashboard drives goes through it.
	const control = useCallback( ( value: ControlValue ) => {
		const view = viewRef.current;
		if ( view ) {
			view.fill( controlMsg( view, value ) );
		}
	}, [] );

	// @longform EVERY ride goes through here, so the pre-open clear and the
	// single-use consumption of the recorded seek cannot be reached around:
	// once the link takes it, the target keeps its subscription and loses its
	// positions, so the NEXT ride resumes where the page's stream read to. New
	// views attach before the old detach, so a refused seek changes nothing
	// and a seek on a dir the old glob carried outlives the swap. With no link
	// yet, the build reads the target.
	const ride = useCallback(
		( subs: string[], positions?: PositionSeed | null ) => {
			const link = linkRef.current;
			if ( ! link ) {
				targetRef.current = { subscribe: subs, positions };
				return;
			}
			if ( declRef.current.clearOnOpen ) {
				control( { action: 'clear' } );
			}
			const gone = ( ridingRef.current ?? [] ).filter(
				( sub ) => ! subs.includes( sub )
			);
			attachViews( link, subs, tee, positions );
			for ( const sub of gone ) {
				link.detachView( sub, tee );
			}
			link.forget( gone );
			ridingRef.current = subs;
			targetRef.current = { subscribe: subs };
		},
		[ control, tee ]
	);

	// Record the target; ride only while active (Play re-applies it).
	const resubscribe = useCallback(
		( subs: string[], positions?: PositionSeed | null ) => {
			if ( isActiveNow() ) {
				ride( subs, positions );
				return;
			}
			targetRef.current = { subscribe: subs, positions };
		},
		[ ride, isActiveNow ]
	);

	// Mount once; cleanup runs FIRST so a rebuild leaves before it rebuilds.
	useEffect( () => {
		const build: ExospineBuild = ( { interpreter, stream } ) => {
			const decl = declRef.current;
			interpreter
				.makeNode( TeeNode, tee )
				.connectNode( `${ prefix }:view` );

			const view: Node & { controlFrom?: string; maxLines?: number } =
				interpreter.makeNode( decl.viewClass, `${ prefix }:view` );
			// The view applies controls from this FROM; records never match.
			view.controlFrom = `${ prefix }:view`;
			if ( decl.maxEntries ) {
				// Pre-stream only: the ring indexes modulo maxLines.
				view.maxLines = decl.maxEntries;
			}

			linkRef.current = stream;
			viewRef.current = view;
			// A fresh build states the declared seed, unless a seek is pending.
			const pending = targetRef.current;
			const subs =
				pending?.subscribe ??
				( decl.subscribe ? [ decl.subscribe ] : null );
			targetRef.current = subs && {
				subscribe: subs,
				positions:
					undefined === pending?.positions
						? decl.openAt
						: pending.positions,
			};
			// Re-publish a surviving pause to the fresh view on reinit.
			if ( isPausedRef.current ) {
				view.fill(
					controlMsg( view, { action: 'pause', paused: true } )
				);
			}
			// Re-render so the riding effect runs against the fresh build.
			bumpBuild( ( n ) => n + 1 );

			return () => {
				// The REPL's `rm _stream` leaves this tab nothing to detach.
				if ( stream ) {
					for ( const sub of ridingRef.current ?? [] ) {
						stream.detachView( sub, tee );
					}
					stream.forget( ridingRef.current ?? [] );
				}
				ridingRef.current = null;
				linkRef.current = null;
				viewRef.current = null;
			};
		};

		const { teardown } = mountExospine( build );
		return teardown;
	}, [ prefix, tee ] );

	// Ride the page's stream while active, at the recorded target.
	useEffect( () => {
		const link = linkRef.current;
		if ( ! buildGen || ! link ) {
			return;
		}
		if ( ! isActive ) {
			for ( const sub of ridingRef.current ?? [] ) {
				link.parkView( sub, tee );
			}
			return;
		}
		const target = targetRef.current;
		if ( target ) {
			ride( target.subscribe, target.positions );
		}
	}, [ buildGen, isActive, ride, tee ] );

	// Pause parks the views (the effect above); the flag drives the UI.
	const setPaused = useCallback(
		( paused: boolean ) => {
			// The ref flips NOW: a same-tick seek must record, not open.
			isPausedRef.current = paused;
			setIsPaused( paused );
			control( { action: 'pause', paused } );
			// Resume after the last row shown, not where the link read to.
			const at = paused ? viewRef.current?.resumeAt?.() : null;
			const subs = targetRef.current?.subscribe ?? [];
			if ( at && 1 === subs.length ) {
				resubscribe( subs, { [ subs[ 0 ] ]: at } );
			}
		},
		[ control, resubscribe ]
	);

	// A seek is BOTH halves: the view's mode and the stream's move.
	const seek = useCallback(
		(
			sub: string,
			positions: PositionSeed | null,
			source: SourceRow = {}
		) => {
			control(
				positions ? browseControl( source ) : { action: 'follow' }
			);
			resubscribe( [ sub ], positions );
		},
		[ control, resubscribe ]
	);

	// Ingest gate: only matching rows enter the view's ring from here on.
	const setFilter = useCallback(
		( term: string ) => control( { action: 'filter', term } ),
		[ control ]
	);

	// Clear as a control, so the view's ONE reset runs (rows, counter, rate).
	const clear = useCallback(
		() => control( { action: 'clear' } ),
		[ control ]
	);

	return {
		prefix,
		group,
		linkRef,
		viewRef,
		isPausedRef,
		isActive,
		control,
		resubscribe,
		seek,
		setPaused,
		setFilter,
		clear,
		targetRef,
	};
}

/**
 * The paused single-step: the graph stays off the link and one record is asked
 * for over the command channel, answered a tick later as `{ message, cursor }`,
 * admitted through the view's paused belt, and the recorded ride target
 * advanced to the post-step cursor — so the NEXT step continues from there and
 * Play resumes streaming from the stepped point. A reply with no record adds
 * no row; its cursor still advances the target when the read consumed a line
 * that would not unpack.
 *
 * The reply is addressed by its SUBJECT (ADR-7), which for these commands is the
 * subscription being stepped, the first token of `<sub> <position>`.
 *
 * A record answered after Play is dropped rather than admitted: the live stream
 * is delivering again, and a stale step would insert a row behind the tail.
 *
 * @param o Options.
 * @return Deliver one record from the recorded cursor; a no-op
 *   unless the stream is paused and pointed at a subscription.
 */
export function useSteppedRead( {
	graph,
	ci,
	command,
	scope,
}: {
	/** The `useStreamGraph` handle to step, whose group the read passes. */
	graph: StreamGraph;
	/** The service CI the read command lives on. */
	ci: string;
	/** The read verb. */
	command: string;
	/** Names this read's own nodes; `<prefix>-step` by default. */
	scope?: string;
} ): () => void {
	const { linkRef, viewRef, isPausedRef, control, resubscribe, targetRef } =
		graph;

	const { run } = useCommandOnce( {
		group: groupOf( graph, 'useSteppedRead' ),
		ci,
		command,
		scope: scope ?? `${ graph.prefix }-step`,
		// The reply names the dir it read; the pending target may have moved.
		onDone: ( { result, subject } ) => {
			if ( null === result ) {
				return;
			}
			if ( ! isReadReply( result ) ) {
				Core.printLessOften(
					`ERROR: useSteppedRead: ${ command } answered no read`
				);
				return;
			}
			// A subject too long to address was refused, and logged, at send.
			if (
				null === subject ||
				! viewRef.current ||
				! isPausedRef.current
			) {
				return;
			}
			const at = targetRef.current?.positions?.[ subject ];
			if ( result.message ) {
				control( { action: 'step', frames: 1 } );
				viewRef.current.fill( result.message );
			} else if (
				'object' === typeof at &&
				at.segment === result.cursor.segment &&
				at.offset === result.cursor.offset
			) {
				return;
			}
			resubscribe( [ subject ], {
				[ subject ]: { ...result.cursor },
			} );
		},
	} );

	return useCallback( () => {
		const link = linkRef.current;
		const pending = targetRef.current;
		if ( ! isPausedRef.current || ! link || ! pending ) {
			return;
		}
		const sub = pending.subscribe[ 0 ];
		const position = stepPosition( link, sub, pending.positions );
		if ( null !== position ) {
			run( [ sub, position ] );
		}
	}, [ linkRef, isPausedRef, targetRef, run ] );
}

/** What `read_message` answers: the record read, and the cursor after it. */
interface ReadReply {
	message?: Message | null;
	cursor: Required< ReadPosition >;
}

/**
 * @param value A stepped read's answer.
 * @return Whether it is a `read_message` answer.
 */
function isReadReply( value: unknown ): value is ReadReply {
	if ( ! isRecord( value ) || ! isRecord( value.cursor ) ) {
		return false;
	}
	const { message, cursor } = value;
	return (
		'number' === typeof cursor.segment &&
		'number' === typeof cursor.offset &&
		( undefined === message || null === message || isMessage( message ) )
	);
}

/**
 * The catalog a stream's subscription is chosen from, POLLED as a batched-poll
 * slice. A refusal at mount, a session that expired while the tab slept, a dir
 * that appeared after the picker loaded and a Reset Graph rebuild then all
 * recover on the next tick, with no loader and no retry of their own — a
 * refusal is an ANSWER, so it is never re-asked.
 *
 * @param o Options.
 * @return The catalog rows.
 */
export function useLogCatalog( {
	graph,
	ci,
	command,
}: {
	/**
	 * The `useStreamGraph` handle choosing from it: its prefix names the
	 * slice's nodes, `<prefix>-catalog:*`, and its group's Tap the command
	 * passes.
	 */
	graph: StreamGraph;
	/** The service CI the command lives on. */
	ci: string;
	/** The catalog verb. */
	command: string;
} ): unknown[] {
	const { prefix } = graph;
	// Read live inside the once-only poll build.
	const declared = {
		command,
		target: egressPath( groupOf( graph, 'useLogCatalog' ), ci ),
	};
	const declRef = useRef( declared );
	declRef.current = declared;

	useBatchedPoll( {
		build: ( { interpreter, tee } ) =>
			addSliceFetcher( interpreter, {
				fetcher: `${ prefix }-catalog:fetch`,
				receiver: `${ prefix }-catalog:in`,
				command: declRef.current.command,
				view: `${ prefix }-catalog:view`,
				viewClass: CatalogListViewNode,
				tee,
				target: declRef.current.target,
			} ),
		timerName: `${ prefix }-catalog:timer`,
		teeName: `${ prefix }-catalog:tee`,
		intervalMs: CATALOG_POLL_MS,
		// Part of a page, not its graph: the stream mount owns Reset Graph.
		passenger: true,
	} );

	const catalog = useNodeField(
		`${ prefix }-catalog:view`,
		isSliceViewNode,
		'view'
	);
	const items = holdsSlice< { items: unknown } >( catalog, 'items' )
		? catalog.items
		: undefined;
	return Array.isArray( items ) ? items : NO_ROWS;
}

/**
 * The partition pick a glob subscription browses by, on top of the shared
 * segment browsing. An empty `selectedPartition` is the whole glob tailed
 * live: the picker's empty row, and no rail. A concrete dir such as
 * `errors.p3` narrows the stream to that ONE partition and brings the rail,
 * the Live / Replay / per-segment seeks and the offset jump, which are
 * `useSegmentBrowse`. A sole partition auto-selects, because one dir already
 * IS the whole live glob.
 *
 * Selecting a partition RESUBSCRIBES the stream to that dir alone, so the
 * picker is a subscription control and not a filter over records already in
 * the view. The `raw-logs` CI answers all three questions, `list_logs` for
 * the dirs, `dump_log` for one dir's segments and `read_message` for a
 * paused step, each on its own nodes, so every reply lands on the node that
 * asked for it (ADR-7).
 *
 * @param o Hook options.
 * @return The toolbar picker, and only once a dir is selected the segment
 *   rail, the offset jump into it and the paused step, which walks within one
 *   dir; one object until one of them moves.
 */
export function useGlobBrowse( {
	glob,
	graph,
}: {
	/** The subscription glob (e.g. `errors.*`). */
	glob: string;
	/** The `useStreamGraph` handle this browses, whose group's Tap its reads pass. */
	graph: StreamGraph;
} ) {
	const globPrefix = glob.endsWith( '*' ) ? glob.slice( 0, -1 ) : glob;
	const { prefix, control, resubscribe, seek, setPaused } = graph;
	const step = useSteppedRead( {
		graph,
		ci: RAW_LOGS_CI,
		command: 'read_message',
	} );

	const [ selectedPartition, setSelectedPartition ] = useState( '' );
	const selectedRef = useRef( selectedPartition );
	selectedRef.current = selectedPartition;

	// The view's seek model (mode, received segment), not the click state.
	const viewModel = useNodeField(
		`${ prefix }:view`,
		isLogStreamViewNode,
		'view'
	);

	const catalog = useLogCatalog( {
		graph,
		ci: RAW_LOGS_CI,
		command: 'list_logs',
	} );
	const partitions = useMemo(
		() =>
			catalog.filter(
				( row ): row is CatalogRow =>
					isRecord( row ) &&
					'string' === typeof row.key &&
					'string' === typeof row.label &&
					row.key.startsWith( globPrefix )
			),
		[ catalog, globPrefix ]
	);

	const { source, refresh } = useLogStatusSegments( {
		sub: selectedPartition,
		scope: `${ prefix }-segments`,
		graph,
	} );

	const selectPartition = useCallback(
		( key: string ) => {
			setSelectedPartition( key );
			control( { action: 'select', dir: key } );
			resubscribe( key ? [ key ] : [ glob ], null );
		},
		[ glob, control, resubscribe ]
	);

	// @longform
	// A sole partition auto-selects BEFORE PAINT: a passive effect would paint
	// the picker first at a value that does not match any row. The catalog
	// only ever fills from a command reply, so it never arrives populated on
	// the first render this layout effect runs in.
	useLayoutEffect( () => {
		if ( 1 === partitions.length && '' === selectedRef.current ) {
			selectPartition( partitions[ 0 ].key );
		}
	}, [ partitions, selectPartition ] );

	// The empty row widens back to the glob; a sole dir gets none.
	const pickerOptions = useMemo( () => {
		if ( partitions.length < 2 ) {
			return partitions;
		}
		const all = {
			key: '',
			label: __( 'All partitions (live)', 'newspack-nodes' ),
		};
		return [ all, ...partitions ];
	}, [ partitions ] );

	const { jump, sidebar } = useSegmentBrowse( {
		sub: selectedPartition,
		source,
		refresh,
		railName: `${ prefix }-rail:timer`,
		mode: viewModel?.mode ?? LIVE,
		lastReceivedSegment: viewModel?.lastReceivedSegment ?? null,
		seek,
		setPaused,
		step,
	} );

	return useMemo(
		() => ( {
			pickerOptions,
			pickerLabel: __( 'Browse a partition', 'newspack-nodes' ),
			selectedPartition,
			selectPartition,
			jump: selectedPartition ? jump : undefined,
			sidebar: selectedPartition ? sidebar : null,
			step: selectedPartition ? step : undefined,
		} ),
		[
			pickerOptions,
			selectedPartition,
			selectPartition,
			jump,
			sidebar,
			step,
		]
	);
}
