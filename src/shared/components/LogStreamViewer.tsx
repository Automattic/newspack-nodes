/**
 * LogStreamViewer — the chrome every log-stream dashboard wears.
 *
 * It owns the toolbar (counts and rate, source picker, filter, offset jump,
 * pause, step, debug, clear), the reconnect banner, the skipped-lines notice,
 * the collapsible browse rail and the virtualized row list, so the Partition
 * Viewer and an adopter's own stream behave alike.
 *
 * The consumer owns the node graph and passes what differs: the picker
 * catalog, the configured `LogBrowser` rail, the row renderer, and the
 * `getViewNode` accessor the ring-reading `LogRowList` calls each frame. This
 * component keeps presentational state only — filter text, rail visibility,
 * the debug toggle, the counts reported up — and every control leaves as a
 * message through a consumer callback. A control that reached into the view
 * node instead would leave the node's id stamp and rate smoother loaded, and
 * the next frame would overwrite it.
 *
 * Its one runtime touch is `Core.subscribeGraphGeneration`, which re-sends the
 * filter after a rebuild: the gate lives on the node, not in render.
 */

import { useEffect, useState } from '@wordpress/element';
import { __, _n, sprintf } from '@wordpress/i18n';
import { SearchControl } from '@wordpress/components';
import type { ReactNode } from 'react';

import { Core } from '../../runtime/core';
import LogRowList from './LogRowList';
import type { LogRowSource, LogRowStats, RenderRow } from './LogRowList';
import type { LogRow } from '../nodes/log-stream-view-node';
import LogListHeader from './LogListHeader';
import ConnectionBanner from './ConnectionBanner';
import CommitInput from './CommitInput';
import UnparseableLinesNotice from './UnparseableLinesNotice';
import { HeaderSlot } from './HeaderSlot';
import { readStorage, writeStorage } from '../utils/storage';
import parseOffsetJump from '../utils/parseOffsetJump';

/** What the toolbar shows before the first frame, and after a Clear. */
const EMPTY_STATS = { total: 0, visible: 0, lps: 0 };

/**
 * Refuse a jump neither form of the grammar reads.
 *
 * Grammar only: the owner resolves a bare offset against the segment it is
 * reading, which this chrome never sees, so any segment stands in here.
 *
 * @param draft The trimmed jump text.
 * @return Why it is refused, or null.
 */
const refuseJump = ( draft: string ) =>
	parseOffsetJump( draft, 0 )
		? null
		: __(
				'Paste a message ID (seg:offset:len) or a bare offset.',
				'newspack-nodes'
		  );

/**
 * The debug VALUE of one row: a struct's raw JSON pretty-printed, anything
 * else verbatim.
 *
 * Unparseable JSON falls back to the raw text rather than an error, because a
 * malformed line is the one a reader most needs to see.
 *
 * @param row One row, as the view node yields it from the ring.
 * @return The text of the VALUE cell.
 */
export const debugValue = ( row: LogRow ) => {
	if ( row.struct && row.raw ) {
		try {
			return JSON.stringify( JSON.parse( row.raw ), null, 2 );
		} catch ( e ) {
			return row.raw;
		}
	}
	return row.raw ?? row.content;
};

/**
 * The shared debug row: ID, KEY and VALUE.
 *
 * Declared once at module scope, because `LogRowList` memoizes its mapped
 * window on the renderer's identity, so a re-render of this viewer never
 * re-maps the rows.
 *
 * @param row The row, which keys the element.
 */
const renderDebugRow: RenderRow< LogRow > = ( row ) => (
	<div
		key={ row.id }
		className={ `newspack-nodes-table__row newspack-nodes-log-row is-debug ${
			row.isEven ? 'row-even' : 'row-odd'
		}` }
	>
		<span className="newspack-nodes-table__cell is-muted newspack-nodes-log-row__id">
			{ row.msgId || '?' }
		</span>
		<span className="newspack-nodes-table__cell is-secondary newspack-nodes-log-row__key">
			{ row.key || '' }
		</span>
		<span className="newspack-nodes-table__cell newspack-nodes-log-row__value">
			{ debugValue( row ) }
		</span>
	</div>
);

/**
 * The debug-mode column header matching the shared debug row, built once.
 *
 * Its cells reuse the row's classes, so header and rows take their widths
 * from one CSS rule.
 */
const DEBUG_HEADER = (
	<LogListHeader
		columns={ [
			{
				key: 'id',
				label: __( 'ID', 'newspack-nodes' ),
				className: 'newspack-nodes-log-row__id',
			},
			{
				key: 'key',
				label: __( 'Key', 'newspack-nodes' ),
				className: 'newspack-nodes-log-row__key',
			},
			{
				key: 'value',
				label: __( 'Value', 'newspack-nodes' ),
				className: 'newspack-nodes-log-row__value',
			},
		] }
	/>
);

/**
 * Render the log-stream chrome around a consumer's view node.
 *
 * @param props The region, the source picker, the stream's state and
 *              controls, the view node and its rows, and the toolbar's parts.
 * @return The region: the toolbar, the banners, and the list beside its rail.
 */
export default function LogStreamViewer< R extends LogRow >( {
	className,
	ariaLabel,
	headerControlsSlot,
	pickerOptions,
	selectedKey,
	onPick,
	pickerEmptyLabel,
	pickerLabel = __( 'Browse a source', 'newspack-nodes' ),
	isPaused,
	connectionError,
	subscribe,
	onTogglePause,
	onStep,
	onJump,
	getViewNode,
	onClear,
	sidebar,
	renderRow,
	rowHeight,
	listClassName,
	onFilter,
	filterPlaceholder,
	renderCount,
	renderRate,
	emptyLabel: waitingLabel,
	toolbarExtras,
	belowToolbar,
	listHeader,
	renderDebugRow: renderDebugRowOverride,
	renderDebugHeader,
}: {
	/** Root class; the body wrapper is `${className}__body`. */
	className: string;
	/**
	 * The region's accessible name, and the table's its header and rows
	 * stand in.
	 */
	ariaLabel: string;
	/**
	 * Station shared-header slot to portal the controls into; null renders
	 * none, undefined renders them inline.
	 */
	headerControlsSlot?: Element | null;
	/**
	 * Rows for the source dropdown; a row without a key does not name a
	 * source and is disabled. Two or more render the picker; exactly one
	 * renders its label as static text, because one source is not a choice
	 * and a dropdown that cannot be changed reads as one that is broken;
	 * none renders `pickerEmptyLabel`.
	 */
	pickerOptions?: Array< {
		key?: string;
		label: string;
		disabled?: boolean;
	} > | null;
	/** The picked option's key; required only with a picker. */
	selectedKey?: string;
	/** Switch the source; required only with a picker. */
	onPick?: ( key: string ) => void;
	/** Status text for an empty catalog; omit to say nothing about one. */
	pickerEmptyLabel?: string;
	/** The picker's accessible name; defaulted, never absent. */
	pickerLabel?: string;
	/** The view's paused flag. */
	isPaused: boolean;
	/** The view's reconnect flag. */
	connectionError: boolean;
	/**
	 * The subscriptions the view streams, whose skipped lines the page link
	 * counts; absent shows none.
	 */
	subscribe?: string[];
	/** Pause or resume the stream. */
	onTogglePause: () => void;
	/**
	 * Deliver one message; absent renders no step button, and it is disabled
	 * while the stream runs.
	 */
	onStep?: () => void;
	/**
	 * Takes a parseable offset on Enter, trimmed, and answers why it refuses
	 * one, or null; absent renders no input.
	 */
	onJump?: ( text: string ) => string | null;
	/**
	 * The live ring node `LogRowList` reads. Read per call, so a graph
	 * rebuild is picked up.
	 */
	getViewNode: () => LogRowSource< R > | null;
	/** Send the view's `clear` control. */
	onClear: () => void;
	/** The configured `LogBrowser` element; falsy docks no rail. */
	sidebar: ReactNode;
	/** One-row renderer, forwarded to `LogRowList`. */
	renderRow: RenderRow< R >;
	/** Fixed row height in px. */
	rowHeight: number;
	/** Extra `LogRowList` class. */
	listClassName?: string;
	/**
	 * Send the view's `filter` control; the node gates INGEST on it, so the
	 * ring holds only what is displayed. Absent draws no filter.
	 */
	onFilter?: ( term: string ) => void;
	/** Filter input placeholder override. */
	filterPlaceholder?: string;
	/** Count-label override; the default counts lines. */
	renderCount?: ( stats: LogRowStats ) => string;
	/** Rate-label override; the default reads lines per second. */
	renderRate?: ( lps: number ) => string;
	/**
	 * What the list says while it holds nothing and the stream runs; the
	 * default waits for log lines.
	 */
	emptyLabel?: string;
	/** Extra toolbar controls, placed before Clear. */
	toolbarExtras?: ReactNode;
	/** Panel under the banner, such as a column picker. */
	belowToolbar?: ReactNode;
	/** Header row above the list. */
	listHeader?: ReactNode;
	/**
	 * Debug-mode row renderer; defaults to the shared ID · KEY · VALUE row.
	 */
	renderDebugRow?: RenderRow< R >;
	/** Debug-mode header; defaults to the header matching that row. */
	renderDebugHeader?: ReactNode;
} ) {
	const [ filter, setFilter ] = useState( '' );
	// Rail visibility, per dashboard (className-keyed); folded until asked for.
	const railKey = `newspack-nodes-rail:${ className }`;
	const [ railOpen, setRailOpen ] = useState(
		() => 'open' === readStorage( railKey )
	);
	const toggleRail = () => {
		const next = ! railOpen;
		setRailOpen( next );
		writeStorage( railKey, next ? 'open' : 'closed' );
	};
	// Debug rows: ID · KEY · VALUE, pretty structs, natural heights.
	const [ debug, setDebug ] = useState( false );
	// Counts LogRowList reports up (row DATA never becomes React state).
	const [ stats, setStats ] = useState( EMPTY_STATS );

	// @longform The gate lives on the view node, which a graph rebuild
	// replaces — "Reset Graph", a renewed session, a remount. The input still
	// reads the typed term while the fresh node admits everything, so re-send
	// it whenever the generation moves. Filtering at render would survive a
	// rebuild for free; filtering at ingest, which is what keeps the ring
	// holding only displayed rows, does not.
	useEffect(
		() => Core.subscribeGraphGeneration( () => onFilter?.( filter ) ),
		[ filter, onFilter ]
	);
	// Bumped to rebase the list on Clear (also re-reads the emptied ring).
	const [ resetSignal, setResetSignal ] = useState( 0 );

	// Clear travels as a message; the viewer never reaches into the node.
	const handleClear = () => {
		onClear();
		setStats( EMPTY_STATS );
		setResetSignal( ( n ) => n + 1 );
	};

	const emptyLabel = isPaused
		? __( 'Paused', 'newspack-nodes' )
		: waitingLabel ?? __( 'Waiting for log lines…', 'newspack-nodes' );

	// HeaderSlot places these: portalled, inline, or withheld by the host.
	const controls = (
		<div className="newspack-nodes-toolbar">
			<span className="newspack-nodes-toolbar-stats">
				<span className="newspack-nodes-toolbar-stats__count">
					{ renderCount && renderCount( stats ) }
					{ ! renderCount && stats.visible !== stats.total
						? sprintf(
								// translators: 1: number of lines shown, 2: total number of lines.
								_n(
									'%1$d / %2$d line',
									'%1$d / %2$d lines',
									stats.total,
									'newspack-nodes'
								),
								stats.visible,
								stats.total
						  )
						: ! renderCount &&
						  sprintf(
								// translators: %d: number of lines.
								_n(
									'%d line',
									'%d lines',
									stats.visible,
									'newspack-nodes'
								),
								stats.visible
						  ) }
				</span>
				<span className="newspack-nodes-toolbar-stats__rps">
					{ renderRate
						? renderRate( stats.lps )
						: sprintf(
								// translators: %s: lines-per-second rate (one decimal place).
								__( '%s lines/s', 'newspack-nodes' ),
								stats.lps.toFixed( 1 )
						  ) }
				</span>
			</span>

			{ 1 === pickerOptions?.length && (
				<span className="newspack-nodes-toolbar-status">
					{ pickerOptions[ 0 ].label }
				</span>
			) }
			{ pickerOptions && pickerOptions.length > 1 ? (
				<select
					className="newspack-nodes-select"
					value={ selectedKey }
					onChange={ ( e ) => {
						if ( ! onPick ) {
							throw new Error(
								'LogStreamViewer: a picker needs onPick'
							);
						}
						onPick( e.target.value );
					} }
					aria-label={ pickerLabel }
				>
					{ pickerOptions.map( ( option, index ) => (
						<option
							key={ option.key ?? `#${ index }` }
							value={ option.key ?? '' }
							disabled={
								! option.key || ( option.disabled ?? false )
							}
						>
							{ option.label }
						</option>
					) ) }
				</select>
			) : (
				! pickerOptions?.length &&
				pickerEmptyLabel && (
					<span className="newspack-nodes-toolbar-status">
						{ pickerEmptyLabel }
					</span>
				)
			) }

			{ onFilter && (
				<SearchControl
					className="newspack-nodes-search-input"
					label={ __( 'Filter the stream', 'newspack-nodes' ) }
					placeholder={
						filterPlaceholder ?? __( 'Filter…', 'newspack-nodes' )
					}
					value={ filter }
					onChange={ ( term ) => {
						setFilter( term );
						onFilter( term );
					} }
				/>
			) }

			{ onJump && (
				<CommitInput
					className="newspack-nodes-offset-input"
					aria-label={ __( 'Jump to an offset', 'newspack-nodes' ) }
					placeholder={ __( 'seg:offset', 'newspack-nodes' ) }
					value=""
					validate={ refuseJump }
					refuseWhileTyping={ false }
					onCommit={ onJump }
					commitOnBlur={ false }
					title={ __(
						'Jump: paste a message ID (seg:off:len) or a bare offset, Enter pauses and steps that message',
						'newspack-nodes'
					) }
				/>
			) }

			<button
				className={ `button ${ isPaused ? 'is-paused' : '' }` }
				onClick={ onTogglePause }
				aria-label={
					isPaused
						? __( 'Resume streaming', 'newspack-nodes' )
						: __( 'Pause streaming', 'newspack-nodes' )
				}
			>
				{ isPaused ? '▶' : '⏸' }
			</button>

			{ onStep && (
				<button
					className="button"
					onClick={ onStep }
					disabled={ ! isPaused }
					aria-label={ __( 'Step one message', 'newspack-nodes' ) }
					title={ __(
						'Step one message (paused only)',
						'newspack-nodes'
					) }
				>
					{ '⏭' }
				</button>
			) }

			<button
				className={ `button ${ debug ? 'is-active' : '' }` }
				onClick={ () => setDebug( ! debug ) }
				title={ __(
					'Debug rows: ID · KEY · VALUE, pretty structs, full lines',
					'newspack-nodes'
				) }
			>
				{ __( 'Debug', 'newspack-nodes' ) }
			</button>

			{ toolbarExtras }

			<button
				className="button"
				onClick={ handleClear }
				title={ __( 'Clear all lines', 'newspack-nodes' ) }
			>
				{ __( 'Clear', 'newspack-nodes' ) }
			</button>
		</div>
	);

	// Debug builds its own; a column-picking consumer supplies both.
	const activeHeader = debug
		? renderDebugHeader ?? DEBUG_HEADER
		: listHeader ?? null;
	const activeDebugRow = renderDebugRowOverride ?? renderDebugRow;
	const railToggleLabel = railOpen
		? __( 'Hide the browse rail', 'newspack-nodes' )
		: __( 'Show the browse rail', 'newspack-nodes' );

	const list = (
		<LogRowList
			getNode={ getViewNode }
			rowHeight={ rowHeight }
			debug={ debug }
			renderRow={ debug ? activeDebugRow : renderRow }
			emptyLabel={ emptyLabel }
			onStats={ setStats }
			resetSignal={ resetSignal }
			listClassName={ listClassName }
		/>
	);

	return (
		<div className={ className } role="region" aria-label={ ariaLabel }>
			<HeaderSlot slot={ headerControlsSlot }>{ controls }</HeaderSlot>

			<ConnectionBanner
				connectionError={ connectionError }
				message={ __(
					'Connection lost. Reconnecting…',
					'newspack-nodes'
				) }
			/>

			<UnparseableLinesNotice subscribe={ subscribe } />

			{ belowToolbar }

			<div className={ `${ className }__body` }>
				{ sidebar && (
					<div
						className={ `newspack-nodes-rail-dock${
							railOpen ? '' : ' is-collapsed'
						}` }
					>
						<button
							type="button"
							className="newspack-nodes-rail-toggle"
							onClick={ toggleRail }
							aria-label={ railToggleLabel }
							aria-expanded={ railOpen }
						>
							{ railOpen ? '\u2039' : '\u203a' }
						</button>
						{ railOpen && sidebar }
					</div>
				) }

				{ /* ONE stable wrapper in BOTH modes. Reparenting the list
				     across the debug toggle would remount it, and its fresh
				     refs would replay the whole ring as one glide. */ }
				<div
					className={ `${ className }__main newspack-nodes-log-main` }
					role="table"
					aria-label={ ariaLabel }
				>
					{ activeHeader }
					{ list }
				</div>
			</div>
		</div>
	);
}
