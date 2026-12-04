/**
 * What a block on a composed page reads besides its attributes: the page it
 * stands on, which the consumer shapes and the substrate never reads past
 * `canTune`, `onRestored`, `group` and `operator`; and whether its layout is
 * being edited, in which case every write control the block holds is inert,
 * so editing a layout writes nothing else. `providedViews()` hands each View's
 * `editing` prop to that context.
 */

import { createContext, useContext } from '@wordpress/element';
import type { ComponentType, ReactElement, ReactNode } from 'react';
import type { CompositionViews, ViewProps } from '../CompositionView';
import type { CompositionAnswer } from '../useComposition';

/**
 * The page a composed layout stands on: the consumer's own object, carrying
 * at least the first three.
 */
export interface ComposedPageValue {
	/** The surface the page's commands are sent for. */
	group: string;
	/** Whether the reader may curate the layout. */
	canTune: boolean;
	/** Takes the default a curator's restore answers. */
	onRestored: ( layout: CompositionAnswer ) => void;
	/** Whether the reader may read a refusal's own words, which each `Unread` on the page shows. */
	operator?: boolean;
	/** The page header's slot, as `HeaderSlot` reads one, which `ComposedPageFrame` offers its blocks. */
	headerSlot?: Element | null;
	/** A control the page hands each source's log-stream block, by source. */
	sourceControls?: Record< string, ReactNode >;
}

/** Does nothing, as a write control does while its layout is edited. */
const nothing = () => {};

export const ComposedPage = createContext< ComposedPageValue | null >( null );

/**
 * Whether the block a control stands in is being edited, as the substrate
 * handed its View `editing`.
 */
export const Editing = createContext( false );

/**
 * The page the block this stands in stands on.
 *
 * @return The consumer's page object.
 * @throws {Error} When the block stands outside every `ComposedPage`.
 */
export function usePage(): ComposedPageValue {
	const page = useContext( ComposedPage );
	if ( null === page ) {
		throw new Error( 'usePage() outside a ComposedPage' );
	}
	return page;
}

/**
 * Whether the block this stands in is being edited.
 *
 * @return Whether it is.
 */
export const useEditing = (): boolean => useContext( Editing );

/**
 * A write control's props: `onClick` while the layout is read, and while it
 * is edited `aria-disabled` with a click that does nothing, so the control
 * keeps its place and focus.
 *
 * @param onClick The write.
 * @return The control's props.
 */
export function useWriteControl( onClick: () => void ): {
	onClick: () => void;
	'aria-disabled'?: true;
} {
	return useEditing()
		? { 'aria-disabled': true, onClick: nothing }
		: { onClick };
}

/** A block's View. */
type View = ComponentType< ViewProps >;

/**
 * Each View's provided wrapper, so one View always yields one component and
 * its blocks stay mounted whatever map carries it.
 */
const PROVIDED = new WeakMap< View, View >();

/**
 * A View that provides its `editing` prop as `Editing`.
 *
 * @param View A block's View.
 * @return The View, provided.
 */
function provided( View: View ): View {
	let Provided = PROVIDED.get( View );
	if ( ! Provided ) {
		/**
		 * @param props The View's props.
		 * @return The block.
		 */
		Provided = ( props: ViewProps ): ReactElement => (
			<Editing.Provider value={ props.editing }>
				<View { ...props } />
			</Editing.Provider>
		);
		PROVIDED.set( View, Provided );
	}
	return Provided;
}

/**
 * Each view with a View that provides its `editing` prop as `Editing`, so a
 * write control any depth inside reads it through `useWriteControl()`.
 *
 * @param views Block name => view.
 * @return The same views, provided.
 */
export function providedViews( views: CompositionViews ): CompositionViews {
	return Object.fromEntries(
		Object.entries( views ).map( ( [ name, view ] ) => [
			name,
			{ ...view, View: provided( view.View ) },
		] )
	);
}
