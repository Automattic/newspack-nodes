/**
 * SortableGrid — the click-to-sort table behind the Inspector's Runtime and
 * Profiler modals and its Table Stats section, plus the sort-toggle hook that
 * drives it. A view supplies column specs, keyed rows and sort state; the grid
 * owns the ordering, the headers and the cell formatting. It is a module of
 * its own rather than an export of any one view, so a view never depends on
 * another's internals.
 */

import { useMemo, useState } from '@wordpress/element';
import './inspector-views.scss';

/**
 * One grid column: the row key it reads, the header text it prints, whether
 * its values are numbers, and how a cell reads. A `numeric` column compares as
 * numbers and right-aligns, header and cells, on tabular digits.
 * `format` renders a numeric value while the sort still reads it raw, so
 * "1.5 MB" ranks above "900 KB"; every other value, and every value of a
 * column without `format`, renders through `formatCell`.
 */
interface Column {
	key: string;
	label: string;
	numeric?: boolean;
	format?: ( value: number ) => string;
}

/** One raw cell value, as a REPL command's `-s` form hands it back. */
type Cell = string | number | boolean | null | undefined;

/**
 * One grid row: cell values keyed by column key, as the `-s` form of a REPL
 * command hands them back — strings, numbers, booleans, and null where the scope
 * has no value to report. A `name` doubles as the React key and the row's
 * `data-name` attribute.
 */
export interface Row {
	name?: string;
	[ key: string ]: Cell;
}

/**
 * Which column a grid is sorted by, and in which direction ('asc' or 'desc').
 */
interface SortState {
	key: string;
	dir: string;
}

/**
 * Render one cell of a row as display text. Booleans read yes/no; null or a
 * key the row never carried reads as an en dash, so a field the scope cannot
 * report shows as absent rather than blank — PHP nulls `next_ms` for an
 * inactive or router-hitchhiking timer, and the browser runtime nulls both
 * `id` and `next_ms` on every timer row it builds.
 *
 * @param value Raw cell value, `row[ col.key ]`.
 * @return The text to render in the cell.
 */
function formatCell( value: Cell ) {
	if ( 'boolean' === typeof value ) {
		return value ? 'yes' : 'no';
	}
	if ( null === value || undefined === value ) {
		return '–';
	}
	return String( value );
}

/**
 * Order the rows by one column, on a copy. A `numeric` column compares as
 * numbers, and a cell that will not parse — an absent key, a non-numeric
 * string — sorts as -Infinity so it lands at the ascending end rather than
 * scattering through the ranking; a null cell parses as 0 and sorts with the
 * zeros. Every other column compares with `localeCompare`.
 *
 * @param rows Rows to order; the caller's array is left as it is.
 * @param cols Column specs; an unknown sort key returns the rows in the order
 *             they arrived.
 * @param sort Column key and direction to order by.
 * @return The ordered rows.
 */
export function sortRows( rows: Row[], cols: Column[], sort: SortState ) {
	const col = cols.find( ( c ) => c.key === sort.key );
	if ( ! col ) {
		return rows;
	}
	const factor = 'desc' === sort.dir ? -1 : 1;
	const num = ( v: Cell ) => {
		const n = Number( v );
		return Number.isNaN( n ) ? -Infinity : n;
	};
	return [ ...rows ].sort( ( a, b ) => {
		if ( col.numeric ) {
			return ( num( a[ col.key ] ) - num( b[ col.key ] ) ) * factor;
		}
		return (
			String( a[ col.key ] ?? '' ).localeCompare(
				String( b[ col.key ] ?? '' )
			) * factor
		);
	} );
}

/**
 * Sort state and the header-click toggle for one grid, as a `[ sort, onSort ]`
 * pair. Clicking the sorted column flips its direction; clicking any other
 * column starts that one ascending. One pair drives one grid, so RuntimeView
 * calls this twice — its timers and its handles sort independently.
 *
 * @param key Initial sort column key.
 * @param dir Initial direction, 'asc' or 'desc'; 'asc' by default.
 * @return The sort state and its toggler.
 */
export function useSortState(
	key: string,
	dir = 'asc'
): [ SortState, ( nextKey: string ) => void ] {
	const [ sort, setSort ] = useState( { key, dir } );
	const onSort = ( nextKey: string ) =>
		setSort( ( s ) => ( {
			key: nextKey,
			dir: s.key === nextKey && 'asc' === s.dir ? 'desc' : 'asc',
		} ) );
	return [ sort, onSort ];
}

/**
 * One cell's display text: the column's own `format` for a number, else
 * `formatCell`, so a missing value reads as the en dash in every column.
 *
 * @param col The cell's column.
 * @param row The row it belongs to.
 * @return The text to render in the cell.
 */
function cellText( col: Column, row: Row ) {
	const value = row[ col.key ];
	return col.format && 'number' === typeof value
		? col.format( value )
		: formatCell( value );
}

/**
 * The classes every header and cell of a column carries: the shared
 * terminal-data role, and `is-numeric` on a column that right-aligns.
 *
 * @param col The column whose header and cells take the classes.
 * @return The classes, each with a leading space.
 */
function cellClasses( col: Column ) {
	return ` newspack-nodes-table__terminal-data${
		col.numeric ? ' is-numeric' : ''
	}`;
}

/**
 * A click-to-sort grid. Headers call `onSort`, and the ordering itself happens
 * here on a memoized copy, so a view hands rows over in whatever order they
 * arrived. A grid given `rowClass` leads with a flag column, and a non-empty
 * `rowClass( row )` both classes the row and puts ⚠ in that column, which is
 * how RuntimeView flags a spinning timer without the grid learning what a
 * spinner is. `footer` renders in a `<tfoot>` outside
 * the sorted body, so an aggregate row — ProfilerView's `--total--` — stays at
 * the bottom under every sort.
 *
 * @param props The grid's columns, rows and sort.
 * @return The grid table.
 */
export function Grid( {
	testid,
	cols,
	rows,
	sort,
	onSort,
	rowClass,
	footer,
}: {
	/** Grid test id; each header gets `${testid}-th-${key}`. */
	testid: string;
	/** Column specs, in render order. */
	cols: Column[];
	/** Rows for the sortable body. */
	rows: Row[];
	/** Column and direction to sort by. */
	sort: SortState;
	/** Called with a column key on header click. */
	onSort: ( key: string ) => void;
	/** Extra class for one row, '' for none. */
	rowClass?: ( row: Row ) => string;
	/** One row rendered in a `<tfoot>`, aligned to the columns. */
	footer?: Row;
} ) {
	const sorted = useMemo(
		() => sortRows( rows, cols, sort ),
		[ rows, cols, sort ]
	);
	// Sort-direction arrow for a column header ('' unless it's the sorted one).
	const arrow = ( c: Column ) => {
		if ( sort.key !== c.key ) {
			return '';
		}
		return 'asc' === sort.dir ? ' ▲' : ' ▼';
	};
	return (
		<table
			className="newspack-nodes-table nodes-runtime__grid"
			data-testid={ testid }
		>
			<thead>
				<tr>
					{ rowClass && <th className="nodes-runtime__flag" /> }
					{ cols.map( ( c ) => (
						<th
							key={ c.key }
							data-testid={ `${ testid }-th-${ c.key }` }
							className={ `nodes-runtime__th${ cellClasses(
								c
							) }${ sort.key === c.key ? ' is-sorted' : '' }` }
							onClick={ () => onSort( c.key ) }
						>
							{ c.label }
							{ arrow( c ) }
						</th>
					) ) }
				</tr>
			</thead>
			<tbody>
				{ sorted.map( ( r, i ) => {
					const extra = rowClass ? rowClass( r ) : '';
					return (
						<tr
							key={ r.name ?? i }
							data-name={ r.name }
							className={ `nodes-runtime__row${ extra }` }
						>
							{ rowClass && (
								<td className="nodes-runtime__flag">
									{ extra ? '⚠' : '' }
								</td>
							) }
							{ cols.map( ( c ) => (
								<td
									key={ c.key }
									className={ `nodes-runtime__td${ cellClasses(
										c
									) }` }
								>
									{ cellText( c, r ) }
								</td>
							) ) }
						</tr>
					);
				} ) }
			</tbody>
			{ footer && (
				<tfoot>
					<tr className="nodes-runtime__foot">
						{ rowClass && <td className="nodes-runtime__flag" /> }
						{ cols.map( ( c ) => (
							<td
								key={ c.key }
								className={ `nodes-runtime__td${ cellClasses(
									c
								) }` }
							>
								{ cellText( c, footer ) }
							</td>
						) ) }
					</tr>
				</tfoot>
			) }
		</table>
	);
}
