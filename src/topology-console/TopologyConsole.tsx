/**
 * The Topology Console: one canvas over a node graph, in two modes. View mode
 * paints the live graph of the worker the cwd mounts and drives it from a
 * REPL; edit mode paints a draft `.tsl` document and edits it with the same
 * commands. This module is the shell holding what both modes share — the cwd
 * mirrored off the Shell, the canvas layout, the modals and the toast — and
 * delegates every mechanism to a hook.
 *
 * Two substrate rules shape it. A typed line leaves through one door, riding a
 * TM_BYTESTREAM into the Shell rather than a per-action API (ADR-1), and a
 * reply comes back addressed to the node that minted the command instead of
 * correlated by an id (ADR-7). Steering follows the same rule: the live-canvas
 * poll moves by pointing `_cwd.target` at the new cwd, never by rewiring sinks.
 */

import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	createPortal,
} from '@wordpress/element';
import { __, _n, sprintf } from '@wordpress/i18n';

import { useContainerRefit } from '../shared/hooks/useContainerRefit';
import { useQueryParamState } from '../shared/hooks/useQueryParamState';
import { getQueryParam, setQueryParams } from '../shared/utils/queryParams';
import { formatCommandArgs } from '../runtime/command-args';
import CanvasFrame from './components/CanvasFrame';
import ConsoleShell from './components/ConsoleShell';
import { HeaderControls } from '../shared/components/Header';
import { ConfirmModal, PromptModal, NewNodeModal } from './components/Modal';

import OpenTopologyModal from './components/OpenTopologyModal';
import TopologySettingsPanel from './components/TopologySettingsPanel';

import {
	useClassCatalog,
	useTopology,
	useTopologyList,
	useVaults,
	TOPOLOGIES_CI,
} from './hooks/useCatalogs';
import { useJsCatalog } from './hooks/useJsCatalog';
import { isLayoutAnswer, useLayout } from './hooks/useLayout';
import type { SavedPositions } from './hooks/useLayout';
import { isSaveAnswer, useSaveTopology } from './hooks/useSaveTopology';
import { useDeleteTopology } from './hooks/useDeleteTopology';
import { useTopologyCatalog } from './hooks/useTopologyCatalog';
import { tabData } from '../station/loadTabBundle';
import consoleMeta from './tabMeta';
import { useConsoleGraph } from './hooks/useConsoleGraph';
import { useCanonicalNodes, driftNodeIds } from './hooks/useCanonicalNodes';
import { useGraphSource } from './hooks/useGraphSource';
import { buildComposeTargets } from './utils/composeTargets';
import { useCompletion } from './hooks/useCompletion';
import { useGraphHandlers } from './hooks/useGraphHandlers';
import { sseRefusal } from './core/outgoingGate';
import { useGraphSurface } from './hooks/useGraphSurface';
import { useCanvasLayout, LAYOUT_AUTO } from './hooks/useCanvasLayout';
import { useGraphReset } from '../debug-overlay/useGraphReset';
import { useNodeField, useNodeState, useNodeFill } from '../runtime/react';
import {
	useExpandedIncludes,
	expansionMatchesIncludes,
	invalidateExpandedIncludes,
	primeExpandedIncludes,
} from './hooks/useExpandedIncludes';
import { generateNodeName, withReplAnchor } from './utils/consoleGraph';
import { DraftProvider, useDraftInterpreter } from './DraftContext';
import { DraftInterpreterNode } from '../runtime/draft-interpreter-node';
import { CatalogProvider } from './CatalogContext';
import { LayoutProvider } from './LayoutContext';
import { ChromeProvider } from './ChromeContext';
import { snapToGrid } from './utils/autoLayout';
import { stampOrigins } from './utils/stampOrigins';
import { clusterLayout } from './utils/clusterLayout';
import { augmentWithVirtualEdges } from './utils/virtualEdges';
import { splitStatements } from '../runtime/shell-node';
import {
	setArgumentsLine,
	commandInvocationArgs,
	commandUsesConfig,
} from './utils/editorLines';
import { useCommandOnce } from '@newspack-nodes/shared/hooks/useCommandOnce';
import { scopeFromCwd, workerOfPath } from './utils/scope';
import { parseWorkerId, workerId } from '@newspack-nodes/shared/utils/workerId';
import { Core } from '../runtime/core';
import {
	isCompletionNode,
	isDumperNode,
	isMetadataNode,
} from '../runtime/node-kinds';
import {
	isRecord,
	newMessage,
	TYPE,
	VALUE,
	TM_BYTESTREAM,
} from '../runtime/message';
import names from '../runtime/reserved-node-names.json';
import {
	initSkin,
	PALETTE_COLLAPSED_STORAGE_KEY_LIVE,
	PALETTE_COLLAPSED_STORAGE_KEY_EDIT,
} from './themes';
import type { AttachedWorker } from '@newspack-nodes/shared/utils/workerId';
import type { CommandAnswer } from '@newspack-nodes/shared/hooks/useCommandOnce';
import type { TopologyCatalog } from './nodes/topology-catalog-node';
import type { TopologyExpansion } from '../runtime/draft-interpreter-node';
import type { DropStage } from './hooks/useGraphHandlers';
import type { EditedInvocation } from './utils/consoleGraph';
import type { IncludeNode } from './components/IncludeTree';
import type { Position } from './LayoutContext';
import type { MetadataGraphEdge } from '../runtime/metadata-node';
import type { StampedEntry, TranscriptEntry } from '../runtime/dumper-node';

/** Partition count per topology name. */
type Partitions = TopologyCatalog[ 'partitions' ];

/** The console's two modes: the live graph, or a draft `.tsl`. */
type Mode = 'view' | 'edit';

/** A ConfirmModal's two outcomes. */
interface Confirmation {
	onConfirm: () => void;
	onCancel: () => void;
}

/** A toast: its kind picks the colour. */
interface Toast {
	kind: 'success' | 'error';
	text: string;
}

/** The server layout for one topology, as `layouts get` answered it. */
interface SavedLayout {
	name: string;
	positions: SavedPositions;
	/** The fetch was refused, so the layout is unknown. */
	refused?: boolean;
}

/** An uploaded `.tsl`, parked until its expansion lands. */
interface PendingUpload {
	tsl: string;
	name: string;
	includes: string[];
	fileName: string;
}

/**
 * Order a topology catalog for a menu: active topologies first, then
 * alphabetical. The page-load seed and the live Path menu both sort through
 * this, so the two orders cannot drift.
 *
 * @param partitions Partition count per topology; only the keys are read.
 * @param active     Topologies the fleet spawns.
 * @return Topology names, active ones first.
 */
function sortTopologies( partitions: Partitions, active: string[] ) {
	const activeSet = new Set( active );
	return Object.keys( partitions ).sort( ( a, b ) => {
		const ad = activeSet.has( a ) ? 0 : 1;
		const bd = activeSet.has( b ) ? 0 : 1;
		return ad !== bd ? ad - bd : a.localeCompare( b );
	} );
}

/**
 * Partition indices `0..n-1` for one topology. A topology the catalog does not
 * name counts as one partition, so its menu entry still offers p0 instead of
 * nothing to select.
 *
 * @param partitions Partition count per topology.
 * @param topology   Topology to enumerate.
 * @return Indices, ascending.
 */
function partitionIndices( partitions: Partitions, topology: string ) {
	const n = partitions[ topology ] || 1;
	return Array.from( { length: n }, ( _, i ) => i );
}

/**
 * Every cwd the Path menu offers: the browser-local graph (`''`), the request
 * scope (`_http`), and one `{topology}.p{N}` mount per partition of each ACTIVE
 * topology. An inactive topology has no worker listening, so its path would
 * name a destination that answers nothing.
 *
 * @param partitions Partition count per topology.
 * @param active     Topologies the fleet spawns.
 * @return Selectable cwds.
 */
function buildPathOptions( partitions: Partitions, active: string[] ) {
	const activeSet = new Set( active );
	return [
		'',
		'_http',
		...sortTopologies( partitions, active )
			.filter( ( t ) => activeSet.has( t ) )
			.flatMap( ( t ) =>
				partitionIndices( partitions, t ).map( ( p ) =>
					workerId( t, p )
				)
			),
	];
}

/**
 * The settings-panel defaults `Admin::register_topology_console_tab_bundle()`
 * localizes for this tab. Each is absent on a page that enqueued the bundle
 * without them, so each read carries its own default. The topology counts and
 * active set it also localizes reach the console through `useTopologyCatalog`.
 */
interface ConsoleLocalizedData {
	/** Partition count a topology inherits when it declares none. */
	configNumPartitions?: number;
	/**
	 * Seconds the substrate falls back to when a topology declares no
	 * `stale_timeout`.
	 */
	configStaleTimeout?: number;
	/**
	 * Idle window a topology inherits when it declares none; 0 keeps its
	 * workers resident.
	 */
	configOnDemandIdle?: number;
}

/**
 * localStorage key the canvas position map persists under. View mode keys by
 * the cwd-derived scope; edit mode keys by the topology being edited, because
 * an unactivated topology has no worker to `cd` onto and every draft would
 * otherwise collide on one key.
 *
 * @param    args The mode, the topology open, and the cwd's storage scope.
 * @return The key, or null in edit mode with nothing open.
 * @testonly Exported for its own unit tests; the console is the caller.
 */
export function layoutStorageKey( {
	mode,
	editingName,
	scopeKey,
}: {
	/** 'edit' or 'view'. */
	mode: string;
	/** Topology open in the editor; '' when nothing is open. */
	editingName: string;
	/** Storage scope from `scopeFromCwd( cwd ).key`. */
	scopeKey: string;
} ): string | null {
	if ( 'edit' === mode ) {
		return editingName
			? `newspack-nodes:topology:edit:${ editingName }`
			: null;
	}
	return `newspack-nodes:topology:${ scopeKey }`;
}

/**
 * Browser console `status` summary — the JS analogue of the PHP cli's
 * `status_lines`: the SSE session, the cwd, and the worker it mounts.
 *
 * @param    args The session, the cwd, and the worker it mounts.
 * @return One string per line of the summary.
 * @testonly Exported for its own unit tests; the console is the caller.
 */
export function statusLines( {
	sseSession,
	cwd,
	worker,
}: {
	/**
	 * Command session the stream carries; null before the SSE handshake
	 * completes.
	 */
	sseSession: string | null;
	/** Mirrored shell cwd; '' is the local graph. */
	cwd: string;
	/** Worker the cwd mounts, or null for the local graph. */
	worker: AttachedWorker | null;
} ) {
	if ( ! sseSession ) {
		return [ 'Browser console — no SSE session (not connected).' ];
	}
	return [
		`Browser console — SSE session ${ sseSession }`,
		`  cwd: ${ cwd || '/' }`,
		worker
			? `  attached worker: ${ workerId(
					worker.topology,
					worker.partition
			  ) }`
			: '  no attached worker (local graph).',
	];
}

/**
 * The worker a path is mounted on, when the Path menu offers that worker: an
 * active worker the path equals or descends from. The local graph, `_http`
 * and an inactive worker mount none. Resolved once a render for the cwd, it
 * is the one gate the SSE stream, the status lines, EDIT and drift share.
 *
 * @param    path    Path to resolve, usually the mirrored cwd.
 * @param    options Every cwd the Path menu offers.
 * @return The worker, or null when the path mounts none.
 * @testonly Exported for its own unit tests; the console is the caller.
 */
export function mountedWorker(
	path: string,
	options: string[]
): AttachedWorker | null {
	const worker = workerOfPath( path );
	return worker &&
		options.includes( workerId( worker.topology, worker.partition ) )
		? worker
		: null;
}

/**
 * Does this destination's reply come back over the stream? True only for an
 * attached-worker TO, whose reply is asynchronous and needs a live stream; a
 * local send answers in-process and needs no session.
 *
 * @param    to Message TO path, or the cwd a send would inherit.
 * @return True when the send must wait for a live SSE session.
 * @testonly Exported for its own unit tests; the console is the caller.
 */
export function toNeedsSseSession( to: string | null ) {
	return null !== workerOfPath( to );
}

/** Height in px of the REPL bar, the chrome below the transcript. */
const CONSOLE_REPL_BAR_PX = 38;

/**
 * Height in px the REPL's resize handle subtracts from the transcript. The
 * handle straddles the transcript's top border on absolute positioning rather
 * than stacking above it, so it subtracts nothing; the term stays named so the
 * ceiling below reads as the sum of the chrome it accounts for.
 */
const CONSOLE_RESIZE_HANDLE_PX = 0;

/** Floor for that ceiling; a short console keeps a usable transcript. */
const REPL_MIN_HEIGHT_PX = 80;

/**
 * Ceiling for the REPL transcript, derived from the measured `.topology-app`
 * height so it tracks the real grid instead of a hardcoded guess. Floors at
 * `REPL_MIN_HEIGHT_PX` so a short console never collapses the transcript.
 *
 * @param    appHeight Measured app height in px; 0 before layout.
 * @return The ceiling in px, or null before layout so the footer keeps its
 *         own fallback.
 * @testonly Exported for its own unit tests; the console is the caller.
 */
export function replCeilingFromAppHeight( appHeight: number ): number | null {
	if ( ! appHeight || appHeight <= 0 ) {
		return null;
	}
	return Math.max(
		REPL_MIN_HEIGHT_PX,
		appHeight - CONSOLE_REPL_BAR_PX - CONSOLE_RESIZE_HANDLE_PX
	);
}

/**
 * Topology the page opens on, honoring a `?topology=` deep link. An unknown
 * name opens the catalog's first topology in menu order rather than stranding
 * the console on one this install has never registered.
 *
 * @param    t          The `?topology=` value, or null when absent.
 * @param    partitions Partition count per known topology.
 * @param    active     Topologies the fleet spawns.
 * @return The topology to open; undefined when the catalog is empty.
 * @testonly Exported for its own unit tests; the console is the caller.
 */
export function topologyFromParam(
	t: string | null,
	partitions: Partitions,
	active: string[]
): string | undefined {
	if ( t && Object.prototype.hasOwnProperty.call( partitions, t ) ) {
		return t;
	}
	return sortTopologies( partitions, active )[ 0 ];
}

/**
 * Partition the page opens on, honoring `?partition=`. Anything that is not a
 * non-negative integer opens p0, the one partition every topology has.
 *
 * @param raw The `?partition=` value, or null when absent.
 * @return The partition index.
 */
function partitionFromParam( raw: string | null ) {
	const p = parseInt( raw || '0', 10 );
	return Number.isInteger( p ) && p >= 0 ? p : 0;
}

/**
 * The empty transcript, shared so an unpopulated Dumper hands back the same
 * reference on every render and the REPL footer sees an unchanged prop.
 */
const EMPTY_TRANSCRIPT: StampedEntry[] = [];

/**
 * localStorage key the palette's collapsed state persists under. Edit and view
 * keep separate keys because their defaults differ: the palette opens in edit
 * mode, where it is the source of new nodes, and starts collapsed in view mode.
 *
 * @param mode 'edit' or 'view'.
 * @return The storage key.
 */
function paletteKeyFor( mode: string ) {
	return 'edit' === mode
		? PALETTE_COLLAPSED_STORAGE_KEY_EDIT
		: PALETTE_COLLAPSED_STORAGE_KEY_LIVE;
}

/**
 * Topology Console station tab — the live graph canvas and its REPL in view mode,
 * the draft topology editor in edit mode.
 *
 * @param props The station's header slot.
 * @return Rendered component.
 */
export default function TopologyConsole( {
	headerControlsSlot,
}: {
	/**
	 * Station shared-header slot to portal the controls into; null renders
	 * none, undefined renders them inline.
	 */
	headerControlsSlot?: Element | null;
} ) {
	// Live topology catalog (counts + active set) from topologies.dump.
	const {
		partitions: topologyWorkers,
		active: activeTopologies,
		entries: topologyEntries,
		reload: reloadCatalog,
	} = useTopologyCatalog();
	const [ heldTopology, setTopology ] = useQueryParamState(
		'topology',
		( raw ) => topologyFromParam( raw, topologyWorkers, activeTopologies ),
		( name ) => ( 'string' === typeof name && name ? name : null )
	);
	const topology =
		'string' === typeof heldTopology ? heldTopology : undefined;
	// Every topology has p0, so the bar leaves it out.
	const [ heldPartition, setPartition ] = useQueryParamState(
		'partition',
		partitionFromParam,
		( p ) => ( 'number' === typeof p && p > 0 ? String( p ) : null )
	);
	const partition = 'number' === typeof heldPartition ? heldPartition : 0;
	// Display-only mirror of GraphView's authoritative selection.
	const [ selectedId, setSelectedId ] = useState< string | null >( null );
	// edit freezes a draft; the snapshot is the edit-entry copy.
	const [ mode, setMode ] = useState< Mode >( 'view' );
	// The document IS an interpreter; `draft` is the graph read off it.
	const draftDoc = useDraftInterpreter();
	const {
		graph: draft,
		refusals: draftRefusals,
		isDirty: draftIsDirty,
		markSaved: markDraftSaved,
		run: runDraft,
		load: loadDraft,
		reseed: reseedDraft,
		dump: dumpDraft,
		setCatalog: setDraftCatalog,
		replaceCommands,
		assertResolved,
		revertIncludes,
	} = draftDoc;
	const [ editingName, setEditingName ] = useState( '' );
	// Source of the topology being edited; drives the DELETE button.
	const [ editingSource, setEditingSource ] = useState( '' );

	// { name, drop } for a just-dropped topology awaiting its cluster layout.
	const pendingClusterRef = useRef< { name: string; drop: Position } | null >(
		null
	);

	const [ discardModal, setDiscardModal ] = useState<
		( Confirmation & { body: string } ) | null
	>( null );
	// Live-mode palette drop with declared args stages here (NewNodeModal).
	const [ pendingDrop, setPendingDrop ] = useState< DropStage | null >(
		null
	);
	const [ saveModal, setSaveModal ] = useState< {
		initialName?: string;
	} | null >( null );
	// What the in-flight write carries; null when it carries a live graph.
	const sentGraphRef = useRef< string | null >( null );
	// { name } while the post-save "Activate now?" prompt is up, else null.
	const [ activateModal, setActivateModal ] = useState< {
		name: string;
	} | null >( null );
	// Pending delete confirm: { name } while ConfirmModal is up, else null.
	const [ deleteModal, setDeleteModal ] = useState< { name: string } | null >(
		null
	);
	const [ openModalShown, setOpenModalShown ] = useState( false );
	const [ settingsOpen, setSettingsOpen ] = useState( false );
	const [ toast, setToast ] = useState< Toast | null >( null );
	// Palette chrome shared with the debug overlay; key varies by mode.
	const {
		paletteCollapsed,
		togglePaletteCollapsed,
		inspectorCollapsed,
		toggleInspectorCollapsed,
		transcriptOverlayPx,
		openInspectorOnSelect,
		replChromeProps,
		setReplExpanded,
		replInputRef,
	} = useGraphSurface( {
		paletteKey: paletteKeyFor( mode ),
		defaultCollapsed: 'edit' !== mode,
	} );
	// Apply the persisted skin to <html> on mount (global root class).
	useEffect( () => {
		initSkin();
	}, [] );
	const topologyList = useTopologyList( { enabled: openModalShown } );
	const {
		open: openTopology,
		topology: openedTopology,
		error: openError,
	} = useTopology( { scope: 'editor', groupChildren: false } );
	// Two catalogs: PHP (HTTP; workers/edit) and JS (browser make_node).
	const phpCatalog = useClassCatalog( { enabled: true } );
	const catalogClasses = phpCatalog.classes;
	// `_repl` is a canvas node, never a line the document holds.
	const editGraph = useMemo( () => withReplAnchor( draft ), [ draft ] );
	const jsCatalog = useJsCatalog();
	const vaultCatalog = useVaults( { enabled: true } );
	// Measure .topology-app so the REPL ceiling tracks real height.
	const appRef = useRef< HTMLDivElement >( null );
	const [ appHeight, setAppHeight ] = useState( 0 );
	const measureApp = useCallback( () => {
		if ( appRef.current ) {
			setAppHeight( appRef.current.offsetHeight );
		}
	}, [] );
	useEffect( measureApp, [ measureApp ] );
	useContainerRefit( appRef, measureApp, [ measureApp ], 0 );
	const replMaxHeightPx = replCeilingFromAppHeight( appHeight );

	// Dumper verbosity dial (0/1/2); a ref so it's read without re-binding.
	const debugLevelRef = useRef( 0 );

	// The topology a save is creating, so its reply can offer to activate it.
	const newTopologyRef = useRef< string | null >( null );

	// "reset graph" stashes the cwd so the shell sync can restore it.
	const cwdRestoreRef = useRef< string | null >( null );

	// Shell cwd mirrored into React; shell.path is the source of truth.
	const [ cwd, setCwd ] = useState( '' );

	// Every cwd the Path menu can select; recomputed from the live catalog.
	const pathOptions = useMemo(
		() => buildPathOptions( topologyWorkers, activeTopologies ),
		[ topologyWorkers, activeTopologies ]
	);
	const cwdWorker = useMemo(
		() => mountedWorker( cwd, pathOptions ),
		[ cwd, pathOptions ]
	);

	// SSE off in edit mode, and off a cwd `cwdWorker` finds no worker under.
	const { status, sseSession, shell, seedError, outgoing } = useConsoleGraph(
		{
			// An empty catalog names no topology; '' is the hook's "none".
			topology: topology ?? '',
			partition,
			enabled: mode !== 'edit',
			// One RemoteIpc per active worker, keyed by {topology}.p{N}.
			workers: pathOptions.filter( ( o ) => parseWorkerId( o ) ),
			streamEnabled: null !== cwdWorker,
			debugLevelRef,
			catalog: phpCatalog,
		}
	);
	useEffect( () => {
		const error = seedError || phpCatalog.error || openError;
		if ( ! error ) {
			return;
		}
		// A slice's error is a STRING; a thrown seed error is an Error.
		const said =
			isRecord( error ) && isRecord( error.data )
				? error.data.message
				: null;
		const msg =
			( 'string' === typeof error && error ) ||
			( 'string' === typeof said && said ) ||
			( isRecord( error ) &&
				'string' === typeof error.message &&
				error.message ) ||
			__( 'Failed to load the PHP class catalog.', 'newspack-nodes' );
		setToast( { kind: 'error', text: msg } );
	}, [ seedError, phpCatalog.error, openError ] );

	// Canvas and transcript state live on their own runtime nodes.
	const { graph: parsed, hasNodes: parsedHasNodes } = useGraphSource( {
		coreFallback: false,
	} );
	const uptime = useNodeState( names.UPTIME, 'uptime' )?.toString() ?? null;
	// Tab-completion candidates from `_completion` ( { candidates, seq } ).
	const completion =
		useNodeField( names.COMPLETION, isCompletionNode, 'candidates' ) ??
		null;
	const transcript =
		useNodeField( names.OUTPUT, isDumperNode, 'transcript' ) ??
		EMPTY_TRANSCRIPT;
	// Same slot for the verbosity dial the `debug_level` builtin moves.
	const debugLevel = Number(
		useNodeState( names.OUTPUT, 'debug_level' ) ?? 0
	);

	// The silent canvas polls fill the CommandInterpreter directly.
	const fillCommandInterpreter = useNodeFill( names.COMMAND_INTERPRETER );

	// Re-sync mirrored cwd on shell change; restore pre-reset cwd on reset.
	useEffect( () => {
		if ( shell ) {
			if ( cwdRestoreRef.current !== null ) {
				shell.path = cwdRestoreRef.current;
				cwdRestoreRef.current = null;
			}
			setCwd( shell.path );
		}
	}, [ shell ] );

	// Derive the display/storage scope from the cwd, not stale topology state.
	const scope = scopeFromCwd( cwd );

	/**
	 * Whose includes are we showing? The draft in edit mode; in view mode, the
	 * topology on screen — reading draft.includes there leaks a stale edit's
	 * hulls onto a completely different topology's live graph.
	 */
	const viewedIncludes = useMemo( () => {
		const entry = ( topologyEntries || [] ).find(
			( t ) => t.name === scope.label
		);
		return entry?.includes || [];
	}, [ topologyEntries, scope.label ] );
	// @longform An uploaded .tsl is the one document that arrives with NO
	// expansion — `topologies get` ships one, a file does not — and it cannot
	// be loaded without it: every included node would read as declared by
	// this document, and the next save would write them into the file. So an
	// upload parks here, the expansion below is asked for ITS includes, and
	// the effect beside `handleUpload` loads the document once that answer
	// names them.
	const [ pendingUpload, setPendingUpload ] =
		useState< PendingUpload | null >( null );

	const activeIncludes = useMemo(
		() =>
			pendingUpload?.includes ??
			( 'edit' === mode ? draft.includes || [] : viewedIncludes ),
		[ pendingUpload, mode, draft.includes, viewedIncludes ]
	);

	// The composed `topologies expand` result for that include set.
	const { expansion, error: expandError } = useExpandedIncludes(
		activeIncludes,
		{
			// An upload is asked in the form the editor loads.
			groupChildren: ! pendingUpload && 'edit' !== mode,
		}
	);
	// Last expand error we toasted; `mode` in the deps re-fires otherwise.
	const toastedExpandErrorRef = useRef< string | null >( null );
	// Previous expansion, so reconcile can diff old vs new on each change.
	const seededExpansionRef = useRef< TopologyExpansion | null >( null );
	useEffect( () => {
		// The draft is inert outside edit mode; skip the wasted reconcile.
		if ( mode !== 'edit' ) {
			return;
		}
		// A re-seed is a reload: dump against the old expansion, load the new.
		const prev = seededExpansionRef.current;
		// Unless THIS document owns the expansion, a save writes it empty.
		const isOurs = expansionMatchesIncludes( expansion, draft.includes );
		if (
			isOurs &&
			JSON.stringify( prev ) !== JSON.stringify( expansion )
		) {
			reseedDraft( prev, expansion );
			seededExpansionRef.current = expansion;
		}
	}, [ expansion, mode, draft.includes, reseedDraft ] );

	// A draft loads past a broken line; say which lines, and why.
	useEffect( () => {
		if ( ! draftRefusals.length ) {
			return;
		}
		const lines = draftRefusals.map( ( r ) =>
			sprintf(
				// translators: 1: source line, 2: the statement, 3: why it was refused.
				__( 'line %1$d: %2$s — %3$s', 'newspack-nodes' ),
				r.line,
				r.statement,
				r.message
			)
		);
		setToast( { kind: 'error', text: lines.join( '\n' ) } );
	}, [ draftRefusals ] );

	// Pick the catalog where make_node runs: JS at cwd '/', else PHP.
	const catalog =
		mode !== 'edit' && scope.key === 'local' ? jsCatalog : phpCatalog;
	// Class-name → schema map the catalog context and the save path both read.
	const schemasByShellName = useMemo(
		() =>
			Object.fromEntries(
				catalog.classes.map( ( c ) => [ c.shell_name, c ] )
			),
		[ catalog.classes ]
	);

	// A blank canvas loads nothing, so the load sites alone miss it.
	useEffect(
		() => setDraftCatalog( catalog.classes ),
		[ catalog.classes, setDraftCatalog ]
	);

	/**
	 * THE way a document enters the editor: the OPEN dialog, an upload and the
	 * flip into edit mode all land here.
	 *
	 * One sequence rather than three, because the editor identity it sets is
	 * what Download names the file after and what Save prefills — a second copy
	 * that skipped that step would leave the last-opened topology's name on the
	 * new document.
	 *
	 * @param doc The document to load.
	 * @return The editor holds the document when this returns.
	 */
	const loadIntoEditor = useCallback(
		( {
			tsl,
			expansion: fetchedExpansion,
			resolvedConfigEdges = null,
			name,
			source = '',
			fromServer = true,
		}: {
			/** Source text. */
			tsl: string;
			/**
			 * The expansion this document's borrowed nodes come from. REQUIRED
			 * once the document declares an include, and the load throws
			 * without it: every included node would read as declared by this
			 * document, and the next save would write them into the file.
			 */
			expansion?: TopologyExpansion;
			/** Server-resolved config edges. */
			resolvedConfigEdges?: MetadataGraphEdge[] | null;
			/** Editor identity. */
			name: string;
			/** 'stock' | 'user' | '' for local. */
			source?: string;
			/**
			 * Whether the document has a server home. It drives the two things
			 * that genuinely differ between an opened topology and an
			 * uploaded file: a server document re-baselines, so the load
			 * starts clean, and its config edges can be asserted against the
			 * server's resolved list. An upload is unsaved work the moment it
			 * lands, so leaving still prompts — and with no resolved list,
			 * asserting would throw on any `<config:…>` token.
			 */
			fromServer?: boolean;
		} ) => {
			const includes = DraftInterpreterNode.includesOf( tsl );
			// Loud: loading a borrowed graph with no expansion is data loss.
			if ( includes.length && ! fetchedExpansion ) {
				throw new Error(
					`loadIntoEditor( '${ name }' ): includes ${ includes.join(
						' '
					) } but no expansion`
				);
			}
			primeExpandedIncludes( includes, fetchedExpansion, {
				groupChildren: false,
			} );
			setDraftCatalog( catalogClasses );
			// Sync ref: re-fetch diffs vs THIS, not EMPTY.
			seededExpansionRef.current = fetchedExpansion ?? null;
			// An uploaded document has no stored copy to be equal to.
			loadDraft( tsl, fetchedExpansion, resolvedConfigEdges, {
				stored: fromServer,
			} );
			if ( fromServer ) {
				assertResolved( resolvedConfigEdges );
			}
			setEditingName( name );
			setEditingSource( source );
			setSelectedId( null );
			// Close settings so the panel reseeds from loaded frontmatter.
			setSettingsOpen( false );
		},
		[ assertResolved, catalogClasses, loadDraft, setDraftCatalog ]
	);

	/**
	 * Blank the editor: an empty document, no name, no source, no expansion to
	 * reconcile against. The empty document IS its own baseline, so nothing
	 * here re-bases by hand.
	 */
	const discardDraft = useCallback( () => {
		seededExpansionRef.current = null;
		loadDraft( '' );
		setEditingName( '' );
		setEditingSource( '' );
	}, [ loadDraft ] );

	/**
	 * The topology the editor is waiting on, as `{ name, announce }`, or null
	 * when nothing is opening.
	 *
	 * Both entry points — the flip into edit mode and the OPEN dialog — name
	 * what they want here rather than awaiting a `topologies get` of their own
	 * beside their own `classes dump`. The ask rides the batched tick, and the
	 * effect below is the one place that turns a topology into a draft.
	 */
	const [ opening, setOpening ] = useState< {
		name: string;
		announce: boolean;
	} | null >( null );

	const openForEdit = useCallback(
		( name: string, announce: boolean ) => {
			setOpening( { name, announce } );
			openTopology( name );
		},
		[ openTopology ]
	);

	useEffect( () => {
		// Settled, not non-empty: no `fans_out`, no fan-out semantics.
		if (
			! opening ||
			! openedTopology ||
			openedTopology.name !== opening.name ||
			phpCatalog.loading ||
			phpCatalog.error
		) {
			return;
		}
		setOpening( null );
		try {
			loadIntoEditor( {
				tsl: openedTopology.tsl,
				expansion: openedTopology.expanded,
				resolvedConfigEdges: openedTopology.resolved_config_edges,
				name: openedTopology.name,
				source: openedTopology.source,
			} );
			if ( opening.announce ) {
				setToast( {
					kind: 'success',
					text: sprintf(
						// translators: 1: topology name, 2: source (stock or user).
						__( 'Loaded %1$s (%2$s).', 'newspack-nodes' ),
						openedTopology.name,
						openedTopology.source ?? ''
					),
				} );
			}
		} catch ( e ) {
			// Draft stays blank; surface WHY, don't go silent.
			const said =
				isRecord( e ) && isRecord( e.data ) ? e.data.message : null;
			const msg =
				( 'string' === typeof said && said ) ||
				( isRecord( e ) &&
					'string' === typeof e.message &&
					e.message ) ||
				__( 'Failed to load topology.', 'newspack-nodes' );
			setToast( { kind: 'error', text: msg } );
		}
	}, [
		opening,
		openedTopology,
		phpCatalog.loading,
		phpCatalog.error,
		loadIntoEditor,
	] );

	// Server-saved layout (fetchLayout): seed source, autoLayout is fallback.
	const [ savedLayout, setSavedLayout ] = useState< SavedLayout | null >(
		null
	);
	const effectiveTopologyName =
		mode === 'edit' && editingName ? editingName : topology;

	// A refused fetch lays the canvas out afresh but marks the layout unknown.
	const onLayoutFetched = useCallback(
		( { result, error, args }: CommandAnswer ) => {
			if ( error ) {
				setToast( { kind: 'error', text: error } );
			}
			const layout = isLayoutAnswer( result ) ? result : null;
			if ( null !== result && null === layout ) {
				Core.printLessOften(
					'ERROR: TopologyConsole: layouts get answered no layout'
				);
			}
			setSavedLayout( {
				name: args[ 0 ],
				positions: layout?.positions ?? LAYOUT_AUTO,
				refused: Boolean( error ),
			} );
		},
		[]
	);
	const { fetchLayout, saveLayout } = useLayout( {
		onFetched: onLayoutFetched,
		onSaved: ( { result, error, args } ) => {
			if ( error ) {
				setToast( { kind: 'error', text: error } );
				return;
			}
			if ( ! isLayoutAnswer( result ) ) {
				Core.printLessOften(
					'ERROR: TopologyConsole: layouts save answered no layout'
				);
				return;
			}
			setSavedLayout( ( current ) =>
				current && current.name !== args[ 0 ]
					? current
					: { name: args[ 0 ], positions: result.positions }
			);
			setToast( {
				kind: 'success',
				text: sprintf(
					// translators: %s: topology name.
					__( 'Saved layout for %s.', 'newspack-nodes' ),
					result.name
				),
			} );
		},
	} );

	useEffect( () => {
		if ( ! effectiveTopologyName ) {
			setSavedLayout( null );
			return;
		}
		// Null while fetching so init can't lock in stale positions.
		setSavedLayout( null );
		fetchLayout( effectiveTopologyName );
	}, [ effectiveTopologyName, fetchLayout ] );

	const currentSavedLayout =
		savedLayout?.name === effectiveTopologyName ? savedLayout : null;
	const savedPositions = currentSavedLayout?.positions ?? null;
	const savedIsAuto = LAYOUT_AUTO === savedPositions;

	const [ resetConfirm, setResetConfirm ] = useState< Confirmation | null >(
		null
	);

	// Null unless the saved map places a node.
	const savedPositionsToOverrides = useCallback(
		( saved: Record< string, number[] > | null ) => {
			if ( ! saved ) {
				return null;
			}
			const next: Record< string, Position > = {};
			for ( const [ id, xy ] of Object.entries( saved ) ) {
				if ( Array.isArray( xy ) && xy.length >= 2 ) {
					next[ id ] = { x: xy[ 0 ], y: xy[ 1 ] };
				}
			}
			return Object.keys( next ).length > 0 ? next : null;
		},
		[]
	);

	// Server layout fits only a matching-worker or edit scope, not cwd "/".
	const isServerScope =
		mode === 'edit' || ( scope.isWorker && scope.label === topology );

	// Edit-mode Reset blocks the server seed so the canvas autoLayouts.
	const [ serverSeedBlocked, setServerSeedBlocked ] = useState( false );
	useEffect( () => {
		setServerSeedBlocked( false );
	}, [ effectiveTopologyName, scope.key, mode ] );

	const serverLayout = useMemo(
		() =>
			LAYOUT_AUTO === savedPositions
				? LAYOUT_AUTO
				: savedPositionsToOverrides( savedPositions ),
		[ savedPositions, savedPositionsToOverrides ]
	);
	const canvasServerLayout =
		isServerScope && ! serverSeedBlocked ? serverLayout : null;

	// Graph canvas renders: frozen draft in edit, live metadata in view.
	const layoutGraph = useMemo(
		() =>
			augmentWithVirtualEdges(
				mode === 'edit' ? editGraph : parsed,
				catalog.classes
			),
		[ mode, editGraph, parsed, catalog.classes ]
	);

	// VIEW waits for a REAL node; scaffolding-only layout tucks everything.
	const serverFetchResolved =
		! effectiveTopologyName || currentSavedLayout !== null;
	const graphHasContent =
		mode === 'edit' ? layoutGraph.nodes.length > 0 : parsedHasNodes;
	// Edit mode draws virtual edges off the catalog, so it waits for it too.
	const layoutReady =
		graphHasContent &&
		( ! isServerScope || serverFetchResolved ) &&
		( 'edit' !== mode || ! phpCatalog.loading );

	// One layout entry per scope (view) or edited topology (edit).
	const positionStorageKey = layoutStorageKey( {
		mode,
		editingName,
		scopeKey: scope.key,
	} );
	// useCanvasLayout owns positions: autoLayout once, then drags mutate it.
	const {
		positions: positionOverrides,
		viewport,
		viewportDelta,
		canReset,
		onPositionChange: handlePositionChange,
		onViewportChange: handleViewportChange,
		renamePosition,
		markDirty,
		resetLayout,
	} = useCanvasLayout( {
		storageKey: positionStorageKey,
		graph: layoutGraph,
		ready: layoutReady,
		serverLayout: canvasServerLayout,
	} );
	// Untouched since autoLayout placed it, so Save Layout writes "auto".
	const layoutIsAuto =
		! canReset &&
		( null === canvasServerLayout || LAYOUT_AUTO === canvasServerLayout );

	// Shared graph-dirty + Reset Graph logic (identical to the debug overlay).
	const {
		resetGraph: resetLocalGraphCore,
		canResetGraph,
		userNodeIds,
	} = useGraphReset( {
		gate: outgoing,
		shell,
		nodes: parsed.nodes,
		isLocalScope: '' === cwd,
		canRebuild: mode !== 'edit',
		markDirty,
	} );

	// Save Layout chip gate: what Save would write differs from the save.
	const layoutDivergesFromSaved = useMemo( () => {
		const saved = savedPositions;
		// Null only while the fetch is pending: nothing to diverge from yet.
		if ( null === saved ) {
			return false;
		}
		// Only ids still on the canvas; skip a deleted node's stale override.
		const liveIds = new Set( layoutGraph.nodes.map( ( n ) => n.id ) );
		const overrideIds = Object.keys( positionOverrides ).filter( ( id ) =>
			liveIds.has( id )
		);
		if ( layoutIsAuto ) {
			return ! savedIsAuto && overrideIds.length > 0;
		}
		if ( LAYOUT_AUTO === saved ) {
			return true;
		}
		if ( overrideIds.length !== Object.keys( saved ).length ) {
			return true;
		}
		for ( const id of overrideIds ) {
			const cur = positionOverrides[ id ];
			const sav = saved[ id ];
			if ( ! Array.isArray( sav ) || sav.length < 2 ) {
				return true;
			}
			if ( cur.x !== sav[ 0 ] || cur.y !== sav[ 1 ] ) {
				return true;
			}
		}
		return false;
	}, [
		positionOverrides,
		savedPositions,
		savedIsAuto,
		layoutIsAuto,
		layoutGraph,
	] );

	// Reset Layout chip gating differs by mode (edit / server / local).
	const showResetLayoutChip = ( () => {
		if ( mode === 'edit' ) {
			return (
				Object.keys( positionOverrides ).length > 0 && ! layoutIsAuto
			);
		}
		if ( isServerScope ) {
			return layoutDivergesFromSaved;
		}
		return canReset;
	} )();
	const handleResetLayout = useCallback( () => {
		if ( mode === 'edit' ) {
			setResetConfirm( {
				onConfirm: () => {
					setResetConfirm( null );
					// Edit-mode Reset → autoLayout, not the server seed.
					setServerSeedBlocked( true );
					resetLayout();
				},
				onCancel: () => setResetConfirm( null ),
			} );
			return;
		}
		resetLayout();
	}, [ mode, resetLayout ] );

	const handleSaveLayout = useCallback( () => {
		if ( ! effectiveTopologyName ) {
			return;
		}
		if ( layoutIsAuto ) {
			saveLayout( {
				name: effectiveTopologyName,
				positions: LAYOUT_AUTO,
			} );
			return;
		}
		// Only serialize canvas ids; skip a deleted node's stale override.
		const liveIds = new Set( layoutGraph.nodes.map( ( n ) => n.id ) );
		const positions: Record< string, [ number, number ] > = {};
		for ( const [ id, p ] of Object.entries( positionOverrides ) ) {
			if (
				liveIds.has( id ) &&
				p &&
				Number.isFinite( p.x ) &&
				Number.isFinite( p.y )
			) {
				positions[ id ] = [ p.x, p.y ];
			}
		}
		saveLayout( { name: effectiveTopologyName, positions } );
	}, [
		effectiveTopologyName,
		layoutIsAuto,
		positionOverrides,
		saveLayout,
		layoutGraph,
	] );
	const partitions = useMemo(
		() => partitionIndices( topologyWorkers, topology ?? '' ),
		[ topologyWorkers, topology ]
	);

	const payload: ConsoleLocalizedData = useMemo(
		() => tabData( consoleMeta.handle ),
		[]
	);
	const configDefaultPartitions = payload.configNumPartitions || 1;
	const configStaleTimeout = payload.configStaleTimeout || 60;
	const configOnDemandIdle = payload.configOnDemandIdle || 0;

	// Path selection (Path menu + REPL cd): set cwd, mount the deepest worker.
	const handlePathChange = useCallback(
		( nextPath: string ) => {
			if ( shell ) {
				shell.path = nextPath;
			}
			setCwd( nextPath );
			const worker = mountedWorker( nextPath, pathOptions );
			if (
				worker &&
				( worker.topology !== topology ||
					worker.partition !== partition )
			) {
				setTopology( worker.topology );
				setPartition( worker.partition );
			}
		},
		[ topology, partition, shell, pathOptions, setTopology, setPartition ]
	);

	// Reset to p0 when switching to a topology with fewer partitions.
	useEffect( () => {
		if ( partition >= partitions.length ) {
			setPartition( 0 );
		}
	}, [ partitions, partition, setPartition ] );

	// Resolve the Dumper at call time so a graph swap targets the live node.
	const appendTranscript = useCallback( ( entry: TranscriptEntry ) => {
		Core.nodeOf( names.OUTPUT, isDumperNode )?.append( entry );
	}, [] );

	const clearTranscript = useCallback( () => {
		Core.nodeOf( names.OUTPUT, isDumperNode )?.clear();
	}, [] );

	useEffect( () => {
		setSelectedId( null );
	}, [ topology, partition ] );

	// Clear METADATA's graph on scope change so stale nodes don't autofit-lock.
	useEffect( () => {
		Core.nodeOf( names.METADATA, isMetadataNode )?.setField(
			'metadata',
			null
		);
	}, [ scope.key ] );

	// The one SSE predicate: the gate, the gestures and completion all ask it.
	const sseGuard = useCallback(
		( to: string ) => ! ( toNeedsSseSession( to ) && ! sseSession ),
		[ sseSession ]
	);

	// The gate is a node, so the console configures it by reference.
	useEffect( () => {
		if ( ! outgoing ) {
			return;
		}
		outgoing.sseGuard = sseGuard;
		outgoing.onRefused = () =>
			appendTranscript( { kind: 'error', text: sseRefusal() } );
	}, [ outgoing, sseGuard, appendTranscript ] );

	const dispatchStatement = useCallback(
		( statement: string ) => {
			if ( ! shell ) {
				return;
			}
			const promptAtSend = `/${ shell.path }`;
			// Echo input verbatim; blanks stay silent.
			if ( '' !== statement.trim() ) {
				appendTranscript( {
					kind: 'sent',
					text: statement,
					prompt: promptAtSend,
				} );
			}
			// The one door (ADR-1): the typed line rides in a TM_BYTESTREAM.
			const line = newMessage();
			line[ TYPE ] = TM_BYTESTREAM;
			line[ VALUE ] = statement;
			shell.fill( line );
			// cd mutates shell.path; route the new path like a Path-menu pick.
			handlePathChange( shell.path );
		},
		[ shell, appendTranscript, handlePathChange ]
	);

	// Live-canvas poll gating: point _cwd.target at the mirrored cwd.
	useEffect( () => {
		const cwdNode = Core.node( names.CWD );
		if ( cwdNode && cwdNode.target !== cwd ) {
			// Track the cwd verbatim; a sessionless worker cwd's POST no-ops.
			cwdNode.target = cwd;
			// A new directory repaints now, not at the end of the cadence.
			Core.nodeOf( names.METADATA, isMetadataNode )?.markDue();
		}
		// Keep the Shell's status lines current with the session/cwd.
		if ( shell ) {
			shell.statusLines = statusLines( {
				sseSession,
				cwd,
				worker: cwdWorker,
			} );
		}
	}, [ shell, mode, sseSession, cwd, cwdWorker ] );

	// Tab-completion query, shared with the debug overlay's Inspector.
	const { requestCompletion, handleShowCandidates } = useCompletion( {
		cwd,
		fill: fillCommandInterpreter,
		append: appendTranscript,
		skip: () => ! sseGuard( cwd ),
	} );

	// Unquoted ';' splits; a held continuation owns the whole next line.
	const sendLine = useCallback(
		( line: string ) => {
			const stmts = shell?.hasPending()
				? [ line ]
				: splitStatements( line );
			for ( const stmt of stmts ) {
				dispatchStatement( stmt );
			}
			if ( shell?.hasPending() ) {
				appendTranscript( {
					kind: 'sent',
					text: '',
					prompt: shell.pendingPrompt(),
				} );
			}
		},
		[ dispatchStatement, shell, appendTranscript ]
	);

	// A send the transcript echoes opens it and focuses the prompt.
	const onReplSend = useCallback( () => {
		setReplExpanded( true );
		window.requestAnimationFrame( () => replInputRef.current?.focus() );
	}, [ setReplExpanded, replInputRef ] );

	// Shared live-mode handlers (connect/remove/send/trace/invoke/drop).
	const liveHandlers = useGraphHandlers( {
		shell,
		graph: parsed,
		catalogClasses: catalog.classes,
		dispatch: sendLine,
		append: appendTranscript,
		onReplSend,
		onDropStage: setPendingDrop,
		sseGuard,
	} );

	// Edit-mode toggle. Draft is authoritative; SSE pushes don't clobber it.
	const handleModeChange = useCallback(
		( next: Mode ) => {
			if ( next === mode ) {
				return;
			}
			if ( next !== 'edit' ) {
				setSettingsOpen( false );
			}
			if ( next === 'edit' ) {
				// Auto-load the live topology; blank canvas without one.
				setMode( 'edit' );
				discardDraft();
				if ( topology ) {
					openForEdit( topology, false );
				}
				return;
			}
			if ( ! draftIsDirty ) {
				setMode( 'view' );
				return;
			}
			setDiscardModal( {
				body: __(
					'Leaving edit mode drops the draft topology. This cannot be undone.',
					'newspack-nodes'
				),
				onConfirm: () => {
					setDiscardModal( null );
					discardDraft();
					setMode( 'view' );
				},
				onCancel: () => setDiscardModal( null ),
			} );
		},
		[ mode, draftIsDirty, topology, openForEdit, discardDraft ]
	);

	// Source of truth: live `parsed` in view mode, frozen draft in edit mode.
	const baseCanvasGraph = mode === 'edit' ? editGraph : parsed;

	// Compose "To" list: the VIEWED graph (parsed.nodes), not Core.nodes.
	const composeTargets = useMemo(
		() => buildComposeTargets( parsed.nodes ),
		[ parsed.nodes ]
	);

	/**
	 * One soft hull per directly-declared include. Membership comes from the
	 * BASELINE's provenance intersected with the nodes on screen, so it
	 * works in live mode too, where metadata nodes carry no `origin` of their own.
	 */
	const hulls = useMemo( () => {
		const membership = expansion.hulls || {};
		const onScreen = new Set(
			( ( 'edit' === mode ? draft.nodes : parsed.nodes ) || [] ).map(
				( n ) => n.id
			)
		);
		// @longform Depth per hull (parents paint below); a shared include
		// takes its DEEPEST occurrence — it must ride above every parent
		// chain pulling it, and the shallowest would pin it under one.
		const depthOf: Record< string, number > = {};
		const walkDepths = ( tree: IncludeNode, depth: number ) => {
			Object.entries( tree || {} ).forEach( ( [ name, subtree ] ) => {
				depthOf[ name ] = Math.max( depthOf[ name ] ?? 0, depth );
				walkDepths( subtree, depth + 1 );
			} );
		};
		walkDepths( expansion.tree, 1 );
		return Object.entries< string[] >( membership )
			.map( ( [ include, memberIds ] ) => ( {
				include,
				depth: depthOf[ include ] ?? 0,
				nodeIds: memberIds.filter( ( id ) => onScreen.has( id ) ),
			} ) )
			.filter( ( h ) => h.nodeIds.length > 0 );
	}, [ expansion, mode, draft.nodes, parsed.nodes ] );

	// Virtual edges are derived; origin is stamped (metadata carries none).
	const canvasGraph = useMemo( () => {
		const graph = stampOrigins( baseCanvasGraph, expansion.hulls || {} );
		if ( mode !== 'edit' ) {
			return graph;
		}
		return augmentWithVirtualEdges( graph, catalog.classes );
	}, [ baseCanvasGraph, mode, catalog.classes, expansion ] );

	// Drift: a worker's nodes off its .tsl, the local graph's console-made.
	const canonicalNodes = useCanonicalNodes(
		cwdWorker?.topology ?? '',
		phpCatalog
	);
	const driftIds = useMemo( () => {
		if ( mode === 'edit' ) {
			return null;
		}
		if ( cwdWorker ) {
			return driftNodeIds( canvasGraph?.nodes, canonicalNodes );
		}
		return userNodeIds;
	}, [ mode, cwdWorker, canvasGraph, canonicalNodes, userNodeIds ] );

	// Palette topology drop; edit-only, like handleDropNode.
	const handleDropTopology = useCallback(
		( { name, x, y }: { name: string; x: number; y: number } ) => {
			if ( mode !== 'edit' ) {
				return;
			}
			pendingClusterRef.current = { name, drop: snapToGrid( x, y ) };
			runDraft( `include ${ name }` );
		},
		[ mode, runDraft ]
	);

	// Unpositioned borrowed node is invisible; lay out below.
	useEffect( () => {
		const pending = pendingClusterRef.current;
		if ( ! pending ) {
			return;
		}
		const landed = ( expansion.nodes || [] ).some( ( n ) =>
			( n.origin || [] ).includes( pending.name )
		);
		if ( ! landed ) {
			return;
		}
		const positions = clusterLayout(
			expansion.nodes,
			expansion.edges,
			pending.name,
			pending.drop,
			positionOverrides
		);
		for ( const [ id, pos ] of Object.entries( positions ) ) {
			handlePositionChange( id, pos );
		}
		pendingClusterRef.current = null;
	}, [ expansion, handlePositionChange, positionOverrides ] );

	// Backstop for the palette's greying-out: revert to the last-good includes.
	useEffect( () => {
		if ( ! expandError ) {
			return;
		}
		// Toast once per error, not again on every mode toggle.
		if ( toastedExpandErrorRef.current !== expandError ) {
			toastedExpandErrorRef.current = expandError;
			setToast( { kind: 'error', text: expandError } );
		}
		// Revert only what this tree belongs to.
		if ( 'edit' === mode ) {
			revertIncludes( expansion.tree );
		}
		pendingClusterRef.current = null;
	}, [ expandError, expansion, mode, revertIncludes ] );

	// Inspector's IncludeTree remove button.
	const handleRemoveInclude = useCallback(
		( name: string ) => runDraft( `remove_include ${ name }` ),
		[ runDraft ]
	);

	// NewNodeModal commit/cancel (live mode).
	const commitPendingDrop = useCallback(
		( { name, args }: { name: string; args: string } ) => {
			if ( ! pendingDrop ) {
				return;
			}
			const { shellName, x, y } = pendingDrop;
			const trimmed = ( args || '' ).trim();
			const line = trimmed
				? `make_node ${ shellName } ${ name } ${ trimmed }`
				: `make_node ${ shellName } ${ name }`;
			sendLine( line );
			// Optimistically inject the dropped node; the next poll reconciles.
			Core.nodeOf( names.METADATA, isMetadataNode )?.optimisticPatch(
				name,
				{
					class: shellName,
					target: '',
				}
			);
			handlePositionChange( name, snapToGrid( x, y ) );
			setPendingDrop( null );
		},
		[ pendingDrop, sendLine, handlePositionChange ]
	);
	const cancelPendingDrop = useCallback( () => setPendingDrop( null ), [] );

	// Same command either way; only the interpreter differs, i.e. the cwd.
	const canvasHandlers = useMemo(
		() =>
			mode === 'edit'
				? {
						onConnect: ( from: string, to: string ) =>
							runDraft( `connect_node ${ from } ${ to }` ),
						onRemoveNode: ( id: string ) =>
							runDraft( `remove_node ${ id }` ),
						onRemoveEdge: ( from: string, to: string ) =>
							runDraft( `disconnect_node ${ from } ${ to }` ),
						onDropNode: ( {
							shellName,
							x,
							y,
						}: {
							shellName: string;
							x: number;
							y: number;
						} ) => {
							// Snap so dropped nodes line up and don't drift.
							const name = generateNodeName( draft, shellName );
							handlePositionChange( name, snapToGrid( x, y ) );
							runDraft( `make_node ${ shellName } ${ name }` );
						},
				  }
				: liveHandlers,
		[ mode, liveHandlers, runDraft, draft, handlePositionChange ]
	);
	const handleDropNode = canvasHandlers.onDropNode;
	const handleConnect = canvasHandlers.onConnect;
	const handleRemoveNode = canvasHandlers.onRemoveNode;
	const handleRemoveEdge = canvasHandlers.onRemoveEdge;

	// DELETE shows only for a topology the operator saved.
	const canDeleteCurrent = useMemo(
		() => mode === 'edit' && !! editingName && editingSource === 'user',
		[ mode, editingName, editingSource ]
	);

	// Stage the delete; the ConfirmModal's onConfirm does the real work.
	const handleDelete = useCallback( () => {
		if ( ! editingName ) {
			return;
		}
		setDeleteModal( { name: editingName } );
	}, [ editingName ] );

	const onDeleted = useCallback(
		( { error, args }: CommandAnswer ) => {
			const name = args?.[ 0 ];
			if ( error ) {
				setToast( { kind: 'error', text: error } );
				return;
			}
			setToast( {
				kind: 'success',
				// translators: %s: topology name.
				text: sprintf( __( 'Deleted %s.', 'newspack-nodes' ), name ),
			} );
			// A delete restarts the matching fleet — re-fetch the live catalog.
			invalidateExpandedIncludes();
			reloadCatalog();
			// The file is gone; the draft naming it goes with it.
			discardDraft();
			setMode( 'view' );
		},
		[ reloadCatalog, discardDraft ]
	);
	const { remove } = useDeleteTopology( onDeleted );

	const confirmDelete = useCallback( () => {
		const name = deleteModal?.name;
		setDeleteModal( null );
		if ( name ) {
			remove( { name } );
		}
	}, [ deleteModal, remove ] );

	const handleRenameNode = useCallback(
		( oldId: string, rawNew: string ) => {
			const newName = String( rawNew || '' ).trim();
			if ( ! newName || newName === oldId ) {
				return false;
			}
			// Against the CANVAS graph: only it carries the `_repl` anchor.
			if ( editGraph.nodes.some( ( n ) => n.id === newName ) ) {
				return false;
			}
			// The interpreter rewrites every reference as part of the rename.
			setDraftCatalog( catalog.classes );
			runDraft( `move_node ${ oldId } ${ newName }` );
			// Carry the node's position override to its new key.
			renamePosition( oldId, newName );
			if ( selectedId === oldId ) {
				setSelectedId( newName );
			}
			return true;
		},
		[
			editGraph.nodes,
			catalog.classes,
			selectedId,
			renamePosition,
			runDraft,
			setDraftCatalog,
		]
	);

	const handleUpdateArgs = useCallback(
		( id: string, args: ( string | number )[] ) => {
			const node = draft.nodes.find( ( n ) => n.id === id );
			const spec =
				( node && schemasByShellName[ node.class ]?.arguments ) ?? null;
			runDraft( setArgumentsLine( id, args, node?.ctorArgs, spec ) );
		},
		[ runDraft, draft.nodes, schemasByShellName ]
	);

	// `command_node` only APPENDS, so replacement is a method, not a command.
	const handleUpdateCommands = useCallback(
		( id: string, invocations: EditedInvocation[] ) => {
			const node = draft.nodes.find( ( n ) => n.id === id );
			const schema = node && schemasByShellName[ node.class ];
			// The ROW says which half is ours; an index shifts on a removal.
			const specOf = ( verb: string ) =>
				( schema &&
					schema.commands?.find( ( c ) => c.name === verb )?.args ) ??
				null;
			replaceCommands(
				id,
				invocations
					.filter( ( v ) => true !== v.seeded )
					.map( ( { seeded, ...v } ) => ( {
						...v,
						args: commandInvocationArgs( v.args, specOf( v.verb ) ),
						viaConfig: commandUsesConfig( v, schema ),
					} ) )
			);
		},
		[ replaceCommands, draft.nodes, schemasByShellName ]
	);

	/**
	 * Open a topology, from the OPEN dialog or by drilling into a hull. Both
	 * REPLACE the draft, so a diverged one is confirmed away first — the same
	 * contract as leaving edit mode, and for the same reason. One guard covers
	 * both, because both do the identical destructive thing.
	 */
	const handleOpenTopology = useCallback(
		( name: string ) => {
			setOpenModalShown( false );
			// Opening lands you in the editor, from live too — like New.
			const open = () => {
				setMode( 'edit' );
				// Storage key includes editingName, so the hook auto-loads.
				openForEdit( name, true );
			};
			if ( ! draftIsDirty ) {
				open();
				return;
			}
			setDiscardModal( {
				body: sprintf(
					// translators: %s: topology name being opened.
					__(
						'Opening %s replaces the draft topology. This cannot be undone.',
						'newspack-nodes'
					),
					name
				),
				onConfirm: () => {
					setDiscardModal( null );
					open();
				},
				onCancel: () => setDiscardModal( null ),
			} );
		},
		[ draftIsDirty, openForEdit ]
	);

	// SAVE is edit-only: view mode holds no document, only an expansion.
	const handleSave = useCallback( () => {
		setSaveModal( {} );
	}, [] );

	const handleOpen = useCallback( () => {
		setOpenModalShown( true );
	}, [] );

	const handleNew = useCallback( () => {
		// New starts a fresh topology from live mode too — lands you in edit.
		setMode( 'edit' );
		discardDraft();
		setSelectedId( null );
		setSettingsOpen( false );
		resetLayout();
	}, [ resetLayout, discardDraft ] );

	// Honor the Topologies tab's ?new / ?edit deep-links, then consume it.
	useEffect( () => {
		const isNew = '1' === getQueryParam( 'new' );
		const isEdit = '1' === getQueryParam( 'edit' );
		if ( ! isNew && ! isEdit ) {
			return;
		}
		if ( isNew ) {
			handleNew();
		} else {
			handleModeChange( 'edit' );
		}
		setQueryParams( { new: null, edit: null } );
		// Mount-only: consume the deep-link once.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [] );

	// "Reset graph" — shared useGraphReset rebuild; cwdRestoreRef keeps cwd.
	const handleResetGraph = useCallback( () => {
		cwdRestoreRef.current = cwd;
		resetLocalGraphCore();
	}, [ cwd, resetLocalGraphCore ] );

	// A foreign expansion drops the operator's `disconnect_node` lines.
	const ownExpansion = useMemo(
		() =>
			expansionMatchesIncludes( expansion, draft.includes )
				? expansion
				: null,
		[ expansion, draft.includes ]
	);

	// DOWNLOAD: write the draft out as <name>.tsl via a Blob object URL.
	const handleDownload = useCallback( () => {
		const tsl = dumpDraft( ownExpansion );
		const blob = new window.Blob( [ tsl ], { type: 'text/plain' } );
		const url = window.URL.createObjectURL( blob );
		const a = document.createElement( 'a' );
		a.href = url;
		a.download = `${ editingName || 'untitled' }.tsl`;
		document.body.appendChild( a );
		a.click();
		a.remove();
		window.URL.revokeObjectURL( url );
	}, [ ownExpansion, editingName, dumpDraft ] );

	// A parked upload lands the moment its expansion does, and only then.
	useEffect( () => {
		if (
			! pendingUpload ||
			! expansionMatchesIncludes( expansion, pendingUpload.includes )
		) {
			return;
		}
		// Takes over the identity; no server home until it is saved.
		loadIntoEditor( {
			tsl: pendingUpload.tsl,
			expansion,
			name: pendingUpload.name,
			fromServer: false,
		} );
		setToast( {
			kind: 'success',
			text: sprintf(
				// translators: %s: uploaded file name.
				__( 'Loaded %s into the editor.', 'newspack-nodes' ),
				pendingUpload.fileName
			),
		} );
		setPendingUpload( null );
	}, [ pendingUpload, expansion, loadIntoEditor ] );

	const handleUpload = useCallback( async ( file: File ) => {
		try {
			const text = await file.text();
			setPendingUpload( {
				tsl: text,
				name: file.name.replace( /\.tsl$/, '' ),
				includes: DraftInterpreterNode.includesOf( text ),
				fileName: file.name,
			} );
		} catch ( e ) {
			const msg =
				( isRecord( e ) &&
					'string' === typeof e.message &&
					e.message ) ||
				__( 'Upload failed', 'newspack-nodes' );
			setToast( { kind: 'error', text: msg } );
		}
	}, [] );

	/**
	 * Handle the `topologies save` reply: toast the outcome, adopt the written
	 * name and source, re-fetch the catalog the save's fleet restart changed,
	 * and re-baseline the draft against what was WRITTEN rather than what the
	 * canvas holds now. `args[0]` is the name the write carried, which is why
	 * `handleSaveConfirm` snapshots its new-versus-existing check before the
	 * reload can answer differently.
	 */
	const onSaved = useCallback(
		( { result, error, errorData, args }: CommandAnswer ) => {
			if ( error ) {
				const line = isRecord( errorData ) ? errorData.line_number : 0;
				const lineHint =
					'number' === typeof line && line
						? ' ' +
						  sprintf(
								// translators: %d: line number in the topology source.
								__( '(line %d)', 'newspack-nodes' ),
								line
						  )
						: '';
				setToast( { kind: 'error', text: `${ error }${ lineHint }` } );
				return;
			}
			if ( ! isSaveAnswer( result ) ) {
				Core.printLessOften(
					'ERROR: TopologyConsole: topologies save answered no save'
				);
				return;
			}
			const restartedCount = ( result.restarted_fleets || [] ).length;
			const fleetsPhrase = sprintf(
				// translators: %d: number of restarted fleets.
				_n(
					'Restarted %d fleet.',
					'Restarted %d fleets.',
					restartedCount,
					'newspack-nodes'
				),
				restartedCount
			);
			setToast( {
				kind: 'success',
				text: sprintf(
					// translators: 1: topology name, 2: "Restarted N fleet(s)." phrase.
					__( 'Saved %1$s. %2$s', 'newspack-nodes' ),
					result.name,
					fleetsPhrase
				),
			} );
			setEditingName( result.name );
			setEditingSource( 'user' );
			// A save restarts the fleet — re-fetch the live catalog.
			invalidateExpandedIncludes();
			reloadCatalog();
			setSettingsOpen( false );
			// The baseline is what was WRITTEN, not what the canvas holds.
			if ( sentGraphRef.current ) {
				markDraftSaved( sentGraphRef.current );
				sentGraphRef.current = null;
			}
			setMode( 'view' );
			// A brand-new topology saves inactive; offer to activate now.
			if ( newTopologyRef.current === args?.[ 0 ] ) {
				setActivateModal( { name: result.name } );
			}
		},
		[ reloadCatalog, markDraftSaved ]
	);
	const { save } = useSaveTopology( onSaved );

	const handleSaveConfirm = useCallback(
		( name: string ) => {
			setSaveModal( null );
			// Snapshot new-vs-existing before the save reloads the catalog.
			newTopologyRef.current = Object.prototype.hasOwnProperty.call(
				topologyWorkers,
				name
			)
				? null
				: name;
			sentGraphRef.current = JSON.stringify( draft );
			save( { name, tsl: dumpDraft( ownExpansion ) } );
		},
		[ save, dumpDraft, ownExpansion, topologyWorkers, draft ]
	);

	// "Activate now?" confirm — dispatch 'topologies activate <name>'.
	const { run: runActivate } = useCommandOnce( {
		group: TOPOLOGIES_CI,
		ci: TOPOLOGIES_CI,
		command: 'activate',
		sendsOnRemoval: true,
		onDone: ( { error, result, args } ) => {
			if ( error ) {
				setToast( { kind: 'error', text: error } );
				return;
			}
			reloadCatalog();
			const activated = sprintf(
				// translators: %s: topology name.
				__( 'Activated %s.', 'newspack-nodes' ),
				args[ 0 ]
			);
			setToast( {
				kind: 'success',
				text:
					isRecord( result ) &&
					'string' === typeof result.warning &&
					result.warning
						? `${ activated }\n${ result.warning }`
						: activated,
			} );
		},
	} );
	const confirmActivate = useCallback( () => {
		const name = activateModal?.name;
		setActivateModal( null );
		if ( name ) {
			runActivate( formatCommandArgs( [ name ] ) );
		}
	}, [ runActivate, activateModal ] );

	useEffect( () => {
		if ( ! toast ) {
			return undefined;
		}
		const t = setTimeout( () => setToast( null ), 5000 );
		return () => clearTimeout( t );
	}, [ toast ] );

	// Console controls: node=portal, null=nothing, undefined=inline.
	const headerControls = (
		<HeaderControls
			pathOptions={ pathOptions }
			path={ cwd }
			onPathChange={ handlePathChange }
			canEdit={ null !== cwdWorker }
			streamStatus={ status }
			uptime={ uptime }
			mode={ mode }
			onModeChange={ handleModeChange }
			onSave={ handleSave }
			onDownload={ handleDownload }
			onUpload={ handleUpload }
			onOpen={ handleOpen }
			onNew={ handleNew }
			onSettings={ () => setSettingsOpen( ( v ) => ! v ) }
			settingsActive={ settingsOpen }
			onDelete={ handleDelete }
			canDelete={ canDeleteCurrent }
		/>
	);
	let renderedHeaderControls = null;
	if ( headerControlsSlot ) {
		renderedHeaderControls = createPortal(
			headerControls,
			headerControlsSlot
		);
	} else if ( undefined === headerControlsSlot ) {
		renderedHeaderControls = headerControls;
	}

	return (
		<DraftProvider draft={ draftDoc }>
			<ChromeProvider
				paletteCollapsed={ paletteCollapsed }
				onPaletteToggle={ togglePaletteCollapsed }
				bottomObstructionPx={
					mode !== 'edit' ? transcriptOverlayPx : 0
				}
			>
				<LayoutProvider
					positionOverrides={ positionOverrides }
					onPositionChange={ handlePositionChange }
					viewport={ viewport }
					onViewportChange={ handleViewportChange }
				>
					<CatalogProvider
						classCatalog={ schemasByShellName }
						classes={ catalog.classes }
						formatters={ catalog.formatters }
						vaults={ vaultCatalog.vaults }
						topologies={ topologyEntries }
						composeTargets={ composeTargets }
					>
						<div
							ref={ appRef }
							className={ `topology-app newspack-nodes-theme newspack-nodes-ui is-inspector-open${
								mode === 'edit' ? ' is-edit-mode' : ''
							}${
								paletteCollapsed ? ' is-palette-collapsed' : ''
							}${
								inspectorCollapsed
									? ' is-inspector-collapsed'
									: ''
							}` }
						>
							{ /* Console controls — portaled into the station header slot. */ }
							{ renderedHeaderControls }
							<ConsoleShell
								ready={ layoutReady }
								graph={ canvasGraph }
								frame={ CanvasFrame }
								frameProps={ {
									topology:
										mode === 'edit'
											? editingName || 'untitled'
											: scope.label,
									partition:
										mode === 'edit'
											? null
											: scope.partition,
									isWorker:
										mode === 'edit' ? true : scope.isWorker,
									onResetLayout: showResetLayoutChip
										? handleResetLayout
										: null,
									// Never save over an unloaded layout.
									onSaveLayout:
										layoutDivergesFromSaved &&
										! currentSavedLayout?.refused
											? handleSaveLayout
											: null,
									// Only the local graph resets.
									onResetGraph: canResetGraph
										? handleResetGraph
										: null,
									editMode: mode === 'edit',
								} }
								buildingClassName="topology-canvas-building"
								showRepl={ mode !== 'edit' }
								// Station owns the header.
								canvasProps={ {
									inspectorCollapsed,
									onInspectorToggle: toggleInspectorCollapsed,
									resetKey: `${ scope.key }|${ mode }|${ editingName }`,
									// Empty cwd = local graph.
									local: '' === cwd,
									interactive: true,
									editMode: mode === 'edit',
									showPalette: true,
									paletteLoading: catalog.loading,
									driftIds,
									streamStatus: status,
									viewportDelta,
									onConnect: handleConnect,
									onRemoveNode: handleRemoveNode,
									onRemoveEdge: handleRemoveEdge,
									onDropNode: handleDropNode,
									onInspectorAction:
										liveHandlers.onInspectorAction,
									onCompose: liveHandlers.onCompose,
									// Verbose toggle reads it.
									debugLevel,
									onRenameNode: handleRenameNode,
									onUpdateArgs: handleUpdateArgs,
									onUpdateCommands: handleUpdateCommands,
									hulls,
									currentTopology: editingName,
									onDropTopology: handleDropTopology,
									includeTree: expansion.tree,
									// Mode-aware; live has no draft.
									includes: activeIncludes,
									onRemoveInclude: handleRemoveInclude,
									// Drill into a hull; guarded when dirty.
									onOpenTopology: handleOpenTopology,
									onSelectionChange: ( id ) => {
										setSelectedId( id );
										// Auto-open; no refocus.
										openInspectorOnSelect( id );
									},
									selection: selectedId,
								} }
								replProps={ {
									...replChromeProps,
									prompt: `/${ cwd }`,
									streamStatus: status,
									// Always enabled; _cwd routes.
									canSend: true,
									onSubmit: sendLine,
									onClear: clearTranscript,
									transcript,
									completion,
									onComplete: requestCompletion,
									onShowCandidates: handleShowCandidates,
									maxHeightPx: replMaxHeightPx,
								} }
							/>
							{ discardModal && (
								<ConfirmModal
									title={ __(
										'Discard unsaved changes?',
										'newspack-nodes'
									) }
									body={ discardModal.body }
									confirmLabel={ __(
										'Discard',
										'newspack-nodes'
									) }
									cancelLabel={ __(
										'Keep editing',
										'newspack-nodes'
									) }
									danger
									onConfirm={ discardModal.onConfirm }
									onCancel={ discardModal.onCancel }
								/>
							) }
							{ deleteModal && (
								<ConfirmModal
									title={ __(
										'Delete topology?',
										'newspack-nodes'
									) }
									body={ sprintf(
										// translators: %s: topology name.
										__(
											'Delete user-saved topology "%s"? This cannot be undone.',
											'newspack-nodes'
										),
										deleteModal.name
									) }
									confirmLabel={ __(
										'Delete',
										'newspack-nodes'
									) }
									cancelLabel={ __(
										'Cancel',
										'newspack-nodes'
									) }
									danger
									onConfirm={ confirmDelete }
									onCancel={ () => setDeleteModal( null ) }
								/>
							) }
							{ saveModal && (
								<PromptModal
									title={ __(
										'Save topology',
										'newspack-nodes'
									) }
									body={ __(
										'Choose a name. Letters, numbers, dash, underscore.',
										'newspack-nodes'
									) }
									placeholder={ __(
										'my-topology',
										'newspack-nodes'
									) }
									// Live: captured; edit: edited.
									initialValue={
										saveModal.initialName ?? editingName
									}
									pattern={ /^[a-zA-Z0-9_-]+$/ }
									confirmLabel={ __(
										'Save',
										'newspack-nodes'
									) }
									onConfirm={ handleSaveConfirm }
									onCancel={ () => setSaveModal( null ) }
								/>
							) }
							{ activateModal && (
								<ConfirmModal
									title={ __(
										'Activate now?',
										'newspack-nodes'
									) }
									body={ sprintf(
										// translators: %s: topology name.
										__(
											'Topology "%s" was saved but is not running. Activate it now to spawn its workers?',
											'newspack-nodes'
										),
										activateModal.name
									) }
									confirmLabel={ __(
										'Activate',
										'newspack-nodes'
									) }
									cancelLabel={ __(
										'Not now',
										'newspack-nodes'
									) }
									onConfirm={ confirmActivate }
									onCancel={ () => setActivateModal( null ) }
								/>
							) }
							{ resetConfirm && (
								<ConfirmModal
									title={ __(
										'Reset to saved layout?',
										'newspack-nodes'
									) }
									body={ __(
										"This replaces your current customizations with the last saved layout (or auto-layout if none). You'll need to Save Layout to make changes permanent.",
										'newspack-nodes'
									) }
									confirmLabel={ __(
										'Reset',
										'newspack-nodes'
									) }
									cancelLabel={ __(
										'Cancel',
										'newspack-nodes'
									) }
									danger
									onConfirm={ resetConfirm.onConfirm }
									onCancel={ resetConfirm.onCancel }
								/>
							) }
							{ openModalShown && (
								<OpenTopologyModal
									topologies={ topologyList.topologies }
									loading={ topologyList.loading }
									error={ topologyList.error }
									onPick={ handleOpenTopology }
									onCancel={ () =>
										setOpenModalShown( false )
									}
								/>
							) }
							{ pendingDrop && (
								<NewNodeModal
									shellName={ pendingDrop.shellName }
									defaultName={ pendingDrop.defaultName }
									argSchema={ pendingDrop.argSchema }
									nodeNames={ parsed.nodes.map(
										( n ) => n.id
									) }
									formatters={ catalog.formatters }
									vaults={ vaultCatalog.vaults }
									onConfirm={ commitPendingDrop }
									onCancel={ cancelPendingDrop }
								/>
							) }
							{ mode === 'edit' && settingsOpen && (
								<TopologySettingsPanel
									key={ editingName || 'untitled' }
									configDefaultPartitions={
										configDefaultPartitions
									}
									configStaleTimeout={ configStaleTimeout }
									configOnDemandIdle={ configOnDemandIdle }
									onClose={ () => setSettingsOpen( false ) }
								/>
							) }
							{ toast && (
								<div
									className={ `topology-toast topology-toast--${ toast.kind }` }
									role="status"
								>
									{ toast.text }
								</div>
							) }
						</div>
					</CatalogProvider>
				</LayoutProvider>
			</ChromeProvider>
		</DraftProvider>
	);
}
