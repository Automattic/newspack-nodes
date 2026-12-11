/**
 * The section block: a container heading the blocks it holds with its title
 * and description, through the shared `Section`. Untitled, it holds them
 * with no heading. Its inspector edits both.
 */

import { __ } from '@wordpress/i18n';
import type { ReactNode } from 'react';
import Section from '../components/Section';
import type {
	CompositionBlockView,
	ViewProps,
} from '../composition/CompositionView';
import { settingControls } from './sourceBlock';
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

export default {
	attributes: isSectionAttributes,
	View,
	Controls: settingControls( {
		title: __( 'Title', 'newspack-nodes' ),
		description: __( 'Description', 'newspack-nodes' ),
	} ),
} satisfies CompositionBlockView< SectionAttributes >;
