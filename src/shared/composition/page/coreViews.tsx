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
import type {
	CompositionBlockView,
	CompositionViews,
	ViewProps,
} from '../CompositionView';
import {
	isBoolean,
	isNumber,
	isString,
	keyOf,
	oneOf,
	optional,
	shaped,
} from '../../../runtime/guards';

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

/** Whether a container's `layout` attribute is absent or a `Layout`. */
const isLayout = optional(
	shaped< Layout >( {
		type: optional( isString ),
		columnCount: optional( isNumber ),
		minimumColumnWidth: optional( isString ),
		justifyContent: optional( keyOf( JUSTIFY ) ),
		verticalAlignment: optional( keyOf( ALIGN ) ),
		orientation: optional( isString ),
		flexWrap: optional( oneOf( 'wrap', 'nowrap' ) ),
	} )
);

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

/** A list item's attributes: its text. */
type TextAttributes = { content: string };

/** A heading's attributes. */
type HeadingAttributes = TextAttributes & { level: number };

/** A paragraph's attributes. */
type ParagraphAttributes = TextAttributes & { direction?: string };

/** A list's attributes. */
type ListAttributes = {
	ordered?: boolean;
	reversed?: boolean;
	start?: number;
	type?: string;
};

/** A group's attributes. */
type GroupAttributes = { tagName: string; layout?: Layout };

/** A row of columns' attributes. */
type ColumnsAttributes = {
	isStackedOnMobile?: boolean;
	verticalAlignment?: string;
};

/** A column's attributes. */
type ColumnAttributes = {
	verticalAlignment?: string;
	width?: string;
	layout?: Layout;
};

/** A separator's attributes. */
type SeparatorAttributes = { tagName: string };

/** A spacer's `style`: its size along a flex group's axis. */
type SpacerStyle = { layout?: { flexSize?: string; selfStretch?: string } };

/** A spacer's attributes. */
type SpacerAttributes = { height: string; width?: string; style?: SpacerStyle };

/** Whether a spacer's `style` is absent, or holds a layout of string sizes. */
const isSpacerStyle = optional(
	shaped< SpacerStyle >( {
		layout: optional(
			shaped( {
				flexSize: optional( isString ),
				selfStretch: optional( isString ),
			} )
		),
	} )
);

const isTextAttributes = shaped< TextAttributes >( { content: isString } );
const isHeadingAttributes = shaped< HeadingAttributes >( {
	content: isString,
	level: isNumber,
} );
const isParagraphAttributes = shaped< ParagraphAttributes >( {
	content: isString,
	direction: optional( isString ),
} );
const isListAttributes = shaped< ListAttributes >( {
	ordered: optional( isBoolean ),
	reversed: optional( isBoolean ),
	start: optional( isNumber ),
	type: optional( isString ),
} );
const isGroupAttributes = shaped< GroupAttributes >( {
	tagName: isString,
	layout: isLayout,
} );
const isColumnsAttributes = shaped< ColumnsAttributes >( {
	isStackedOnMobile: optional( isBoolean ),
	verticalAlignment: optional( isString ),
} );
const isColumnAttributes = shaped< ColumnAttributes >( {
	verticalAlignment: optional( isString ),
	width: optional( isString ),
	layout: isLayout,
} );
const isSeparatorAttributes = shaped< SeparatorAttributes >( {
	tagName: isString,
} );
const isSpacerAttributes = shaped< SpacerAttributes >( {
	height: isString,
	width: optional( isString ),
	style: isSpacerStyle,
} );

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
const Heading = ( {
	attributes: { level, content },
}: ViewProps< HeadingAttributes > ): ReactElement => {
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
const Paragraph = ( {
	attributes: { direction, content },
}: ViewProps< ParagraphAttributes > ): ReactElement => {
	return <Text tag="p" dir={ direction } content={ content } />;
};

/**
 * @param props The block's props.
 * @return The item.
 */
const ListItem = ( {
	attributes: { content },
}: ViewProps< TextAttributes > ): ReactElement => {
	return <Text tag="li" content={ content } />;
};

/**
 * @param props                 The block's props.
 * @param props.attributes.type Its numbering style.
 * @return The list.
 */
function List( {
	attributes: { ordered, reversed, start, type },
	children,
}: ViewProps< ListAttributes > ): ReactElement {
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
function Group( {
	attributes: { tagName, layout },
	children,
}: ViewProps< GroupAttributes > ): ReactElement {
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
function Columns( {
	attributes: { isStackedOnMobile, verticalAlignment },
	children,
}: ViewProps< ColumnsAttributes > ): ReactElement {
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
function Column( {
	attributes: { verticalAlignment, width, layout },
	children,
}: ViewProps< ColumnAttributes > ): ReactElement {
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
const Separator = ( {
	attributes: { tagName },
}: ViewProps< SeparatorAttributes > ): ReactElement => {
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
const Spacer = ( {
	attributes: { height, width, style },
}: ViewProps< SpacerAttributes > ): ReactElement => {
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

/** Core block name => its reader's view. */
export const CORE_VIEWS = {
	'core/heading': {
		attributes: isHeadingAttributes,
		View: Heading,
	} satisfies CompositionBlockView< HeadingAttributes >,
	'core/paragraph': {
		attributes: isParagraphAttributes,
		View: Paragraph,
	} satisfies CompositionBlockView< ParagraphAttributes >,
	'core/list': {
		attributes: isListAttributes,
		View: List,
	} satisfies CompositionBlockView< ListAttributes >,
	'core/list-item': {
		attributes: isTextAttributes,
		View: ListItem,
	} satisfies CompositionBlockView< TextAttributes >,
	'core/group': {
		attributes: isGroupAttributes,
		View: Group,
	} satisfies CompositionBlockView< GroupAttributes >,
	'core/columns': {
		attributes: isColumnsAttributes,
		View: Columns,
	} satisfies CompositionBlockView< ColumnsAttributes >,
	'core/column': {
		attributes: isColumnAttributes,
		View: Column,
	} satisfies CompositionBlockView< ColumnAttributes >,
	'core/separator': {
		attributes: isSeparatorAttributes,
		View: Separator,
	} satisfies CompositionBlockView< SeparatorAttributes >,
	'core/spacer': {
		attributes: isSpacerAttributes,
		View: Spacer,
	} satisfies CompositionBlockView< SpacerAttributes >,
} satisfies CompositionViews;
