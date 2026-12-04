/**
 * The ESLint rules `scripts/eslint-typescript.cjs` adds to every plugin's
 * TypeScript override, loaded as the plugin `local`.
 *
 * `nested-param-names` holds a nested `@param root.member` to the key its
 * destructured parameter declares, the check `eslint-typescript.cjs` turns
 * `check-param-names`'s off for.
 */

/**
 * The name a docblock tag's `@param` documents, or null for any other tag.
 *
 * The type is skipped by brace depth, because a type can nest braces, and an
 * optional name loses its brackets and default, leaving `root` or a nested
 * `root.member`.
 *
 * @param {string} line One docblock tag, its leading `*` stripped.
 * @return {string|null} The documented name.
 */
function paramName( line ) {
	const tag = /^@param\s+/.exec( line );
	if ( ! tag ) {
		return null;
	}
	let rest = line.slice( tag[ 0 ].length );
	if ( rest.startsWith( '{' ) ) {
		let depth = 0;
		let end = 0;
		for ( ; end < rest.length; end++ ) {
			if ( '{' === rest[ end ] ) {
				depth++;
			} else if ( '}' === rest[ end ] && 0 === --depth ) {
				break;
			}
		}
		rest = rest.slice( end + 1 ).trimStart();
	}
	const name =
		/^\[?\s*([\p{ID_Continue}$]+(?:\[\])?(?:\.[\p{ID_Continue}$]+(?:\[\])?)*)/u.exec(
			rest
		);
	return name ? name[ 1 ] : null;
}

/**
 * A parameter with its default unwrapped.
 *
 * @param {Object|undefined} param An ESTree parameter.
 * @return {Object|undefined} The pattern the parameter binds.
 */
function unwrapDefault( param ) {
	return 'AssignmentPattern' === param?.type ? param.left : param;
}

/**
 * The key an object-pattern property names, or null for a computed one.
 *
 * @param {Object} prop An ESTree `Property`.
 * @return {string|null} The key.
 */
function keyOf( prop ) {
	if ( prop.computed ) {
		return null;
	}
	return 'Identifier' === prop.key.type
		? prop.key.name
		: String( prop.key.value );
}

/**
 * Does this pattern declare the member path below its root?
 *
 * A level that is not an object pattern, a rest element, a computed key and
 * an array segment (`items[]`) each end the check as declared, because what
 * lies past them is not a destructured key this rule can read.
 *
 * @param {Object|undefined} pattern The parameter's pattern, default unwrapped.
 * @param {Array<string>}    path    The segments after the root.
 * @return {boolean} False when a segment names no declared key.
 */
function declares( pattern, path ) {
	let level = pattern;
	for ( const segment of path ) {
		if ( 'ObjectPattern' !== level?.type ) {
			return true;
		}
		const key = segment.replace( /\[\]$/, '' );
		const prop = level.properties.find(
			( p ) => 'Property' === p.type && key === keyOf( p )
		);
		if ( ! prop ) {
			return level.properties.some(
				( p ) => 'RestElement' === p.type || null === keyOf( p )
			);
		}
		if ( segment !== key ) {
			return true;
		}
		level = unwrapDefault( prop.value );
	}
	return true;
}

const nestedParamNames = {
	meta: {
		type: 'problem',
		docs: {
			description:
				'Require a nested @param to name a member its destructured parameter declares',
		},
		schema: [],
	},
	create( context ) {
		const { sourceCode } = context;

		/**
		 * The docblock directly above a node, or null.
		 *
		 * @param {Object} node An ESTree node.
		 * @return {Object|null} The comment.
		 */
		const docAbove = ( node ) => {
			const last = sourceCode.getCommentsBefore( node ).at( -1 );
			return 'Block' === last?.type && last.value.startsWith( '*' )
				? last
				: null;
		};

		/**
		 * A function's docblock: its own, else the one above the const a call
		 * wrapping it is held in.
		 *
		 * @param {Object} fn An ESTree function.
		 * @return {Object|null} The comment.
		 */
		const docOf = ( fn ) => {
			const own = sourceCode.getJSDocComment( fn );
			if ( own || ! fn.parent?.arguments?.includes( fn ) ) {
				return own;
			}
			let node = fn.parent;
			while ( 'CallExpression' === node.parent?.type ) {
				node = node.parent;
			}
			if ( 'VariableDeclarator' !== node.parent?.type ) {
				return null;
			}
			const decl = node.parent.parent;
			return docAbove(
				'ExportNamedDeclaration' === decl.parent?.type
					? decl.parent
					: decl
			);
		};

		/**
		 * Reports each nested `@param` of a function's docblock naming no key.
		 *
		 * A root `@param` matches the function's parameters by position among
		 * the root tags.
		 *
		 * @param {Object} fn An ESTree function.
		 */
		const check = ( fn ) => {
			const destructures = fn.params.some(
				( p ) => 'ObjectPattern' === unwrapDefault( p )?.type
			);
			if ( ! destructures ) {
				return;
			}
			const doc = docOf( fn );
			if ( ! doc ) {
				return;
			}
			const params = fn.params.filter(
				( p ) => ! ( 'Identifier' === p.type && 'this' === p.name )
			);
			const roots = [];
			const nested = [];
			doc.value.split( '\n' ).forEach( ( text, i ) => {
				const tags = text
					.replace( /^\s*\*?\s*/, '' )
					.split( /(?=@param\s)/ );
				for ( const tag of tags ) {
					const name = paramName( tag.trim() );
					if ( null === name ) {
						continue;
					}
					if ( name.includes( '.' ) ) {
						nested.push( [ doc.loc.start.line + i, name ] );
					} else {
						roots.push( name );
					}
				}
			} );
			for ( const [ line, name ] of nested ) {
				const [ root, ...members ] = name.split( '.' );
				const at = roots.indexOf( root );
				if (
					-1 === at ||
					declares( unwrapDefault( params[ at ] ), members )
				) {
					continue;
				}
				const text = sourceCode.lines[ line - 1 ];
				context.report( {
					loc: {
						start: { line, column: text.indexOf( '@param' ) },
						end: { line, column: text.length },
					},
					message: `@param ${ name } names no member of its destructured parameter`,
				} );
			}
		};

		return {
			FunctionDeclaration: check,
			FunctionExpression: check,
			ArrowFunctionExpression: check,
		};
	},
};

module.exports = { rules: { 'nested-param-names': nestedParamNames } };
