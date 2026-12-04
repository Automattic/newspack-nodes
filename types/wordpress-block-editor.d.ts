/**
 * The members of `@wordpress/block-editor` the composition layer uses.
 *
 * The package ships no declaration its `package.json` names, so tsc reads it
 * as an untyped module. Each member here carries the props or arguments its
 * source reads, as `src/` passes them; nothing else of the package is
 * declared, so an import of any other member fails the check.
 */

declare module '@wordpress/block-editor' {
	import type {
		ComponentType,
		HTMLAttributes,
		ReactElement,
		ReactNode,
		RefCallback,
	} from 'react';

	/** One end of the editor's selection. */
	interface SelectionEdge {
		clientId: string;
		attributeKey?: string;
		offset?: number;
	}

	/**
	 * Holds a block list for the editor and hands each edit back: `onInput`
	 * for a transient one, `onChange` for one the history keeps.
	 */
	export function BlockEditorProvider< Block >( props: {
		value: Block[];
		onInput?: ( blocks: Block[] ) => void;
		onChange?: ( blocks: Block[] ) => void;
		settings?: Readonly< Record< string, unknown > >;
		/** Applied when the provider next takes `value` from outside. */
		selection?: {
			selectionStart: SelectionEdge;
			selectionEnd: SelectionEdge;
		} | null;
		children?: ReactNode;
	} ): ReactElement;

	/** The provider's blocks, rendered for editing. */
	export const BlockList: ComponentType;

	/** The block toolbar and the popovers around a selected block. */
	export const BlockTools: ComponentType< { children?: ReactNode } >;

	/** Arrow-key and tab navigation between the blocks it wraps. */
	export const WritingFlow: ComponentType< { children?: ReactNode } >;

	/** Hides the toolbar while the operator types. */
	export const ObserveTyping: ComponentType< { children?: ReactNode } >;

	/** The selected block's inspector. */
	export const BlockInspector: ComponentType;

	/** The block inserter's toggle and menu. */
	export const Inserter: ComponentType;

	/** A container block's children, limited to `allowedBlocks` when given. */
	export const InnerBlocks: ComponentType< { allowedBlocks?: string[] } >;

	/** Renders its children into the selected block's inspector. */
	export const InspectorControls: ComponentType< { children?: ReactNode } >;

	/**
	 * The props that mark an element as the current block: its id, role,
	 * class names, style and a callback ref, laid over `props`.
	 */
	export function useBlockProps(
		props?: HTMLAttributes< HTMLElement >
	): HTMLAttributes< HTMLElement > & { ref: RefCallback< HTMLElement > };
}
