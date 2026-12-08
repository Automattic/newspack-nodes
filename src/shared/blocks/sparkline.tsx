/**
 * The sparkline block: one field of its source's model, a series of numbers
 * oldest first, null where unmeasured, drawn as a `Sparkline` named by the
 * field's declared label, under the block's title.
 */

import type { ReactElement } from 'react';
import Sparkline from '../components/Sparkline';
import { fieldValue, sourceBlock } from './sourceBlock';
import type { BlockRenderProps } from './sourceBlock';
import './sparkline.scss';
import {
	arrayOf,
	isNumber,
	isString,
	nullable,
	optional,
	shaped,
} from '../../runtime/guards';

/** The line's box width, in pixels. */
const WIDTH = 160;

/** The line's box height, in pixels. */
const HEIGHT = 36;

/** Whether a `line` field's value is numbers, null where unmeasured. */
const isLine = arrayOf( nullable( isNumber ) );

/** The sparkline block's attributes. */
type SparklineAttributes = { source: string; title?: string };

/**
 * The block, drawing the line it names, the source's first when it names nothing.
 *
 * @param props The block's attributes (`{ source, field, title }`), the
 *              source's model and its fields, the line first.
 * @return The line under its title.
 */
function SparklineBlock( {
	attributes: { title },
	model,
	fields: [ line ],
}: BlockRenderProps< 'line', SparklineAttributes > ): ReactElement {
	const values = fieldValue( line, model ) ?? [];
	if ( ! isLine( values ) ) {
		throw new TypeError( `sparkline: ${ line.key } line missing` );
	}
	return (
		<figure className="newspack-nodes-sparkline-block">
			{ title && (
				<figcaption className="newspack-nodes-stat-label">
					{ title }
				</figcaption>
			) }
			<Sparkline
				values={ values }
				width={ WIDTH }
				height={ HEIGHT }
				label={ line.label }
			/>
		</figure>
	);
}

export default sourceBlock( SparklineBlock, {
	kind: 'line',
	list: 'field',
	settings: [ 'title' ],
	attributes: shaped< SparklineAttributes >( {
		source: isString,
		title: optional( isString ),
	} ),
} );
