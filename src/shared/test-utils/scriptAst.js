/**
 * A source file's syntax tree, parsed as its extension says, and a walk over
 * it, for the tests that hold source to a rule.
 */

import { parse } from '@babel/parser';

/**
 * The parser plugins a file's extension needs. A `.ts` file parses without
 * `jsx`, whose `<T>` casts it would misread.
 *
 * @param {string} file The file's path.
 * @return {import('@babel/parser').ParserPlugin[]} The plugins.
 */
const scriptPlugins = ( file ) => {
	if ( file.endsWith( '.ts' ) ) {
		return [ 'typescript' ];
	}
	return file.endsWith( '.tsx' ) ? [ 'typescript', 'jsx' ] : [ 'jsx' ];
};

/**
 * Parse a module's source with the plugins its extension needs.
 *
 * @param {string} file   The file's path, whose extension picks the plugins.
 * @param {string} source Its text.
 * @return {Object} The Babel AST.
 */
export const parseScript = ( file, source ) =>
	parse( source, { sourceType: 'module', plugins: scriptPlugins( file ) } );

/**
 * Visit every node under `node`, parents first, skipping position data.
 *
 * @param {Object}   node  A Babel node, or any value inside one.
 * @param {Function} visit Called with each node.
 */
export const walkAst = ( node, visit ) => {
	if ( ! node || 'object' !== typeof node ) {
		return;
	}
	visit( node );
	for ( const [ key, value ] of Object.entries( node ) ) {
		if (
			[ 'comments', 'end', 'extra', 'loc', 'start', 'tokens' ].includes(
				key
			)
		) {
			continue;
		}
		if ( Array.isArray( value ) ) {
			value.forEach( ( child ) => walkAst( child, visit ) );
		} else {
			walkAst( value, visit );
		}
	}
};
