import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from '@wordpress/element';
import { __ } from '@wordpress/i18n';
import SchematicCanvas from './SchematicCanvas';
import ForceCanvas from './ForceCanvas';
import CanvasToggles from './CanvasToggles';
import Inspector from './Inspector';
import Palette from './Palette';
import SidecarsPopover from './SidecarsPopover';
import { useGraphRates } from '../hooks/useGraphRates';
import { useSidecarRows } from '../hooks/useSidecarRows';
import { usePublishedGraph } from '../hooks/useGraphSource';
import { hullNodes } from '../utils/hullNodes';
import { aggregateSeries } from '../utils/aggregateSeries';
import { isTypingTarget } from '../../shared/utils/isTypingTarget';
import { usePersistedFlag } from '../../shared/hooks/usePersistedState';
import {
	FORCE_CANVAS_STORAGE_KEY,
	FORCE_SINKS_STORAGE_KEY,
	FORCE_WARM_STORAGE_KEY,
} from '../themes';
import type { ElementType } from 'react';
import type { ComposeForm, InspectorAction } from '../hooks/useGraphHandlers';
import type { Hull } from '../utils/forceGraphModel';
import type { ViewportDelta } from '../LayoutContext';
import type { IncludeNode } from './IncludeTree';
import type { NodeDrop, TopologyDrop } from './Palette';
import type { CanvasOverlayArgs, EdgeEnds } from './SchematicCanvas';
import type { CanvasGraph, EditedInvocation } from '../utils/consoleGraph';
import type { RateEntry } from '../hooks/useGraphRates';
import type { MetadataGraphNode } from '../../runtime/metadata-node';

/** An empty list with one identity, so an absent one redraws nothing. */
const NONE: never[] = [];

/** A rows map with nothing in it, one identity. */
const NO_ROWS = new Map< string, MetadataGraphNode >();

/** An include tree with nothing in it, one identity. */
const NO_TREE: IncludeNode = {};

/** What hides the frame's chips that act on the schematic's positions. */
const NO_LAYOUT_CHIPS = { onResetLayout: null, onSaveLayout: null };

/**
 * The open grids up to a depth; the shared empty list below depth 1.
 *
 * @param open  The owners of the open grids, outermost first.
 * @param depth How many to keep.
 * @return The ones kept.
 */
function upTo( open: string[], depth: number ): string[] {
	return depth > 0 ? open.slice( 0, depth ) : NONE;
}

/**
 * The owner of the outermost open grid, which a grid's own callbacks read.
 *
 * @param owner The first of the open grids, if any is open.
 * @return The owner.
 */
function openGridOwner( owner: string | undefined ): string {
	if ( undefined === owner ) {
		throw new Error( 'GraphView: grid owner missing' );
	}
	return owner;
}

/**
 * The reusable graph-editing surface, shared by the topology console and the
 * debug overlay. Returns a Fragment (no wrapper element) so it drops into the
 * console's existing CSS-grid `topology-app` shell without changing the DOM.
 * It owns four things — the selection, the Delete key, the per-node rate
 * histories, and which canvas shows. Everything else is injected: the graph,
 * the command handlers, the canvas `frame`, and the display flags. Selecting a
 * node, an edge or a hull clears the other two, so Delete has one unambiguous
 * target.
 *
 * Part of the selection is the sidecar shown in the selected node's place:
 * an owned node the schematic never draws, picked from the grid its owner's "…"
 * opens on the canvas below the owner's card. A grid card owning sidecars in
 * turn opens theirs inside it, below that card, so the open grids form a stack,
 * outermost first. A pick leaves every grid open. Another selection closes
 * them, as does a click off the canvas, unless it lands in the Inspector while
 * that shows a sidecar they list; Esc closes them one at a time, focus on the
 * canvas. While a grid is open the canvas's keys act on its active card: the
 * shown sidecar where the innermost grid lists it, else that grid's first.
 * Enter opens a grid and never closes one; a "…" toggles its own. Another
 * selection, edit mode, or the owner leaving the graph also drops the sidecar,
 * and Delete removes nothing while it shows: the selected node is its owner,
 * not what the Inspector shows.
 *
 * It draws one of two canvases, which each browser remembers: the schematic,
 * or the force canvas in its place, by toggles in the Inspector's no-node
 * panel. The selection, the hover and the Inspector are the same on both. The
 * grids, wiring, palette drops and the layout chips belong to the schematic
 * alone; the force canvas draws every sidecar, and a press of one shows it.
 *
 * @param props The graph and its frame, the display flags, and the handlers.
 * @return The graph-editing surface as a Fragment.
 */
export default function GraphView( {
	graph,
	frame: Frame,
	frameProps = {},
	resetKey,
	viewportDelta = null,
	interactive = true,
	editMode = false,
	showPalette = false,
	paletteLoading = false,
	streamStatus,
	onConnect,
	onRemoveNode,
	onRemoveEdge,
	onDropNode,
	onInspectorAction,
	onCompose,
	onRenameNode,
	onUpdateArgs,
	onUpdateCommands,
	onSelectionChange,
	selection,
	inspectorCollapsed = false,
	onInspectorToggle,
	driftIds = null,
	local = false,
	debugLevel = 0,
	hulls = NONE,
	currentTopology = '',
	onDropTopology,
	includeTree = NO_TREE,
	includes = [],
	onRemoveInclude,
	onOpenTopology,
}: {
	/** `{ nodes, edges }` to render. */
	graph: CanvasGraph;
	/**
	 * Component wrapping the canvas (CanvasFrame in the console, a plain
	 * frame in the overlay). Receives `frameProps` and the canvas as
	 * children. Anything usable as a JSX tag — the injected canvas wrapper is
	 * a component, not a plain function that gets called.
	 */
	frame: ElementType;
	/**
	 * Props forwarded to `frame`, its layout chips hidden while the force
	 * canvas shows.
	 */
	frameProps?: Record< string, unknown >;
	/**
	 * Identity key; a change clears the rate history and both the edge and
	 * hull selections.
	 */
	resetKey: string;
	/**
	 * Persisted offset from autofit; the schematic applies it once it knows
	 * its first autofit box. Null autofits.
	 */
	viewportDelta?: ViewportDelta | null;
	/** Gate for every gesture of the schematic. Default true. */
	interactive?: boolean;
	/**
	 * Draft mode: the Palette gains its topologies, the Inspector becomes the
	 * config form, and Delete removes a selected edge or hull. Default false.
	 */
	editMode?: boolean;
	/** Render the class palette. Default false. */
	showPalette?: boolean;
	/**
	 * The catalog fetch is in flight; the palette shows a placeholder until
	 * classes arrive. Default false.
	 */
	paletteLoading?: boolean;
	/** SSE state for the Inspector; absent or 'open' reads as live. */
	streamStatus?: string;
	/**
	 * A wire was dropped on an IN port. Omitted disables wire drags.
	 */
	onConnect?: ( from: string, to: string ) => void;
	/** Removes a node. */
	onRemoveNode?: ( id: string ) => void;
	/** Removes an edge. */
	onRemoveEdge?: ( from: string, to: string ) => void;
	/** A palette class dropped on the schematic. */
	onDropNode?: ( drop: NodeDrop ) => void;
	/** Every command the Inspector sends but a compose. */
	onInspectorAction?: InspectorAction;
	/**
	 * Sends the Compose modal's message; returns the refusal, or null once
	 * sent.
	 */
	onCompose: ( form: ComposeForm ) => string | null;
	/** Renames a node; returns false when the name is already taken. */
	onRenameNode?: ( id: string, next: string ) => boolean;
	/** Writes constructor args back to the draft. */
	onUpdateArgs?: ( id: string, args: ( string | number )[] ) => void;
	/** Writes command calls back to the draft. */
	onUpdateCommands?: ( id: string, invocations: EditedInvocation[] ) => void;
	/**
	 * Mirrors the NODE selection outward; null without a selected node.
	 */
	onSelectionChange?: ( selectedId: string | null ) => void;
	/**
	 * Controlled NODE selection, letting a consumer re-point it after a
	 * rename or clear it. A non-null value also clears the edge selection;
	 * null does not, because null is the node selection's own empty value and
	 * exactly what an edge selection leaves behind. The hull selection is
	 * never touched. `undefined` leaves GraphView self-controlled.
	 */
	selection?: string | null;
	/**
	 * Collapse the inspector to a slim expand-rail. Consumer-owned state,
	 * mirroring the palette. Default false.
	 */
	inspectorCollapsed?: boolean;
	/**
	 * The collapse/expand chevron was clicked; the consumer flips its own
	 * `inspectorCollapsed`.
	 */
	onInspectorToggle?: () => void;
	/**
	 * Runtime drift, painted distinctly: on a worker, its live nodes outside
	 * its registered .tsl; on the browser graph, the nodes the console made
	 * (`useGraphReset`'s `userNodeIds`). Null means no drift information.
	 */
	driftIds?: Set< string > | null;
	/**
	 * The graph belongs to the browser, so the no-node header reads
	 * wire-accurate IoTelemetry, as the overlay's Overview tab does, instead
	 * of rolling up dump_metadata. Default false (remote or worker scope).
	 */
	local?: boolean;
	/**
	 * Live Dumper verbosity; the Inspector's no-node Debug toggle lights at 1
	 * and Verbose at 2. Default 0.
	 */
	debugLevel?: number;
	/**
	 * One soft hull per include. Forwarded to the canvas, and the scope
	 * `hullNodes` reads for the selected hull's sparklines.
	 */
	hulls?: Hull[];
	/**
	 * The topology being edited; the Palette refuses to drag it, or any
	 * topology that includes it, onto itself.
	 */
	currentTopology?: string;
	/** A topology dragged from the Palette onto the schematic. */
	onDropTopology?: ( drop: TopologyDrop ) => void;
	/**
	 * `topologies expand`'s `tree`; the Inspector lists it, and the force
	 * canvas nests its hulls by it.
	 */
	includeTree?: IncludeNode;
	/**
	 * The draft's DIRECTLY-declared includes. The Palette greys out entries
	 * already included, Inspector gates its IncludeTree rows and the hull
	 * panel's remove button on it, and it is what makes a hull deletable here
	 * — a hull drawn for a nested include has no line to remove.
	 */
	includes?: string[];
	/**
	 * Removes a declared include; reached from the IncludeTree rows, the hull
	 * panel's remove button, and the Delete key on a selected hull.
	 */
	onRemoveInclude?: ( name: string ) => void;
	/** Drill into a hull's topology (open its .tsl). */
	onOpenTopology?: ( name: string ) => void;
} ) {
	const [ selectedId, setSelectedId ] = useState< string | null >( null );
	const [ selectedEdge, setSelectedEdge ] = useState< EdgeEnds | null >(
		null
	);
	// A hull selection is cleared by selecting a node — the node wins.
	const [ selectedHull, setSelectedHull ] = useState< string | null >( null );
	// Hover is lifted here so an Inspector node link highlights its card.
	const [ hoveredId, setHoveredId ] = useState< string | null >( null );
	// The sidecar shown in the selected node's place, or null.
	const [ sidecar, setSidecar ] = useState< string | null >( null );
	// The owners of the open "…" grids, outermost first.
	const [ stack, setStack ] = useState< string[] >( NONE );
	// The owner whose grid the keys opened last, so it opens on screen.
	const [ entered, setEntered ] = useState< string | null >( null );
	// Which canvas shows, and how the force canvas draws.
	const [ force, , toggleForce ] = usePersistedFlag(
		FORCE_CANVAS_STORAGE_KEY,
		false
	);
	const [ sinks, , toggleSinks ] = usePersistedFlag(
		FORCE_SINKS_STORAGE_KEY,
		false
	);
	const [ warm, , toggleWarm ] = usePersistedFlag(
		FORCE_WARM_STORAGE_KEY,
		false
	);
	// The selection as of the last render, for the controlled re-sync.
	const selectedRef = useRef( selectedId );
	selectedRef.current = selectedId;
	const dockRef = useRef< HTMLDivElement >( null );
	const canvasRef = useRef< SVGSVGElement | null >( null );

	// Re-sync the NODE selection to an external value (rename re-point).
	useEffect( () => {
		if ( selection === undefined ) {
			return;
		}
		// A consumer echoing the selection back keeps the sidecar on it.
		if ( selection !== selectedRef.current ) {
			setSidecar( null );
			// Another selection closes the grids, but not their own owner's.
			setStack( ( open ) => ( open[ 0 ] === selection ? open : NONE ) );
		}
		setSelectedId( selection );
		// Only a NODE supersedes an edge; null is the empty node selection.
		if ( null !== selection ) {
			setSelectedEdge( null );
		}
	}, [ selection ] );

	// Identity change (scope / mode / topology): no edge or hull survives it.
	useEffect( () => {
		setSelectedEdge( null );
		setSelectedHull( null );
		setSidecar( null );
		setStack( NONE );
	}, [ resetKey ] );

	// A draft has no sidecars to show: edit mode, either way, drops one.
	useEffect( () => {
		setSidecar( null );
		setStack( NONE );
	}, [ editMode ] );

	const nodeIds = useMemo(
		() => new Set< string >( graph.nodes.map( ( n ) => n.id ) ),
		[ graph.nodes ]
	);
	const ownerShown = null !== selectedId && nodeIds.has( selectedId );
	// An owner gone from the graph takes its sidecar, and its poll, with it.
	useEffect( () => {
		if ( ! ownerShown ) {
			setSidecar( null );
		}
	}, [ ownerShown ] );
	const shownSidecar = ! editMode && ownerShown ? sidecar : null;
	// The grids hang from a canvas card, so they close when it leaves.
	const rooted = useMemo(
		() => ( nodeIds.has( stack[ 0 ] ) ? stack : NONE ),
		[ nodeIds, stack ]
	);
	// One poller asks for the shown sidecar's row and every open grid owner's.
	const sidecarOwners = useMemo(
		() => [
			...new Set(
				[ shownSidecar, ...rooted ].filter( ( n ): n is string => !! n )
			),
		],
		[ shownSidecar, rooted ]
	);
	const sidecarRows = useSidecarRows( sidecarOwners );
	const gridsAsked = rooted.length > 0;
	// The polled rows by id, while a grid asks for them.
	const rowById = useMemo(
		() =>
			gridsAsked
				? new Map(
						( sidecarRows.graph?.nodes ?? NONE ).map( ( n ) => [
							n.id,
							n,
						] )
				  )
				: NO_ROWS,
		[ gridsAsked, sidecarRows.graph ]
	);
	// The outermost owner's canvas row, its sidecars until its poll answers.
	const rootRow = useMemo(
		() =>
			gridsAsked
				? graph.nodes.find( ( n ) => n.id === rooted[ 0 ] )
				: undefined,
		[ gridsAsked, graph.nodes, rooted ]
	);
	/**
	 * A grid owner's sidecars, as its live row lists them now: its polled row,
	 * or for the outermost owner alone, its canvas row before that answers.
	 *
	 * @param owner The grid's owner.
	 * @return Its sidecars.
	 */
	const sidecarsOf = useCallback(
		( owner: string ): Array< { name: string; class: string } > => {
			// A polled row answers alone; one listing none omits the key.
			const row = rowById.has( owner )
				? rowById.get( owner )
				: ( owner === rootRow?.id && rootRow ) || undefined;
			return row?.sidecars ?? NONE;
		},
		[ rowById, rootRow ]
	);
	/**
	 * Whether an owner's live row lists a sidecar.
	 *
	 * @param owner The grid owner whose row is read.
	 * @param name  The sidecar looked for in it.
	 * @return It does.
	 */
	const lists = useCallback(
		( owner: string, name: string | null ) =>
			sidecarsOf( owner ).some( ( c ) => c.name === name ),
		[ sidecarsOf ]
	);
	// @longform A grid stands only while its owner lists sidecars and the grid
	// it opened from still lists its owner.
	const grids = useMemo( () => {
		const gone = rooted.findIndex(
			( owner, depth ) =>
				0 === sidecarsOf( owner ).length ||
				( depth > 0 && ! lists( rooted[ depth - 1 ], owner ) )
		);
		return gone < 0 ? rooted : upTo( rooted, gone );
	}, [ rooted, sidecarsOf, lists ] );
	// A grid dropped from `grids` is closed, so it cannot return with its row.
	useEffect( () => {
		if ( grids !== stack ) {
			setStack( grids );
		}
	}, [ grids, stack ] );
	const gridOwner = grids[ 0 ];
	const rootSidecars = gridOwner ? sidecarsOf( gridOwner ) : NONE;
	const innermost = grids.at( -1 );
	let gridActive: string | null = null;
	if ( innermost ) {
		gridActive = lists( innermost, shownSidecar )
			? shownSidecar
			: sidecarsOf( innermost )[ 0 ]?.name ?? null;
	}
	// An Inspector click keeps the grids while it shows a sidecar they list.
	const showsGridSidecar =
		!! shownSidecar &&
		grids.some( ( owner ) => lists( owner, shownSidecar ) );
	const { rateRef: sidecarRateRef } = useGraphRates(
		sidecarRows.snapshot,
		resetKey
	);

	// @longform A sparkline point is a dump_metadata POLL REPLY, never the
	// canvas graph: an optimistic patch or a catalog republish rebuilds that,
	// and sampling a rebuild files a rate the counters never moved to earn.
	const snapshot = usePublishedGraph( 'snapshot' );
	const { rateRef, rateVersion } = useGraphRates( snapshot, resetKey );
	// One derivation for both scopes, off the per-node rate histories.
	const rateSeries = useMemo(
		() => aggregateSeries( rateRef.current, graph.nodes ),
		// rateVersion ticks on every poll; rateRef itself is stable.
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[ graph.nodes, rateRef, rateVersion ]
	);
	const hullRateSeries = useMemo(
		() =>
			aggregateSeries(
				rateRef.current,
				hullNodes( graph.nodes, hulls, selectedHull )
			),
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[ graph.nodes, hulls, selectedHull, rateRef, rateVersion ]
	);

	// Node + edge selection are mutually exclusive (unambiguous Delete).
	const selectNode = useCallback(
		( id: string | null ) => {
			setSelectedId( id );
			setSelectedEdge( null );
			setSelectedHull( null );
			setSidecar( null );
			onSelectionChange?.( id );
		},
		[ onSelectionChange ]
	);
	// Every selection but a pick from a grid closes the grids.
	const handleSelectNode = useCallback(
		( id: string | null ) => {
			selectNode( id );
			setStack( NONE );
		},
		[ selectNode ]
	);
	const handleSelectEdge = useCallback(
		( edge: EdgeEnds ) => {
			setSelectedEdge( edge );
			setSelectedId( null );
			setSidecar( null );
			setStack( NONE );
			// One selection at a time: an edge supersedes a hull.
			setSelectedHull( null );
			onSelectionChange?.( null );
		},
		[ onSelectionChange ]
	);

	// A press of the empty canvas, which clears a hull as well.
	const deselect = () => {
		setSelectedId( null );
		setSelectedEdge( null );
		setStack( NONE );
		setSelectedHull( null );
		onSelectionChange?.( null );
	};

	// Select an include's hull, from the canvas or a list; clears the rest.
	const selectHull = useCallback(
		( include: string ) => {
			setSelectedId( null );
			setSelectedEdge( null );
			setSelectedHull( include );
			setSidecar( null );
			setStack( NONE );
			onSelectionChange?.( null );
		},
		[ onSelectionChange ]
	);

	const handleRemoveNode = useCallback(
		( id: string ) => {
			onRemoveNode?.( id );
			if ( selectedId === id ) {
				setSelectedId( null );
				onSelectionChange?.( null );
			}
		},
		[ onRemoveNode, selectedId, onSelectionChange ]
	);
	const handleRemoveEdge = useCallback(
		( from: string, to: string ) => {
			onRemoveEdge?.( from, to );
			if (
				selectedEdge &&
				selectedEdge.from === from &&
				selectedEdge.to === to
			) {
				setSelectedEdge( null );
			}
		},
		[ onRemoveEdge, selectedEdge ]
	);
	const handleRemoveHull = useCallback(
		( name: string ) => {
			// Only a DIRECTLY-declared include has a line here to remove.
			if ( ! includes.includes( name ) ) {
				return;
			}
			onRemoveInclude?.( name );
			setSelectedHull( null );
		},
		[ includes, onRemoveInclude ]
	);

	// @longform Delete/Backspace removes the selection (skipped in form fields)
	// and Esc closes a grid. It hears a key last, on the window, so a dialog or
	// field that takes the key first marks it handled and the key stops here.
	useEffect( () => {
		const onKey = ( e: KeyboardEvent ) => {
			if (
				e.defaultPrevented ||
				( e.key !== 'Delete' &&
					e.key !== 'Backspace' &&
					e.key !== 'Escape' )
			) {
				return;
			}
			if ( isTypingTarget( e.target ) ) {
				return;
			}
			// Esc closes the innermost grid, focus back on the canvas.
			if ( 'Escape' === e.key ) {
				if ( grids.length > 0 ) {
					e.preventDefault();
					canvasRef.current?.focus( { preventScroll: true } );
					setStack( upTo( grids, grids.length - 1 ) );
				}
				return;
			}
			// A grid or a dialog owns its keys; the selection never gets them.
			if (
				shownSidecar ||
				( grids.length > 0 && e.target === canvasRef.current ) ||
				( e.target instanceof Element &&
					e.target.closest( '[role="dialog"], .topology-modal' ) )
			) {
				return;
			}
			if ( selectedId ) {
				// A borrowed node is locked; not deletable from here.
				const node = graph.nodes.find( ( n ) => n.id === selectedId );
				if ( Array.isArray( node?.origin ) && node.origin.length > 0 ) {
					return;
				}
				e.preventDefault();
				handleRemoveNode( selectedId );
			} else if ( editMode && selectedEdge ) {
				e.preventDefault();
				handleRemoveEdge( selectedEdge.from, selectedEdge.to );
			} else if ( editMode && selectedHull ) {
				if ( ! includes.includes( selectedHull ) ) {
					return;
				}
				e.preventDefault();
				handleRemoveHull( selectedHull );
			}
		};
		window.addEventListener( 'keydown', onKey );
		return () => window.removeEventListener( 'keydown', onKey );
	}, [
		grids,
		editMode,
		selectedId,
		shownSidecar,
		selectedEdge,
		selectedHull,
		includes,
		graph.nodes,
		handleRemoveNode,
		handleRemoveEdge,
		handleRemoveHull,
	] );

	// @longform A press off the canvas, which answers its own, closes the grids,
	// decided as it lands, in the capture phase: before a dialog it dismisses
	// unmounts, and before a control that stops it can hide it.
	const gridsOpen = grids.length > 0;
	useEffect( () => {
		if ( ! gridsOpen ) {
			return undefined;
		}
		const onPress = ( e: MouseEvent ) => {
			const target = e.target instanceof Element ? e.target : null;
			const inInspector =
				dockRef.current?.contains( target ) ||
				!! target?.closest(
					'.topology-modal, .topology-modal-backdrop'
				);
			const keep =
				canvasRef.current?.contains( target ) ||
				( showsGridSidecar && inInspector );
			if ( ! keep ) {
				setStack( NONE );
			}
		};
		document.addEventListener( 'mousedown', onPress, true );
		return () => document.removeEventListener( 'mousedown', onPress, true );
	}, [ gridsOpen, showsGridSidecar ] );
	/**
	 * Open a "…" grid at a depth of the stack, closing any open deeper, or
	 * close it when its own "…" is pressed again.
	 *
	 * @param depth 0 for a canvas card's grid, one more per grid.
	 * @param owner Whose sidecars it shows.
	 */
	const openSidecars = useCallback( ( depth: number, owner: string ) => {
		setEntered( null );
		setStack( ( open ) =>
			open[ depth ] === owner
				? upTo( open, depth )
				: [ ...open.slice( 0, depth ), owner ]
		);
	}, [] );
	/**
	 * Open a grid from Enter, as `openSidecars` does, but never close it.
	 *
	 * @param depth 0 for a canvas card's grid, one more per grid.
	 * @param owner Whose sidecars it shows.
	 */
	const enterSidecars = useCallback( ( depth: number, owner: string ) => {
		setEntered( owner );
		setStack( ( open ) =>
			open[ depth ] === owner
				? open
				: [ ...open.slice( 0, depth ), owner ]
		);
	}, [] );
	/**
	 * Show a node: a canvas node by selecting it, an owned one in the selected
	 * node's place.
	 *
	 * @param name The node to show.
	 */
	const openNode = ( name: string ) => {
		if ( nodeIds.has( name ) ) {
			handleSelectNode( name );
		} else {
			setSidecar( name );
		}
	};
	/**
	 * Show a sidecar in the place of the canvas node at the root of its chain,
	 * which it selects first.
	 *
	 * @param root The canvas node to select.
	 * @param name The sidecar shown in its place.
	 */
	const pickSidecarOf = useCallback(
		( root: string, name: string ) => {
			selectNode( root );
			setSidecar( name );
		},
		[ selectNode ]
	);
	/**
	 * Show the sidecar chosen from an open grid, of the canvas card the grids
	 * hang from. Every grid stays open.
	 *
	 * @param name The sidecar chosen.
	 */
	const pickSidecar = useCallback(
		( name: string ) => pickSidecarOf( openGridOwner( gridOwner ), name ),
		[ pickSidecarOf, gridOwner ]
	);
	/**
	 * The open grids on the canvas, the outermost below its owner's card,
	 * each drawing the one opened inside it. The canvas answers the owner's
	 * box even while it culls the card just off-screen, so the grids keep
	 * drawing and pan back in with it.
	 *
	 * @param canvas Where the canvas draws.
	 * @return The outermost popover, or null while the canvas has no box for
	 *         its owner.
	 */
	const drawGrids = useCallback(
		( { positionOf, surface, showDetail, reveal }: CanvasOverlayArgs ) => {
			const owner = openGridOwner( gridOwner );
			const anchor = positionOf( owner );
			return (
				anchor && (
					<SidecarsPopover
						key={ owner }
						owners={ grids }
						depth={ 0 }
						anchor={ anchor }
						sidecars={ rootSidecars }
						rows={ rowById }
						rates={ sidecarRateRef.current }
						surface={ surface }
						showDetail={ showDetail }
						shown={ shownSidecar }
						active={ gridActive }
						entered={ entered }
						onPick={ pickSidecar }
						onOpen={ openSidecars }
						onEnter={ enterSidecars }
						onReveal={ reveal }
					/>
				)
			);
		},
		[
			gridOwner,
			grids,
			rootSidecars,
			rowById,
			sidecarRateRef,
			shownSidecar,
			gridActive,
			entered,
			pickSidecar,
			openSidecars,
			enterSidecars,
		]
	);

	/** Swap the canvas, whose open grids and hover leave with it. */
	const swapCanvas = () => {
		toggleForce();
		setStack( NONE );
		setHoveredId( null );
	};

	// What both canvases take.
	const canvasProps = {
		parsed: graph,
		driftIds,
		selectedId,
		onSelect: handleSelectNode,
		selectedHull,
		onSelectHull: selectHull,
		onDeselect: deselect,
		hoveredId,
		onHover: setHoveredId,
		rateRef,
		editMode,
		selectedEdge,
		onSelectEdge: handleSelectEdge,
		svgRef: canvasRef,
		hulls,
	};

	// The shown node's rates: a sidecar's from its own poll.
	let rateInfo: RateEntry | null = null;
	if ( shownSidecar ) {
		rateInfo = sidecarRateRef.current.get( shownSidecar ) ?? null;
	} else if ( null !== selectedId ) {
		rateInfo = rateRef.current.get( selectedId ) ?? null;
	}

	const inspectorToggleLabel = inspectorCollapsed
		? __( 'Expand inspector', 'newspack-nodes' )
		: __( 'Collapse inspector', 'newspack-nodes' );

	return (
		<>
			{ showPalette && (
				<Palette
					editMode={ editMode }
					loading={ paletteLoading }
					onDropNode={ onDropNode }
					currentTopology={ currentTopology }
					declaredIncludes={ includes }
					onDropTopology={ onDropTopology }
				/>
			) }
			<Frame { ...frameProps } { ...( force && NO_LAYOUT_CHIPS ) }>
				{ force ? (
					<ForceCanvas
						{ ...canvasProps }
						seeded={ ! snapshot }
						sidecar={ shownSidecar }
						onPickSidecar={ pickSidecarOf }
						tree={ includeTree }
						resetKey={ resetKey }
						showSinks={ sinks }
						keepWarm={ warm }
						onKeepWarm={ toggleWarm }
						rateVersion={ rateVersion }
					/>
				) : (
					<SchematicCanvas
						{ ...canvasProps }
						viewportDelta={ viewportDelta }
						interactive={ interactive }
						onConnect={ onConnect }
						onOpenSidecars={ ( owner ) => openSidecars( 0, owner ) }
						onEnterSidecars={ ( owner ) =>
							enterSidecars( 0, owner )
						}
						overlay={ grids.length > 0 ? drawGrids : undefined }
						overlayActive={ gridActive }
					/>
				) }
			</Frame>
			{ /* Always present so the show/hide chevron is reachable with no selection. */ }
			{
				<div
					ref={ dockRef }
					className={ `topology-inspector-dock${
						inspectorCollapsed
							? ' topology-inspector-dock--collapsed'
							: ''
					}` }
				>
					<button
						type="button"
						className="newspack-nodes-rail-toggle topology-inspector__toggle"
						onClick={ () => onInspectorToggle?.() }
						aria-label={ inspectorToggleLabel }
						aria-expanded={ ! inspectorCollapsed }
						title={ inspectorToggleLabel }
					>
						{ inspectorCollapsed ? '‹' : '›' }
					</button>
					{ ! inspectorCollapsed && (
						<Inspector
							selectedId={ selectedId }
							sidecar={ shownSidecar }
							sidecarGraph={
								null !== shownSidecar &&
								sidecarRows.answered.includes( shownSidecar )
									? sidecarRows.graph
									: null
							}
							onOpenNode={ openNode }
							parsed={ graph }
							streamStatus={ streamStatus }
							rateInfo={ rateInfo }
							rateSeries={ rateSeries }
							hullRateSeries={ hullRateSeries }
							local={ local }
							debugLevel={ debugLevel }
							onAction={ onInspectorAction }
							onCompose={ onCompose }
							onSelect={ handleSelectNode }
							onHover={ setHoveredId }
							nodeIds={ nodeIds }
							editMode={ editMode }
							onUpdateArgs={ onUpdateArgs }
							onUpdateCommands={ onUpdateCommands }
							onRemoveNode={ handleRemoveNode }
							onRenameNode={ onRenameNode }
							onRemoveEdge={ handleRemoveEdge }
							onConnect={ onConnect }
							tree={ includeTree }
							includes={ includes }
							selectedHull={ selectedHull }
							hulls={ hulls }
							onOpenTopology={ onOpenTopology }
							onRemoveInclude={ onRemoveInclude }
							onRemoveHull={ handleRemoveHull }
							onSelectHull={ selectHull }
							currentTopology={ currentTopology }
							canvasToggles={
								<CanvasToggles
									force={ force }
									sinks={ sinks }
									warm={ warm }
									onForce={ swapCanvas }
									onSinks={ toggleSinks }
									onWarm={ toggleWarm }
								/>
							}
						/>
					) }
				</div>
			}
		</>
	);
}
