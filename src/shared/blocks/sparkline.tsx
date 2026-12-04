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

/** The line's box width, in pixels. */
const WIDTH = 160;

/** The line's box height, in pixels. */
const HEIGHT = 36;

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
	const { title } = attributes;
	return (
		<figure className="newspack-nodes-sparkline-block">
			{ title && (
				<figcaption className="newspack-nodes-stat-label">
					{ title }
				</figcaption>
			) }
			<Sparkline
				values={ fieldValue( line, model ) ?? [] }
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
