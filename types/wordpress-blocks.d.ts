/**
 * The members of `@wordpress/blocks` the composition layer uses.
 *
 * The package ships no declaration its `package.json` names, so tsc reads it
 * as an untyped module. Each member here carries the arguments its source
 * reads, as `src/` passes them; nothing else of the package is declared, so
 * an import of any other member fails the check.
 */

declare module '@wordpress/blocks' {
	import type { ComponentType } from 'react';

	/** A block in the editor's store. */
	export interface Block {
		clientId: string;
		name: string;
		isValid: boolean;
		attributes: Record< string, unknown >;
		innerBlocks: Block[];
	}

	/**
	 * A block node as a parser answers one. `serializeRawBlock()` reads these
	 * four fields alone, each of the last three defaulting to empty.
	 */
	export interface RawBlock {
		blockName: string | null;
		attrs?: Record< string, unknown >;
		innerBlocks?: RawBlock[];
		/** HTML fragments, with a null where each inner block goes. */
		innerContent?: Array< string | null >;
	}

	/** What a registered block's `edit` is handed. */
	export interface BlockEditProps {
		attributes: Record< string, unknown >;
		setAttributes: ( next: Record< string, unknown > ) => void;
	}

	/** A new block, its attributes laid over the type's defaults. */
	export function createBlock(
		name: string,
		attributes?: Record< string, unknown >,
		innerBlocks?: Block[]
	): Block;

	/** A block node as block markup, its delimiters around its content. */
	export function serializeRawBlock(
		rawBlock: RawBlock,
		options?: { isCommentDelimited?: boolean }
	): string;

	/**
	 * Registers a block type by name; the registered type, or undefined
	 * when the name or the settings are refused.
	 */
	export function registerBlockType(
		name: string,
		settings: {
			apiVersion?: number;
			title: string;
			category: string;
			attributes?: Record< string, unknown >;
			supports?: Readonly< Record< string, unknown > >;
			edit: ComponentType< BlockEditProps >;
			save: ComponentType;
		}
	): unknown;
}
