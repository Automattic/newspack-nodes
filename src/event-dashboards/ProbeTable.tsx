/**
 * `ProbeTable` renders the probe tabs' per-identity tables from a column
 * declaration, so Jobs and Tables write out no table shell.
 */

import { formatGroupedCount } from '@newspack-nodes/shared/utils/formatters';
import type { ReactNode, TdHTMLAttributes } from 'react';

/**
 * One column of a `ProbeTable`: its header, its cell, and optionally the
 * attributes its `<td>` takes.
 */
export interface ProbeColumn< Row, Ctx = unknown > {
	/** Header text, and the cell's React key. */
	label: string;
	/** The cell's content for one row. */
	cell: ( row: Row, ctx: Ctx ) => ReactNode;
	/** Attributes for the cell's `<td>`. */
	td?: ( row: Row ) => TdHTMLAttributes< HTMLTableCellElement >;
}

/**
 * A probe tab's per-identity table, or its empty state while it has no rows.
 *
 * @param props The columns, the sorted rows, how a row is keyed, and the
 *              empty state.
 * @return The table or the empty state.
 */
export function ProbeTable< Row, Ctx >( {
	columns,
	rows,
	getItemId,
	keyAttr,
	context,
	emptyText,
}: {
	/** The columns, in order. */
	columns: ReadonlyArray< ProbeColumn< Row, Ctx > >;
	/** The rows, already sorted. */
	rows: readonly Row[];
	/** A row's identity, as `DataViewsList` names it. */
	getItemId: ( row: Row ) => string;
	/** The data attribute carrying that identity, e.g. `data-job-key`. */
	keyAttr: string;
	/** Handed to every cell beside its row. */
	context?: Ctx;
	/** What reads in place of a table with no rows. */
	emptyText: string;
} ) {
	if ( 0 === rows.length ) {
		return (
			<p className="newspack-nodes-empty-state nodes-probe-tab__empty">
				{ emptyText }
			</p>
		);
	}
	return (
		<table className="nodes-probe-tab__table newspack-nodes-table">
			<thead>
				<tr>
					{ columns.map( ( c ) => (
						<th key={ c.label }>{ c.label }</th>
					) ) }
				</tr>
			</thead>
			<tbody>
				{ rows.map( ( row ) => {
					const key = getItemId( row );
					return (
						<tr key={ key } { ...{ [ keyAttr ]: key } }>
							{ columns.map( ( c ) => (
								<td key={ c.label } { ...c.td?.( row ) }>
									{ c.cell( row, context ) }
								</td>
							) ) }
						</tr>
					);
				} ) }
			</tbody>
		</table>
	);
}

/**
 * The window's error count as a column, marked when it is not zero.
 *
 * @param label The column header.
 * @return The column, reading `row.windowed.errors`.
 */
export function errorsColumn(
	label: string
): ProbeColumn< { windowed: { errors: number } } > {
	return {
		label,
		cell: ( row ) => formatGroupedCount( row.windowed.errors ),
		td: ( row ) => ( {
			className:
				row.windowed.errors > 0
					? 'nodes-probe-tab__count is-nonzero'
					: 'nodes-probe-tab__count',
		} ),
	};
}
