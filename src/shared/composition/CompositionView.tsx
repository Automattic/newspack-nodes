/**
 * CompositionView — a layout's tree rendered read-only, each node by the View
 * its block name registers.
 *
 * Every node renders inside a boundary of its own, so a View that throws, or a
 * name that has no view, costs that node's place and leaves its siblings
 * standing. A container's View receives its children already rendered.
 *
 * This is the reader half of the composition layer: it imports neither
 * `@wordpress/block-editor` nor `@wordpress/blocks`, so a reader's page loads
 * no editor script.
 */

import { Component } from '@wordpress/element';
import type { ComponentType, ReactNode } from 'react';
import { isRecord } from '../../runtime/message';

/**
 * A block's attributes by name. Each block's schema decides their values, so
 * a reader narrows each one it reads.
 */
export type BlockAttributes = Readonly< Record< string, unknown > >;

/**
 * A block's attributes as one reader narrows them. A View that reads them
 * through this throws inside its node's boundary, which shows the refusal in
 * the block's place.
 *
 * @param  block      The block name the refusal names.
 * @param  attributes The block's attributes.
 * @param  guard      Whether they hold what the reader reads, beside it.
 * @return The attributes, narrowed.
 * @throws {TypeError} When they do not.
 */
export function attributesOf< A extends BlockAttributes >(
	block: string,
	attributes: BlockAttributes,
	guard: ( value: BlockAttributes ) => value is A
): A {
	if ( ! guard( attributes ) ) {
		throw new TypeError( `${ block }: attributes missing` );
	}
	return attributes;
}

/** One node of the tree `compositions get` answers. */
export interface CompositionNode {
	/** The block name. */
	name: string;
	/** Its attributes, laid over their defaults. */
	attributes: Record< string, unknown >;
	/** A container's children; empty otherwise. */
	inner: CompositionNode[];
}

/**
 * @param value A node of an answered tree.
 * @return Whether it, and every node under it, is a `CompositionNode`.
 */
export function isCompositionNode( value: unknown ): value is CompositionNode {
	return (
		isRecord( value ) &&
		'string' === typeof value.name &&
		isRecord( value.attributes ) &&
		Array.isArray( value.inner ) &&
		value.inner.every( isCompositionNode )
	);
}

/** What a block's View is handed. */
export interface ViewProps {
	/** The block's attributes, as its View narrows them. */
	attributes: BlockAttributes;
	/** Whether its layout is being edited. */
	editing: boolean;
	/** A container's children, rendered. */
	children?: ReactNode;
}

/** One attribute's declared JSON schema: the parts an inspector reads. */
export interface AttributeSchema {
	/** The JSON type: `boolean`, `integer`, `string`, … */
	type?: string;
	/** The values it may take, when they are a fixed set. */
	enum?: readonly string[];
	/** An integer's least value. */
	minimum?: number;
	/** An integer's greatest value. */
	maximum?: number;
	[ part: string ]: unknown;
}

/** Attribute => its declared JSON schema. */
export type AttributeSchemas = Record< string, AttributeSchema >;

/** What a block's inspector Controls are handed. */
export interface ControlsProps {
	/** The block's attributes. */
	attributes: BlockAttributes;
	/** Writes attributes. */
	setAttributes: ( next: Record< string, unknown > ) => void;
	/** Each attribute's declared schema. */
	schema: AttributeSchemas;
}

/**
 * What a block registers: the View a page renders and, for the editor, the
 * Controls its inspector holds.
 */
export interface CompositionBlockView {
	/** The block's rendering. */
	View: ComponentType< ViewProps >;
	/** Its inspector controls, handed each attribute's declared schema. */
	Controls?: ComponentType< ControlsProps >;
}

/** Block name => its View and Controls. */
export type CompositionViews = Record< string, CompositionBlockView >;

/** Renders a refusal in a node's place. */
type RenderError = ( error: Error ) => ReactNode;

/** What a boundary is handed. */
interface BoundaryProps {
	node: CompositionNode;
	renderError: RenderError;
	children?: ReactNode;
}

/** What a boundary keeps. */
interface BoundaryState {
	node?: CompositionNode;
	error: Error | null;
}

/**
 * Renders `renderError( error )` in place of a node whose View throws, until
 * the boundary is handed another node.
 */
class NodeBoundary extends Component< BoundaryProps, BoundaryState > {
	/**
	 * @param props The boundary's props.
	 */
	constructor( props: BoundaryProps ) {
		super( props );
		this.state = { node: props.node, error: null };
	}

	/**
	 * A new node object is a new chance to render.
	 *
	 * @param props The boundary's props.
	 * @param state Its state.
	 * @return The reset state, or null to keep it.
	 */
	static getDerivedStateFromProps(
		props: BoundaryProps,
		state: BoundaryState
	): BoundaryState | null {
		return props.node === state.node
			? null
			: { node: props.node, error: null };
	}

	/**
	 * @param error What the View threw.
	 * @return The state that renders it.
	 */
	static getDerivedStateFromError( error: Error ): BoundaryState {
		return { error };
	}

	/**
	 * @return The node, or the refusal in its place.
	 */
	render(): ReactNode {
		return this.state.error
			? this.props.renderError( this.state.error )
			: this.props.children;
	}
}

/** What a tree renders with. */
interface TreeProps {
	views: CompositionViews;
	renderError: RenderError;
}

/**
 * One node, by its View, its children rendered for a container.
 *
 * @param props The node, the views and the refusal.
 * @return The rendered node.
 */
function CompositionNodeView( {
	node,
	views,
	renderError,
}: TreeProps & { node: CompositionNode } ): ReactNode {
	if ( ! Object.hasOwn( views, node.name ) ) {
		return renderError( new Error( `${ node.name } has no view` ) );
	}
	const { View } = views[ node.name ];
	return (
		<View attributes={ node.attributes } editing={ false }>
			<CompositionView
				blocks={ node.inner }
				views={ views }
				renderError={ renderError }
			/>
		</View>
	);
}

/**
 * Renders a layout's tree.
 *
 * @param props The tree, the views and the refusal.
 * @return The layout.
 */
export default function CompositionView( {
	blocks,
	views,
	renderError,
}: TreeProps & { blocks: CompositionNode[] } ): ReactNode {
	return blocks.map( ( node, index ) => (
		<NodeBoundary
			key={ `${ index }:${ node.name }` }
			node={ node }
			renderError={ renderError }
		>
			<CompositionNodeView
				node={ node }
				views={ views }
				renderError={ renderError }
			/>
		</NodeBoundary>
	) );
}
