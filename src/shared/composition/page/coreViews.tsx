/**
 * The core blocks every composed context admits, as a reader reads them:
 * each in the element and classes core writes, so core's `wp-block-library`
 * sheet, which the page enqueues, lays out its columns. A text block's text
 * reaches the page as the server filtered it to inline formatting, on every
 * read, so it renders as HTML. A group's layout is written as the inline
 * style core's layout engine would generate, since an admin page carries no
 * theme's global styles.
 *
 * The reader half of the composition layer: it imports no block library.
 */

import { createElement } from '@wordpress/element';
import type { CSSProperties, ReactElement } from 'react';
import { isRecord, optionalIs } from '../../../runtime/message';
import { attributesOf } from '../CompositionView';
import type {
	BlockAttributes,
	CompositionViews,
	ViewProps,
} from '../CompositionView';

/** A flex layout's `justifyContent` as CSS. */
const JUSTIFY = {
	left: 'flex-start',
	center: 'center',
	right: 'flex-end',
	'space-between': 'space-between',
	stretch: 'stretch',
};

/** A flex layout's `verticalAlignment` as CSS. */
const ALIGN = {
	top: 'flex-start',
	center: 'center',
	bottom: 'flex-end',
	stretch: 'stretch',
	'space-between': 'space-between',
};

/** A layout type whose class core spells otherwise. */
const LAYOUT_CLASS: Partial< Record< string, string > > = { default: 'flow' };

/** Core's column width for a grid that names no column count. */
const GRID_MINIMUM = '12rem';

/** A container's `layout` attribute, as far as a reader lays it out. */
interface Layout {
	type?: string;
	columnCount?: number;
	minimumColumnWidth?: string;
	justifyContent?: keyof typeof JUSTIFY;
	verticalAlignment?: keyof typeof ALIGN;
	orientation?: string;
	flexWrap?: 'wrap' | 'nowrap';
}

/**
 * @param table A lookup table.
 * @param value A value naming one of its keys, or not.
 * @return Whether it names one.
 */
function keyIn< T extends object >(
	table: T,
	value: unknown
): value is keyof T {
	return 'string' === typeof value && Object.hasOwn( table, value );
}

/**
 * @param value A container's `layout` attribute.
 * @return Whether it is absent or a `Layout`.
 */
function isLayout( value: unknown ): value is Layout | undefined {
	if ( undefined === value ) {
		return true;
	}
	if ( ! isRecord( value ) ) {
		return false;
	}
	const { justifyContent, verticalAlignment, flexWrap } = value;
	return (
		optionalIs( value.type, 'string' ) &&
		optionalIs( value.columnCount, 'number' ) &&
		optionalIs( value.minimumColumnWidth, 'string' ) &&
		( undefined === justifyContent || keyIn( JUSTIFY, justifyContent ) ) &&
		( undefined === verticalAlignment ||
			keyIn( ALIGN, verticalAlignment ) ) &&
		optionalIs( value.orientation, 'string' ) &&
		( undefined === flexWrap ||
			'wrap' === flexWrap ||
			'nowrap' === flexWrap )
	);
}

/**
 * A group's layout as the style core's layout engine gives it: a flex row
 * centres its items and wraps, a vertical one starts them at the left, and
 * a grid takes its column count or fills with columns of its minimum width.
 *
 * @param layout The group's `layout` attribute.
 * @return The style, or none for a stacked group.
 */
function layoutStyle( layout: Layout | undefined ): CSSProperties | undefined {
	if ( 'grid' === layout?.type ) {
		return {
			display: 'grid',
			gridTemplateColumns: layout.columnCount
				? `repeat(${ layout.columnCount }, minmax(0, 1fr))`
				: `repeat(auto-fill, minmax(min(${
						layout.minimumColumnWidth ?? GRID_MINIMUM
				  }, 100%), 1fr))`,
		};
	}
	if ( 'flex' !== layout?.type ) {
		return undefined;
	}
	const justify = layout.justifyContent
		? JUSTIFY[ layout.justifyContent ]
		: undefined;
	const align = layout.verticalAlignment
		? ALIGN[ layout.verticalAlignment ]
		: undefined;
	return 'vertical' === layout.orientation
		? {
				display: 'flex',
				flexDirection: 'column',
				alignItems: justify ?? 'flex-start',
				justifyContent: align,
		  }
		: {
				display: 'flex',
				flexDirection: 'row',
				flexWrap: layout.flexWrap ?? 'wrap',
				justifyContent: justify,
				alignItems: align ?? 'center',
		  };
}

/**
 * A text block's element holding its filtered text.
 *
 * @param props         The element, its class and writing direction, and its text.
 * @param props.content The text, as the server filtered it.
 * @return The element.
 */
function Text( {
	tag,
	className,
	dir,
	content,
}: {
	tag: string;
	className?: string;
	dir?: string;
	content: string;
} ): ReactElement {
	// The server filters the text to inline formatting on every read.
	return createElement( tag, {
		className,
		dir,
		dangerouslySetInnerHTML: { __html: content },
	} );
}

/**
 * @param props The block's props.
 * @return The heading.
 */
const Heading = ( { attributes }: ViewProps ): ReactElement => {
	const { level, content } = attributesOf(
		'core/heading',
		attributes,
		( a ): a is BlockAttributes & { level: number; content: string } =>
			'number' === typeof a.level && 'string' === typeof a.content
	);
	return (
		<Text
			tag={ `h${ level }` }
			className="wp-block-heading"
			content={ content }
		/>
	);
};

/**
 * @param props The block's props.
 * @return The paragraph.
 */
const Paragraph = ( { attributes }: ViewProps ): ReactElement => {
	const { direction, content } = attributesOf(
		'core/paragraph',
		attributes,
		( a ): a is BlockAttributes & { direction?: string; content: string } =>
			optionalIs( a.direction, 'string' ) && 'string' === typeof a.content
	);
	return <Text tag="p" dir={ direction } content={ content } />;
};

/**
 * @param props The block's props.
 * @return The item.
 */
const ListItem = ( { attributes }: ViewProps ): ReactElement => {
	const { content } = attributesOf(
		'core/list-item',
		attributes,
		( a ): a is BlockAttributes & { content: string } =>
			'string' === typeof a.content
	);
	return <Text tag="li" content={ content } />;
};

/**
 * @param props                 The block's props.
 * @param props.attributes.type Its numbering style.
 * @return The list.
 */
function List( { attributes, children }: ViewProps ): ReactElement {
	const { ordered, reversed, start, type } = attributesOf(
		'core/list',
		attributes,
		(
			a
		): a is BlockAttributes & {
			ordered?: boolean;
			reversed?: boolean;
			start?: number;
			type?: string;
		} =>
			optionalIs( a.ordered, 'boolean' ) &&
			optionalIs( a.reversed, 'boolean' ) &&
			optionalIs( a.start, 'number' ) &&
			optionalIs( a.type, 'string' )
	);
	if ( ! ordered ) {
		return <ul className="wp-block-list">{ children }</ul>;
	}
	return (
		<ol
			className="wp-block-list"
			start={ start }
			reversed={ reversed || undefined }
			style={ type ? { listStyleType: type } : undefined }
		>
			{ children }
		</ol>
	);
}

/**
 * A container's classes and style for its layout, as core writes them: its
 * block class, and for a laid-out one the layout's classes and inline style.
 *
 * @param block  The block's class.
 * @param layout Its `layout` attribute.
 * @return The props.
 */
function laidOut(
	block: string,
	layout: Layout | undefined
): { className: string; style: CSSProperties | undefined } {
	const type = layout?.type && ( LAYOUT_CLASS[ layout.type ] ?? layout.type );
	return {
		className: type
			? `${ block } is-layout-${ type } ${ block }-is-layout-${ type }`
			: block,
		style: layoutStyle( layout ),
	};
}

/**
 * @param props The block's props.
 * @return The group.
 */
function Group( { attributes, children }: ViewProps ): ReactElement {
	const { tagName, layout } = attributesOf(
		'core/group',
		attributes,
		( a ): a is BlockAttributes & { tagName: string; layout?: Layout } =>
			'string' === typeof a.tagName && isLayout( a.layout )
	);
	return createElement(
		tagName,
		laidOut( 'wp-block-group', layout ),
		children
	);
}

/**
 * @param props The block's props.
 * @return The columns.
 */
function Columns( { attributes, children }: ViewProps ): ReactElement {
	const { isStackedOnMobile, verticalAlignment } = attributesOf(
		'core/columns',
		attributes,
		(
			a
		): a is BlockAttributes & {
			isStackedOnMobile?: boolean;
			verticalAlignment?: string;
		} =>
			optionalIs( a.isStackedOnMobile, 'boolean' ) &&
			optionalIs( a.verticalAlignment, 'string' )
	);
	const classes = [ 'wp-block-columns' ];
	if ( verticalAlignment ) {
		classes.push( `are-vertically-aligned-${ verticalAlignment }` );
	}
	if ( false === isStackedOnMobile ) {
		classes.push( 'is-not-stacked-on-mobile' );
	}
	return <div className={ classes.join( ' ' ) }>{ children }</div>;
}

/**
 * @param props The block's props.
 * @return The column.
 */
function Column( { attributes, children }: ViewProps ): ReactElement {
	const { verticalAlignment, width, layout } = attributesOf(
		'core/column',
		attributes,
		(
			a
		): a is BlockAttributes & {
			verticalAlignment?: string;
			width?: string;
			layout?: Layout;
		} =>
			optionalIs( a.verticalAlignment, 'string' ) &&
			optionalIs( a.width, 'string' ) &&
			isLayout( a.layout )
	);
	const { className, style } = laidOut( 'wp-block-column', layout );
	return (
		<div
			className={
				verticalAlignment
					? `${ className } is-vertically-aligned-${ verticalAlignment }`
					: className
			}
			style={ width ? { ...style, flexBasis: width } : style }
		>
			{ children }
		</div>
	);
}

/**
 * @param props The block's props.
 * @return The separator.
 */
const Separator = ( { attributes }: ViewProps ): ReactElement => {
	const { tagName } = attributesOf(
		'core/separator',
		attributes,
		( a ): a is BlockAttributes & { tagName: string } =>
			'string' === typeof a.tagName
	);
	return createElement( tagName, {
		className: 'wp-block-separator has-alpha-channel-opacity',
	} );
};

/**
 * A spacer's size, and in a flex group its size along the group's axis: a
 * fixed one's `flexSize` as its basis, a filling one growing, and a filling
 * or fitting one with no height, as core saves it.
 *
 * @param props The block's props.
 * @return The spacer.
 */
const Spacer = ( { attributes }: ViewProps ): ReactElement => {
	const { height, width, style } = attributesOf(
		'core/spacer',
		attributes,
		(
			a
		): a is BlockAttributes & {
			height: string;
			width?: string;
			style?: { layout?: { flexSize?: string; selfStretch?: string } };
		} =>
			'string' === typeof a.height &&
			optionalIs( a.width, 'string' ) &&
			isSpacerStyle( a.style )
	);
	const { flexSize, selfStretch } = style?.layout ?? {};
	return (
		<div
			className="wp-block-spacer"
			aria-hidden="true"
			style={ {
				height:
					'fill' === selfStretch || 'fit' === selfStretch
						? undefined
						: height,
				width,
				flexBasis: 'fixed' === selfStretch ? flexSize : undefined,
				flexGrow: 'fill' === selfStretch ? 1 : undefined,
			} }
		/>
	);
};

/**
 * @param value A spacer's `style` attribute.
 * @return Whether it is absent, or holds a layout of string sizes.
 */
function isSpacerStyle( value: unknown ): boolean {
	if ( undefined === value ) {
		return true;
	}
	if ( ! isRecord( value ) ) {
		return false;
	}
	const { layout } = value;
	return (
		undefined === layout ||
		( isRecord( layout ) &&
			optionalIs( layout.flexSize, 'string' ) &&
			optionalIs( layout.selfStretch, 'string' ) )
	);
}

/** Core block name => its reader's view. */
export const CORE_VIEWS = {
	'core/heading': { View: Heading },
	'core/paragraph': { View: Paragraph },
	'core/list': { View: List },
	'core/list-item': { View: ListItem },
	'core/group': { View: Group },
	'core/columns': { View: Columns },
	'core/column': { View: Column },
	'core/separator': { View: Separator },
	'core/spacer': { View: Spacer },
} satisfies CompositionViews;
