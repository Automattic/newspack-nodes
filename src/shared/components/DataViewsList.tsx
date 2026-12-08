/**
 * The one DataViews list every dashboard draws: each item by the row the
 * caller names, or a table by the columns it names, in the layout the view
 * names, the caller's own words when there is none, and a pager only when
 * there is a second page.
 *
 * `@wordpress/dataviews` resolves to the substrate's `newspack-nodes-dataviews`
 * global in every build, and the enqueue of a bundle reading it puts the
 * script and its stylesheet on the page.
 */

import { Button, CheckboxControl } from '@wordpress/components';
import { DataViews } from '@wordpress/dataviews';
import {
	createContext,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from '@wordpress/element';
import { __, _n, sprintf } from '@wordpress/i18n';
import type {
	ActionButton,
	ActionModal,
	DataViewRenderFieldProps,
	Field,
	SupportedLayouts,
	View,
} from '@wordpress/dataviews';
import type {
	ComponentType,
	MutableRefObject,
	ReactElement,
	ReactNode,
	RefObject,
} from 'react';
import CloseIcon from './CloseIcon';
import useNarrow from '../hooks/useNarrow';

/** The one field every layout draws an item by. */
const ROW = 'row';

/** What one list's cells draw each row with, set by the list around them. */
type RowDrawing< Item > = Pick<
	ListProps< Item >,
	'selectLabel' | 'selection' | 'onChangeSelection'
> & {
	/** An item's row, its row props given. */
	draw: ( item: Item ) => ReactElement;
	/** A field's cell by its id, its row props given. */
	drawField: (
		id: string,
		props: DataViewRenderFieldProps< Item >
	) => ReactNode;
	/** An item's key. */
	getItemId: ( item: Item ) => string;
};

/** A field's render, taking the list's row props beside DataViews' own. */
export type Cell< Item, RowProps extends object = NoRowProps > = ComponentType<
	DataViewRenderFieldProps< Item > & RowProps
>;

/** A DataViews field whose render takes the list's row props. */
export type ListField< Item, RowProps extends object > = Omit<
	Field< Item >,
	'render'
> & { render?: Cell< Item, RowProps > };

/** The row props of a list whose row takes its item alone. */
type NoRowProps = Record< never, never >;

/**
 * A DataViews action as a list takes it: a button's callback needs only the
 * items, since the list's own toolbar hands it nothing else.
 */
type ListAction< Item > =
	| ActionModal< Item >
	| ( Omit< ActionButton< Item >, 'callback' > & {
			callback: ( items: Item[] ) => unknown;
	  } );

/** The props a list hands `DataViews` over its `Item`s, each keyed by it. */
interface KeyedViewProps< Item > {
	data: Item[];
	getItemId: ( item: Item ) => string;
	view: View;
	onChangeView: ( view: View ) => void;
	fields: Field< Item >[];
	defaultLayouts: SupportedLayouts;
	actions: ListAction< Item >[];
	paginationInfo: ListProps< Item >[ 'paginationInfo' ];
	empty: ReactNode;
	selection?: string[];
	onChangeSelection?: ( selection: string[] ) => void;
	children: ReactNode;
	/** Any other DataViews prop, passed through. */
	[ prop: string ]: unknown;
}

/**
 * The cells one list of `Item`s draws through, each reading the drawing its
 * list sets: the row's cell, and each column's, the same component for the
 * same render, so a render of the list keeps every cell mounted.
 *
 * @return The context the list sets, the row's cell, and a column's.
 */
function makeCells< Item >() {
	const Drawing = createContext< RowDrawing< Item > | null >( null );

	/**
	 * @return What the list around a cell draws each row with.
	 */
	function useRowDrawing() {
		const drawing = useContext( Drawing );
		if ( ! drawing ) {
			throw new Error( 'DataViewsList: cell rendered outside its list' );
		}
		return drawing;
	}

	/**
	 * One item's row, as the list names it, after its checkbox where the list
	 * checks rows. A component of its own, so every render keeps the row.
	 *
	 * @param props What DataViews hands the cell.
	 * @return The row.
	 */
	function RowCell( {
		item,
	}: {
		/** The item. */
		item: Item;
	} ) {
		const { draw, selectLabel, getItemId, selection, onChangeSelection } =
			useRowDrawing();
		const row = draw( item );
		if ( ! selectLabel || ! selection || ! onChangeSelection ) {
			return row;
		}
		const id = getItemId( item );
		const checked = selection.includes( id );
		return (
			<div className="newspack-nodes-dataviews__checkable">
				<CheckboxControl
					aria-label={ selectLabel( item ) }
					checked={ checked }
					onChange={ () =>
						onChangeSelection(
							checked
								? selection.filter( ( one ) => id !== one )
								: [ ...selection, id ]
						)
					}
				/>
				{ row }
			</div>
		);
	}

	const fieldCells = new Map< string, Cell< Item > >();

	/**
	 * A field's cell, drawing its render with the row props beside DataViews'
	 * own props, as the row takes them; one component per field id.
	 *
	 * @param id The field's id.
	 * @return The cell.
	 */
	function fieldCell( id: string ): Cell< Item > {
		let cell = fieldCells.get( id );
		if ( ! cell ) {
			cell = function FieldCell( props ) {
				return <>{ useRowDrawing().drawField( id, props ) }</>;
			};
			fieldCells.set( id, cell );
		}
		return cell;
	}

	return { Drawing, RowCell, fieldCell };
}

/** The selection DataViews holds in a list its caller picks no row of: none. */
const NO_SELECTION: string[] = [];

/** What DataViews may change that selection through: nothing. */
const keepRun = () => {};

/**
 * "Page %1$d of %2$d" with Previous and Next, drawn past one page or on a view
 * left past the last, whose Previous leads back to it.
 *
 * @param props Where the view stands, and what moves it.
 * @return The pager.
 */
function Pager( {
	view,
	onChangeView,
	totalPages,
}: Pick< DataViewsListProps, 'view' | 'onChangeView' > & {
	/** The pages there are. */
	totalPages: number;
} ) {
	const page = view.page ?? 1;
	if ( totalPages <= 1 && page <= 1 ) {
		return null;
	}
	const pages = Math.max( totalPages, 1 );
	const go = ( to: number ) => onChangeView( { ...view, page: to } );
	return (
		<div className="newspack-nodes-dataviews__pager">
			<span className="newspack-nodes-status is-muted">
				{ sprintf(
					/* translators: 1: this page, 2: the pages there are. */
					__( 'Page %1$d of %2$d', 'newspack-nodes' ),
					page,
					pages
				) }
			</span>
			{ 1 < page && (
				<button
					type="button"
					className="button"
					onClick={ () => go( Math.min( page - 1, pages ) ) }
				>
					{ __( 'Previous', 'newspack-nodes' ) }
				</button>
			) }
			{ page < totalPages && (
				<button
					type="button"
					className="button"
					onClick={ () => go( page + 1 ) }
				>
					{ __( 'Next', 'newspack-nodes' ) }
				</button>
			) }
		</div>
	);
}

/**
 * Whether an action may act on an item: it declares no `isEligible`, or that
 * passes the item.
 *
 * @param action The DataViews action.
 * @param item   The item.
 * @return Whether it fits.
 */
const fits = < Item, >( action: ListAction< Item >, item: Item ): boolean =>
	! action.isEligible || action.isEligible( item );

/**
 * What the toolbar's count reads: the run checked, and how much of it is on
 * this page when some is not, since the actions take this page's rows alone;
 * or with none checked the items as DataViews' own footer counts them.
 *
 * @param run   How many keys the run holds, on any page.
 * @param on    How many of them are on this page.
 * @param shown The items on this page.
 * @param total The items on every page.
 * @return The count.
 */
function runCount( run: number, on: number, shown: number, total: number ) {
	if ( 0 < run && on < run ) {
		return sprintf(
			/* translators: 1: how many items the checked run holds, 2: how many of them are on this page. */
			_n(
				'%1$d Item selected, %2$d on this page',
				'%1$d Items selected, %2$d on this page',
				run,
				'newspack-nodes'
			),
			run,
			on
		);
	}
	if ( 0 < run ) {
		return sprintf(
			/* translators: %d: how many items the checked run holds. */
			_n(
				'%d Item selected',
				'%d Items selected',
				run,
				'newspack-nodes'
			),
			run
		);
	}
	if ( total > shown ) {
		return sprintf(
			/* translators: 1: the items on this page, 2: the items on every page. */
			_n(
				'%1$d of %2$d Item',
				'%1$d of %2$d Items',
				total,
				'newspack-nodes'
			),
			shown,
			total
		);
	}
	return sprintf(
		/* translators: %d: the items on this page. */
		_n( '%d Item', '%d Items', shown, 'newspack-nodes' ),
		shown
	);
}

/**
 * The checked list's own toolbar, in DataViews' bulk-footer classes so it
 * looks like the stock one: a checkbox over this page's rows a bulk action can
 * act on, adding them to the run or taking them out and keeping every key from
 * another page; the run's count; a button per bulk action some checked row on
 * this page is eligible for, named by those rows and handed every checked row
 * of this page a bulk action takes, as DataViews' own toolbar hands them, busy
 * while its callback runs; and a clear button emptying the run. Deselecting
 * takes out every row of this page, one no bulk action takes included.
 *
 * @param props The page's items, the actions, the run, and the items on
 *              every page.
 * @return The toolbar.
 */
function RunToolbar< Item >( {
	items,
	actions,
	getItemId,
	selection,
	onChangeSelection,
	totalItems,
}: Required<
	Pick<
		DataViewsListProps< Item >,
		'items' | 'actions' | 'getItemId' | 'selection' | 'onChangeSelection'
	>
> & {
	/** The items on every page. */
	totalItems: number;
} ) {
	const [ busy, setBusy ] = useState< string | null >( null );
	const narrow = useNarrow();
	const bulk = actions.filter( ( action ) => action.supportsBulk );
	const page = items.filter( ( item ) =>
		bulk.some( ( action ) => fits( action, item ) )
	);
	const run = new Set( selection );
	const here = new Set( items.map( getItemId ) );
	const checked = page.filter( ( item ) => run.has( getItemId( item ) ) );
	const whole = 0 < page.length && checked.length === page.length;
	const elsewhere = selection.filter( ( id ) => ! here.has( id ) );
	const act = async ( action: ListAction< Item > ) => {
		setBusy( action.id );
		try {
			if ( ! ( 'callback' in action ) ) {
				throw new Error(
					`DataViewsList: bulk action '${ action.id }' has no callback`
				);
			}
			await action.callback( checked );
		} finally {
			setBusy( null );
		}
	};
	return (
		<div className="dataviews-bulk-actions-footer__container newspack-nodes-dataviews__run-toolbar">
			{ 0 < page.length && (
				<CheckboxControl
					className="dataviews-view-table-selection-checkbox"
					checked={ whole }
					indeterminate={ ! whole && 0 < checked.length }
					onChange={ () =>
						onChangeSelection(
							whole
								? elsewhere
								: [
										...selection,
										...page
											.map( getItemId )
											.filter(
												( id ) => ! run.has( id )
											),
								  ]
						)
					}
					aria-label={
						whole
							? __( 'Deselect all', 'newspack-nodes' )
							: __( 'Select all', 'newspack-nodes' )
					}
				/>
			) }
			<span className="dataviews-bulk-actions-footer__item-count">
				{ runCount(
					selection.length,
					selection.length - elsewhere.length,
					items.length,
					totalItems
				) }
			</span>
			<div className="dataviews-bulk-actions-footer__action-buttons newspack-nodes-dataviews__run-actions">
				{ bulk.map( ( action ) => {
					const rows = checked.filter( ( item ) =>
						fits( action, item )
					);
					if ( 0 === rows.length ) {
						return null;
					}
					const label =
						'string' === typeof action.label
							? action.label
							: action.label( rows );
					const iconOnly = narrow && action.icon;
					return (
						<Button
							key={ action.id }
							size="compact"
							disabled={ busy === action.id }
							accessibleWhenDisabled
							isBusy={ busy === action.id }
							icon={ iconOnly ? action.icon : undefined }
							label={ iconOnly ? label : undefined }
							onClick={ () => act( action ) }
						>
							{ iconOnly ? null : label }
						</Button>
					);
				} ) }
				{ 0 < selection.length && (
					<Button
						size="compact"
						icon={ <CloseIcon small /> }
						label={ __( 'Clear selection', 'newspack-nodes' ) }
						showTooltip
						tooltipPosition="top"
						disabled={ null !== busy }
						onClick={ () => onChangeSelection( [] ) }
					/>
				) }
			</div>
		</div>
	);
}

/**
 * The focused element as `activeElement` hands it: any element, which takes
 * `focus()` where it is an HTML or SVG one, and carries the selection API
 * where it is a text field.
 */
type Focused = Element &
	Partial< Pick< HTMLElement, 'focus' > > &
	Partial<
		Pick<
			HTMLInputElement,
			'selectionStart' | 'selectionEnd' | 'setSelectionRange'
		>
	>;

/**
 * The focus a list hands back: the element, that text control's selection,
 * null for none, and the scroll position of the element's scroll container.
 */
interface HeldFocus {
	element: Focused;
	selection: [ number, number | null ] | null;
	scroller: Element;
	top: number;
	left: number;
}

/**
 * What holds focus outside the layout, with a text field's selection and its
 * scroll container's place: null when the layout holds it or nothing does.
 *
 * @param layout The layout's wrapper.
 * @return The focus to restore.
 */
function heldFocus( layout: Element | null ): HeldFocus | null {
	const element: Focused | null | undefined =
		layout?.ownerDocument.activeElement;
	if (
		! layout ||
		! element ||
		element === element.ownerDocument.body ||
		layout.contains( element )
	) {
		return null;
	}
	let selection: HeldFocus[ 'selection' ] = null;
	try {
		if ( 'number' === typeof element.selectionStart ) {
			selection = [
				element.selectionStart,
				element.selectionEnd ?? null,
			];
		}
	} catch ( _err ) {
		// An input type with no selection API throws on the read.
	}
	const scroller = scrollerOf( element );
	return {
		element,
		selection,
		scroller,
		top: scroller.scrollTop,
		left: scroller.scrollLeft,
	};
}

/**
 * The nearest ancestor that scrolls, or the document's own scroller.
 *
 * @param element The element.
 * @return Its scroll container.
 */
function scrollerOf( element: Element ) {
	const view = element.ownerDocument.defaultView;
	for ( let node = element.parentElement; node; node = node.parentElement ) {
		if (
			view &&
			/auto|scroll|overlay/.test(
				view.getComputedStyle( node ).overflowY
			)
		) {
			return node;
		}
	}
	return (
		element.ownerDocument.scrollingElement ??
		element.ownerDocument.documentElement
	);
}

/**
 * Notes what holds focus as new keys commit. A sibling ahead of the layout,
 * its passive effect runs after every layout effect, a caller's moving focus
 * into a row included, and before the layout's own effect moves it, so a
 * move the list hands back is the layout's alone.
 *
 * @param props What the note watches, and where it goes.
 * @return Null: the note is its effect.
 */
function FocusNote( {
	ids,
	layoutRef,
	held,
}: {
	/** The keys shown. */
	ids: string;
	/** The layout's wrapper. */
	layoutRef: RefObject< Element >;
	/** Where the note goes. */
	held: MutableRefObject< HeldFocus | null >;
} ) {
	useEffect( () => {
		held.current = heldFocus( layoutRef.current );
	}, [ ids, layoutRef, held ] );
	return null;
}

/**
 * Hands focus back to what held it, when the layout's own move took it to a
 * row's item since: only to an element still in the document, with a text
 * field's selection kept and its scroll container back where it was.
 *
 * @param layout The layout's wrapper.
 * @param was    The focus noted.
 */
function giveFocusBack( layout: Element | null, was: HeldFocus | null ) {
	const now = layout?.ownerDocument.activeElement;
	if (
		! was ||
		! layout ||
		! now ||
		! layout.contains( now ) ||
		! now.matches( '.dataviews-view-list__item' ) ||
		! was.element.isConnected
	) {
		return;
	}
	was.element.focus?.( { preventScroll: true } );
	if ( was.selection ) {
		const [ start, end ] = was.selection;
		if (
			was.element.selectionStart !== start ||
			was.element.selectionEnd !== end
		) {
			was.element.setSelectionRange?.( start, end );
		}
	}
	was.scroller.scrollTop = was.top;
	was.scroller.scrollLeft = was.left;
}

/**
 * An item's key when the caller names none.
 *
 * @param  item The item.
 * @return Its `id`.
 * @throws {Error} For an item with no string or number `id`.
 */
function itemId( item: unknown ): string {
	const id =
		null !== item && 'object' === typeof item && 'id' in item
			? item.id
			: undefined;
	if ( 'string' !== typeof id && 'number' !== typeof id ) {
		throw new Error( 'DataViewsList: an item has no id; name getItemId' );
	}
	return String( id );
}

/**
 * The view DataViews draws: in a table drawn by its columns, the first in the
 * title place and the rest in order, none movable; else the row as the title.
 *
 * @param view    The caller's view.
 * @param columns The table's columns, or null.
 * @return The view drawn.
 */
function shownView( view: View, columns: string[] | null ): View {
	if ( ! columns || 'table' !== view.type ) {
		return { ...view, titleField: ROW };
	}
	const [ title, ...others ] = columns;
	return {
		...view,
		titleField: title,
		fields: others,
		layout: { ...view.layout, enableMoving: false },
	};
}

/**
 * A view a table drawn by its columns moved, as the caller holds it: the
 * title, the fields and the `enableMoving` that `shownView()` drew put back
 * as the caller's own view holds them, and any other layout change kept.
 *
 * @param next The view moved.
 * @param view The caller's view.
 * @return The caller's view, moved.
 */
function heldView( next: View, view: View ): View {
	const layout: NonNullable< View[ 'layout' ] > & {
		enableMoving?: boolean;
	} = { ...next.layout };
	const held = { ...next };
	held.layout = layout;
	if ( 'titleField' in view ) {
		held.titleField = view.titleField;
	} else {
		delete held.titleField;
	}
	if ( 'fields' in view ) {
		held.fields = view.fields;
	} else {
		delete held.fields;
	}
	const own: NonNullable< View[ 'layout' ] > = view.layout ?? {};
	delete layout.enableMoving;
	if ( 'enableMoving' in own ) {
		layout.enableMoving = own.enableMoving;
	}
	if ( ! ( 'layout' in view ) && 0 === Object.keys( layout ).length ) {
		delete held.layout;
	}
	return held;
}

/** What a list of `Item`s takes beside its row and its fields. */
interface ListProps< Item > {
	/** The page's items. */
	items: Item[];
	/**
	 * The DataViews view: `type`, `page`, `perPage`, and any `sort`,
	 * `search`, `filters` or `groupBy`.
	 */
	view: View;
	/** Takes the view moved. */
	onChangeView: ( view: View ) => void;
	/**
	 * `list`, `activity`, `table` or `grid`, or several, the first the
	 * default.
	 */
	layout?: string | string[];
	/** What an empty list says, in place of DataViews' own. */
	empty: ReactNode;
	/** The server's total, and the pages it makes. */
	paginationInfo: { totalItems: number; totalPages: number };
	/** The row column's heading, "Item" unless named. */
	label?: string;
	/**
	 * The `fields` a table draws in place of the row, by id, the first the
	 * title.
	 */
	columns?: string[];
	/** DataViews actions. */
	actions?: ListAction< Item >[];
	/** Controls above the list. */
	header?: ReactNode;
	/** An item's key, its `id` unless named. */
	getItemId?: ( item: Item ) => string;
	/** The keys of the checked run. */
	selection?: string[];
	/** Takes the run changed. */
	onChangeSelection?: ( selection: string[] ) => void;
	/** Names a row's checkbox; given, the rows are checked into a run. */
	selectLabel?: ( item: Item ) => string;
}

/** A row taking its item alone, and fields DataViews draws as it does. */
interface PlainRow< Item > {
	/** The row. */
	render: ComponentType< { item: Item } >;
	rowProps?: undefined;
	/** Further DataViews fields, as columns or filters. */
	fields?: Field< Item >[];
}

/** A row taking `rowProps` beside its item, as each field's render does. */
interface PropsRow< Item, RowProps extends object > {
	/** The row. */
	render: ComponentType< { item: Item } & NoInfer< RowProps > >;
	/** Props each row and each field's render take beside their own. */
	rowProps: RowProps;
	/** Further DataViews fields, as columns or filters. */
	fields?: ListField< Item, NoInfer< RowProps > >[];
}

/**
 * What a list of `Item`s takes beside any DataViews prop, which passes
 * through: `RowProps` read off `rowProps` alone, so a row taking more than
 * its item needs them.
 */
export type DataViewsListProps<
	Item = unknown,
	RowProps extends object = NoRowProps,
> = ListProps< Item > & ( PlainRow< Item > | PropsRow< Item, RowProps > );

/**
 * Whether a list's row takes its item alone.
 *
 * @param row The list's row, row props and fields.
 * @return Whether it names no row props.
 */
const isPlainRow = < Item, RowProps extends object >(
	row: PlainRow< Item > | PropsRow< Item, RowProps >
): row is PlainRow< Item > => undefined === row.rowProps;

/**
 * How a list draws its rows and its fields' cells, and the fields DataViews
 * is handed: each through the row props `given`, each field's render through
 * the list's cell for its id.
 *
 * @param Row       The row.
 * @param given     The props each row and each field's render take.
 * @param fields    Further DataViews fields.
 * @param fieldCell The list's cell for a field id.
 * @return The drawing and the fields.
 */
function drawingOf< Item, RowProps extends object >(
	Row: ComponentType< { item: Item } & RowProps >,
	given: RowProps,
	fields: ListField< Item, RowProps >[],
	fieldCell: ( id: string ) => Cell< Item >
): Pick< RowDrawing< Item >, 'draw' | 'drawField' > & {
	fields: Field< Item >[];
} {
	const renders = new Map(
		fields.flatMap( ( { id, render } ) =>
			render ? [ [ id, render ] ] : []
		)
	);
	return {
		draw: ( item ) => <Row item={ item } { ...given } />,
		drawField: ( id, props ) => {
			const Render = renders.get( id );
			return Render ? <Render { ...given } { ...props } /> : null;
		},
		fields: fields.map( ( { render, ...field } ) =>
			render ? { ...field, render: fieldCell( field.id ) } : field
		),
	};
}

/**
 * `<DataViewsList items view onChangeView layout? empty paginationInfo render
 * rowProps? label? fields? columns? actions? header? getItemId? selection?
 * onChangeSelection? selectLabel? />`: DataViews over the items, keyed by
 * `getItemId`, the item's `id` unless named. `layout` names one layout, or
 * several with the first the default; `view.type` picks among them. Each item
 * draws as `render` (a component taking `item` and `rowProps`) in the layout's
 * title place, headed `label`, so `fields` adds only further columns, each
 * field's render taking `rowProps` beside DataViews' props, as `render` does.
 * `columns` names, by id, the `fields` a table draws in place of `render`: the
 * first in the title place and the rest in order, none movable. The view the caller
 * holds keeps its own title, fields and `enableMoving`, so the other layouts
 * still draw `render`, and every other layout change passes through.
 * `actions` pass through, `supportsBulk` and `isPrimary` with them. `header`
 * stands above the list inside DataViews, where `DataViews.Search`,
 * `DataViews.FiltersToggle` and `DataViews.FiltersToggled` read the view; any
 * other DataViews prop passes through.
 *
 * DataViews' list layout moves focus to a row whenever its active row leaves
 * the data, wherever focus is. The list notes what held focus just before
 * that effect runs, with its scroll position, and when the layout has moved
 * focus to a row's item, hands it back to what held it outside the layout:
 * a control such as a search box in the header, caret and scroll kept, or a
 * menu or dialog a row portals out. Any other move, a caller's or a row's
 * own, stays. Focus on a row or on nothing at all is left where the layout
 * puts it, so a row that leaves still hands focus to the next. Nothing
 * remounts, so every row keeps its state.
 *
 * Only a picker, a list handed `selection` and `onChangeSelection` without
 * `selectLabel`, lets DataViews select: a click on a row picks it, and the
 * picked row reads as pressed. Every other list is read, not picked:
 * DataViews is handed an empty selection and a no-op in its place, so no
 * click or key selects a row, none reads as pressed and none is scrolled to.
 * The button DataViews lays over each row stays, naming the row and moving
 * between rows by arrow key, and the layout carries
 * `newspack-nodes-dataviews__unpicked`, so a hovered or focused row takes no
 * wash. `supportsBulk` actions in a table or grid without `selection` and
 * `onChangeSelection` throw, since their checkboxes would check nothing.
 *
 * Given `selectLabel`, the list owns the run and DataViews holds no part of
 * it, so no DataViews control changes the run. Each row draws a checkbox
 * named `selectLabel( item )` that adds
 * it to `selection` or takes it out, through `onChangeSelection`. A toolbar of
 * the list's own stands above it, in DataViews' bulk-footer classes: a
 * checkbox adding this page's bulk-eligible rows to the run or taking them out,
 * every key from another page kept; the run's count; a button per bulk action
 * some checked row on this page is eligible for, handed every checked row of
 * this page a bulk action takes; and a clear button emptying the run. Those are
 * the only controls that change the run, so a click on a row's body leaves it
 * alone. The list carries `newspack-nodes-dataviews__run-only`, which hides the
 * action cells and the selection checkboxes DataViews draws in each row.
 * `selectLabel` without `selection` and `onChangeSelection` throws.
 *
 * @param props Its own props, and any DataViews prop, which passes through.
 * @return The list.
 */
export default function DataViewsList<
	Item,
	RowProps extends object = NoRowProps,
>( props: DataViewsListProps< Item, RowProps > & Record< string, unknown > ) {
	const {
		items,
		view,
		onChangeView,
		layout = 'list',
		empty,
		paginationInfo,
		render,
		rowProps,
		label = __( 'Item', 'newspack-nodes' ),
		fields,
		actions = [],
		header = null,
		getItemId = itemId,
		columns,
		selection,
		onChangeSelection,
		selectLabel,
		...rest
	} = props;
	if ( selectLabel && ( ! selection || ! onChangeSelection ) ) {
		throw new Error(
			'DataViewsList: selectLabel checks rows into selection, so it needs selection and onChangeSelection'
		);
	}
	const layouts = [ layout ].flat();
	if (
		( ! selection || ! onChangeSelection ) &&
		actions.some( ( action ) => action.supportsBulk ) &&
		layouts.some( ( type ) => 'table' === type || 'grid' === type )
	) {
		throw new Error(
			'DataViewsList: supportsBulk actions in a table or grid check rows into a selection, so they need selection and onChangeSelection'
		);
	}
	const columned = columns && 'table' === view.type;
	const picks = ! selectLabel && !! selection && !! onChangeSelection;
	const [ { Drawing, RowCell, fieldCell } ] = useState( makeCells< Item > );
	const listRow: PlainRow< Item > | PropsRow< Item, RowProps > = props;
	const drawing = isPlainRow( listRow )
		? drawingOf( listRow.render, {}, listRow.fields ?? [], fieldCell )
		: drawingOf(
				listRow.render,
				listRow.rowProps,
				listRow.fields ?? [],
				fieldCell
		  );
	const provided = {
		draw: drawing.draw,
		drawField: drawing.drawField,
		selectLabel,
		getItemId,
		selection,
		onChangeSelection,
	};
	// DataViews keys getItemId on `Item extends ItemWithId`, unresolved here.
	const KeyedDataViews = DataViews as ComponentType< KeyedViewProps< Item > >;
	const layoutRef = useRef< HTMLDivElement >( null );
	const held = useRef< HeldFocus | null >( null );
	const ids = useMemo(
		() => items.map( getItemId ).join( '\n' ),
		[ items, getItemId ]
	);
	// Runs after the layout's own effect, which may have moved focus to a row.
	useEffect( () => {
		const was = held.current;
		held.current = null;
		giveFocusBack( layoutRef.current, was );
	}, [ ids ] );
	useLayoutEffect( () => {
		if ( picks ) {
			return undefined;
		}
		// @longform DataViews gives every list row's button `aria-pressed`, a
		// third-party attribute with no prop to turn it off, and mounts rows in
		// renders of its own; a list that picks nothing is not a toggle, so a
		// watch on its layout strips the attribute wherever it lands.
		const wrapper = layoutRef.current;
		if ( ! wrapper ) {
			throw new Error( 'DataViewsList: layout wrapper missing' );
		}
		const strip = () => {
			for ( const row of wrapper.querySelectorAll(
				'.dataviews-view-list__item[aria-pressed]'
			) ) {
				row.removeAttribute( 'aria-pressed' );
			}
		};
		strip();
		const watch = new window.MutationObserver( strip );
		watch.observe( wrapper, {
			subtree: true,
			childList: true,
			attributeFilter: [ 'aria-pressed' ],
		} );
		return () => watch.disconnect();
	}, [ picks ] );
	const shown = {
		data: items,
		getItemId,
		view: shownView( view, columned ? columns : null ),
		onChangeView: columned
			? ( next: View ) => onChangeView( heldView( next, view ) )
			: onChangeView,
		fields: [
			{
				id: ROW,
				label,
				enableHiding: false,
				enableSorting: false,
				render: RowCell,
			},
			...drawing.fields,
		],
		defaultLayouts: Object.fromEntries(
			layouts.map( ( type ) => [ type, {} ] )
		),
		actions,
		paginationInfo,
		empty,
		selection: picks ? selection : NO_SELECTION,
		onChangeSelection: picks ? onChangeSelection : keepRun,
		...rest,
	};
	return (
		<Drawing.Provider value={ provided }>
			<div className="newspack-nodes-dataviews">
				<KeyedDataViews { ...shown }>
					{ header }
					{ selectLabel && selection && onChangeSelection && (
						<RunToolbar
							items={ items }
							actions={ actions }
							getItemId={ getItemId }
							selection={ selection }
							onChangeSelection={ onChangeSelection }
							totalItems={ paginationInfo.totalItems }
						/>
					) }
					<div ref={ layoutRef } style={ { display: 'contents' } }>
						<FocusNote
							ids={ ids }
							layoutRef={ layoutRef }
							held={ held }
						/>
						<DataViews.Layout
							// A picker's rows remount, restoring aria-pressed.
							key={ picks ? 'picks' : 'reads' }
							className={
								picks
									? undefined
									: 'newspack-nodes-dataviews__unpicked' +
									  ( selectLabel
											? ' newspack-nodes-dataviews__run-only'
											: '' )
							}
						/>
					</div>
					<Pager
						view={ view }
						onChangeView={ onChangeView }
						totalPages={ paginationInfo.totalPages }
					/>
				</KeyedDataViews>
			</div>
		</Drawing.Provider>
	);
}
