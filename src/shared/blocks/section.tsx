/**
 * The section block: a container heading the blocks it holds with its title
 * and description, through the shared `Section`. Untitled, it holds them
 * with no heading. Its inspector edits both.
 */

import type { ReactElement, ReactNode } from 'react';
import Section from '../components/Section';
import type {
	CompositionBlockView,
	ControlsProps,
	ViewProps,
} from '../composition/CompositionView';
import { SettingControls } from './sourceBlock';
import { isString, optional, shaped } from '../../runtime/guards';

/** A section's attributes. */
type SectionAttributes = { title?: string; description?: string };

/** Whether attributes are the attributes a section reads. */
const isSectionAttributes = shaped< SectionAttributes >( {
	title: optional( isString ),
	description: optional( isString ),
} );

/**
 * @param props The section's attributes (`{ title, description }`) and its
 *              blocks, rendered.
 * @return The section.
 */
function View( {
	attributes: { title, description },
	children,
}: ViewProps< SectionAttributes > ): ReactNode {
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
}: ControlsProps< Partial< SectionAttributes > > ): ReactElement {
	return (
		<SettingControls
			names={ [ 'title', 'description' ] }
			attributes={ attributes }
			setAttributes={ setAttributes }
			schema={ schema }
		/>
	);
}

export default {
	attributes: isSectionAttributes,
	View,
	Controls,
} satisfies CompositionBlockView< SectionAttributes >;
