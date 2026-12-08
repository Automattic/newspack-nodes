/**
 * CompositionBlockEdit — one block in the layout editor: its View rendered
 * live with `editing: true`, so the View disables every write control it
 * holds, its Controls in the block inspector, handed its attribute schemas,
 * and a container's children through `InnerBlocks`.
 *
 * A block preview, which core renders as a second, `Disabled` block list in
 * its own iframe, shows the wrapper and a container's children alone: the
 * View's live reads carry node names unique to the page, so a second View
 * would collide with the first.
 *
 * The editor half of the composition layer: it imports
 * `@wordpress/block-editor`, so only the editor's own bundle carries it.
 */

import {
	InnerBlocks,
	InspectorControls,
	useBlockProps,
} from '@wordpress/block-editor';
import { Disabled } from '@wordpress/components';
import { useContext } from '@wordpress/element';
import type { ReactElement } from 'react';
import { attributesOf } from './CompositionView';
import type { ControlsProps, StoredBlockView } from './CompositionView';

/**
 * @param props               The block's props.
 * @param props.name          The block name a refusal of its attributes names.
 * @param props.allowedBlocks What a container admits; absent for any other block.
 * @param props.schema        Each attribute's declared schema, which the Controls read.
 * @return The block as the editor shows it.
 */
export default function CompositionBlockEdit( {
	name,
	attributes,
	setAttributes,
	view: { View, Controls, attributes: guard },
	allowedBlocks,
	schema,
}: ControlsProps & {
	name: string;
	view: StoredBlockView;
	allowedBlocks?: string[];
} ): ReactElement {
	const blockProps = useBlockProps();
	const previewing = useContext( Disabled.Context );
	const inner = allowedBlocks && (
		<InnerBlocks allowedBlocks={ allowedBlocks } />
	);
	if ( previewing ) {
		return <div { ...blockProps }>{ inner }</div>;
	}
	return (
		<div { ...blockProps }>
			{ Controls && (
				<InspectorControls>
					<Controls
						attributes={ attributes }
						setAttributes={ setAttributes }
						schema={ schema }
					/>
				</InspectorControls>
			) }
			<View
				attributes={ attributesOf( name, attributes, guard ) }
				editing
			>
				{ inner }
			</View>
		</div>
	);
}
