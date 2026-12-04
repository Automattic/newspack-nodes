/**
 * Inspector — the console's right pane, and every panel that can fill it.
 *
 * One component serves four selections: a hull, nothing at all (the
 * `_command_interpreter` process view), a live node, and a draft node in edit
 * mode. Each form is generated from the selected class's `node_schema()`
 * rather than written per class, so a new node type arrives with its editor
 * already built.
 *
 * The shared presentation lives elsewhere — `InspectorFields` for the section
 * and row primitives, `ProcessStats` for the stats body — because HullPanel
 * renders both and this file imports HullPanel.
 */

import {
	createInterpolateElement,
	useEffect,
	useRef,
	useState,
} from '@wordpress/element';
import { __, sprintf } from '@wordpress/i18n';
import { handleOf, ModalField, ModalShell, PromptModal } from './Modal';
import type { DialogHandle } from '@newspack-nodes/shared/hooks/useDialog';
import InspectorViewModal from './InspectorViewModal';
import { CtorField, useFieldRefusals } from './CtorField';
import { NodePathInput } from './NodePathInput';
import { tokenize } from '../../runtime/shell-node';
import { absorbTrailingArgs } from '../utils/tslArgs';
import { targetsOf } from '../../runtime/node';
import {
	typeLabels,
	TM_BYTESTREAM,
	TM_COMMAND,
	TM_EOF,
	TM_ERROR,
	TM_INFO,
	TM_NOREPLY,
	TM_REQUEST,
	TM_RESPONSE,
	TM_STRUCT,
} from '../../runtime/message';
import HullPanel from './HullPanel';
import TimeTravelPanel from './TimeTravelPanel';
import VerbStats from './VerbStats';
import { FieldRow, NodeLinks, Section } from './InspectorFields';
import {
	SparklineRow,
	ProcessStatsView,
	activityFromSeries,
	buildActivity,
	formatActivityWindow,
	formatRate,
} from './ProcessStats';
import {
	formatByteRate,
	formatBytes,
	formatGroupedCount,
} from '@newspack-nodes/shared/utils/formatters';
import { processStats } from '../utils/processStats';
import { streamStatusLabel } from '../utils/streamStatus';
import { isConfigurableCommand } from '../utils/editorLines';
import { IoTelemetry } from '../../runtime/io-telemetry';
import { useNodeField } from '../../runtime/react';
import reservedNames from '../../runtime/reserved-node-names.json';
import { edgeHasConnectRole } from '../utils/consoleGraph';
import { primaryButtonClass } from '@newspack-nodes/shared/utils/buttonClass';
import CommitInput from '@newspack-nodes/shared/components/CommitInput';
import { useCatalog } from '../CatalogContext';
import type { ReactNode } from 'react';
import type { ComposeForm, InspectorAction } from '../hooks/useGraphHandlers';
import { isDmesgNode } from '../../runtime/node-kinds';
import type {
	MetadataGraph,
	MetadataGraphEdge,
} from '../../runtime/metadata-node';
import type { CommandSpec } from '../../runtime/node';
import type { CtorArgSpec } from './CtorField';
import type { ArgCatalogs } from '../CatalogContext';
import type { IncludeNode } from './IncludeTree';
import type { RateSeries } from './ProcessStats';
import type {
	CanvasGraph,
	CanvasNode,
	EditedInvocation,
} from '../utils/consoleGraph';
import type { ClassEntry } from '../hooks/useCatalogs';
import type { Hull } from '../utils/forceGraphModel';
import type { RateEntry } from '../hooks/useGraphRates';

/** A command entry from the class schema, as the editors read it. */
type CommandEntry = CommandSpec & {
	/** Its tooltip. */
	description?: string;
	/** Whether a draft may call it more than once. */
	multiple?: boolean;
	/** `struct` where a request declares a structured VALUE. */
	value?: string;
};

/** The class catalog, as the editors read it. */
type Catalog = readonly ClassEntry[];

/**
 * Whether the node reads a durable log, so the Time Travel panel applies.
 *
 * Read off the reported metadata rather than the class name: any node that
 * publishes keyframes and a cursor can drive the transport, and matching on
 * class would miss a subclass.
 *
 * @param node Node metadata from the graph.
 * @return True when the node reports both `frames` and a `cursor`.
 */
function isConsumerNode( node: CanvasNode ) {
	return Array.isArray( node?.frames ) && !! node?.cursor;
}

/**
 * Whether the node's configuration belongs to the console rather than the user.
 *
 * A reserved anchor is auto-mounted by the runtime, so rename, delete,
 * constructor and command affordances stay hidden: editing them would describe
 * a node the next boot rebuilds anyway. `_repl` is matched by id as well, so it
 * stays locked even when its metadata carries no `reserved` flag.
 *
 * @param node Node metadata from the graph.
 * @return True when config-edit affordances are withheld.
 */
function isReserved( node: Pick< CanvasNode, 'id' | 'reserved' > ) {
	return !! ( node && ( node.reserved || '_repl' === node.id ) );
}

/**
 * Whether the node reaches this document through an `include`.
 *
 * `origin` is a SET rather than one name, because a diamond-shared node is
 * provided by several includes at once.
 *
 * @param node Node metadata from the graph.
 * @return True when at least one other topology declares the node.
 */
function isBorrowed( node: Pick< CanvasNode, 'origin' > ) {
	return Array.isArray( node?.origin ) && node.origin.length > 0;
}

/**
 * Why an owned node offers no delete or rename, naming the owner that builds
 * it as a link back to that owner's Inspector.
 *
 * @param props The owner, and how to open it.
 * @return The note.
 */
function OwnedNote( {
	owner,
	onOpen,
}: {
	/** The owner's name. */
	owner: string;
	/** Shows the owner's Inspector. */
	onOpen: ( name: string ) => void;
} ) {
	return (
		<div className="topology-insp__breadcrumb topology-insp__owned">
			{ createInterpolateElement(
				__(
					'Owned by <owner />, which builds it, so it cannot be deleted or renamed here.',
					'newspack-nodes'
				),
				{ owner: <NavButton name={ owner } onOpen={ onOpen } /> }
			) }
		</div>
	);
}

/**
 * A node name that opens that node's Inspector when clicked.
 *
 * @param props The node, and how to open it.
 * @return The link.
 */
function NavButton( {
	name,
	onOpen,
}: {
	/** The node to open. */
	name: string;
	/** Shows its Inspector. */
	onOpen: ( name: string ) => void;
} ) {
	return (
		<button
			type="button"
			className="button button-small topology-field-row__nav"
			onClick={ () => onOpen( name ) }
		>
			{ name }
		</button>
	);
}

/**
 * Display form of a stored arg: the raw TSL span's VALUE — quote chars and
 * escapes are tokenizer syntax, not data, so they never leak into a field.
 * Storage keeps the span; an edited field writes back plain text, which the
 * serializer re-quotes safely.
 *
 * @param token Stored arg (raw span, plain value, or nullish).
 * @return The unwrapped display string; nullish passes through so
 *         CtorField still falls back to its schema default.
 */
function argDisplayValue( token: unknown ): string | null | undefined {
	if ( undefined === token ) {
		return undefined;
	}
	if ( null === token ) {
		return null;
	}
	return tokenize( String( token ) ).join( ' ' );
}

/**
 * Display form of a constructor argument. A variadic tail keeps its quotes,
 * since the scanner reads the field back into tokens on write.
 *
 * @param spec  The argument's schema entry.
 * @param token Stored arg, or the absorbed variadic tail.
 * @return The field's value.
 */
function ctorDisplayValue( spec: CtorArgSpec, token: string | undefined ) {
	return spec.variadic ? token : argDisplayValue( token );
}

/**
 * Process stats for a worker or remote graph, rolled up from its metadata.
 *
 * The totals come from the nodes' own counters and the sparklines from the
 * poll-sampled rate rings. The dmesg strip comes from `_dmesg`, whose poll the
 * console aims at the process being VIEWED, so the counts describe that worker
 * rather than the browser; zeros stand until it first publishes.
 *
 * @param props The graph's nodes and sample rings.
 * @return The stats header.
 */
function GraphProcessStats( {
	nodes,
	rateSeries,
}: {
	/** Node metadata for the whole graph. */
	nodes: CanvasNode[];
	/** `{ in, out, read, write }` sample rings. */
	rateSeries: RateSeries;
} ) {
	const { messagesIn, messagesOut, bytesRead, bytesWritten } =
		processStats( nodes );
	const levels = useNodeField(
		reservedNames.DMESG,
		isDmesgNode,
		'dmesg'
	) || {
		errors: 0,
		warnings: 0,
		debug: 0,
	};
	return (
		<ProcessStatsView
			windowMeta={ formatActivityWindow( ( nodes || [] ).length ) }
			activity={ activityFromSeries( rateSeries ) }
			totals={ {
				msgsIn: messagesIn,
				msgsOut: messagesOut,
				bytesRead,
				bytesWritten,
			} }
			levels={ levels }
		/>
	);
}

/**
 * Label for the span the browser's own telemetry ring covers.
 *
 * @param span Seconds between the ring's oldest and newest sample.
 * @return "last ~Nm" or "last ~Ns"; "live" while the ring spans nothing yet.
 */
function formatTelemetryWindow( span: number ) {
	if ( span >= 60 ) {
		return sprintf(
			// translators: %d: minutes of accumulated history.
			__( 'last ~%dm', 'newspack-nodes' ),
			Math.round( span / 60 )
		);
	}
	if ( span > 0 ) {
		return sprintf(
			// translators: %d: seconds of accumulated history.
			__( 'last ~%ds', 'newspack-nodes' ),
			span
		);
	}
	return __( 'live', 'newspack-nodes' );
}

/**
 * Process stats for the browser's OWN graph, read from `IoTelemetry`.
 *
 * The telemetry store counts the wire, so this header and the Overview tab
 * report the same numbers instead of two roll-ups of the same local traffic.
 * The store lives outside React, so the component subscribes to it and forces
 * a render rather than holding the counters in state.
 *
 * @return The stats header.
 */
function BrowserProcessStats() {
	const [ , force ] = useState( 0 );
	useEffect(
		() => IoTelemetry.subscribe( () => force( ( n ) => n + 1 ) ),
		[]
	);
	const t = IoTelemetry.snapshot();
	const ring = IoTelemetry.getSeries();
	const col = ( i: number ) => ring.map( ( r: number[] ) => r[ i ] );
	const span =
		ring.length > 1
			? Math.round( ring[ ring.length - 1 ][ 0 ] - ring[ 0 ][ 0 ] )
			: 0;
	const windowMeta = formatTelemetryWindow( span );
	const msgIn = col( 1 );
	const msgOut = col( 2 );
	const byteIn = col( 3 );
	const byteOut = col( 4 );
	return (
		<ProcessStatsView
			windowMeta={ windowMeta }
			activity={ buildActivity( msgIn, msgOut, byteIn, byteOut ) }
			totals={ {
				msgsIn: t.msgsIn,
				msgsOut: t.msgsOut,
				bytesRead: t.bytesIn,
				bytesWritten: t.bytesOut,
			} }
			levels={ {
				errors: t.errors,
				warnings: t.warnings,
				debug: t.debug,
			} }
		/>
	);
}

/**
 * The process-stats header, taking its counters from whichever scope applies.
 *
 * @param props The graph's nodes and sample rings, and whose they are.
 * @return The stats header.
 */
function ProcessStatsHeader( {
	nodes,
	rateSeries,
	local,
}: {
	/** Node metadata, for a worker or remote graph. */
	nodes: CanvasNode[];
	/** `{ in, out, read, write }` sample rings. */
	rateSeries: RateSeries;
	/** The graph belongs to the browser, so read IoTelemetry. */
	local?: boolean;
} ) {
	return local ? (
		<BrowserProcessStats />
	) : (
		<GraphProcessStats nodes={ nodes } rateSeries={ rateSeries } />
	);
}

/**
 * How long ago the node's counter last moved.
 *
 * A node whose counter has never moved carries no timestamp. On an open stream
 * that means idle rather than unknown, so it reads "streaming" instead of an
 * age that cannot be computed.
 *
 * @param ts   Unix seconds of the last counter change; nullish when it never
 *             changed.
 * @param live Whether the SSE stream is open.
 * @return A relative age, "just now", "streaming", or an em dash.
 */
function formatLastSeen( ts: number | null | undefined, live: boolean ) {
	if ( ts === undefined || ts === null ) {
		return live ? __( 'streaming', 'newspack-nodes' ) : '—';
	}
	const ago = Date.now() / 1000 - ts;
	if ( ago < 1 ) {
		return __( 'just now', 'newspack-nodes' );
	}
	if ( ago < 60 ) {
		return sprintf(
			// translators: %s: seconds since last activity.
			__( '%ss ago', 'newspack-nodes' ),
			ago.toFixed( 1 )
		);
	}
	if ( ago < 3600 ) {
		return sprintf(
			// translators: %d: minutes since last activity.
			__( '%dm ago', 'newspack-nodes' ),
			Math.round( ago / 60 )
		);
	}
	return sprintf(
		// translators: %d: hours since last activity.
		__( '%dh ago', 'newspack-nodes' ),
		Math.round( ago / 3600 )
	);
}

/**
 * The draft node's name, validated as it is typed and committed on Enter or
 * blur.
 *
 * The draft stays in the field so a half-typed name never reaches the graph:
 * an intermediate value collides with a sibling or fails the character rule on
 * nearly every keystroke. A rename the caller refuses keeps the typed name
 * beside the reason, since the collision it lost to is invisible from here, so
 * it can be edited; Escape restores the node's name.
 *
 * @param props The node, the names taken, and the rename.
 * @return The name row.
 */
function NameField( {
	node,
	takenNames,
	onRenameNode,
}: {
	/** The selected draft node; `id` is its current name. */
	node: { id: string };
	/** Every other name in the draft. */
	takenNames: Set< string >;
	/** Renames the node; returns false when it refuses. */
	onRenameNode?: ( oldId: string, newId: string ) => boolean;
} ) {
	const validate = ( name: string ) => {
		if ( ! name ) {
			return __( 'Name cannot be empty.', 'newspack-nodes' );
		}
		if ( name !== node.id && takenNames.has( name ) ) {
			return sprintf(
				// translators: %s: the node name the user tried to use.
				__( "Name '%s' already in use.", 'newspack-nodes' ),
				name
			);
		}
		if ( ! /^[a-zA-Z0-9._:-]+$/.test( name ) ) {
			return __(
				'Letters, digits, dot, dash, underscore, colon only.',
				'newspack-nodes'
			);
		}
		return null;
	};

	return (
		<div className="topology-edit-row">
			<label
				htmlFor="topology-name-field"
				className="topology-edit-row__label"
			>
				name
			</label>
			<CommitInput
				id="topology-name-field"
				className="topology-edit-row__input"
				refusalClassName="topology-edit-row__hint"
				value={ node.id }
				validate={ validate }
				onCommit={ ( name ) =>
					onRenameNode?.( node.id, name )
						? null
						: __(
								'Rename refused — name already taken.',
								'newspack-nodes'
						  )
				}
			/>
		</div>
	);
}

/**
 * One editable command in the Class Commands section. A plain command renders
 * a checkbox that toggles its invocation; a `multiple` command renders one
 * headed row per call, each removable. The two shapes need different
 * callbacks, so each callback is optional and only the one its shape uses is
 * ever called.
 *
 * @param props The command, its call, the callbacks and the registries.
 * @return The command row.
 */
function CommandRow( {
	spec,
	invocation,
	onToggle,
	onArgChange,
	onRemove,
	multiple = false,
	nodeNames = [],
	formatters = [],
	vaults = [],
}: Partial< ArgCatalogs > & {
	/** Command entry from the class schema — name, description, args. */
	spec: CommandEntry;
	/**
	 * This command's call in the draft, or null when it isn't invoked.
	 */
	invocation: EditedInvocation | null;
	/** Ticks a plain command on or off; unused when `multiple`. */
	onToggle?: ( on: boolean ) => void;
	/** Writes one positional arg into the draft. */
	onArgChange: ( argIdx: number, value: string ) => void;
	/** Drops this invocation; `multiple` rows only. */
	onRemove?: () => void;
	/**
	 * Command the schema allows more than once: row per call, no checkbox.
	 */
	multiple?: boolean;
	/** Other draft node names, offered for `node_name` args. */
	nodeNames?: string[];
} ) {
	const checked = !! invocation;
	const id = `topology-command-${ spec.name }`;
	// A `multiple` command: one row per invocation (removable), not a checkbox.
	const showArgs =
		( multiple || checked ) &&
		invocation &&
		spec.args &&
		spec.args.length > 0;
	return (
		<div className="topology-edit-command">
			{ multiple ? (
				<div className="topology-edit-row topology-edit-command__head">
					<span
						className="topology-edit-row__label"
						title={ spec.description || undefined }
					>
						<code>{ spec.name }</code>
					</span>
					<button
						type="button"
						className="button button-small button-link-delete is-circle topology-edit-command__remove"
						aria-label={ `Remove ${ spec.name }` }
						onClick={ onRemove }
					>
						×
					</button>
				</div>
			) : (
				<label
					className="topology-edit-row"
					htmlFor={ id }
					aria-label={ spec.name }
				>
					<input
						id={ id }
						type="checkbox"
						checked={ checked }
						onChange={ ( e ) => {
							if ( ! onToggle ) {
								throw new Error(
									'Inspector: command toggle missing'
								);
							}
							onToggle( e.target.checked );
						} }
					/>
					<span
						className="topology-edit-row__label"
						title={ spec.description || undefined }
					>
						<code>{ spec.name }</code>
					</span>
				</label>
			) }
			{ showArgs && (
				<div className="topology-edit-command__args">
					{ spec.args.map( ( arg, i ) => (
						<CtorField
							key={ arg.name }
							spec={ arg }
							value={ argDisplayValue( invocation.args[ i ] ) }
							nodeNames={ nodeNames }
							formatters={ formatters }
							vaults={ vaults }
							onChange={ ( v ) => onArgChange( i, String( v ) ) }
						/>
					) ) }
				</div>
			) }
		</div>
	);
}

/**
 * Whether the node routes onward, so a Routing section is worth showing.
 *
 * The live value wins, the catalog answers for a draft node that has never
 * run, and an unknown class reads as routing. That is the order the canvas
 * gates its OUT port on, so a node cannot show a port here and lack one there.
 *
 * @param node    Node metadata from the graph.
 * @param catalog Class catalog entries.
 * @return True when the node has an outbound target.
 */
function nodeHasTarget( node: CanvasNode, catalog: Catalog ): boolean {
	const schema = catalog.find( ( c ) => c.shell_name === node.class );
	return node.has_target ?? schema?.has_target ?? true;
}

/**
 * Whether the node routes to MANY targets, as a Tee does.
 *
 * The catalog's declaration decides it; a class the catalog does not carry
 * falls back to the shape of the live target, which is an array only where the
 * node fans out.
 *
 * @param node    Node metadata from the graph.
 * @param catalog Class catalog entries.
 * @return True when the node takes more than one target.
 */
function nodeFansOut( node: CanvasNode, catalog: Catalog ): boolean {
	const schema = catalog.find( ( c ) => c.shell_name === node.class );
	return schema?.fans_out ?? Array.isArray( node.target );
}

/** What every Routing editor takes. */
interface RoutingProps {
	/** The selected node. */
	node: CanvasNode;
	/** Every other node, suggested as a target. */
	nodeNames: string[];
	/** This node's outbound edges. */
	targets: Array< Pick< MetadataGraphEdge, 'from' | 'to' | 'virtual' > >;
	/** Adds, or points the node at, a target. */
	onConnect?: ( from: string, to: string ) => void;
	/** Drops a physical edge. */
	onRemoveEdge?: ( from: string, to: string ) => void;
}

/**
 * The Routing editor, in whichever shape the node's target takes.
 *
 * @param props The node, its targets, and the class catalog.
 * @return The routing row.
 */
function TargetsField( {
	node,
	nodeNames,
	targets,
	catalog,
	onConnect,
	onRemoveEdge,
}: RoutingProps & {
	/** Class catalog entries. */
	catalog: Catalog;
} ) {
	// A fan-out node (catalog fans_out) gets the multi-target editor.
	const fansOut = nodeFansOut( node, catalog );
	if ( fansOut ) {
		return (
			<TeeTargetsField
				node={ node }
				nodeNames={ nodeNames }
				targets={ targets }
				onConnect={ onConnect }
				onRemoveEdge={ onRemoveEdge }
			/>
		);
	}
	return (
		<SingleTargetField
			node={ node }
			nodeNames={ nodeNames }
			targets={ targets }
			onConnect={ onConnect }
			onRemoveEdge={ onRemoveEdge }
		/>
	);
}

/**
 * The fan-out editor: one chip per wired target, plus an input adding another.
 *
 * Enter on the input adds the typed path, local or remote, and clears it; a
 * blur adds nothing, so a half-typed path never reaches `connect_node`. It
 * suggests only nodes this one is not already wired to, and adds nothing for
 * a wired one, since re-adding an existing target is a no-op the runtime
 * would accept silently. A virtual edge comes from a command argument rather
 * than a `connect_node` line, so its chip carries no clear button — removing
 * it means editing the command.
 *
 * @param props The node, its targets, and the wiring callbacks.
 * @return The targets row.
 */
function TeeTargetsField( {
	node,
	nodeNames,
	targets,
	onConnect,
	onRemoveEdge,
}: RoutingProps ) {
	const wired = new Set(
		targets.filter( ( e ) => ! e.virtual ).map( ( e ) => e.to )
	);
	const addId = `topology-target-add-${ node.id }`;

	return (
		<div className="topology-edit-row">
			<label htmlFor={ addId } className="topology-edit-row__label">
				targets
			</label>
			<div className="topology-edit-chips">
				{ targets.map( ( e ) => (
					<RoutingChip
						key={ `${ e.from }->${ e.to }` }
						label={ e.to }
						virtual={ e.virtual }
						onClear={
							onRemoveEdge && ! e.virtual
								? () => onRemoveEdge( e.from, e.to )
								: null
						}
					/>
				) ) }
				<NodePathInput
					id={ addId }
					value=""
					suggestions={ nodeNames.filter(
						( n ) => ! wired.has( n )
					) }
					placeholder={ __( '+ add target…', 'newspack-nodes' ) }
					commitOnBlur={ false }
					onCommit={ ( path ) => {
						if ( onConnect && ! wired.has( path ) ) {
							onConnect( node.id, path );
						}
					} }
				/>
			</div>
		</div>
	);
}

/**
 * The single-target editor: the target path as text, suggesting every other node.
 *
 * Any path is accepted, local or remote, and Enter or blur commits it.
 * `connect_node` on a node that does not fan out replaces its target, so
 * switching needs no disconnect first and only clearing the input removes the
 * edge. The command-derived edges are named in a hint rather than offered,
 * because this control edits the one physical target.
 *
 * @param props The node, its targets, and the wiring callbacks.
 * @return The target row.
 */
function SingleTargetField( {
	node,
	nodeNames,
	targets,
	onConnect,
	onRemoveEdge,
}: RoutingProps ) {
	// Physical edge only; command-derived virtual edges live in Class Commands.
	const physical = targets.find( ( e ) => ! e.virtual ) || null;
	const currentTarget = physical ? physical.to : '';

	const handleCommit = ( next: string ) => {
		if ( next === '' ) {
			if ( physical && onRemoveEdge ) {
				onRemoveEdge( physical.from, physical.to );
			}
			return;
		}
		if ( onConnect ) {
			// The non-Tee branch replaces the existing target automatically.
			onConnect( node.id, next );
		}
	};

	return (
		<div className="topology-edit-row">
			<label
				htmlFor={ `topology-target-input-${ node.id }` }
				className="topology-edit-row__label"
			>
				target
			</label>
			<NodePathInput
				id={ `topology-target-input-${ node.id }` }
				value={ currentTarget }
				suggestions={ nodeNames }
				placeholder={ __( '(none)', 'newspack-nodes' ) }
				onCommit={ handleCommit }
			/>
			{ targets.some( ( e ) => e.virtual ) && (
				<span className="topology-edit-row__hint">
					{ __(
						'Plus virtual edge(s) from command args — manage in Class Commands.',
						'newspack-nodes'
					) }
				</span>
			) }
		</div>
	);
}

/**
 * One target in the fan-out editor.
 *
 * @param props The target, whether it is virtual, and its clear.
 * @return The chip.
 */
function RoutingChip( {
	label,
	virtual,
	onClear,
}: {
	/** Target node name. */
	label: string;
	/**
	 * Edge derived from a command argument: styled apart, never cleared here.
	 */
	virtual?: boolean;
	/**
	 * Removes the edge; absent on a virtual edge or a read-only pane.
	 */
	onClear?: ( () => void ) | null;
} ) {
	return (
		<span
			className={ `topology-edit-chip${
				virtual ? ' topology-edit-chip--virtual' : ''
			}` }
		>
			<code className="topology-edit-chip__name">{ label }</code>
			{ onClear && ! virtual && (
				<button
					type="button"
					className="button is-plain topology-edit-chip__clear"
					aria-label={ sprintf(
						// translators: %s: target node name to remove.
						__( 'Remove %s', 'newspack-nodes' ),
						label
					) }
					onClick={ onClear }
				>
					×
				</button>
			) }
		</span>
	);
}

/**
 * A locked command's arguments as disabled inputs.
 *
 * Disabled inputs rather than plain text, so a locked row occupies the same
 * space as an editable one and the pane does not reflow as the selection moves
 * between a declared node and a borrowed one.
 *
 * @param props The command, and the call whose args are shown.
 * @return The argument rows, or null when there are none.
 */
function LockedCommandArgs( {
	spec,
	invocation,
}: {
	/** Command entry from the class schema. */
	spec: CommandEntry;
	/** The call whose args are shown; nullish renders nothing. */
	invocation: EditedInvocation | null;
} ) {
	const argSpecs = spec.args || [];
	if ( ! invocation || argSpecs.length === 0 ) {
		return null;
	}
	return (
		<div className="topology-edit-command__args">
			{ argSpecs.map( ( arg, i ) => (
				<input
					key={ arg.name }
					type="text"
					className="topology-edit-row__input"
					value={ argDisplayValue( invocation.args[ i ] ) ?? '' }
					disabled
					readOnly
				/>
			) ) }
		</div>
	);
}

/**
 * A command the including topology declared: a disabled checkbox and its args.
 *
 * Shown rather than hidden, because the setting is in force on the running
 * node and a reader who cannot see it will declare it a second time.
 *
 * @param props The command, and its seeded call.
 * @return The locked command row.
 */
function LockedCommand( {
	spec,
	invocation,
}: {
	/** Command entry from the class schema. */
	spec: CommandEntry;
	/** The seeded call, or null when the command is not invoked. */
	invocation: EditedInvocation | null;
} ) {
	return (
		<div className="topology-edit-command">
			<div className="topology-edit-row">
				<input
					type="checkbox"
					checked={ !! invocation }
					disabled
					readOnly
					aria-label={ spec.name }
				/>
				<span
					className="topology-edit-row__label"
					title={ spec.description || undefined }
				>
					<code>{ spec.name }</code>
				</span>
			</div>
			<LockedCommandArgs spec={ spec } invocation={ invocation } />
		</div>
	);
}

/**
 * A `multiple` command the including topology declared: one locked row per call.
 *
 * @param props The command, and its seeded calls.
 * @return The locked rows.
 */
function LockedMultipleCommand( {
	spec,
	invocations,
}: {
	/** Command entry from the class schema. */
	spec: CommandEntry;
	/** The seeded calls; an empty list renders nothing. */
	invocations: EditedInvocation[];
} ) {
	return (
		<div className="topology-edit-command-group">
			{ invocations.map( ( invocation, i ) => (
				<div className="topology-edit-command" key={ i }>
					<div className="topology-edit-row topology-edit-command__head">
						<span
							className="topology-edit-row__label"
							title={ spec.description || undefined }
						>
							<code>{ spec.name }</code>
						</span>
					</div>
					<LockedCommandArgs
						spec={ spec }
						invocation={ invocation }
					/>
				</div>
			) ) }
		</div>
	);
}

/** What the edit-mode forms take. */
interface DraftFormProps extends ArgCatalogs {
	/** The selected draft node. */
	node: CanvasNode;
	/** Class catalog entries. */
	catalog: Catalog;
	/** The draft graph, `{ nodes, edges }`. */
	parsed: CanvasGraph;
	/** Writes the constructor args back, a coerced field as a number. */
	onUpdateArgs?: ( nodeId: string, args: ( string | number )[] ) => void;
	/** Writes the command calls back. */
	onUpdateCommands?: (
		nodeId: string,
		invocations: EditedInvocation[]
	) => void;
	/** Deletes the node. */
	onRemoveNode?: ( nodeId: string ) => void;
	/** Renames the node; returns false when it refuses. */
	onRenameNode?: ( oldId: string, newId: string ) => boolean;
	/** Drops a physical edge. */
	onRemoveEdge?: ( from: string, to: string ) => void;
	/**
	 * Adds a target; a node that does not fan out replaces its own.
	 */
	onConnect?: ( from: string, to: string ) => void;
}

/**
 * The edit-mode form for a node this document borrows through an include.
 *
 * The constructor is read-only and there is no rename or delete: those
 * arguments belong to the topology that defines the node, and editing them
 * here would write a line this file cannot own. Routing stays editable, and
 * so do the command calls this document aims at it — `CommandsSection` locks
 * the seeded half by itself.
 *
 * @param props The node and the draft, the registries, and the callbacks.
 * @return The locked form.
 */
function LockedForm( {
	node,
	catalog,
	formatters,
	vaults,
	parsed,
	onUpdateCommands,
	onConnect,
	onRemoveEdge,
}: Omit< DraftFormProps, 'onUpdateArgs' | 'onRemoveNode' | 'onRenameNode' > ) {
	const schema = catalog.find( ( c ) => c.shell_name === node.class ) || null;
	const argumentSpecs = schema?.arguments || [];
	const ctorArgs = absorbTrailingArgs(
		node.ctorArgs || [],
		argumentSpecs.length
	);
	// Read-only mirror of the edit form's Class Commands: same filter.
	const commandSpecs = ( schema?.commands || [] ).filter(
		isConfigurableCommand
	);
	const commandInvocations = ( node.commandInvocations || [] ).map(
		( inv ) => {
			const cspec = ( schema?.commands || [] ).find(
				( c ) => c.name === inv.verb
			);
			return {
				...inv,
				args: absorbTrailingArgs(
					inv.args,
					( cspec?.args || [] ).length
				),
			};
		}
	);

	return (
		<aside className="topology-inspector">
			<h2 className="topology-insp__title">{ node.id }</h2>
			<div className="newspack-nodes-status is-accent topology-insp__type">
				{ node.class || '?' } · { __( 'BORROWED', 'newspack-nodes' ) }
			</div>
			{ node.via && node.via.length > 0 && (
				<div className="topology-insp__breadcrumb">
					via { node.via.join( ' → ' ) }
				</div>
			) }
			{ nodeHasTarget( node, catalog ) && (
				<Section title={ __( 'Routing', 'newspack-nodes' ) }>
					<TargetsField
						node={ node }
						nodeNames={ ( parsed?.nodes || [] )
							.map( ( n ) => n.id )
							.filter( ( id ) => id !== node.id ) }
						catalog={ catalog }
						targets={ ( parsed?.edges || [] ).filter(
							( e ) =>
								e.from === node.id && edgeHasConnectRole( e )
						) }
						onConnect={ onConnect }
						onRemoveEdge={ onRemoveEdge }
					/>
				</Section>
			) }
			<Section title={ __( 'Constructor', 'newspack-nodes' ) }>
				{ argumentSpecs.length === 0 && (
					<div className="newspack-nodes-empty-state topology-edit-empty">
						{ __( 'No constructor arguments.', 'newspack-nodes' ) }
					</div>
				) }
				{ argumentSpecs.map( ( spec, i ) => (
					<div className="topology-edit-row" key={ spec.name }>
						<label
							htmlFor={ `topology-locked-ctor-${ spec.name }` }
							className="topology-edit-row__label"
						>
							{ spec.name }
						</label>
						<input
							id={ `topology-locked-ctor-${ spec.name }` }
							type="text"
							className="topology-edit-row__input"
							value={
								ctorDisplayValue( spec, ctorArgs[ i ] ) ?? ''
							}
							disabled
							readOnly
						/>
					</div>
				) ) }
			</Section>
			<CommandsSection
				node={ node }
				commandSpecs={ commandSpecs }
				commandInvocations={ commandInvocations }
				nodeNames={ ( parsed?.nodes || [] )
					.map( ( n ) => n.id )
					.filter( ( id ) => id !== node.id ) }
				formatters={ formatters }
				vaults={ vaults }
				onUpdateCommands={ onUpdateCommands }
			/>
		</aside>
	);
}

/**
 * The Class Commands section, shared by the edit and the borrowed form.
 *
 * A borrowed node's INCLUDE half is read-only — that configuration belongs to
 * the topology that defines it — while the lines THIS document aims at the
 * node are for this document to edit. Event-logger-nodes' `hub-control.tsl.php` is
 * exactly that shape: `include settings-sync`, then `add_setting` lines aimed
 * at the included node. `handleUpdateCommands` drops the seeded half before it
 * writes, so an edit here can only change the file's own declarations.
 *
 * @param props The node, its commands and calls, and the registries.
 * @return The section.
 */
function CommandsSection( {
	node,
	commandSpecs,
	commandInvocations,
	nodeNames,
	formatters,
	vaults,
	onUpdateCommands,
}: Pick< DraftFormProps, 'node' | 'formatters' | 'vaults' > & {
	/** Configurable commands from the class schema. */
	commandSpecs: CommandEntry[];
	/** This node's calls; a seeded row came from the include. */
	commandInvocations: EditedInvocation[];
	/** Other node ids, offered for `node_name` args. */
	nodeNames: string[];
	/** Writes the calls back. */
	onUpdateCommands: DraftFormProps[ 'onUpdateCommands' ];
} ) {
	return (
		<Section title={ __( 'Class Commands', 'newspack-nodes' ) }>
			{ commandSpecs.length === 0 && (
				<div className="newspack-nodes-empty-state topology-edit-empty">
					{ __( 'No commands registered.', 'newspack-nodes' ) }
				</div>
			) }
			{ commandSpecs.map( ( cspec ) => {
				// `multiple` command: row per call + Add, not checkbox.
				if ( cspec.multiple ) {
					const invIdxs = commandInvocations
						.map( ( inv, i ) =>
							inv.verb === cspec.name ? i : -1
						)
						.filter( ( i ) => i >= 0 );
					const handleAdd = () => {
						if ( ! onUpdateCommands ) {
							return;
						}
						onUpdateCommands( node.id, [
							...commandInvocations,
							{
								verb: cspec.name,
								args: ( cspec.args || [] ).map( () => '' ),
							},
						] );
					};
					return (
						<div
							key={ cspec.name }
							className="topology-edit-command-group"
						>
							{ invIdxs.map( ( invIdx ) =>
								commandInvocations[ invIdx ].seeded ? (
									<LockedMultipleCommand
										key={ invIdx }
										spec={ cspec }
										invocations={ [
											commandInvocations[ invIdx ],
										] }
									/>
								) : (
									<CommandRow
										key={ invIdx }
										spec={ cspec }
										invocation={
											commandInvocations[ invIdx ]
										}
										multiple
										nodeNames={ nodeNames }
										formatters={ formatters }
										vaults={ vaults }
										onArgChange={ ( argIdx, value ) => {
											if ( ! onUpdateCommands ) {
												return;
											}
											const next =
												commandInvocations.slice();
											const args =
												next[ invIdx ].args.slice();
											args[ argIdx ] = value;
											next[ invIdx ] = {
												...next[ invIdx ],
												args,
											};
											onUpdateCommands( node.id, next );
										} }
										onRemove={ () => {
											if ( ! onUpdateCommands ) {
												return;
											}
											const next =
												commandInvocations.slice();
											next.splice( invIdx, 1 );
											onUpdateCommands( node.id, next );
										} }
									/>
								)
							) }
							<button
								type="button"
								className="button button-small topology-edit-command__add"
								onClick={ handleAdd }
							>
								{ `+ ${ cspec.name }` }
							</button>
						</div>
					);
				}
				const idx = commandInvocations.findIndex(
					( inv ) => inv.verb === cspec.name
				);
				const invocation = idx >= 0 ? commandInvocations[ idx ] : null;
				// An include's declaration belongs to the include.
				if ( invocation?.seeded ) {
					return (
						<LockedCommand
							key={ cspec.name }
							spec={ cspec }
							invocation={ invocation }
						/>
					);
				}
				const handleToggle = ( on: boolean ) => {
					if ( ! onUpdateCommands ) {
						return;
					}
					if ( on && idx < 0 ) {
						onUpdateCommands( node.id, [
							...commandInvocations,
							{
								verb: cspec.name,
								args: ( cspec.args || [] ).map( () => '' ),
							},
						] );
					} else if ( ! on && idx >= 0 ) {
						const next = commandInvocations.slice();
						next.splice( idx, 1 );
						onUpdateCommands( node.id, next );
					}
				};
				const handleArgChange = ( argIdx: number, value: string ) => {
					if ( ! onUpdateCommands || idx < 0 ) {
						return;
					}
					const next = commandInvocations.slice();
					const args = next[ idx ].args.slice();
					args[ argIdx ] = value;
					next[ idx ] = { ...next[ idx ], args };
					onUpdateCommands( node.id, next );
				};
				return (
					<CommandRow
						key={ cspec.name }
						spec={ cspec }
						invocation={ invocation }
						nodeNames={ nodeNames }
						formatters={ formatters }
						vaults={ vaults }
						onToggle={ handleToggle }
						onArgChange={ handleArgChange }
					/>
				);
			} ) }
		</Section>
	);
}

/**
 * The edit-mode form for a node this document declares.
 *
 * Identity, Routing, Constructor and Class Commands, every one of them
 * generated from the class schema. A reserved anchor keeps its header alone:
 * the runtime mounts it, so a rename, a deletion or a changed argument would
 * describe a node the next boot rebuilds from its own definition.
 *
 * @param props The node and the draft, the registries, and the callbacks.
 * @return The edit form.
 */
function EditForm( {
	node,
	catalog,
	formatters,
	vaults,
	parsed,
	onUpdateArgs,
	onUpdateCommands,
	onRemoveNode,
	onRenameNode,
	onRemoveEdge,
	onConnect,
}: DraftFormProps ) {
	const schema = catalog.find( ( c ) => c.shell_name === node.class ) || null;
	const argumentSpecs = schema?.arguments || [];
	// Actions and schema plumbing are not settings; see isConfigurableCommand.
	const commandSpecs = ( schema?.commands || [] ).filter(
		isConfigurableCommand
	);
	// Absorb each free-text trailing arg into its declared slot (normalized).
	const ctorArgs = absorbTrailingArgs(
		node.ctorArgs || [],
		argumentSpecs.length
	);
	const commandInvocations = ( node.commandInvocations || [] ).map(
		( inv ) => {
			const cspec = ( schema?.commands || [] ).find(
				( c ) => c.name === inv.verb
			);
			return {
				...inv,
				args: absorbTrailingArgs(
					inv.args,
					( cspec?.args || [] ).length
				),
			};
		}
	);
	// Names of every other draft node, for node_name command-arg selects.
	const nodeNames = ( parsed?.nodes || [] )
		.map( ( n ) => n.name || n.id )
		.filter( ( n ) => n && n !== node.id );

	return (
		<aside className="topology-inspector">
			<h2 className="topology-insp__title">{ node.id }</h2>
			<div className="newspack-nodes-status is-accent topology-insp__type">
				{ node.class || '?' } · { __( 'EDIT', 'newspack-nodes' ) }
			</div>

			{ onRemoveNode && ! isReserved( node ) && (
				<button
					type="button"
					className="button button-small button-link-delete topology-edit-delete"
					onClick={ () => onRemoveNode( node.id ) }
				>
					{ __( 'Delete node', 'newspack-nodes' ) }
				</button>
			) }

			{ /* A reserved anchor is auto-mounted: no rename. */ }
			{ ! isReserved( node ) && (
				<Section title={ __( 'Identity', 'newspack-nodes' ) }>
					<NameField
						node={ node }
						takenNames={
							new Set(
								( parsed?.nodes || [] )
									.map( ( n ) => n.id )
									.filter( ( id ) => id !== node.id )
							)
						}
						onRenameNode={ onRenameNode }
					/>
				</Section>
			) }

			{ ! isReserved( node ) && nodeHasTarget( node, catalog ) && (
				<Section title={ __( 'Routing', 'newspack-nodes' ) }>
					<TargetsField
						node={ node }
						nodeNames={ nodeNames }
						catalog={ catalog }
						targets={ ( parsed?.edges || [] ).filter(
							( e ) =>
								e.from === node.id && edgeHasConnectRole( e )
						) }
						onConnect={ onConnect }
						onRemoveEdge={ onRemoveEdge }
					/>
				</Section>
			) }

			{ ! isReserved( node ) && (
				<Section title={ __( 'Constructor', 'newspack-nodes' ) }>
					{ argumentSpecs.length === 0 && (
						<div className="newspack-nodes-empty-state topology-edit-empty">
							{ __(
								'No constructor arguments.',
								'newspack-nodes'
							) }
						</div>
					) }
					{ argumentSpecs.map( ( spec, i ) => (
						<CtorField
							key={ spec.name }
							spec={ spec }
							value={ ctorDisplayValue( spec, ctorArgs[ i ] ) }
							nodeNames={ nodeNames }
							formatters={ formatters }
							vaults={ vaults }
							onChange={ ( v ) => {
								const next: ( string | number )[] =
									ctorArgs.slice();
								next[ i ] = v;
								if ( onUpdateArgs ) {
									onUpdateArgs( node.id, next );
								}
							} }
						/>
					) ) }
				</Section>
			) }

			{ ! isReserved( node ) && (
				<CommandsSection
					node={ node }
					commandSpecs={ commandSpecs }
					commandInvocations={ commandInvocations }
					nodeNames={ nodeNames }
					formatters={ formatters }
					vaults={ vaults }
					onUpdateCommands={ onUpdateCommands }
				/>
			) }
		</aside>
	);
}

/** What a command's button and its argument dialog both take. */
interface CommandProps extends ArgCatalogs {
	/** Node the command runs on. */
	nodeId: string;
	/** `command` or `request`; picks the message type minted. */
	kind: string;
	/** Nodes offered for `node_name` arguments. */
	nodeNames: string[];
}

/**
 * The JSON object or array a structured request's field holds.
 *
 * @param text The field's current text.
 * @return The parsed value, or null for anything else.
 */
function parseStruct( text: unknown ): object | null {
	try {
		const value = JSON.parse( String( text ?? '' ) );
		return value && 'object' === typeof value ? value : null;
	} catch {
		return null;
	}
}

/**
 * Collects a command's arguments, then invokes it on the live node.
 *
 * Each argument renders through `CtorField`, so a command argument gets the same
 * schema-driven widget a constructor argument does — one pickers-and-types
 * implementation, not two. A command names every filled argument as one
 * `--name=value` token, which the server binds by name, so a field left blank
 * shifts nothing after it; a `variadic` field sends one such token per word.
 * A request has no binder — its VALUE is words — so its arguments ride by
 * position; every one is required, so each is filled. A request whose schema
 * declares `value: 'struct'` sends its one `json` field parsed, as the struct
 * a TM_REQUEST|TM_STRUCT carries, and Run waits until that text parses to an
 * object or an array, and while any field shows a refusal. The first field
 * takes focus when the dialog opens, and Enter in a text field runs, which a
 * disabled Run blocks.
 *
 * @param props The node and verb, its argument specs, and the registries.
 * @return The dialog.
 */
function CommandArgModal( {
	nodeId,
	verb,
	kind,
	value,
	args,
	formatters,
	vaults,
	nodeNames,
	onAction,
	onDismiss,
}: CommandProps & {
	/** Verb name; titles the dialog. */
	verb: string;
	/** `struct` where the request declares a structured VALUE. */
	value?: string;
	/** The command's argument specs from the class schema. */
	args: CtorArgSpec[];
	/** Dispatches the invoke, at once on Run. */
	onAction: InspectorAction;
	/** Closes the dialog, once its exit has played. */
	onDismiss: () => void;
} ) {
	const [ values, setValues ] = useState< unknown[] >( () =>
		args.map( ( arg ) => arg.default ?? '' )
	);
	const [ refused, reportRefusal ] = useFieldRefusals();
	const handleRef = useRef< DialogHandle >( null );

	const struct = 'struct' === value ? parseStruct( values[ 0 ] ) : undefined;
	const unready =
		refused ||
		null === struct ||
		args.some(
			( arg, i ) =>
				arg.required && '' === String( values[ i ] ?? '' ).trim()
		);

	const run = () => {
		if ( undefined !== struct ) {
			onAction( 'invoke', nodeId, { verb, kind, struct } );
			handleOf( handleRef ).close();
			return;
		}
		const tokens: string[] = [];
		args.forEach( ( arg, i ) => {
			const v = String( values[ i ] ?? '' );
			// A variadic arg repeats by name, one token per word.
			const words = arg.variadic ? tokenize( v ) : [ v ];
			for ( const word of words.filter( ( w ) => '' !== w ) ) {
				tokens.push(
					'request' === kind ? word : `--${ arg.name }=${ word }`
				);
			}
		} );
		onAction( 'invoke', nodeId, { verb, kind, args: tokens } );
		handleOf( handleRef ).close();
	};

	return (
		<ModalShell
			title={ verb }
			onDismiss={ onDismiss }
			handleRef={ handleRef }
			initialFocus="field"
			onSubmit={ run }
		>
			<div className="topology-modal__body">
				{ args.map( ( arg, i ) => (
					<CtorField
						key={ arg.name }
						spec={ arg }
						value={ values[ i ] }
						nodeNames={ nodeNames }
						formatters={ formatters }
						vaults={ vaults }
						onRefusal={ reportRefusal( arg.name ) }
						onChange={ ( v ) =>
							setValues( ( prev ) => {
								const next = prev.slice();
								next[ i ] = v;
								return next;
							} )
						}
					/>
				) ) }
			</div>
			<div className="topology-modal__actions">
				<button
					type="button"
					className="button"
					onClick={ () => handleOf( handleRef ).close() }
				>
					{ __( 'Cancel', 'newspack-nodes' ) }
				</button>
				<button
					type="submit"
					className={ primaryButtonClass( unready ) }
					disabled={ unready }
				>
					{ __( 'Run', 'newspack-nodes' ) }
				</button>
			</div>
		</ModalShell>
	);
}

/**
 * One command or request from the class schema, as a button.
 *
 * An argument-free command fires on the click; one that takes arguments opens
 * `CommandArgModal` first. The label is the bare verb name either way, so a
 * request names its TM_REQUEST type in the tooltip instead.
 *
 * @param props The node and command, the registries, and the dispatcher.
 * @return The button, and its dialog while open.
 */
function CommandButton( {
	nodeId,
	spec,
	kind,
	formatters,
	vaults,
	nodeNames,
	onAction,
}: CommandProps & {
	/** Command entry from the class schema. */
	spec: CommandEntry;
	/** Dispatches the invoke. */
	onAction?: InspectorAction;
} ) {
	const [ open, setOpen ] = useState( false );
	const hasArgs = spec.args && spec.args.length > 0;
	const verbLabel =
		'request' === kind ? `TM_REQUEST ${ spec.name }` : spec.name;
	return (
		<>
			<button
				type="button"
				className="button is-compact topology-insp__actions-full"
				onClick={ () => {
					if ( ! onAction ) {
						return;
					}
					if ( hasArgs ) {
						setOpen( true );
						return;
					}
					onAction( 'invoke', nodeId, {
						verb: spec.name,
						kind,
						args: [],
					} );
				} }
				title={
					spec.description ||
					sprintf(
						// translators: %s: verb name (TM_REQUEST-prefixed for requests).
						__( 'Send %s', 'newspack-nodes' ),
						verbLabel
					)
				}
			>
				{ spec.name }
			</button>
			{ open && onAction && spec.args && (
				<CommandArgModal
					nodeId={ nodeId }
					verb={ spec.name }
					kind={ kind }
					value={ spec.value }
					args={ spec.args }
					formatters={ formatters }
					vaults={ vaults }
					nodeNames={ nodeNames }
					onAction={ onAction }
					onDismiss={ () => setOpen( false ) }
				/>
			) }
		</>
	);
}

/**
 * The value-taking node commands, keyed by the action the inspector dispatches.
 *
 * One `PromptModal` serves all five: the entry supplies the confirm label and
 * the noun the prompt asks for, so a sixth command is a line here rather than
 * another dialog.
 */
const PROMPT_VERBS = {
	cmd: { label: 'Command', noun: 'phrase' },
	send: { label: 'Send', noun: 'bytes' },
	request: { label: 'Request', noun: 'payload' },
	tell: { label: 'Tell', noun: 'info' },
	send_struct: { label: 'Struct', noun: 'JSON' },
};

/** A value-taking node command the shared prompt serves. */
type PromptVerb = keyof typeof PROMPT_VERBS;

/**
 * The no-selection Commands group, as `[ label, verb ]` pairs.
 *
 * Each dumps its reply into the transcript and changes nothing, which is what
 * separates them from the Toggles: none has a state to reflect back.
 */
const NO_NODE_COMMANDS = [
	[ 'dmesg', 'dmesg' ],
	[ 'config', 'dump_config' ],
	[ 'metadata', 'dump_metadata' ],
	[ 'stats', 'stats' ],
	[ 'timers', 'list_timers' ],
	[ 'handles', 'list_handles' ],
	[ 'profiles', 'list_profiles' ],
	[ 'ping', 'ping' ],
];

/**
 * Wires a listener node to one of a source node's registration events.
 *
 * The events come from the class catalog, so only what the node actually
 * publishes is offered; the button opening this dialog is hidden entirely for
 * a class that declares none.
 *
 * @param props The source and its events, the listeners, and the answers.
 * @return The dialog.
 */
function RegisterModal( {
	source,
	events,
	nodeNames,
	onConfirm,
	onCancel,
}: {
	/** Node publishing the event. */
	source: string;
	/** Registration events the class declares. */
	events: string[];
	/** Nodes offered as the listener. */
	nodeNames: string[];
	/** Registers the listener, once the exit has played. */
	onConfirm: ( target: string, event: string ) => void;
	/** Closes without registering, once the exit has played. */
	onCancel: () => void;
} ) {
	const [ event, setEvent ] = useState( events[ 0 ] || '' );
	const [ target, setTarget ] = useState( nodeNames[ 0 ] || '' );
	const handleRef = useRef< DialogHandle >( null );
	return (
		<ModalShell
			title={ sprintf(
				// translators: %s: the source node id.
				__( 'Register a listener on %s', 'newspack-nodes' ),
				source
			) }
			onDismiss={ onCancel }
			handleRef={ handleRef }
		>
			<div className="topology-modal__body">
				<ModalField
					id="nodes-register-event"
					label={ __( 'Event', 'newspack-nodes' ) }
				>
					<select
						className="topology-modal__input"
						value={ event }
						onChange={ ( e ) => setEvent( e.target.value ) }
					>
						{ events.map( ( ev ) => (
							<option key={ ev } value={ ev }>
								{ ev }
							</option>
						) ) }
					</select>
				</ModalField>
				<ModalField
					id="nodes-register-target"
					label={ __( 'Listener node', 'newspack-nodes' ) }
				>
					<select
						className="topology-modal__input"
						value={ target }
						onChange={ ( e ) => setTarget( e.target.value ) }
					>
						{ nodeNames.map( ( n ) => (
							<option key={ n } value={ n }>
								{ n }
							</option>
						) ) }
					</select>
				</ModalField>
			</div>
			<div className="topology-modal__actions">
				<button
					type="button"
					className="button"
					onClick={ () => handleOf( handleRef ).close() }
				>
					{ __( 'Cancel', 'newspack-nodes' ) }
				</button>
				<button
					type="button"
					className={ primaryButtonClass( ! event || ! target ) }
					disabled={ ! event || ! target }
					onClick={ () =>
						handleOf( handleRef ).closeWith( () =>
							onConfirm( target, event )
						)
					}
				>
					{ __( 'Register', 'newspack-nodes' ) }
				</button>
			</div>
		</ModalShell>
	);
}

/**
 * The types the composer mints, in menu order. Each option is named by the
 * one flags-to-names map, the same rendering the Dumper gives TYPE.
 */
const COMPOSE_TYPES = [
	TM_COMMAND,
	TM_BYTESTREAM,
	TM_REQUEST,
	TM_INFO,
	TM_STRUCT,
	TM_EOF,
];

/** The composer's text fields. */
type ComposeText = Exclude<
	keyof ComposeForm,
	'type' | 'response' | 'error' | 'noreply'
>;

/**
 * The bits a composer ORs onto the chosen type, as `[ form field, bit ]`,
 * labelled like COMPOSE_TYPES.
 */
const COMPOSE_FLAGS: Array< [ 'response' | 'error' | 'noreply', number ] > = [
	[ 'response', TM_RESPONSE ],
	[ 'error', TM_ERROR ],
	[ 'noreply', TM_NOREPLY ],
];

/**
 * Composes one message of any type at any node, every envelope field exposed.
 *
 * A blank From, ID, Key or Timestamp keeps what the mint stamps, so the
 * ordinary case is a target and a value: From defaults to this session's reply
 * path, which is what brings a reply back to the console. TM_RESPONSE, TM_ERROR
 * and TM_NOREPLY are checkboxes rather than types because they are bits ORed onto
 * whichever type is chosen. A TM_COMMAND takes a Name, Arguments and a Payload
 * in place of the Value, and TM_EOF takes no value at all.
 *
 * Send, or Enter in a text input, hands the form to `onSend`, which mints and
 * sends it; the Value and Payload textareas keep Enter. A refusal it
 * hands back — malformed JSON, no Shell or sink to send through, no SSE
 * session for a worker, or a throw from the send — shows here, and the dialog
 * stays open for the fix. A send it accepts plays the exit, then closes.
 *
 * @param props The destinations, the send, and the close.
 * @return The dialog.
 */
function ComposeModal( {
	nodeNames,
	onSend,
	onDismiss,
}: {
	/** Nodes offered as the destination. */
	nodeNames: string[];
	/** Mints and sends the form; the refusal, or null once sent. */
	onSend: ( form: ComposeForm ) => string | null;
	/** Closes, once the exit has played. */
	onDismiss: () => void;
} ) {
	const [ form, setForm ] = useState< ComposeForm >( () => ( {
		type: TM_COMMAND,
		response: false,
		error: false,
		noreply: false,
		from: '',
		to: nodeNames[ 0 ] || '',
		id: '',
		key: '',
		timestamp: '',
		value: '',
		name: '',
		arguments: '',
		payload: '',
	} ) );
	const [ refusal, setRefusal ] = useState< string | null >( null );
	const handleRef = useRef< DialogHandle >( null );
	const send = () => {
		const refused = onSend( form );
		setRefusal( refused );
		if ( null === refused ) {
			handleOf( handleRef ).close();
		}
	};
	const set = < K extends keyof ComposeForm >(
		field: K,
		value: ComposeForm[ K ]
	) => setForm( ( prev ) => ( { ...prev, [ field ]: value } ) );
	const isCommand = TM_COMMAND === form.type;
	/**
	 * The `ModalField` holding the text control for one form field.
	 *
	 * @param field The form field it edits.
	 * @param label Its visible label.
	 * @param opts  A placeholder; `rows` makes a textarea; `wide` spans the
	 *              row.
	 * @return The labelled control.
	 */
	const text = (
		field: ComposeText,
		label: string,
		{
			placeholder,
			rows,
			wide,
		}: { placeholder?: string; rows?: number; wide?: boolean } = {}
	) => {
		const Control = rows ? 'textarea' : 'input';
		return (
			<ModalField
				id={ `nodes-compose-${ field }` }
				label={ label }
				wide={ wide }
			>
				<Control
					className="topology-modal__input"
					type={ rows ? undefined : 'text' }
					rows={ rows }
					value={ form[ field ] }
					placeholder={ placeholder }
					onChange={ ( e ) => set( field, e.target.value ) }
				/>
			</ModalField>
		);
	};
	return (
		<ModalShell
			title={ __( 'Compose a message', 'newspack-nodes' ) }
			onDismiss={ onDismiss }
			handleRef={ handleRef }
			onSubmit={ send }
		>
			<div className="topology-modal__body topology-modal__body--pairs">
				<ModalField
					id="nodes-compose-type"
					label={ __( 'Type', 'newspack-nodes' ) }
				>
					<select
						className="topology-modal__input"
						value={ form.type }
						onChange={ ( e ) =>
							set( 'type', Number( e.target.value ) )
						}
					>
						{ COMPOSE_TYPES.map( ( type ) => (
							<option key={ type } value={ type }>
								{ typeLabels( type )[ 0 ] }
							</option>
						) ) }
					</select>
				</ModalField>
				{ text( 'timestamp', __( 'Timestamp', 'newspack-nodes' ), {
					placeholder: __( 'now (default)', 'newspack-nodes' ),
				} ) }
				<div className="topology-modal__checkbox-row">
					{ COMPOSE_FLAGS.map( ( [ field, bit ] ) => (
						<label
							key={ field }
							className="topology-modal__label topology-modal__label--checkbox"
							htmlFor={ `nodes-compose-${ field }` }
						>
							<input
								id={ `nodes-compose-${ field }` }
								type="checkbox"
								checked={ form[ field ] }
								onChange={ ( e ) =>
									set( field, e.target.checked )
								}
							/>
							{ typeLabels( bit )[ 0 ] }
						</label>
					) ) }
				</div>
				{ text( 'from', __( 'From (reply path)', 'newspack-nodes' ), {
					placeholder: __(
						'this session (default)',
						'newspack-nodes'
					),
				} ) }
				<ModalField
					id="nodes-compose-to"
					label={ __( 'To (node)', 'newspack-nodes' ) }
				>
					<select
						className="topology-modal__input"
						value={ form.to }
						onChange={ ( e ) => set( 'to', e.target.value ) }
					>
						{ nodeNames.map( ( n ) => (
							<option key={ n } value={ n }>
								{ n }
							</option>
						) ) }
					</select>
				</ModalField>
				{ text( 'id', __( 'ID', 'newspack-nodes' ) ) }
				{ text( 'key', __( 'Key', 'newspack-nodes' ) ) }
				{ isCommand && text( 'name', __( 'Name', 'newspack-nodes' ) ) }
				{ isCommand &&
					text( 'arguments', __( 'Arguments', 'newspack-nodes' ) ) }
				{ isCommand &&
					text( 'payload', __( 'Payload', 'newspack-nodes' ), {
						rows: 4,
						wide: true,
					} ) }
				{ ! isCommand &&
					TM_EOF !== form.type &&
					text( 'value', __( 'Value', 'newspack-nodes' ), {
						rows: 8,
						wide: true,
					} ) }
			</div>
			{ refusal && (
				<p
					className="topology-modal__hint newspack-nodes-status is-error"
					role="alert"
				>
					{ refusal }
				</p>
			) }
			<div className="topology-modal__actions">
				<button
					type="button"
					className="button"
					onClick={ () => handleOf( handleRef ).close() }
				>
					{ __( 'Cancel', 'newspack-nodes' ) }
				</button>
				<button
					type="submit"
					className={ primaryButtonClass( ! form.to ) }
					disabled={ ! form.to }
				>
					{ __( 'Send', 'newspack-nodes' ) }
				</button>
			</div>
		</ModalShell>
	);
}

/**
 * Right-pane inspector. What it shows follows the selection: the hull panel when
 * only a hull is selected, the `_command_interpreter` process view when nothing
 * is, and the node view otherwise. Edit mode swaps the node view for a
 * schema-driven config form — locked when the node is borrowed through an
 * include, since its configuration belongs to the topology that defines it. A
 * shown sidecar, an owned node that the schematic never draws, takes the
 * selection's place: its row is the one the console polls by name. Its own
 * sidecars open from the "…" on its card in its owner's grid, or by a press of
 * one on the force canvas.
 *
 * @param props The selection and the graph, its stats, and the callbacks.
 * @return The inspector pane.
 */
export default function Inspector( {
	selectedId,
	sidecar = null,
	sidecarGraph = null,
	onOpenNode,
	selectedHull = null,
	hulls = [],
	onOpenTopology,
	parsed,
	streamStatus,
	rateInfo,
	rateSeries,
	hullRateSeries,
	local = false,
	debugLevel = 0,
	onAction,
	onCompose,
	onSelect,
	onHover,
	nodeIds,
	editMode = false,
	onUpdateArgs,
	onUpdateCommands,
	onRemoveNode,
	onRenameNode,
	onRemoveEdge,
	onConnect,
	tree = {},
	includes = [],
	onRemoveInclude,
	onRemoveHull,
	onSelectHull,
	currentTopology = '',
	canvasToggles,
}: Partial<
	Pick<
		DraftFormProps,
		| 'onUpdateArgs'
		| 'onUpdateCommands'
		| 'onRemoveNode'
		| 'onRenameNode'
		| 'onRemoveEdge'
		| 'onConnect'
	>
> & {
	/** Selected node id; null falls through to the hull or process view. */
	selectedId: string | null;
	/**
	 * An owned node shown in the selection's place; null shows the selection.
	 */
	sidecar?: string | null;
	/**
	 * The polled rows the shown sidecar's is among; null until they answer.
	 */
	sidecarGraph?: MetadataGraph | null;
	/** Shows a node an owner link or a back link names. */
	onOpenNode: ( name: string ) => void;
	/** Selected include, shown only without a selected node. */
	selectedHull?: string | null;
	/** Every hull, `{ include, nodeIds }[]`. */
	hulls?: Hull[];
	/** Drill into a hull's own topology. */
	onOpenTopology?: ( name: string ) => void;
	/** The graph — `{ nodes, edges, pwd, profiling }`. */
	parsed: CanvasGraph;
	/** SSE state; absent or 'open' reads as live. */
	streamStatus?: string | null;
	/**
	 * The shown node's rate history and last-changed timestamp, a sidecar's
	 * included.
	 */
	rateInfo: RateEntry | null;
	/** `{ in, out, read, write }` sample rings for the whole graph. */
	rateSeries: RateSeries;
	/** The same rings, scoped to the selected hull. */
	hullRateSeries: RateSeries;
	/**
	 * Browser graph: read IoTelemetry rather than rolling up dump_metadata.
	 */
	local?: boolean;
	/** Live `debug_level`; lights the debug and verbose toggles. */
	debugLevel?: number;
	/** Every command this pane sends but a compose. */
	onAction?: InspectorAction;
	/**
	 * Sends the Compose modal's message; returns the refusal, or null once
	 * sent.
	 */
	onCompose: ( form: ComposeForm ) => string | null;
	/** Follows a node link. */
	onSelect?: ( name: string ) => void;
	/** Highlights a link's target on the canvas, null on leave. */
	onHover?: ( name: string | null ) => void;
	/**
	 * Ids that exist; a name outside it renders as dim text, not a link.
	 */
	nodeIds?: Set< string >;
	/** Draft graph: the node view becomes the config form. */
	editMode?: boolean;
	/** Nested include tree, for the no-selection Includes list. */
	tree?: IncludeNode;
	/** Directly-declared includes — only those have a line to remove. */
	includes?: string[];
	/** Removes a declared include line. */
	onRemoveInclude?: ( name: string ) => void;
	/** Remove the include a hull stands for. */
	onRemoveHull?: ( name: string ) => void;
	/** Selects an include's hull by its name in a list. */
	onSelectHull?: ( name: string ) => void;
	/**
	 * The topology being edited; titles the edit-mode panel shown with
	 * nothing selected.
	 */
	currentTopology?: string;
	/**
	 * Shown first in the panel with nothing selected, live and in edit mode.
	 */
	canvasToggles?: ReactNode;
} ) {
	const {
		classes: catalog,
		formatters,
		vaults,
		composeTargets,
	} = useCatalog();
	// Which value-taking command's prompt is open, or null (shared modal).
	const [ promptVerb, setPromptVerb ] = useState< PromptVerb | null >( null );
	// Whether the "Register a listener" modal is open.
	const [ registerOpen, setRegisterOpen ] = useState( false );
	// Whether the no-node message composer is open.
	const [ composeOpen, setComposeOpen ] = useState( false );
	// Which no-node modal view is open, or null when closed.
	const [ stripModal, setStripModal ] = useState< string | null >( null );
	// Whether the selected node's dead-letter Triage modal is open.
	const [ triageOpen, setTriageOpen ] = useState( false );
	// Toggle override: agreement clears; one stale reply tolerated; two fail.
	const [ profilingOptimistic, setProfilingOptimistic ] = useState<
		boolean | null
	>( null );
	const profilingDisagreeRef = useRef( 0 );
	useEffect( () => {
		if ( null === profilingOptimistic ) {
			return;
		}
		const agrees = !! parsed?.profiling === profilingOptimistic;
		if ( agrees || profilingDisagreeRef.current >= 1 ) {
			profilingDisagreeRef.current = 0;
			setProfilingOptimistic( null );
			return;
		}
		profilingDisagreeRef.current += 1;
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ parsed ] );

	// A hull gets its own panel; a node selection still wins over it.
	if ( ! selectedId && selectedHull ) {
		return (
			<HullPanel
				include={ selectedHull }
				hulls={ hulls }
				parsed={ parsed }
				rateSeries={ hullRateSeries }
				editMode={ editMode }
				includeTree={ tree }
				includes={ includes }
				onOpenTopology={ onOpenTopology }
				onRemoveHull={ onRemoveHull }
				onSelectHull={ onSelectHull }
				onSelectNode={ onSelect }
				onHoverNode={ onHover }
				nodeIds={ nodeIds }
			/>
		);
	}

	if ( ! selectedId ) {
		// Edit mode has no live interpreter; it shows the edited file instead.
		if ( editMode ) {
			return (
				<HullPanel
					whole
					include={ currentTopology }
					hulls={ hulls }
					parsed={ parsed }
					editMode
					includeTree={ tree }
					includes={ includes }
					onRemoveInclude={ onRemoveInclude }
					onSelectHull={ onSelectHull }
					onSelectNode={ onSelect }
					onHoverNode={ onHover }
					nodeIds={ nodeIds }
					canvasToggles={ canvasToggles }
				/>
			);
		}
		// The button toggles EVERY node; any traced node reads as tracing.
		const traceOn = parsed.nodes.some( ( n ) => ( n.debugState ?? 0 ) > 0 );
		// Profiling: optimistic override until the metadata poll reconciles.
		const profilingOn =
			null !== profilingOptimistic
				? profilingOptimistic
				: !! parsed.profiling;
		// One dial (debug_level): debug lit at >= 1, verbose at >= 2.
		const debugOn = ( debugLevel ?? 0 ) >= 1;
		const verboseOn = ( debugLevel ?? 0 ) >= 2;
		const live = ! streamStatus || streamStatus === 'open';
		return (
			<aside className="topology-inspector">
				{ canvasToggles }
				<h2 className="topology-insp__title">_command_interpreter</h2>
				<div className="newspack-nodes-status is-accent topology-insp__type">
					<span
						className={ `topology-insp__led${
							live ? ' is-pulsing' : ''
						}` }
					/>
					Command_Interpreter ·{ ' ' }
					{ live
						? __( 'Live', 'newspack-nodes' )
						: streamStatusLabel( streamStatus ) }
				</div>
				<ProcessStatsHeader
					nodes={ parsed.nodes }
					rateSeries={ rateSeries }
					local={ local }
				/>
				<div data-testid="inspector-commands">
					{ /* Views open a modal; none reaches the transcript. */ }
					<Section title={ __( 'Views', 'newspack-nodes' ) }>
						<div className="topology-insp__commands">
							<button
								type="button"
								className="button is-compact"
								onClick={ () => setStripModal( 'runtime' ) }
								title={ __(
									'Current-scope timers + handles as live sortable grids',
									'newspack-nodes'
								) }
							>
								{ __( 'Runtime', 'newspack-nodes' ) }
							</button>
							<button
								type="button"
								className="button is-compact"
								onClick={ () => setStripModal( 'stats' ) }
								title={ __(
									'Per-node throughput + Router profiling as a sortable grid',
									'newspack-nodes'
								) }
							>
								{ __( 'Profiler', 'newspack-nodes' ) }
							</button>
							<button
								type="button"
								className="button is-compact"
								onClick={ () => setStripModal( 'timeline' ) }
								title={ __(
									'DEBUG traces from the transcript as a filterable timeline',
									'newspack-nodes'
								) }
							>
								{ __( 'Timeline', 'newspack-nodes' ) }
							</button>
							<button
								type="button"
								className="button is-compact"
								onClick={ () => setComposeOpen( true ) }
								title={ __(
									'Compose a message — pick its type, target and every envelope field',
									'newspack-nodes'
								) }
							>
								{ __( 'Compose', 'newspack-nodes' ) }
							</button>
						</div>
					</Section>
					{ /* Each flips optimistically; the poll reconciles. */ }
					<Section title={ __( 'Toggles', 'newspack-nodes' ) }>
						<div className="topology-insp__commands">
							<button
								type="button"
								className={ `button is-compact${
									traceOn ? ' is-active' : ''
								}` }
								onClick={ () =>
									onAction &&
									onAction( 'trace', '*', traceOn ? 0 : 1 )
								}
								title={
									traceOn
										? __(
												'Stop tracing every node — `trace * 0`',
												'newspack-nodes'
										  )
										: __(
												'Trace every node — `trace * 1`',
												'newspack-nodes'
										  )
								}
							>
								{ traceOn
									? __( 'stop trace', 'newspack-nodes' )
									: __( 'trace', 'newspack-nodes' ) }
							</button>
							<button
								type="button"
								className={ `button is-compact${
									profilingOn ? ' is-active' : ''
								}` }
								onClick={ () => {
									profilingDisagreeRef.current = 0;
									setProfilingOptimistic( ! profilingOn );
									if ( onAction ) {
										onAction(
											'command',
											null,
											profilingOn
												? 'profile off'
												: 'profile on'
										);
									}
								} }
								title={
									profilingOn
										? __(
												'Stop _router profiling — `profile off`',
												'newspack-nodes'
										  )
										: __(
												'Profile every _router dispatch — `profile on`',
												'newspack-nodes'
										  )
								}
							>
								{ profilingOn
									? __( 'stop profiling', 'newspack-nodes' )
									: __( 'profile', 'newspack-nodes' ) }
							</button>
							<button
								type="button"
								className={ `button is-compact${
									debugOn ? ' is-active' : ''
								}` }
								onClick={ () =>
									onAction &&
									onAction(
										'command',
										null,
										debugOn
											? 'debug_level 0'
											: 'debug_level 1'
									)
								}
								title={
									debugOn
										? __(
												'Quiet the Dumper — `debug_level 0`',
												'newspack-nodes'
										  )
										: __(
												'Per-message Dumper header — `debug_level 1`',
												'newspack-nodes'
										  )
								}
							>
								{ debugOn
									? __( 'stop debug', 'newspack-nodes' )
									: __( 'debug', 'newspack-nodes' ) }
							</button>
							<button
								type="button"
								className={ `button is-compact${
									verboseOn ? ' is-active' : ''
								}` }
								onClick={ () =>
									onAction &&
									onAction(
										'command',
										null,
										verboseOn
											? 'debug_level 0'
											: 'debug_level 2'
									)
								}
								title={
									verboseOn
										? __(
												'Quiet the Dumper — `debug_level 0`',
												'newspack-nodes'
										  )
										: __(
												'Verbose Dumper trace — `debug_level 2`',
												'newspack-nodes'
										  )
								}
							>
								{ verboseOn
									? __( 'stop verbose', 'newspack-nodes' )
									: __( 'verbose', 'newspack-nodes' ) }
							</button>
						</div>
					</Section>
					{ /* Stateless commands dump into the transcript. */ }
					<Section title={ __( 'Commands', 'newspack-nodes' ) }>
						<div className="topology-insp__commands">
							{ NO_NODE_COMMANDS.map( ( [ label, cmd ] ) => (
								<button
									key={ cmd }
									type="button"
									className="button is-compact"
									onClick={ () =>
										onAction &&
										onAction( 'command', null, cmd )
									}
								>
									{ label }
								</button>
							) ) }
						</div>
					</Section>
				</div>
				{ composeOpen && (
					<ComposeModal
						nodeNames={
							composeTargets ?? parsed.nodes.map( ( n ) => n.id )
						}
						onSend={ onCompose }
						onDismiss={ () => setComposeOpen( false ) }
					/>
				) }
				{ stripModal && (
					<InspectorViewModal
						view={ stripModal }
						onDismiss={ () => setStripModal( null ) }
						onAction={ onAction }
					/>
				) }
			</aside>
		);
	}

	const selected = parsed.nodes.find( ( n ) => n.id === selectedId );
	if ( ! selected ) {
		return (
			<aside className="topology-inspector">
				<div className="newspack-nodes-empty-state topology-insp__empty">
					{ sprintf(
						// translators: %s: the node id that is no longer present.
						__( '%s no longer present', 'newspack-nodes' ),
						selectedId
					) }
				</div>
			</aside>
		);
	}

	if ( editMode ) {
		if ( isBorrowed( selected ) ) {
			return (
				<LockedForm
					node={ selected }
					catalog={ catalog }
					formatters={ formatters }
					vaults={ vaults }
					parsed={ parsed }
					onUpdateCommands={ onUpdateCommands }
					onConnect={ onConnect }
					onRemoveEdge={ onRemoveEdge }
				/>
			);
		}
		return (
			<EditForm
				node={ selected }
				catalog={ catalog }
				formatters={ formatters }
				vaults={ vaults }
				parsed={ parsed }
				onUpdateArgs={ onUpdateArgs }
				onUpdateCommands={ onUpdateCommands }
				onRemoveNode={ onRemoveNode }
				onRenameNode={ onRenameNode }
				onRemoveEdge={ onRemoveEdge }
				onConnect={ onConnect }
			/>
		);
	}

	// A shown sidecar takes the selection's place, from its own row.
	const sidecarNode = sidecar
		? sidecarGraph?.nodes.find( ( n ) => n.id === sidecar )
		: undefined;
	if ( sidecar && ! sidecarNode ) {
		return (
			<aside className="topology-inspector">
				<h2 className="topology-insp__title">{ sidecar }</h2>
				<div className="topology-insp__breadcrumb">
					{ createInterpolateElement(
						__( 'Opened from <owner />.', 'newspack-nodes' ),
						{
							owner: (
								<NavButton
									name={ selectedId }
									onOpen={ onOpenNode }
								/>
							),
						}
					) }
				</div>
				<div className="newspack-nodes-empty-state topology-insp__empty">
					{ sidecarGraph
						? sprintf(
								// translators: %s: the node that is no longer present.
								__( '%s no longer present', 'newspack-nodes' ),
								sidecar
						  )
						: __( 'Loading…', 'newspack-nodes' ) }
				</div>
			</aside>
		);
	}
	const node: CanvasNode = sidecarNode ?? selected;
	// A sidecar's edges come from its own row.
	const graph = sidecar && sidecarGraph ? sidecarGraph : parsed;
	// Display union less registration edges — listeners, not destinations.
	const displayEdges = graph.edges.filter(
		( e ) => e.from === node.id && ! e.registration
	);
	// Other live nodes, suggested by the target editor (mirrors EditForm).
	const nodeNames = parsed.nodes
		.map( ( n ) => n.id )
		.filter( ( id ) => id !== node.id );
	// The node's valid registration events (catalog) — drives Register modal.
	const catalogEntry = catalog.find( ( c ) => c.shell_name === node.class );
	const regEvents = catalogEntry?.registrations ?? [];
	// ROUTING value: an extra is not an edge disconnect_node removes (ADR-19).
	const editorTargets = targetsOf( node ).map( ( to ) => ( {
		from: node.id,
		to,
	} ) );
	// display_targets() is routing-first: the routing count splits it.
	const routingEdges = displayEdges.slice( 0, editorTargets.length );
	const extraEdges = displayEdges.slice( editorTargets.length );
	const type = node.class;
	// The tail/tap button keys off the catalog fans_out flag.
	const fansOut = nodeFansOut( node, catalog );
	// A consumer carries its read surface (frames + cursor) in dump_metadata.
	const isConsumer = isConsumerNode( node );
	// No streamStatus = no SSE stream (overlay reads its own Core, live).
	const live = ! streamStatus || streamStatus === 'open';

	// Button state derived from server metadata, not client bookkeeping.
	const traceOn = ( node.debugState ?? 0 ) > 0;
	// Tail connect/disconnect move the ROUTING value, so the toggle reads it.
	const tailOn = !! parsed.pwd && targetsOf( node ).includes( parsed.pwd );
	// Read-only Constructor: declared args + given values (no live re-arg).
	const argSpecs =
		catalog.find( ( c ) => c.shell_name === node.class )?.arguments || [];
	// node.arguments is a token array; absorb the tail into the last slot.
	const argValues = absorbTrailingArgs( node.arguments, argSpecs.length );
	// DLQ Triage: consumer-family node with a non-empty deadletter_dir arg.
	const deadletterIdx = argSpecs.findIndex(
		( s ) => 'deadletter_dir' === s.name
	);
	const deadletterDir =
		deadletterIdx >= 0 ? String( argValues[ deadletterIdx ] ?? '' ) : '';
	const hasDeadletterQueue = isConsumer && '' !== deadletterDir.trim();
	const deadletterSegments = node.deadletter_segments ?? 0;

	return (
		<aside className="topology-inspector">
			<h2 className="topology-insp__title">{ node.id }</h2>
			<div className="newspack-nodes-status is-accent topology-insp__type">
				<span
					className={ `topology-insp__led${
						live ? ' is-pulsing' : ''
					}` }
				/>
				{ type } ·{ ' ' }
				{ live
					? __( 'Live', 'newspack-nodes' )
					: streamStatusLabel( streamStatus ) }
			</div>
			{ node.owner && (
				<OwnedNote owner={ node.owner } onOpen={ onOpenNode } />
			) }

			{ nodeHasTarget( node, catalog ) && (
				<Section title={ __( 'Routing', 'newspack-nodes' ) }>
					{ onConnect && onRemoveEdge && ! isReserved( node ) ? (
						// Targets editor: add/remove dispatches connect_node.
						<TargetsField
							node={ node }
							nodeNames={ nodeNames }
							catalog={ catalog }
							targets={ editorTargets }
							onConnect={ onConnect }
							onRemoveEdge={ onRemoveEdge }
						/>
					) : (
						<>
							<div className="topology-field-row">
								<span className="topology-field-row__key">
									target →
								</span>
								<NodeLinks
									names={ routingEdges.map( ( t ) => t.to ) }
									nodeIds={ nodeIds }
									onSelect={ onSelect }
									onHover={ onHover }
								/>
							</div>
							{ extraEdges.length > 0 && (
								<div className="topology-field-row">
									<span className="topology-field-row__key">
										also →
									</span>
									<NodeLinks
										names={ extraEdges.map(
											( t ) => t.to
										) }
										nodeIds={ nodeIds }
										onSelect={ onSelect }
										onHover={ onHover }
									/>
								</div>
							) }
						</>
					) }
					{ /* sink and from omitted: substrate plumbing. */ }
				</Section>
			) }

			{ ! isReserved( node ) && argSpecs.length > 0 && (
				<Section title={ __( 'Constructor', 'newspack-nodes' ) }>
					{ argSpecs.map( ( spec, i ) => {
						const passed = argValues[ i ];
						const hasPassed = undefined !== passed && '' !== passed;
						let shown = '—';
						if ( hasPassed ) {
							shown = passed;
						} else if ( undefined !== spec.default ) {
							shown = String( spec.default );
						}
						return (
							<div
								className="topology-insp__arg"
								key={ spec.name }
							>
								<span className="topology-insp__arg-name">
									{ spec.name }
									{ spec.required ? ' *' : '' }
								</span>
								<span
									className={ `topology-insp__arg-val${
										hasPassed
											? ''
											: ' topology-insp__arg-val--default'
									}` }
								>
									{ shown }
								</span>
							</div>
						);
					} ) }
				</Section>
			) }

			{ ( rateInfo?.hasMessages ||
				rateInfo?.hasRead ||
				rateInfo?.hasWritten ) && (
				<Section
					title={ __( 'Activity', 'newspack-nodes' ) }
					meta={ formatActivityWindow( graph.nodes.length ) }
				>
					{ rateInfo.hasMessages && (
						<SparklineRow
							label={ __( 'messages /s', 'newspack-nodes' ) }
							history={ rateInfo.history }
							currentValue={ rateInfo.rate || 0 }
							format={ formatRate }
						/>
					) }
					{ rateInfo.hasRead && (
						<SparklineRow
							label={ __( 'bytes read /s', 'newspack-nodes' ) }
							history={ rateInfo.readHistory }
							currentValue={ rateInfo.readRate || 0 }
							format={ formatByteRate }
						/>
					) }
					{ rateInfo.hasWritten && (
						<SparklineRow
							label={ __( 'bytes written /s', 'newspack-nodes' ) }
							history={ rateInfo.writtenHistory }
							currentValue={ rateInfo.writtenRate || 0 }
							format={ formatByteRate }
						/>
					) }
				</Section>
			) }

			<Section
				title={ __( 'Throughput', 'newspack-nodes' ) }
				meta={ __( 'cumulative', 'newspack-nodes' ) }
			>
				<FieldRow
					k="counter"
					v={ formatGroupedCount( node.count ?? null ) }
					vClass="newspack-nodes-stat-value is-accent topology-field-row__val--num"
				/>
				<FieldRow
					k="rate"
					v={ formatRate( rateInfo?.rate ) }
					vClass={
						rateInfo && rateInfo.rate > 0
							? 'newspack-nodes-stat-value is-accent topology-field-row__val--num'
							: 'newspack-nodes-stat-value topology-field-row__val--num topology-field-row__val--dim'
					}
				/>
				<FieldRow
					k="lgst_msg"
					v={ formatBytes( node.lgstMsg || 0 ) }
					vClass={
						node.lgstMsg
							? 'newspack-nodes-stat-value is-accent topology-field-row__val--num'
							: 'newspack-nodes-stat-value topology-field-row__val--num topology-field-row__val--dim'
					}
				/>
				<FieldRow
					k="read"
					v={ formatBytes( node.bytesRead || 0 ) }
					vClass={
						node.bytesRead
							? 'newspack-nodes-stat-value is-accent topology-field-row__val--num'
							: 'newspack-nodes-stat-value topology-field-row__val--num topology-field-row__val--dim'
					}
				/>
				<FieldRow
					k="written"
					v={ formatBytes( node.bytesWritten || 0 ) }
					vClass={
						node.bytesWritten
							? 'newspack-nodes-stat-value is-accent topology-field-row__val--num'
							: 'newspack-nodes-stat-value topology-field-row__val--num topology-field-row__val--dim'
					}
				/>
				<FieldRow
					k="last_seen"
					v={ formatLastSeen( rateInfo?.lastChangedTs, live ) }
					vClass={
						rateInfo && rateInfo.rate > 0
							? 'topology-field-row__val--right'
							: 'topology-field-row__val--right topology-field-row__val--dim'
					}
				/>
			</Section>

			{ node.verb_stats && (
				<Section
					title={ __( 'Stats', 'newspack-nodes' ) }
					meta={ __( 'per verb', 'newspack-nodes' ) }
				>
					<VerbStats stats={ node.verb_stats } />
				</Section>
			) }

			{ isConsumer && (
				<Section title={ __( 'Time Travel', 'newspack-nodes' ) }>
					<TimeTravelPanel
						frames={ node.frames }
						cursor={ node.cursor }
						paused={ 'PAUSED' === node.polling }
						atFrameSignal={ node.at_frame ?? null }
						onFrameSignal={ !! node.on_frame }
						onTransport={ ( verb, args = [] ) =>
							onAction &&
							onAction( 'invoke', node.id, {
								verb,
								kind: 'command',
								args,
								// A button: state arrives by poll, not reply.
								replyTo: reservedNames.UI,
							} )
						}
					/>
				</Section>
			) }

			{ hasDeadletterQueue && (
				<Section title={ __( 'Dead-Letter Queue', 'newspack-nodes' ) }>
					<button
						type="button"
						className="button is-compact topology-insp__actions-full"
						onClick={ () => setTriageOpen( true ) }
						title={ __(
							'Inspect, requeue, and purge this node’s quarantined records',
							'newspack-nodes'
						) }
					>
						{ deadletterSegments > 0
							? sprintf(
									// translators: %d: dead-letter segment count.
									__( 'Triage (%d)', 'newspack-nodes' ),
									deadletterSegments
							  )
							: __( 'Triage', 'newspack-nodes' ) }
					</button>
					{ 0 === deadletterSegments && (
						<span className="topology-edit-row__hint">
							{ __(
								'No quarantined records.',
								'newspack-nodes'
							) }
						</span>
					) }
				</Section>
			) }

			{ /* COMMANDS — stateless dumps into the transcript. */ }
			<Section title={ __( 'Commands', 'newspack-nodes' ) }>
				<div className="topology-insp__actions">
					<button
						type="button"
						className="button is-compact"
						onClick={ () =>
							onAction && onAction( 'dump', node.id )
						}
						title={ __(
							'Send `dump_node <name>` to the worker',
							'newspack-nodes'
						) }
					>
						{ __( 'Dump', 'newspack-nodes' ) }
					</button>
					<button
						type="button"
						className="button is-compact"
						onClick={ () =>
							onAction && onAction( 'dump_config', node.id )
						}
						title={ __(
							"Send `dump_config <name>` — the node's make_node config line",
							'newspack-nodes'
						) }
					>
						{ __( 'Config', 'newspack-nodes' ) }
					</button>
				</div>
			</Section>
			{ /* MESSAGES — mint a typed message at this node. */ }
			<Section title={ __( 'Messages', 'newspack-nodes' ) }>
				<div className="topology-insp__actions">
					<button
						type="button"
						className="button is-compact"
						onClick={ () => setPromptVerb( 'cmd' ) }
						title={ __(
							'Send a TM_COMMAND payload to this node via `command_node <name> <phrase>`',
							'newspack-nodes'
						) }
					>
						{ __( 'Command', 'newspack-nodes' ) }
					</button>
					<button
						type="button"
						className="button is-compact"
						onClick={ () => setPromptVerb( 'send' ) }
						title={ __(
							'Send a TM_BYTESTREAM payload to this node via `send_node <name> <bytes>`',
							'newspack-nodes'
						) }
					>
						{ __( 'Send', 'newspack-nodes' ) }
					</button>
					<button
						type="button"
						className="button is-compact"
						onClick={ () => setPromptVerb( 'request' ) }
						title={ __(
							'Send a TM_REQUEST payload — `request_node <name> <payload>`',
							'newspack-nodes'
						) }
					>
						{ __( 'Request', 'newspack-nodes' ) }
					</button>
					<button
						type="button"
						className="button is-compact"
						onClick={ () => setPromptVerb( 'tell' ) }
						title={ __(
							'Send a TM_INFO payload — `tell_node <name> <info>`',
							'newspack-nodes'
						) }
					>
						{ __( 'Tell', 'newspack-nodes' ) }
					</button>
					<button
						type="button"
						className="button is-compact"
						onClick={ () => setPromptVerb( 'send_struct' ) }
						title={ __(
							'Send a TM_STRUCT JSON payload — `send_struct <name> <json>`',
							'newspack-nodes'
						) }
					>
						{ __( 'Struct', 'newspack-nodes' ) }
					</button>
					<button
						type="button"
						className="button is-compact"
						onClick={ () =>
							onAction && onAction( 'send_eof', node.id )
						}
						title={ __(
							'Send end-of-stream — `send_eof <name>` (TM_EOF)',
							'newspack-nodes'
						) }
					>
						{ __( 'EOF', 'newspack-nodes' ) }
					</button>
					{ regEvents.length > 0 && (
						<button
							type="button"
							className="button is-compact"
							onClick={ () => setRegisterOpen( true ) }
							title={ __(
								'Register a listener for one of this node’s events — `register <source> <target> <event>`',
								'newspack-nodes'
							) }
						>
							{ __( 'Register', 'newspack-nodes' ) }
						</button>
					) }
				</div>
			</Section>
			{ /* TOGGLES — stateful switches on this node. */ }
			<Section title={ __( 'Toggles', 'newspack-nodes' ) }>
				<div className="topology-insp__actions">
					<button
						type="button"
						className={ `button is-compact${
							traceOn ? ' is-active' : ''
						}` }
						onClick={ () =>
							onAction &&
							onAction( 'trace', node.id, traceOn ? 0 : 1 )
						}
						title={
							traceOn
								? __(
										'Stop tracing — `trace <name> 0`',
										'newspack-nodes'
								  )
								: __(
										'Start tracing — `trace <name> 1`',
										'newspack-nodes'
								  )
						}
					>
						{ traceOn
							? __( 'Stop Trace', 'newspack-nodes' )
							: __( 'Trace', 'newspack-nodes' ) }
					</button>
					{ fansOut && (
						<button
							type="button"
							className={ `button is-compact${
								tailOn ? ' is-active' : ''
							}` }
							onClick={ () =>
								onAction &&
								onAction(
									tailOn ? 'disconnect' : 'tail',
									node.id
								)
							}
							title={
								tailOn
									? __(
											'Disconnect this session from the Tee — `disconnect_node <name>`',
											'newspack-nodes'
									  )
									: __(
											'Connect this session to the Tee — `connect_node <name>` (its output then flows into the transcript)',
											'newspack-nodes'
									  )
							}
						>
							{ tailOn
								? __( 'Disconnect', 'newspack-nodes' )
								: __( 'Connect', 'newspack-nodes' ) }
						</button>
					) }
				</div>
			</Section>
			{ /* Class commands; a reserved anchor's config does not belong to the user. */ }
			{ ! isReserved( node ) &&
				( () => {
					const schema = catalog.find(
						( c ) => c.shell_name === type
					);
					// No `:config` on a sidecar: a command cannot reach it.
					const unreachable =
						!! sidecar &&
						false === node.has_config &&
						! schema?.is_interpreter;
					const commands = (
						schema && schema.commands && ! unreachable
							? schema.commands
							: []
					).filter( ( spec ) => ! spec.hidden );
					const requests =
						schema && schema.requests ? schema.requests : [];
					if ( ! commands.length && ! requests.length ) {
						return null;
					}
					// node_name args = live graph nodes minus inspected.
					const liveNodeNames = ( parsed?.nodes || [] )
						.map( ( n ) => n.name || n.id )
						.filter( ( n ) => n && n !== node.id );
					return (
						<Section
							title={ __(
								'Class Commands and Requests',
								'newspack-nodes'
							) }
						>
							<div className="topology-insp__actions">
								{ commands.map( ( spec ) => (
									<CommandButton
										key={ `cmd-${ spec.name }` }
										nodeId={ node.id }
										spec={ spec }
										kind="command"
										formatters={ formatters }
										vaults={ vaults }
										nodeNames={ liveNodeNames }
										onAction={ onAction }
									/>
								) ) }
								{ requests.map( ( spec ) => (
									<CommandButton
										key={ `req-${ spec.name }` }
										nodeId={ node.id }
										spec={ spec }
										kind="request"
										formatters={ formatters }
										vaults={ vaults }
										nodeNames={ liveNodeNames }
										onAction={ onAction }
									/>
								) ) }
							</div>
						</Section>
					);
				} )() }
			{ node.registrations &&
				Object.keys( node.registrations ).length > 0 && (
					<div className="topology-insp__listeners">
						<div className="topology-field-row__key">
							{ __( 'Listeners', 'newspack-nodes' ) }
						</div>
						{ Object.entries< string[] >(
							node.registrations
						).flatMap( ( [ event, listeners ] ) =>
							( listeners || [] ).map( ( listener ) => (
								<div
									key={ `${ event }/${ listener }` }
									className="topology-insp__listener"
								>
									<span>
										{ event } → { listener }
									</span>
									<button
										type="button"
										className="button button-small button-link-delete is-circle topology-insp__listener-x"
										aria-label={ sprintf(
											// translators: %1$s: listener node; %2$s: event.
											__(
												'Unregister %1$s from %2$s',
												'newspack-nodes'
											),
											listener,
											event
										) }
										onClick={ () =>
											onAction &&
											onAction(
												'unregister',
												node.id,
												`${ listener } ${ event }`
											)
										}
									>
										×
									</button>
								</div>
							) )
						) }
					</div>
				) }
			{ promptVerb && (
				<PromptModal
					title={ sprintf(
						// translators: %s: payload noun (bytes / info / JSON).
						__( 'Send %s', 'newspack-nodes' ),
						PROMPT_VERBS[ promptVerb ].noun
					) }
					body={ sprintf(
						// translators: %1$s: payload noun; %2$s: the node id.
						__( 'Send %1$s to %2$s:', 'newspack-nodes' ),
						PROMPT_VERBS[ promptVerb ].noun,
						node.id
					) }
					confirmLabel={ PROMPT_VERBS[ promptVerb ].label }
					onConfirm={ ( payload ) => {
						const verb = promptVerb;
						setPromptVerb( null );
						if ( onAction ) {
							onAction( verb, node.id, payload );
						}
					} }
					onCancel={ () => setPromptVerb( null ) }
				/>
			) }
			{ registerOpen && (
				<RegisterModal
					source={ node.id }
					events={ regEvents }
					nodeNames={ nodeNames }
					onConfirm={ ( target, event ) => {
						setRegisterOpen( false );
						if ( onAction ) {
							onAction(
								'register',
								node.id,
								`${ target } ${ event }`
							);
						}
					} }
					onCancel={ () => setRegisterOpen( false ) }
				/>
			) }
			{ triageOpen && (
				<InspectorViewModal
					view="triage"
					node={ node }
					onDismiss={ () => setTriageOpen( false ) }
					onAction={ onAction }
				/>
			) }
		</aside>
	);
}
