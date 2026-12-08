/**
 * The table block: its source's model, a list of rows each keyed by the field
 * its source names as `rowKey`, else by its `id`,
 * as a `DataViewsList` table whose columns are the fields it names, every
 * declared field when it names nothing, each headed by its declared label. The reader
 * sorts and pages it in the page, from the sort and page size its
 * attributes give; that view is the reader's own and writes nothing.
 */

import { useMemo, useState } from '@wordpress/element';
import { filterSortAndPaginate } from '@wordpress/dataviews';
import type { Field, View } from '@wordpress/dataviews';
import { __ } from '@wordpress/i18n';
import type { ComponentType, ReactElement } from 'react';
import DataViewsList from '../components/DataViewsList';
import Section from '../components/Section';
import { sourceDeclaration, stableJson } from '../sources';
import { display, sourceBlock } from './sourceBlock';
import type { BlockField, BlockRenderProps } from './sourceBlock';
import {
	anyValue,
	arrayOf,
	isNumber,
	isString,
	nullable,
	oneOf,
	optional,
	recordOf,
	shaped,
} from '../../runtime/guards';

/** One row of the source's model, its values by field key. */
type Row = Readonly< Record< string, unknown > >;

/** The attributes the table reads. */
type TableAttributes = {
	source: string;
	sort: { field: string; direction: 'asc' | 'desc' };
	perPage: number;
	title?: string;
};

/** Whether the source's model is a list of rows, or none yet. */
const isRowList = nullable( arrayOf( recordOf( anyValue ) ) );

/**
 * The DataViews field for one of the block's fields.
 *
 * @param field The field.
 * @return The DataViews field.
 */
const dataViewsField = (
	field: BlockField< 'rows' >
): Field< Row > & { render: ComponentType< { item: Row } > } => ( {
	id: field.key,
	label: field.label,
	enableHiding: false,
	getValue: ( { item } ) => item[ field.key ],
	render: ( { item }: { item: Row } ) => display( field, item[ field.key ] ),
} );

/**
 * The block: its rows, read afresh whenever the sort or the page size its
 * attributes give moves, since those seed the reader's own view.
 *
 * @param props The block's attributes (`{ source, columns, sort, perPage,
 *              title }`), its rows and its columns.
 * @return The table.
 */
function Table( {
	attributes,
	model,
	fields,
}: BlockRenderProps< 'rows', TableAttributes > ): ReactElement {
	const { sort, perPage } = attributes;
	return (
		<Rows
			key={ stableJson( { sort, perPage } ) }
			attributes={ attributes }
			model={ model }
			fields={ fields }
		/>
	);
}

/**
 * The table the reader sorts and pages.
 *
 * @param props The block's attributes, its rows (null for none) and its
 *              columns.
 * @return The table.
 */
function Rows( {
	attributes: { sort, perPage, title, source },
	model,
	fields: named,
}: BlockRenderProps< 'rows', TableAttributes > ): ReactElement {
	if ( ! isRowList( model ) ) {
		throw new TypeError( `table: ${ source } rows missing` );
	}
	const fields = useMemo( () => named.map( dataViewsField ), [ named ] );
	const { rowKey } = sourceDeclaration( source );
	const getItemId = useMemo(
		() =>
			rowKey ? ( item: Row ) => String( item[ rowKey ] ) : undefined,
		[ rowKey ]
	);
	const [ view, setView ] = useState< View >( () => ( {
		type: 'table',
		page: 1,
		perPage,
		fields: [],
		...( sort.field ? { sort } : {} ),
	} ) );
	const { data, paginationInfo } = useMemo(
		() => filterSortAndPaginate( model ?? [], view, fields ),
		[ model, view, fields ]
	);
	const table = (
		<DataViewsList
			items={ data }
			view={ view }
			onChangeView={ setView }
			layout="table"
			empty={ __( 'Nothing to show yet.', 'newspack-nodes' ) }
			paginationInfo={ paginationInfo }
			render={ fields[ 0 ].render }
			fields={ fields }
			columns={ fields.map( ( field ) => field.id ) }
			getItemId={ getItemId }
		/>
	);
	return title ? <Section heading={ title }>{ table }</Section> : table;
}

export default sourceBlock( Table, {
	kind: 'rows',
	list: 'columns',
	settings: [ 'title', 'perPage' ],
	attributes: shaped< TableAttributes >( {
		source: isString,
		sort: shaped( {
			field: isString,
			direction: oneOf( 'asc', 'desc' ),
		} ),
		perPage: isNumber,
		title: optional( isString ),
	} ),
} );
