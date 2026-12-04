/**
 * The column chooser every table-shaped dashboard shares: the checkbox row a
 * "Cols" toolbar button reveals.
 *
 * @package
 */

import type { Column, useColumnPicker } from '../hooks/useColumnPicker';

/** The selection `useColumnPicker` owns, which the row reads and toggles. */
type Picking = ReturnType< typeof useColumnPicker >;

/**
 * Render one checkbox per declared column, in declaration order.
 *
 * The row keeps no state. `useColumnPicker` owns the selection, persists it,
 * and re-adds a toggled-on column where `columns` declares it, so the checkbox
 * order and the table's column order are one list.
 *
 * @param props The columns, the selection and the ids' prefix.
 * @return The picker row.
 */
export default function ColumnPicker( {
	columns,
	isVisible,
	onToggle,
	idPrefix = 'col',
}: {
	/**
	 * The canonical column map. Its entries also carry the `width` and
	 * `className` that lay the table out; the picker reads only `label` and
	 * `tooltip`.
	 */
	columns: Record< string, Pick< Column, 'label' | 'tooltip' > >;
	/** Reports whether a column is drawn. */
	isVisible: Picking[ 'isVisible' ];
	/** Flips a column's visibility. */
	onToggle: Picking[ 'toggleColumn' ];
	/**
	 * Prefix for the checkbox ids. Two pickers on one page would otherwise
	 * mint the same ids, and clicking one's label would toggle the other's
	 * box.
	 */
	idPrefix?: string;
} ) {
	return (
		<div className="newspack-nodes-column-picker">
			{ Object.entries( columns ).map( ( [ key, col ] ) => (
				<label
					key={ key }
					htmlFor={ `${ idPrefix }-${ key }` }
					title={ col.tooltip }
				>
					<input
						id={ `${ idPrefix }-${ key }` }
						type="checkbox"
						checked={ isVisible( key ) }
						onChange={ () => onToggle( key ) }
					/>{ ' ' }
					{ col.label }
				</label>
			) ) }
		</div>
	);
}
