/**
 * A page's views map, whose one block reads its source by name.
 */

import { useSource } from '../../../../sources';
import { isNumber, isString, shaped } from '../../../../../runtime/guards';

/** A flock's count, as `flock` answers it. */
const isFlock = shaped( { birds: isNumber } );

/**
 * A flock counted in its tree through a source.
 *
 * @param {Object} props
 * @param {Object} props.attributes Its attributes.
 * @return {import('react').ReactElement} The count.
 */
function Flock( { attributes } ) {
	const { model, loading } = useSource(
		'hihi-7841',
		{ tree: attributes.tree },
		isFlock
	);
	return (
		<p data-testid="flock">
			{ loading
				? 'counting the flock'
				: `${ model.birds } birds in ${ attributes.tree }` }
		</p>
	);
}

export const HIHI_VIEWS = {
	'hihi-7841/flock': {
		attributes: shaped( { tree: isString } ),
		View: Flock,
	},
};
