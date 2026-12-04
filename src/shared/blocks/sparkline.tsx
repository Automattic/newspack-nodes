/**
 * The sparkline block: one field of its source's model, a series of numbers
 * oldest first, null where unmeasured, drawn as a `Sparkline` named by the
 * field's declared label, under the block's title.
 */

import type { ReactElement } from 'react';
import { nullableIs, optionalIs } from '../../runtime/message';
import Sparkline from '../components/Sparkline';
import { attributesOf } from '../composition/CompositionView';
import type { BlockAttributes } from '../composition/CompositionView';
import { fieldValue, sourceBlock } from './sourceBlock';
import type { BlockRenderProps } from './sourceBlock';
import './sparkline.scss';

/** The line's box width, in pixels. */
const WIDTH = 160;

/** The line's box height, in pixels. */
const HEIGHT = 36;

/**
 * @param value A `line` field's value.
 * @return Whether it is a series of numbers, null where unmeasured.
 */
function isLine( value: unknown ): value is Array< number | null > {
	return (
		Array.isArray( value ) &&
		value.every( ( one ) => nullableIs( one, 'number' ) )
	);
}

/**
 * The block, drawing the line it names, the source's first when it names nothing.
 *
 * @param props The block's attributes (`{ source, field, title }`), the
 *              source's model and its fields, the line first.
 * @return The line under its title.
 */
function SparklineBlock( {
	attributes,
	model,
	fields: [ line ],
}: BlockRenderProps< 'line' > ): ReactElement {
	const { title } = attributesOf(
		'newspack-nodes/sparkline',
		attributes,
		( a ): a is BlockAttributes & { title?: string } =>
			optionalIs( a.title, 'string' )
	);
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
} );
