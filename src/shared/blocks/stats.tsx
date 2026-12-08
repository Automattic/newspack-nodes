/**
 * The stats block: a row of tiles, each one field of its source's model as a
 * big value over its declared label, the field's declared dashicon before
 * the label and its declared description beneath. `StatTile` and
 * `StatTiles` are the one tile and row every stat strip on a dashboard
 * draws, the block's and a page's own alike.
 *
 * A tile wears the shared card surface and the shared stat-tile role, and
 * its own class brings only geometry; `nodes-card--<id>` names a tile for a
 * page's stylesheet and its tests.
 */

import type { CSSProperties, ReactElement, ReactNode } from 'react';
import { isNumber, isString, optional, shaped } from '../../runtime/guards';
import { sourceDeclaration } from '../sources';
import { display, fieldValue, sourceBlock } from './sourceBlock';
import type { BlockRenderProps } from './sourceBlock';
import './stats.scss';

/**
 * One tile: a big value over a muted label, the label led by a dashicon and
 * followed by a muted description where the caller names them.
 *
 * @param props The tile's name, value, label and extras.
 * @return The tile.
 */
export function StatTile( {
	id,
	value,
	label,
	icon,
	description,
	className = '',
}: {
	/** Names the tile's `nodes-card--<id>` modifier. */
	id: string;
	/** The value, already formatted. */
	value: ReactNode;
	/** The caption beneath it. */
	label: string;
	/** A dashicon slug, drawn before the label. */
	icon?: string;
	/** One muted line beneath the label. */
	description?: string;
	/** A class beside the tile's own. */
	className?: string;
} ): ReactElement {
	return (
		<div
			className={ `newspack-nodes-card newspack-nodes-stat-tile nodes-card nodes-card--${ id } ${ className }`.trim() }
		>
			<span className="newspack-nodes-stat-value nodes-card__value">
				{ value }
			</span>
			<span className="newspack-nodes-stat-label nodes-card__label">
				{ icon && (
					<span
						className={ `newspack-nodes-stat-icon dashicons dashicons-${ icon }` }
						aria-hidden="true"
					/>
				) }
				{ label }
			</span>
			{ description && (
				<span className="newspack-nodes-stat-description newspack-nodes-status is-muted">
					{ description }
				</span>
			) }
		</div>
	);
}

/**
 * The row the tiles stand in, the shared stats grid: wrapping as they fit,
 * or a grid of `columns`, its hover title naming what the row shows.
 *
 * @param props The row's tiles and layout.
 * @return The row.
 */
export function StatTiles( {
	columns = 0,
	caption = null,
	children,
}: {
	/** Tiles per row; 0 wraps them as they fit. */
	columns?: number;
	/** What the row shows, as its hover title. */
	caption?: string | null;
	/** The tiles. */
	children: ReactNode;
} ): ReactElement {
	return (
		<div
			title={ caption ?? undefined }
			className={ `newspack-nodes-stats-grid nodes-cards${
				columns ? '' : ' is-flow'
			}` }
			style={
				columns
					? ( {
							'--newspack-nodes-stat-columns': columns,
					  } as CSSProperties )
					: undefined
			}
		>
			{ children }
		</div>
	);
}

/**
 * The block: a tile per figure it names, every declared figure when it
 * names nothing, each wearing the modifier its field names for its value
 * and the icon and description its field declares,
 * less a figure its field declares not shown, under the caption its source
 * names for the model.
 *
 * @param props The block's attributes (`{ source, fields, columns }`), the
 *              source's model and the figures shown.
 * @return The tiles.
 */
function Stats( {
	attributes: { columns, source },
	model,
	fields,
}: BlockRenderProps< 'value', StatsAttributes > ): ReactElement {
	return (
		<StatTiles
			columns={ columns }
			caption={
				null === model
					? null
					: sourceDeclaration( source ).caption?.( model ) ?? null
			}
		>
			{ fields.map( ( field, place ) => {
				const value = fieldValue( field, model );
				const modifier = model ? field.modifier?.( value ) : undefined;
				return (
					<StatTile
						key={ `${ field.key }:${ place }` }
						id={ field.key }
						className={
							undefined === modifier
								? ''
								: `nodes-card--${ modifier }`
						}
						label={ field.label }
						icon={ field.icon }
						description={ field.description }
						value={ model ? display( field, value ) : '' }
					/>
				);
			} ) }
		</StatTiles>
	);
}

/** The stats block's attributes. */
type StatsAttributes = { source: string; columns?: number };

export default sourceBlock( Stats, {
	kind: 'value',
	list: 'fields',
	settings: [ 'columns' ],
	attributes: shaped< StatsAttributes >( {
		source: isString,
		columns: optional( isNumber ),
	} ),
} );
