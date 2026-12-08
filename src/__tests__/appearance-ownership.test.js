/* @jest-environment node */

/**
 * Appearance ownership: the stylesheets paint, the components do not.
 *
 * An inline `style` that carries appearance — a colour, a border, a shadow —
 * paints from JavaScript, where a stylesheet cannot reach it: the skin cannot
 * retheme it, a media query cannot answer it, and the next reader looking for
 * the rule finds nothing. Geometry inline is fine, because geometry is often
 * computed; appearance is not.
 *
 * newspack-event-logger-nodes holds the same contract; this file pins its
 * inline half alone, because the stylesheet rules there belong to the Event
 * Logger's own dashboards.
 *
 * An exception goes in ALLOWLIST with the reason. A value the component
 * genuinely computes — a series colour, a gradient over live data — is a real
 * exception; "the stylesheet was inconvenient" is not.
 */

import fs from 'fs';
import path from 'path';
import { parseScript, walkAst } from '../shared/test-utils/scriptAst';

const SRC = path.resolve( __dirname, '..' );

/** The properties that paint, `*` marking a shorthand that takes longhands. */
const PAINT = [
	'appearance',
	'background*',
	'border*',
	'boxShadow',
	'color',
	'cursor',
	'filter',
	'fontFamily',
	'fontWeight',
	'opacity',
	'outline',
	'textDecoration',
	'textTransform',
	'letterSpacing',
];

/** An appearance property's name, as an object literal keys it. */
const APPEARANCE_PROPERTY = new RegExp(
	`^(?:${ PAINT.map( ( name ) => name.replace( '*', '(?:[A-Z]\\w*)?' ) ).join(
		'|'
	) })$`
);

/** An appearance declaration in CSS text, `background-color:` its spelling. */
const CSS_APPEARANCE = new RegExp(
	`(?<![\\w-])(?:${ PAINT.map( ( name ) =>
		name
			.replace( /[A-Z]/g, ( upper ) => `-${ upper.toLowerCase() }` )
			.replace( '*', '(?:-[a-z]+)*' )
	).join( '|' ) })\\s*:`,
	'g'
);

/**
 * Deliberate exceptions, by path relative to `src`, each matched against the
 * declaration and the two lines after it.
 *
 * @type {Map<string, RegExp[]>}
 */
const ALLOWLIST = new Map( [
	// A series colour is DATA the chart computed and handed down, not a style
	// choice: the swatch paints whatever rank the series drew.
	[ 'shared/components/ChartLegend.tsx', [ /background: color/ ] ],
	[
		'shared/hooks/useSeriesSelection.ts',
		[ /color: colorAt/, /color: legendItems\[/ ],
	],
	// Block-editor setting flags, each `false` or no presets: they switch the
	// canvas's appearance controls off and paint nothing.
	[
		'shared/composition/confineCanvas.ts',
		[
			/^\s*\w+: (?:false|NO_PRESETS),?\s/,
			/^\s*(?:color|border|background): \{/,
		],
	],
] );

/**
 * @param {Object} call A call expression.
 * @return {boolean} Whether it builds a guard from a field map.
 */
const isShaped = ( call ) => 'shaped' === call.callee.name;

/**
 * The lines of a source that set appearance, counted from 1, each once.
 *
 * A line counts when it holds an object literal's property keyed by an
 * appearance name, or CSS text, in a string or a template literal, that
 * declares one. A shorthand property counts only in an object under a JSX
 * `style` attribute, where nothing but paint can stand: elsewhere `{ color }`
 * passes a variable by name into a data record, as `formatUtils.ts`'s rules
 * do. A type member, a declared field, an annotation and a destructuring
 * pattern are other node types, so none of them counts, and a `shaped()`
 * guard's field map names data fields, so it does not count either.
 *
 * @param {string} file   The file's path, whose extension picks the parser.
 * @param {string} source Its text.
 * @return {number[]} Each such line, ascending.
 */
const appearanceLines = ( file, source ) => {
	const lines = new Set();
	const styleObjects = new Set();
	const fieldMaps = new Set();
	const cssLines = ( text, first ) => {
		for ( const match of text.matchAll( CSS_APPEARANCE ) ) {
			const before = text.slice( 0, match.index );
			lines.add( first + before.split( '\n' ).length - 1 );
		}
	};
	walkAst( parseScript( file, source ), ( node ) => {
		if ( 'StringLiteral' === node.type ) {
			cssLines( node.value, node.loc.start.line );
		} else if ( 'TemplateElement' === node.type ) {
			cssLines( node.value.raw, node.loc.start.line );
		} else if (
			'JSXAttribute' === node.type &&
			'style' === node.name.name &&
			'JSXExpressionContainer' === node.value?.type
		) {
			walkAst( node.value.expression, ( inner ) => {
				if ( 'ObjectExpression' === inner.type ) {
					styleObjects.add( inner );
				}
			} );
		} else if ( 'CallExpression' === node.type && isShaped( node ) ) {
			fieldMaps.add( node.arguments[ 0 ] );
		} else if (
			'ObjectExpression' === node.type &&
			! fieldMaps.has( node )
		) {
			for ( const property of node.properties ) {
				const name = property.key?.name ?? property.key?.value;
				if (
					'ObjectProperty' === property.type &&
					! property.computed &&
					( ! property.shorthand || styleObjects.has( node ) ) &&
					APPEARANCE_PROPERTY.test( name )
				) {
					lines.add( property.loc.start.line );
				}
			}
		}
	} );
	return [ ...lines ].sort( ( a, b ) => a - b );
};

const walkSource = ( root ) =>
	fs.readdirSync( root, { withFileTypes: true } ).flatMap( ( entry ) => {
		const absolute = path.join( root, entry.name );
		if ( entry.isDirectory() ) {
			return '__tests__' === entry.name ? [] : walkSource( absolute );
		}
		return /\.[jt]sx?$/.test( entry.name ) ? [ absolute ] : [];
	} );

describe( 'appearance ownership', () => {
	it( 'walks the TypeScript sources too', () => {
		expect( walkSource( SRC ) ).toContain(
			path.join( SRC, 'runtime', 'dumper-node.ts' )
		);
	} );

	it.each( [
		[
			'a declared field',
			'a.ts',
			'class A {\n\tdeclare filter: string;\n}',
		],
		[
			'an annotated parameter',
			'a.ts',
			'const paint = ( color: SeriesColor ) => color;',
		],
		[ 'a destructured prop', 'a.js', 'const { color: c } = props;' ],
		[
			'a type member',
			'a.ts',
			'interface Swatch {\n\tcolor: string;\n\topacity?: number;\n}',
		],
		[
			'a shorthand in a data record',
			'a.js',
			'const rule = { regex, color };',
		],
		[
			"a guard's field map",
			'a.ts',
			'const isReader = shaped( { cursor: isString } );',
		],
		[
			'geometry in a CSS string',
			'a.js',
			"el.style.cssText = 'margin-top: 6px';",
		],
	] )( 'leaves %s alone', ( _what, file, source ) => {
		expect( appearanceLines( file, source ) ).toEqual( [] );
	} );

	it.each( [
		[
			'an inline style',
			'a.js',
			"const A = () => (\n\t<b style={ { color: 'red' } } />\n);",
			[ 2 ],
		],
		[
			'a hoisted style object',
			'a.ts',
			'const fade = 0.4;\nconst s = {\n\topacity: fade,\n};',
			[ 3 ],
		],
		[
			'a value held in a variable named for a type',
			'a.js',
			'const number = 0.25;\nconst s = { opacity: number };',
			[ 2 ],
		],
		[
			'one line setting two properties, once',
			'a.js',
			"const s = {\n\tborder: { color: 'red', style: 'dashed' },\n};",
			[ 2 ],
		],
		[
			'a shorthand in a style attribute',
			'a.js',
			'const A = ( { color } ) => (\n\t<b style={ { width: 3, color } } />\n);',
			[ 2 ],
		],
		[
			'a shorthand in a style attribute, under a condition or a spread',
			'a.js',
			'const A = ( { on, color } ) => (\n\t<b style={ on ? { color } : {} } />\n);\n' +
				'const B = ( { on, opacity } ) => (\n\t<i style={ { ...( on && { opacity } ) } } />\n);',
			[ 2, 5 ],
		],
		[
			'a cssText string',
			'a.js',
			"el.style.cssText = 'width: 3px; color:teal';",
			[ 1 ],
		],
		[
			'a template literal, by its own line',
			'a.ts',
			'const css = `\n\twidth: 3px;\n\tbackground-color: ${ tint };\n`;',
			[ 3 ],
		],
		[
			'a style attribute string',
			'a.js',
			"el.setAttribute( 'style', `border-top: 2px solid ${ tint }` );",
			[ 1 ],
		],
	] )( 'flags %s', ( _what, file, source, lines ) => {
		expect( appearanceLines( file, source ) ).toEqual( lines );
	} );

	it( 'contains no hardcoded inline appearance', () => {
		const offenders = [];

		for ( const file of walkSource( SRC ) ) {
			const relative = path.relative( SRC, file );
			const allowed = ALLOWLIST.get( relative ) || [];
			const source = fs.readFileSync( file, 'utf8' );
			const lines = source.split( '\n' );
			for ( const line of appearanceLines( file, source ) ) {
				const declaration = lines
					.slice( line - 1, line + 2 )
					.join( ' ' );
				if (
					! allowed.some( ( pattern ) => pattern.test( declaration ) )
				) {
					offenders.push( `${ relative }:${ line }` );
				}
			}
		}

		expect( offenders ).toEqual( [] );
	} );
} );
