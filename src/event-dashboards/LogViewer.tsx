/**
 * Log Viewer Component — the DOM-rendered live stream of one log at a time:
 * a partition dir under `logs`, `offsets` or `deadletter`, or a registry file
 * streamed as `sources:<name>`.
 *
 * A THIN view over the `log-viewer:*` node graph (mounted by
 * `useLogViewerGraph`): `log-viewer:stream` rides the page's one SSE link and
 * `log-viewer:view` holds the ring + view model. The chrome (toolbar dropdown,
 * filter, counts, pause, clear, banner, body split) is the shared
 * `LogStreamViewer`; browsing the selected log's segments (`dump_log`) is the
 * shared `useSegmentBrowse`, which also renders the rail. A dir's rows are
 * packed partition envelopes, one cell per message field the Cols picker has
 * enabled; a source's rows are raw lines in the VALUE cell.
 */

import { useState, useCallback, useMemo } from '@wordpress/element';
import { __ } from '@wordpress/i18n';

import { Core } from '../runtime/core';
import { useNodeField } from '../runtime/react';
import { useLogViewerGraph } from './hooks/useLogViewerGraph';
import LogStreamViewer, {
	debugValue,
} from '@newspack-nodes/shared/components/LogStreamViewer';
import ColumnPicker from '@newspack-nodes/shared/components/ColumnPicker';
import { useColumnPicker } from '@newspack-nodes/shared/hooks/useColumnPicker';
import { formatTypeLabel } from '../runtime/dumper-node';
import { formatLocalDateTime } from '@newspack-nodes/shared/utils/formatUtils';
import LogListHeader from '@newspack-nodes/shared/components/LogListHeader';
import useDeepLinkedSelection from '@newspack-nodes/shared/hooks/useDeepLinkedSelection';
import {
	useSegmentBrowse,
	useLogStatusSegments,
} from '@newspack-nodes/shared/hooks/useLogPositions';
import { LIVE } from '@newspack-nodes/shared/nodes/seekTracker';
import { isLogViewerViewNode, namesLog } from './nodes/log-viewer-view-node';
import type { LogViewerRow, LogViewerView } from './nodes/log-viewer-view-node';
import type { StationTabProps } from '../station/StationLayout';
import './styles/log-viewer.scss';

/**
 * Row height in pixels. `LogRowList` virtualizes on this number and publishes
 * it to the CSS as `--log-row-height`, so the scroll geometry and the painted
 * rows cannot disagree.
 */
const ROW_HEIGHT = 33;

/**
 * The view node `useLogViewerGraph` mounts. `useNodeField` reads it
 * by NAME, so this and the hook's `log-viewer` prefix move together.
 */
const VIEW_NODE = 'log-viewer:view';

/**
 * What the component renders until `log-viewer:view` publishes its first
 * model: an empty catalog, no selection, live and unpaused.
 */
const EMPTY_VIEW: LogViewerView = {
	logs: [],
	selected: '',
	paused: false,
	connectionError: false,
	mode: LIVE,
	lastReceivedSegment: null,
};

/**
 * localStorage key holding the column selection, namespaced to this dashboard
 * so a sibling viewer's picker keeps its own.
 */
const COLUMNS_STORAGE_KEY = 'newspack-nodes:log-viewer:columns';

/**
 * The seven positional message fields (ADR-2), declared in wire order. A
 * record IS a Message, so these ARE its columns. `useColumnPicker` re-adds a
 * toggled-on column in the order declared here, and both the header and the
 * cells are built from that list, so this order is the table's order.
 *
 * An entry carries the picker's `label` and `tooltip` plus the `className`
 * that sizes the cell; the widths themselves live in the SCSS.
 */
const COLUMNS: Record<
	string,
	{ label: string; tooltip: string; className: string }
> = {
	type: {
		label: __( 'Type', 'newspack-nodes' ),
		tooltip: __( 'Message type flags', 'newspack-nodes' ),
		className: 'newspack-nodes-log-row__type',
	},
	timestamp: {
		label: __( 'Time', 'newspack-nodes' ),
		tooltip: __( 'When the message was minted', 'newspack-nodes' ),
		className: 'newspack-nodes-log-row__ts',
	},
	from: {
		label: __( 'From', 'newspack-nodes' ),
		tooltip: __( 'Origin breadcrumb path', 'newspack-nodes' ),
		className: 'newspack-nodes-log-row__from',
	},
	to: {
		label: __( 'To', 'newspack-nodes' ),
		tooltip: __( 'Destination path', 'newspack-nodes' ),
		className: 'newspack-nodes-log-row__to',
	},
	id: {
		label: __( 'ID', 'newspack-nodes' ),
		tooltip: __( 'Segment:offset:length', 'newspack-nodes' ),
		className: 'newspack-nodes-log-row__id',
	},
	key: {
		label: __( 'Key', 'newspack-nodes' ),
		tooltip: __( 'Partition routing key', 'newspack-nodes' ),
		className: 'newspack-nodes-log-row__key',
	},
	value: {
		label: __( 'Value', 'newspack-nodes' ),
		tooltip: __( 'Record payload', 'newspack-nodes' ),
		className: 'newspack-nodes-log-row__value',
	},
};

/**
 * The columns visible until someone opens the picker: the VALUE payload, the
 * ID locating the record on disk, and the KEY it was routed by. The other
 * four are metadata a reader opts into.
 */
const DEFAULT_COLUMNS = [ 'id', 'key', 'value' ];

/**
 * The text of one cell.
 *
 * TYPE is a bitmask and TIMESTAMP is epoch seconds, so neither reads as
 * itself and both go through a formatter. The default arm is the VALUE
 * column: debug rows render the whole raw payload, pretty-printed for a
 * struct, and plain rows the clipped `value` the view node shaped.
 *
 * @param col   The column key, one of `COLUMNS`.
 * @param row   One row, as `log-viewer:view` shaped it.
 * @param debug Whether the Debug toggle is on.
 * @return The cell's text.
 */
const cellText = ( col: string, row: LogViewerRow, debug: boolean ) => {
	switch ( col ) {
		case 'type':
			return formatTypeLabel( row.type ?? 0 );
		case 'timestamp':
			return formatLocalDateTime( row.timestamp );
		case 'from':
			return row.from;
		case 'to':
			return row.to;
		case 'id':
			return row.msgId;
		case 'key':
			return row.key;
		default:
			return debug ? debugValue( row ) : row.value;
	}
};

/**
 * Build the row renderer for one column set: a cell per enabled column, VALUE
 * carrying the payload and every other column dimmed as metadata.
 *
 * Debug rows keep the picked columns and swap only the VALUE cell for the
 * full raw payload, which is why the viewer supplies its own debug renderer
 * instead of taking `LogStreamViewer`'s fixed ID/Key/Value one.
 *
 * `LogRowList` maps the ring window through the returned function and
 * memoizes on its identity, so a caller must hold it stable while the column
 * set is unchanged.
 *
 * @param visibleColumns The enabled column keys, in table order.
 * @param debug          Whether the Debug toggle is on.
 * @return The one-row renderer.
 */
const makeRenderRow =
	( visibleColumns: readonly string[], debug: boolean ) =>
	( row: LogViewerRow ) => (
		<div
			key={ row.id }
			className={ `newspack-nodes-table__row newspack-nodes-log-row ${
				debug ? 'is-debug ' : ''
			}${ row.isEven ? 'row-even' : 'row-odd' }` }
		>
			{ visibleColumns.map( ( col ) => (
				<span
					key={ col }
					className={ `newspack-nodes-table__cell ${
						'value' === col ? '' : 'is-muted '
					}${ COLUMNS[ col ].className }` }
				>
					{ cellText( col, row, debug ) }
				</span>
			) ) }
		</div>
	);

/**
 * The header row for one column set, built from the same `COLUMNS` entries as
 * the cells so a header and the column under it are sized from one
 * declaration.
 *
 * @param visibleColumns The enabled column keys, in table order.
 * @return The header row.
 */
const makeHeader = ( visibleColumns: readonly string[] ) => (
	<LogListHeader
		columns={ visibleColumns.map( ( col ) => ( {
			key: col,
			...COLUMNS[ col ],
		} ) ) }
	/>
);

/**
 * Log Viewer Component.
 *
 * @param props Props; the station header's slot is where the controls portal.
 */
export default function LogViewer( { headerControlsSlot }: StationTabProps ) {
	const [ showColumnPicker, setShowColumnPicker ] = useState( false );
	const { visibleColumns, toggleColumn, isVisible } = useColumnPicker( {
		columns: COLUMNS,
		storageKey: COLUMNS_STORAGE_KEY,
		defaultVisible: DEFAULT_COLUMNS,
	} );
	// LogRowList memoizes its rows on the renderer's identity.
	const renderRow = useMemo(
		() => makeRenderRow( visibleColumns, false ),
		[ visibleColumns ]
	);
	const renderDebugRow = useMemo(
		() => makeRenderRow( visibleColumns, true ),
		[ visibleColumns ]
	);
	// Debug reuses this header; its shared default would ignore the picker.
	const header = useMemo(
		() => makeHeader( visibleColumns ),
		[ visibleColumns ]
	);

	// Mount the node graph; it returns the thin control callbacks.
	const { graph, selectLog, setPaused, seek, step, clear, setFilter } =
		useLogViewerGraph();

	// Low-frequency view model (dropdown + pause button + selected value).
	const view =
		useNodeField( VIEW_NODE, isLogViewerViewNode, 'view' ) ?? EMPTY_VIEW;
	const {
		logs: availableLogs,
		selected: selectedLog,
		paused: isPaused,
		connectionError,
		// Actual streaming state (from the view's breadcrumbs), not the click.
		mode: displayMode,
		lastReceivedSegment,
	} = view;

	const logKeys = useMemo(
		() => availableLogs.filter( namesLog ).map( ( l ) => l.key ),
		[ availableLogs ]
	);
	const pickerOptions = useMemo(
		() =>
			availableLogs.map( ( l ) => ( {
				key: l.key,
				label: l.label,
				disabled: ! l.available,
			} ) ),
		[ availableLogs ]
	);

	// `?log=` deep link: one-shot seed + reflect-on-pick.
	const pick = useDeepLinkedSelection( {
		param: 'log',
		keys: logKeys,
		selected: selectedLog,
		select: selectLog,
	} );

	const { source, refresh } = useLogStatusSegments( {
		sub: selectedLog,
		scope: 'log-viewer-segments',
		graph,
	} );

	const { jump, sidebar } = useSegmentBrowse( {
		sub: selectedLog,
		source,
		refresh,
		railName: 'log-viewer-rail:timer',
		mode: displayMode,
		lastReceivedSegment,
		seek,
		setPaused,
		step,
	} );

	// Read the view node per call, so a graph reinit is picked up.
	const getViewNode = useCallback(
		() => Core.nodeOf( VIEW_NODE, isLogViewerViewNode ),
		[]
	);

	return (
		<LogStreamViewer
			className="newspack-nodes-log-viewer"
			ariaLabel={ __( 'Log Viewer', 'newspack-nodes' ) }
			headerControlsSlot={ headerControlsSlot }
			pickerOptions={ pickerOptions }
			selectedKey={ selectedLog }
			onPick={ pick }
			pickerEmptyLabel={ __( 'No logs available', 'newspack-nodes' ) }
			pickerLabel={ __( 'Browse a log', 'newspack-nodes' ) }
			isPaused={ isPaused }
			connectionError={ connectionError }
			subscribe={ [ selectedLog ].filter( Boolean ) }
			onTogglePause={ () => setPaused( ! isPaused ) }
			onStep={ step }
			onJump={ jump }
			getViewNode={ getViewNode }
			onClear={ clear }
			onFilter={ setFilter }
			sidebar={ sidebar }
			renderRow={ renderRow }
			renderDebugRow={ renderDebugRow }
			renderDebugHeader={ header }
			rowHeight={ ROW_HEIGHT }
			listClassName="newspack-nodes-log-rows"
			listHeader={ header }
			toolbarExtras={
				<button
					className={ `button ${
						showColumnPicker ? 'is-active' : ''
					}` }
					onClick={ () => setShowColumnPicker( ! showColumnPicker ) }
					title={ __( 'Select columns', 'newspack-nodes' ) }
				>
					{ __( 'Cols', 'newspack-nodes' ) }
				</button>
			}
			belowToolbar={
				showColumnPicker && (
					<ColumnPicker
						columns={ COLUMNS }
						isVisible={ isVisible }
						onToggle={ toggleColumn }
						idPrefix="lv-col"
					/>
				)
			}
		/>
	);
}
