/**
 * The section block: a container heading the blocks it holds with its title
 * and description, through the shared `Section`. Untitled, it holds them
 * with no heading. Its inspector edits both.
 */

import type { ReactElement, ReactNode } from 'react';
import Section from '../components/Section';
import type { ControlsProps, ViewProps } from '../composition/CompositionView';
import { SettingControls } from './sourceBlock';

/**
 * @param props The section's attributes (`{ title, description }`) and its
 *              blocks, rendered.
 * @return The section.
 */
function View( { attributes, children }: ViewProps ): ReactNode {
	const { title, description } = attributes;
	return title ? (
		<Section heading={ title } description={ description || undefined }>
			{ children }
		</Section>
	) : (
		children
	);
}

/**
 * @param props The section's attributes (`{ title, description }`), their
 *              writer and their schemas.
 * @return The controls.
 */
function Controls( {
	attributes,
	setAttributes,
	schema,
}: ControlsProps ): ReactElement {
	return (
		<SettingControls
			names={ [ 'title', 'description' ] }
			attributes={ attributes }
			setAttributes={ setAttributes }
			schema={ schema }
		/>
	);
}

export default { View, Controls };
