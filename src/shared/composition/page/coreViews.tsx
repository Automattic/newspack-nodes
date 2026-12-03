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
import type { CompositionViews, ViewProps } from '../CompositionView';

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
const LAYOUT_CLASS = { default: 'flow' };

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
	flexWrap?: CSSProperties[ 'flexWrap' ];
}

/**
 * A group's layout as the style core's layout engine gives it: a flex row
 * centres its items and wraps, a vertical one starts them at the left, and
 * a grid takes its column count or fills with columns of its minimum width.
 *
 * @param layout The group's `layout` attribute.
 * @return The style, or none for a stacked group.
 */
function layoutStyle( layout: Layout ): CSSProperties | undefined {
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
	const justify = JUSTIFY[ layout.justifyContent ];
	const align = ALIGN[ layout.verticalAlignment ];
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
const Heading = ( {
	attributes,
}: {
	attributes: { level: number; content: string };
} ): ReactElement => (
	<Text
		tag={ `h${ attributes.level }` }
		className="wp-block-heading"
		content={ attributes.content }
	/>
);

/**
 * @param props The block's props.
 * @return The paragraph.
 */
const Paragraph = ( {
	attributes,
}: {
	attributes: { direction?: string; content: string };
} ): ReactElement => (
	<Text tag="p" dir={ attributes.direction } content={ attributes.content } />
);

/**
 * @param props The block's props.
 * @return The item.
 */
const ListItem = ( {
	attributes,
}: {
	attributes: { content: string };
} ): ReactElement => <Text tag="li" content={ attributes.content } />;

/**
 * @param props                 The block's props.
 * @param props.attributes.type Its numbering style.
 * @return The list.
 */
function List( {
	attributes,
	children,
}: Pick< ViewProps, 'children' > & {
	attributes: {
		ordered: boolean;
		reversed: boolean;
		start?: number;
		type?: string;
	};
} ): ReactElement {
	if ( ! attributes.ordered ) {
		return <ul className="wp-block-list">{ children }</ul>;
	}
	return (
		<ol
			className="wp-block-list"
			start={ attributes.start }
			reversed={ attributes.reversed || undefined }
			style={
				attributes.type ? { listStyleType: attributes.type } : undefined
			}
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
	layout: Layout
): { className: string; style: CSSProperties | undefined } {
	const type = LAYOUT_CLASS[ layout?.type ] ?? layout?.type;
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
	attributes,
	children,
}: Pick< ViewProps, 'children' > & {
	attributes: { tagName: string; layout?: Layout };
} ): ReactElement {
	return createElement(
		attributes.tagName,
		laidOut( 'wp-block-group', attributes.layout ),
		children
	);
}

/**
 * @param props The block's props.
 * @return The columns.
 */
function Columns( {
	attributes,
	children,
}: Pick< ViewProps, 'children' > & {
	attributes: { isStackedOnMobile: boolean; verticalAlignment?: string };
} ): ReactElement {
	const classes = [ 'wp-block-columns' ];
	if ( attributes.verticalAlignment ) {
		classes.push(
			`are-vertically-aligned-${ attributes.verticalAlignment }`
		);
	}
	if ( false === attributes.isStackedOnMobile ) {
		classes.push( 'is-not-stacked-on-mobile' );
	}
	return <div className={ classes.join( ' ' ) }>{ children }</div>;
}

/**
 * @param props The block's props.
 * @return The column.
 */
function Column( {
	attributes,
	children,
}: Pick< ViewProps, 'children' > & {
	attributes: { verticalAlignment?: string; width?: string; layout?: Layout };
} ): ReactElement {
	const { className, style } = laidOut(
		'wp-block-column',
		attributes.layout
	);
	return (
		<div
			className={
				attributes.verticalAlignment
					? `${ className } is-vertically-aligned-${ attributes.verticalAlignment }`
					: className
			}
			style={
				attributes.width
					? { ...style, flexBasis: attributes.width }
					: style
			}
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
	attributes,
}: {
	attributes: { tagName: string };
} ): ReactElement =>
	createElement( attributes.tagName, {
		className: 'wp-block-separator has-alpha-channel-opacity',
	} );

/**
 * A spacer's size, and in a flex group its size along the group's axis: a
 * fixed one's `flexSize` as its basis, a filling one growing, and a filling
 * or fitting one with no height, as core saves it.
 *
 * @param props The block's props.
 * @return The spacer.
 */
const Spacer = ( {
	attributes,
}: {
	attributes: {
		height: string;
		width?: string;
		style?: { layout?: { flexSize?: string; selfStretch?: string } };
	};
} ): ReactElement => {
	const { flexSize, selfStretch } = attributes.style?.layout ?? {};
	return (
		<div
			className="wp-block-spacer"
			aria-hidden="true"
			style={ {
				height:
					'fill' === selfStretch || 'fit' === selfStretch
						? undefined
						: attributes.height,
				width: attributes.width,
				flexBasis: 'fixed' === selfStretch ? flexSize : undefined,
				flexGrow: 'fill' === selfStretch ? 1 : undefined,
			} }
		/>
	);
};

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
