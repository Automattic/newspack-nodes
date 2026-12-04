/**
 * CompositionEditor — a context's layout in the block editor, on the page it
 * lays out.
 *
 * It edits a fresh `compositions get`, never the page's own copy, which
 * another editor's save may have outdated. The canvas admits the context's
 * blocks and the core blocks every context admits, and offers only what a
 * layout keeps (`CANVAS_FEATURES`, and an indented list item refused); a
 * 320 px inspector holds the selected block's Controls; the heading row
 * carries the page's `preview`, a "Start from" picker of the
 * context's patterns where it offers any, and the three ways out. A pattern
 * replaces the canvas unsaved, asking first when a change is pending; Restore
 * default always asks. While a change is pending, leaving the whole page
 * raises the browser's own prompt (`useLeaveGuard`), until a write lands.
 *
 * `onDone( answer, verb )` hands the page the layout it renders next and the
 * write that produced it: `save` or `restore`, or null for Cancel and Back,
 * whose answer is the fresh read, or null where the editor read none. The
 * page shows the "Layout saved." snackbar for a `save`, because the editor
 * is gone by then.
 *
 * Below EDITOR_MIN_PX the editor stays mounted and shows a notice in place
 * of its canvas, so a narrow spell keeps the edits.
 *
 * The editor half of the composition layer: the page builds it into a bundle
 * of its own, which `Composition::editor()` enqueues for a `tune` caller, and
 * reaches it through `CompositionEditSlot`.
 */

import { BlockInspector, Inserter } from '@wordpress/block-editor';
import { createBlock, serializeRawBlock } from '@wordpress/blocks';
import { Notice, SelectControl, Spinner } from '@wordpress/components';
import { useEffect, useMemo, useRef, useState } from '@wordpress/element';
import { __ } from '@wordpress/i18n';
import BlockCanvas from '../components/BlockCanvas';
import { Confirm } from '../components/Modal';
import { useLeaveGuard } from '../hooks/useLeaveGuard';
import { useWidthBelow } from '../hooks/useNarrow';
import { primaryButtonClass } from '../utils/buttonClass';
import { CANVAS_FEATURES, sweepFormats } from './confineCanvas';
import { useComposition } from './useComposition';
import './CompositionEditor.scss';
import type { Block } from '@wordpress/blocks';
import type { ReactElement, ReactNode } from 'react';
import type { CanvasSelection } from '../components/BlockCanvas';
import type { WpWindow } from './confineCanvas';
import type { CompositionNode } from './CompositionView';
import type { SlotProps } from './editorRegistry';
import type { CompositionSchemas } from './registerCompositionBlocks';

/**
 * The narrowest viewport, in CSS pixels, that holds the canvas beside its
 * inspector.
 */
export const EDITOR_MIN_PX = 960;

/** A block name as `registerBlockType()` accepts one. */
const BLOCK_NAME = /[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*/g;

/** An editor block, as far as a layout reads it. */
interface EditorBlock {
	clientId: string;
	name: string;
	attributes: Record< string, unknown >;
	innerBlocks: EditorBlock[];
}

/** The raw block `serializeRawBlock()` takes, as far as a layout writes it. */
interface LayoutRawBlock {
	blockName: string;
	attrs: Record< string, unknown >;
	innerBlocks: LayoutRawBlock[];
	innerContent: Array< string | null >;
}

/**
 * An editor block as the raw block `serializeRawBlock()` writes: the
 * attributes its schema declares, less any that holds its declared default,
 * which the server lays back, so a canvas that writes a default the layout
 * left out writes nothing new; a container's children in its content,
 * which a `save: () => null` block's own markup would drop, and a core
 * block's text in the tag its schema names. The server writes every core
 * element itself, so none is written here.
 *
 * @param block   An editor block.
 * @param schemas Block name => schema.
 * @return The raw block.
 */
function rawBlock(
	{ name, attributes, innerBlocks }: EditorBlock,
	schemas: CompositionSchemas
): LayoutRawBlock {
	const { attributes: declared, text } = schemas[ name ];
	const content = attributes.content ?? '';
	return {
		blockName: name,
		attrs: Object.fromEntries(
			Object.entries( attributes ).filter(
				( [ key, value ] ) =>
					Object.hasOwn( declared, key ) &&
					undefined !== value &&
					JSON.stringify( value ) !==
						JSON.stringify( declared[ key ].default )
			)
		),
		innerBlocks: innerBlocks.map( ( inner ) => rawBlock( inner, schemas ) ),
		innerContent: text
			? [ `<${ text }>${ String( content ) }</${ text }>` ]
			: innerBlocks.map( () => null ),
	};
}

/**
 * Editor blocks as the layout markup `compositions save` takes: delimiters
 * and their escaped JSON attributes, and a core block's text.
 *
 * @param blocks  The editor's blocks.
 * @param schemas Block name => schema.
 * @return The markup.
 */
export function serializeLayout(
	blocks: EditorBlock[],
	schemas: CompositionSchemas
): string {
	return blocks
		.map( ( block ) => serializeRawBlock( rawBlock( block, schemas ) ) )
		.join( '' );
}

/**
 * A layout's tree as editor blocks.
 *
 * @param node One node.
 * @return Its block.
 */
function toBlock( { name, attributes, inner }: CompositionNode ): Block {
	return createBlock( name, attributes, inner.map( toBlock ) );
}

/**
 * The first block, depth first, carrying `name`.
 *
 * @param blocks Editor blocks.
 * @param name   A block name.
 * @return Its client id, or null for none.
 */
function firstNamed( blocks: EditorBlock[], name: string ): string | null {
	for ( const block of blocks ) {
		if ( name === block.name ) {
			return block.clientId;
		}
		const inner = firstNamed( block.innerBlocks, name );
		if ( null !== inner ) {
			return inner;
		}
	}
	return null;
}

/**
 * The first declared block a refusal names, past the context it opens with.
 *
 * @param refusal What the server refused.
 * @param context The context refused.
 * @param schemas Block name => schema.
 * @return The block name, or null where it names none.
 */
function refusedName(
	refusal: string,
	context: string,
	schemas: CompositionSchemas
): string | null {
	const prefix = `composition ${ context }: `;
	const why = refusal.startsWith( prefix )
		? refusal.slice( prefix.length )
		: refusal;
	return (
		why
			.match( BLOCK_NAME )
			?.find( ( name ) => Object.hasOwn( schemas, name ) ) ?? null
	);
}

/**
 * Whether a list item holds a list, which an indent makes and a layout
 * refuses, because a list item is a part of its list and holds no blocks.
 *
 * @param blocks Editor blocks.
 * @return Whether one does.
 */
function indentsAListItem( blocks: EditorBlock[] ): boolean {
	return blocks.some(
		( { name, innerBlocks } ) =>
			( 'core/list-item' === name && innerBlocks.length > 0 ) ||
			indentsAListItem( innerBlocks )
	);
}

/** A pattern the context offers, as `Composition::schemas()` lists it. */
export interface CompositionPattern {
	/** Its slug. */
	name: string;
	/** The picker's name for it. */
	title: string;
	/** The layout it starts from, as the server validated it. */
	blocks: CompositionNode[];
}

/** What the layout editor is handed. */
interface CompositionEditorProps
	extends Pick< SlotProps, 'onDone' | 'onDirty' > {
	group: string;
	context: string;
	heading: string;
	schemas: CompositionSchemas;
	patterns?: CompositionPattern[];
	preview?: ReactNode;
	inline: string[];
}

/** A pending question: restore the default, or discard changes first. */
type Asking = null | 'restore' | { then: CompositionPattern | null };

/**
 * The layout editor.
 *
 * @param props            What the editor is handed.
 * @param props.group      The surface the commands are sent for.
 * @param props.context    The context edited, `<namespace>/<name>`.
 * @param props.heading    The editor's heading, in the consumer's words.
 * @param props.schemas    The blocks the context admits; pass a stable object, since a new one reselects a refused block.
 * @param [props.patterns] The layouts the context offers to start from.
 * @param [props.preview]  What the blocks preview with, beside the buttons.
 * @param props.onDone     Takes the layout the page renders next and the write behind it.
 * @param [props.onDirty]  Told whether the layout holds a change not yet saved, as that turns.
 * @param props.inline     The elements a text block keeps; every other format is unregistered as the canvas mounts.
 * @return The editor.
 */
export default function CompositionEditor( {
	group,
	context,
	heading,
	schemas,
	patterns = [],
	preview,
	onDone,
	onDirty,
	inline,
}: CompositionEditorProps ): ReactElement {
	const narrow = useWidthBelow( EDITOR_MIN_PX );
	const [ asking, setAsking ] = useState< Asking >( null );
	const [ dirty, setDirty ] = useState( false );
	const { answer, error, save, restore, refusal, writing } = useComposition(
		group,
		context,
		( written, verb ) => {
			setDirty( false );
			onDone( written, verb );
		}
	);
	const [ blocks, setBlocks ] = useState< EditorBlock[] | null >( null );
	const [ selection, setSelection ] = useState< CanvasSelection | null >(
		null
	);
	useEffect( () => {
		onDirty?.( dirty );
	}, [ dirty, onDirty ] );
	useLeaveGuard( dirty );
	const blocksRef = useRef( blocks );
	blocksRef.current = blocks;
	// The layout as read, serialized; dirty means the canvas writes otherwise.
	const stored = useRef< string | null >( null );

	useEffect( () => {
		// A format a script registered after dom-ready is swept here.
		sweepFormats( ( window as WpWindow ).wp, inline );
	}, [ inline ] );

	useEffect( () => {
		if ( answer && null === blocksRef.current ) {
			const read = answer.blocks.map( toBlock );
			stored.current = serializeLayout( read, schemas );
			setBlocks( read );
		}
	}, [ answer, schemas ] );

	useEffect( () => {
		const named = refusal ? refusedName( refusal, context, schemas ) : null;
		const current = blocksRef.current;
		const clientId =
			null !== named && current ? firstNamed( current, named ) : null;
		if ( null !== clientId && current ) {
			setSelection( {
				selectionStart: { clientId },
				selectionEnd: { clientId },
			} );
			// A fresh list resets the provider, which applies a selection.
			setBlocks( [ ...current ] );
		}
	}, [ refusal, context, schemas ] );

	const settings = useMemo(
		() => ( {
			allowedBlockTypes: Object.keys( schemas ),
			__experimentalFeatures: CANVAS_FEATURES,
		} ),
		[ schemas ]
	);
	const edit = ( next: EditorBlock[] ) => {
		if ( indentsAListItem( next ) ) {
			// A fresh list resets the provider to the layout as it stood.
			setBlocks( blocksRef.current && [ ...blocksRef.current ] );
			return;
		}
		setBlocks( next );
		setDirty( serializeLayout( next, schemas ) !== stored.current );
		setSelection( null );
	};
	const leave = () => {
		setSelection( null );
		onDone( answer, null );
	};
	const cancel = () => ( dirty ? setAsking( { then: null } ) : leave() );
	const start = ( pattern: CompositionPattern ) => {
		setAsking( null );
		edit( pattern.blocks.map( toBlock ) );
	};
	const choose = ( name: string ) => {
		const pattern = patterns.find( ( one ) => name === one.name );
		if ( ! pattern ) {
			throw new Error( `CompositionEditor: no pattern ${ name }` );
		}
		if ( dirty ) {
			setAsking( { then: pattern } );
		} else {
			start( pattern );
		}
	};

	let body: ReactElement | null = null;
	if ( narrow ) {
		body = (
			<div className="newspack-nodes-composition-editor__narrow">
				<p>
					{ __(
						'Edit the layout on a wider screen.',
						'newspack-nodes'
					) }
				</p>
				<button
					type="button"
					className="button"
					disabled={ writing }
					onClick={ cancel }
				>
					{ __( 'Back', 'newspack-nodes' ) }
				</button>
			</div>
		);
	} else if ( blocks ) {
		body = (
			<div className="newspack-nodes-composition-editor__canvas">
				<BlockCanvas
					blocks={ blocks }
					onInput={ edit }
					onChange={ edit }
					settings={ settings }
					selection={ selection }
				>
					<div className="newspack-nodes-composition-editor__inserter">
						<Inserter />
					</div>
					<aside className="newspack-nodes-composition-editor__inspector">
						<BlockInspector />
					</aside>
				</BlockCanvas>
			</div>
		);
	} else if ( ! error ) {
		body = <Spinner />;
	}

	return (
		<div className="newspack-nodes-composition-editor">
			<div className="newspack-nodes-composition-editor__header">
				<h2 className="newspack-nodes-composition-editor__heading">
					{ heading }
				</h2>
				{ preview }
				{ 0 < patterns.length && (
					<SelectControl
						__next40pxDefaultSize
						__nextHasNoMarginBottom
						label={ __( 'Start from', 'newspack-nodes' ) }
						labelPosition="side"
						value=""
						disabled={ writing }
						options={ [
							{
								value: '',
								label: __(
									'Choose a pattern',
									'newspack-nodes'
								),
								disabled: true,
							},
							...patterns.map( ( { name, title } ) => ( {
								value: name,
								label: title,
							} ) ),
						] }
						onChange={ choose }
					/>
				) }
				<button
					type="button"
					className="button"
					disabled={ writing }
					onClick={ () => setAsking( 'restore' ) }
				>
					{ __( 'Restore default', 'newspack-nodes' ) }
				</button>
				<button
					type="button"
					className="button"
					disabled={ writing }
					onClick={ cancel }
				>
					{ __( 'Cancel', 'newspack-nodes' ) }
				</button>
				<button
					type="button"
					className={ primaryButtonClass( ! blocks || writing ) }
					disabled={ ! blocks || writing }
					onClick={ () =>
						blocks && save( serializeLayout( blocks, schemas ) )
					}
				>
					{ __( 'Save layout', 'newspack-nodes' ) }
				</button>
			</div>
			{ error && (
				<Notice status="error" isDismissible={ false }>
					{ error }
				</Notice>
			) }
			{ refusal && (
				<Notice status="error" isDismissible={ false }>
					{ refusal }
				</Notice>
			) }
			{ body }
			{ null !== asking && 'restore' !== asking && (
				<Confirm
					title={ __(
						'Discard your changes to this layout?',
						'newspack-nodes'
					) }
					yes={ __( 'Discard changes', 'newspack-nodes' ) }
					no={ __( 'Keep editing', 'newspack-nodes' ) }
					onYes={ () =>
						asking.then ? start( asking.then ) : leave()
					}
					onNo={ () => setAsking( null ) }
				/>
			) }
			{ 'restore' === asking && (
				<Confirm
					title={ __(
						'Restore the default layout?',
						'newspack-nodes'
					) }
					body={ __(
						'Everyone who opens this page will see the default.',
						'newspack-nodes'
					) }
					yes={ __( 'Restore default', 'newspack-nodes' ) }
					no={ __( 'Cancel', 'newspack-nodes' ) }
					onYes={ () => {
						setAsking( null );
						restore();
					} }
					onNo={ () => setAsking( null ) }
				/>
			) }
		</div>
	);
}
