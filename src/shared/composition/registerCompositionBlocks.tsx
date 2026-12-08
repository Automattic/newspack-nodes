/**
 * registerCompositionBlocks — a consumer's blocks registered in the browser
 * alone, from the schemas `Composition::editor()` localized, so no post, site
 * or widget editor ever offers one.
 *
 * Every block is dynamic: its edit renders its View live and its save renders
 * nothing, because the server stores and reads the delimiters alone. The core
 * blocks every context admits register as core registers them, so they are
 * passed over here. Editor features that would write an attribute the schema
 * does not declare are switched off (`UNKEPT_SUPPORTS`), since the server
 * refuses one, and so is saving a block as a synced pattern, which would swap
 * the block for a core/block.
 *
 * The editor half of the composition layer.
 */

import { registerBlockType } from '@wordpress/blocks';
import CompositionBlockEdit from './CompositionBlockEdit';
import { UNKEPT_SUPPORTS } from './confineCanvas';
import type {
	AttributeSchemas,
	CompositionViews,
	ControlsProps,
} from './CompositionView';

/** One block as `Composition::schemas()` declares it. */
export interface CompositionSchema {
	/** The inserter's name for it. */
	title: string;
	/** Attribute => JSON schema with a default. */
	attributes: AttributeSchemas;
	/** It holds blocks, and stands only at the top, in a column or in a group. */
	container: boolean;
	/** False when it stands once. */
	multiple: boolean;
	/** A core block, which core registers. */
	core?: boolean;
	/** The tag a core block's text is written in, null for one that holds none. */
	text?: string | null;
}

/** Block name => its schema. */
export type CompositionSchemas = Record< string, CompositionSchema >;

/** A dynamic block writes no markup of its own. */
const SAVES_NOTHING = () => null;

/**
 * Refuse a name one map carries and the other does not.
 *
 * @param  from    The map whose names are checked.
 * @param  against The map that must carry each.
 * @param  missing What the absence is called.
 * @throws {Error} Naming the first unmatched name.
 */
function pairUp(
	from: Record< string, unknown >,
	against: Record< string, unknown >,
	missing: string
): void {
	const unmatched = Object.keys( from ).find(
		( name ) => ! Object.hasOwn( against, name )
	);
	if ( undefined !== unmatched ) {
		throw new Error( `${ unmatched } has no ${ missing }` );
	}
}

/**
 * Register each schema but a core block's with its view, a container
 * admitting every block but a container.
 *
 * @param  schemas Block name => schema.
 * @param  views   Block name => View and Controls.
 * @throws {Error} Before registering anything, naming a schema without a view or a view without a schema.
 */
export function registerCompositionBlocks(
	schemas: CompositionSchemas,
	views: CompositionViews
): void {
	const own = Object.fromEntries(
		Object.entries( schemas ).filter( ( [ , schema ] ) => ! schema.core )
	);
	pairUp( own, views, 'view' );
	pairUp( views, own, 'schema' );
	const leaves = Object.keys( schemas ).filter(
		( name ) => ! schemas[ name ].container
	);
	for ( const [ name, schema ] of Object.entries( own ) ) {
		const view = views[ name ];
		const allowedBlocks = schema.container ? leaves : undefined;
		registerBlockType( name, {
			apiVersion: 3,
			title: schema.title,
			category: 'widgets',
			attributes: schema.attributes,
			supports: { multiple: schema.multiple, ...UNKEPT_SUPPORTS },
			edit: ( props: Omit< ControlsProps, 'schema' > ) => (
				<CompositionBlockEdit
					{ ...props }
					name={ name }
					view={ view }
					allowedBlocks={ allowedBlocks }
					schema={ schema.attributes }
				/>
			),
			save: SAVES_NOTHING,
		} );
	}
}
