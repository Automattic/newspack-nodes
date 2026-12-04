/**
 * The log-stream block: its stream source's rows in the shared
 * `LogStreamViewer`, one column per field it names, every declared field
 * when it names nothing. Each column is headed by its field's label and
 * tooltip and laid out at its declared `width`, and a field declaring a
 * `cell( row )` draws its whole cell, `role="cell"` included. A block naming fewer columns
 * than its source declares offers the rest through **Cols**, the reader's
 * choice kept under the source's `columnsKey`.
 *
 * The source's declaration names what the chrome says: its `label` names
 * the region and its table, `count( stats )` and `rate( lps )` the toolbar's
 * figures, `placeholder` the filter, which a source naming none draws
 * without, and `empty` the list while it holds nothing. A browsed stream
 * adds its partition picker, its rail, its offset jump and its step. A
 * block whose `toolbar` is `header` puts that toolbar in the header slot its
 * page offers (`headerSlot`), and a control the page hands its source
 * (`sourceControls`) stands in the toolbar just ahead of **Cols**. Pause, filter and clear go to the source's view, which every
 * reader of the key shares, so on a layout being edited they send nothing.
 */

import {
	Fragment,
	memo,
	useCallback,
	useContext,
	useMemo,
	useState,
} from '@wordpress/element';
import { __ } from '@wordpress/i18n';
import ColumnPicker from '../components/ColumnPicker';
import LogListHeader from '../components/LogListHeader';
import LogStreamViewer from '../components/LogStreamViewer';
import { gridTemplate, useColumnPicker } from '../hooks/useColumnPicker';
import {
	ComposedPage,
	useEditing,
	useWriteControl,
} from '../composition/page/pageContext';
import type { CSSProperties, ReactElement } from 'react';
import type { LogRowSource, RenderRow } from '../components/LogRowList';
import type { StreamView } from '../hooks/useStreamGraph';
import { isStreamState } from '../nodes/log-stream-view-node';
import type { LogRow as ViewRow } from '../nodes/log-stream-view-node';
import { optionalIs } from '../../runtime/message';
import { attributesOf } from '../composition/CompositionView';
import type { BlockAttributes } from '../composition/CompositionView';
import { sourceDeclaration } from '../sources';
import { isKind } from '../sources/registry';
import type { StreamSource } from '../sources/registry';
import type { StreamControls } from '../sources/useSource';
import { display, namedFields, sourceBlock } from './sourceBlock';
import type { BlockField, BlockRenderProps } from './sourceBlock';
import './log-stream.scss';

/** A row's fixed height in pixels, as the Partition Viewer's. */
const ROW_HEIGHT = 33;

/** One row of the stream: its values by field key. */
type Row = Readonly< Record< string, unknown > >;

/**
 * One field's cell: the whole cell its declared `cell( row )` draws, else its
 * value as it shows.
 *
 * @param field The column.
 * @param row   The row.
 * @return The cell.
 */
const cellOf = ( field: BlockField< 'rows' >, row: Row ): ReactElement =>
	field.cell ? (
		<Fragment key={ field.key }>{ field.cell( row ) }</Fragment>
	) : (
		<span
			key={ field.key }
			role="cell"
			className="newspack-nodes-table__cell newspack-nodes-log-row__value"
		>
			{ display( field, row[ field.key ] ) }
		</span>
	);

const LogRow = memo(
	/**
	 * One row, a cell per column on their grid, drawn again only when the
	 * row or the columns change.
	 *
	 * @param props The row, its columns and their grid.
	 * @return The row.
	 */
	function LogRow( {
		row,
		fields,
		style,
	}: {
		row: Row;
		fields: BlockField< 'rows' >[];
		style: CSSProperties;
	} ): ReactElement {
		return (
			<div
				role="row"
				className={ `newspack-nodes-table__row newspack-nodes-log-row ${
					row.isEven ? 'row-even' : 'row-odd'
				}` }
				style={ style }
			>
				{ fields.map( ( field ) => cellOf( field, row ) ) }
			</div>
		);
	}
);

/**
 * The row renderer for some fields: each row a `LogRow` keyed by its id, so
 * a row already drawn is not drawn again as new rows arrive.
 *
 * @param fields The columns.
 * @return The renderer.
 */
export const logRow = (
	fields: BlockField< 'rows' >[]
): RenderRow< ViewRow > => {
	const style = { gridTemplateColumns: tracks( fields ) };
	return ( row ) => (
		<LogRow key={ row.id } row={ row } fields={ fields } style={ style } />
	);
};

/**
 * The grid track list for some fields, by their declared widths.
 *
 * @param fields The columns.
 * @return A `grid-template-columns` value.
 */
const tracks = ( fields: BlockField[] ) =>
	gridTemplate(
		Object.fromEntries( fields.map( ( field ) => [ field.key, field ] ) ),
		fields.map( ( field ) => field.key )
	);

/**
 * The block.
 *
 * @param  props The block's attributes (`{ source, columns, title }`), the
 *               view's model (`paused` and `connectionError`, null until it
 *               publishes), the columns it names, and the stream's view and
 *               controls.
 * @return The viewer.
 * @throws {Error} When the source is not a stream.
 */
function LogStream( {
	attributes,
	model,
	fields,
	stream,
}: BlockRenderProps< 'rows' > ): ReactElement {
	const { source, title, toolbar } = attributesOf(
		'newspack-nodes/log-stream',
		attributes,
		(
			a
		): a is BlockAttributes & {
			source: string;
			title?: string;
			toolbar?: string;
		} =>
			'string' === typeof a.source &&
			optionalIs( a.title, 'string' ) &&
			optionalIs( a.toolbar, 'string' )
	);
	if ( ! stream ) {
		throw new Error( `${ source } is not a stream source` );
	}
	if ( ! isStreamState( model ) ) {
		throw new TypeError( `log-stream: ${ source } view missing` );
	}
	const decl = sourceDeclaration( source );
	if ( ! isKind( decl, 'stream' ) ) {
		throw new Error( `${ source } is not a stream source` );
	}
	const declared = useMemo(
		() => namedFields( source, [], 'rows' ),
		[ source ]
	);
	const picks = fields.length < declared.length;
	const columns = useMemo(
		() =>
			Object.fromEntries(
				declared.map( ( field ) => [ field.key, field ] )
			),
		[ declared ]
	);
	const named = useMemo(
		() => fields.map( ( field ) => field.key ),
		[ fields ]
	);
	const picker = useColumnPicker( {
		columns,
		storageKey: decl.columnsKey ?? `newspack-nodes-log-columns:${ source }`,
		defaultVisible: named,
	} );
	const visible = useMemo(
		() =>
			picks
				? picker.visibleColumns.map( ( key ) => columns[ key ] )
				: fields,
		[ picks, picker.visibleColumns, columns, fields ]
	);
	const [ picking, setPicking ] = useState( false );
	const { renderRow, header } = useMemo(
		() => ( {
			renderRow: logRow( visible ),
			header: (
				<div
					className="newspack-nodes-log-stream-block__columns"
					style={
						{
							'--log-columns': tracks( visible ),
						} as CSSProperties
					}
				>
					<LogListHeader
						columns={ visible.map( ( field ) => ( {
							key: field.key,
							label: field.label,
							tooltip: field.tooltip,
							className: 'newspack-nodes-log-row__value',
						} ) ) }
					/>
				</div>
			),
		} ),
		[ visible ]
	);
	const editing = useEditing();
	const page = useContext( ComposedPage );
	const togglePause = useWriteControl( () =>
		stream.setPaused( ! model?.paused )
	).onClick;
	const clear = useWriteControl( stream.clear ).onClick;
	const { browse, node } = stream;
	const ring = useCallback( () => ringOf( node() ), [ node ] );
	return (
		<LogStreamViewer
			headerControlsSlot={
				'header' === toolbar ? page?.headerSlot : undefined
			}
			className="newspack-nodes-log-stream-block"
			ariaLabel={ title || decl.label || source }
			isPaused={ !! model?.paused }
			connectionError={ !! model?.connectionError }
			subscribe={ stream.subscribe }
			pickerOptions={ browse?.pickerOptions }
			selectedKey={ browse?.selectedPartition }
			onPick={ browse?.selectPartition }
			pickerLabel={ browse?.pickerLabel }
			onTogglePause={ togglePause }
			onStep={ stream.step }
			onJump={ browse?.jump }
			onClear={ clear }
			onFilter={ filterOf( decl, editing, stream ) }
			getViewNode={ ring }
			sidebar={ browse?.sidebar ?? null }
			renderRow={ renderRow }
			rowHeight={ ROW_HEIGHT }
			listHeader={ header }
			filterPlaceholder={ decl.placeholder }
			renderCount={ decl.count }
			renderRate={ decl.rate }
			emptyLabel={ decl.empty }
			toolbarExtras={
				<>
					{ page?.sourceControls?.[ source ] }
					{ picks && (
						<button
							type="button"
							className={ `button${
								picking ? ' is-active' : ''
							}` }
							onClick={ () => setPicking( ! picking ) }
							title={ __( 'Select columns', 'newspack-nodes' ) }
						>
							{ __( 'Cols', 'newspack-nodes' ) }
						</button>
					) }
				</>
			}
			belowToolbar={
				picks &&
				picking && (
					<ColumnPicker
						columns={ columns }
						isVisible={ picker.isVisible }
						onToggle={ picker.toggleColumn }
						idPrefix={ `${ source }-col` }
					/>
				)
			}
		/>
	);
}

/**
 * A stream's view as the ring the viewer reads its rows from. Read by shape,
 * not class, since every bundle inlines its own `LogStreamViewNode`.
 *
 * @param  view The view built, or null before the build.
 * @return The ring, or null before the build.
 * @throws {Error} When the declared view holds no ring.
 */
function ringOf( view: StreamView | null ): LogRowSource< ViewRow > | null {
	if ( ! view ) {
		return null;
	}
	if ( ! isRing( view ) ) {
		throw new Error( `log-stream: view ${ view.name } holds no ring` );
	}
	return view;
}

/**
 * @param view A stream's view.
 * @return Whether it reads rows newest first, as a ring does.
 */
function isRing(
	view: StreamView
): view is StreamView & LogRowSource< ViewRow > {
	return 'lineAt' in view && 'function' === typeof view.lineAt;
}

/** Does nothing, as the filter does on a layout being edited. */
const NOTHING = () => {};

/**
 * What the filter sends: nothing for a source naming no filter, which draws
 * none, and nothing on a layout being edited.
 *
 * @param decl    The source's declaration.
 * @param editing Whether the layout is edited.
 * @param stream  The view's controls.
 * @return The filter's sender.
 */
function filterOf(
	decl: StreamSource,
	editing: boolean,
	stream: StreamControls
): ( ( term: string ) => void ) | undefined {
	if ( ! decl.placeholder ) {
		return undefined;
	}
	return editing ? NOTHING : stream.setFilter;
}

export default sourceBlock( LogStream, {
	kind: 'rows',
	list: 'columns',
	settings: [ 'title', 'toolbar' ],
} );
