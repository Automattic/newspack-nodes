/**
 * A composed page's layout editor, mounted in one call from what
 * `Composition::editor()` localized: the context's blocks registered against
 * the consumer's views, core's blocks left to core and confined to what a
 * layout keeps (`confineCanvas()`), each View providing `editing` to the
 * write controls it holds; then the context's editor for the page's slot,
 * standing inside the consumer's providers and sending for the group of the
 * `ComposedPage` they provide, under a `PageStateProvider` and a
 * `SourcesProvider` the blocks and the preview read their page state and
 * sources through. A bundle reads only the sources and page state its own
 * modules declare, so a page's `registerSource()` and `definePageState()`
 * declarations live in a module both its reader and its editor entries
 * import, such as its views map.
 *
 * The editor half of the composition layer: only a consumer's editor bundle
 * imports it, so `page/index.ts` does not export it.
 */

import CompositionEditor from '../CompositionEditor';
import { confineCanvas } from '../confineCanvas';
import { registerCompositionEditor } from '../editorRegistry';
import { registerCompositionBlocks } from '../registerCompositionBlocks';
import { SourcesProvider } from '../../sources';
import { PageStateProvider } from './pageState';
import { providedViews, usePage } from './pageContext';
import type { ReactElement } from 'react';
import type { CompositionPattern } from '../CompositionEditor';
import type { CompositionViews } from '../CompositionView';
import type { WpWindow } from '../confineCanvas';
import type { SlotProps } from '../editorRegistry';
import type { CompositionSchemas } from '../registerCompositionBlocks';
import { anyValue } from '../../../runtime/guards';

/** What `Composition::editor()` localizes as `NewspackNodesComposition`. */
export interface LocalizedComposition {
	/** The context edited. */
	context: string;
	/** Block name => schema, the admitted ones included. */
	blocks: CompositionSchemas;
	/** The layouts it offers to start from. */
	patterns: CompositionPattern[];
	/** The elements a text block keeps. */
	inline: string[];
}

/** The page's window, carrying what `Composition::editor()` localized. */
export type CompositionWindow = Window & {
	NewspackNodesComposition?: LocalizedComposition;
};

/** What the blocks preview with, handed the slot's props. */
type SlotPreview< S extends SlotProps > = ( props: S ) => ReactElement | null;

/**
 * How the editor stands on the page, for a slot that hands it `S`. Nothing
 * checks `S` against what the slot renders it with: the page vouches for it.
 */
export interface ComposedEditorOptions< S extends SlotProps = SlotProps > {
	/** The editor's heading, in the consumer's words. */
	heading: string;
	/** The consumer's providers, a `ComposedPage` among them unless the page provides one, handed the slot's props. */
	wrap?: ( children: ReactElement, props: S ) => ReactElement;
	/** What the blocks preview with, a component under `wrap` handed the slot's props. */
	preview?: SlotPreview< S > | null;
}

/**
 * The editor under the consumer's providers.
 *
 * @param props         The editor's props.
 * @param props.Preview What the blocks preview with, handed the slot's props.
 * @param props.slot    The slot's props, `onDone` and `onDirty` among them.
 * @return The editor.
 */
function PageEditor< S extends SlotProps >( {
	localized: { context, blocks, patterns, inline },
	heading,
	Preview,
	slot,
}: {
	localized: LocalizedComposition;
	heading: string;
	Preview: SlotPreview< S > | null;
	slot: S;
} ): ReactElement {
	const { group } = usePage( anyValue );
	return (
		<CompositionEditor
			group={ group }
			context={ context }
			heading={ heading }
			schemas={ blocks }
			patterns={ patterns }
			inline={ inline }
			preview={ Preview && <Preview { ...slot } /> }
			onDone={ slot.onDone }
			onDirty={ slot.onDirty }
		/>
	);
}

/**
 * Register the localized context's blocks against `views`, then its editor
 * for the page's slot.
 *
 * @param  localized What `Composition::editor()` localized.
 * @param  views     Every block's view; those the context does not admit are passed over.
 * @param  options   How the editor stands on the page.
 * @throws {Error} Naming a localized block with no view.
 */
export function mountComposedEditor< S extends SlotProps = SlotProps >(
	localized: LocalizedComposition,
	views: CompositionViews,
	{
		heading,
		wrap = ( children ) => children,
		preview = null,
	}: ComposedEditorOptions< S >
): void {
	const { context, blocks, inline } = localized;
	confineCanvas(
		( window as WpWindow ).wp,
		Object.keys( blocks ).filter( ( name ) => blocks[ name ].core ),
		inline
	);
	const admitted = Object.entries( providedViews( views ) ).filter(
		( [ name ] ) => Object.hasOwn( blocks, name )
	);
	registerCompositionBlocks( blocks, Object.fromEntries( admitted ) );
	registerCompositionEditor< S >( context, ( slot ) => (
		<PageStateProvider>
			<SourcesProvider>
				{ wrap(
					<PageEditor
						localized={ localized }
						heading={ heading }
						Preview={ preview }
						slot={ slot }
					/>,
					slot
				) }
			</SourcesProvider>
		</PageStateProvider>
	) );
}
