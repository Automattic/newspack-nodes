/* @jest-environment node */
// Node env (not jsdom): ESLint reads the config from disk.

/**
 * The TypeScript override `scripts/eslint-typescript.cjs` adds to the repo's
 * ESLint config refuses each escape hatch a `.ts` or `.tsx` source could take
 * past the type checker: an explicit `any`, a non-null `!`, a `@ts-*`
 * suppression and the double cast through `unknown`.
 */

const path = require( 'node:path' );
const { ESLint } = require( 'eslint' );

const ROOT = path.resolve( __dirname, '../../..' );

/**
 * One function, clean under every rule, with its body swapped in and each
 * parameter documented.
 *
 * @param {string} param The parameters' declaration.
 * @param {string} body  The function body's one statement.
 * @param {string} lead  Lines above the docblock.
 * @return {string} The module source.
 */
function source( param, body, lead = '' ) {
	const names = param
		.split( ',' )
		.map( ( one ) => one.split( ':' )[ 0 ].trim() );
	const width = Math.max( ...names.map( ( name ) => name.length ) );
	const params = names
		.map( ( name ) => ` * @param ${ name.padEnd( width ) } A value.\n` )
		.join( '' );
	return `${ lead }/**
 * The length of a list.
 *
${ params } * @return Its length.
 */
export function size( ${ param } ): number {
	${ body }
}
`;
}

/** The one linter every case reads, its config and plugins loaded once. */
const eslint = new ESLint( { cwd: ROOT } );

/**
 * The rules a source breaks, linted as a file at the given path.
 *
 * @param {string} text     The source.
 * @param {string} filePath The path, relative to the repo root.
 * @return {Promise<string[]>} Each message's rule id, sorted.
 */
async function rulesBroken( text, filePath = 'src/lint-probe-3391.ts' ) {
	const [ result ] = await eslint.lintText( text, {
		filePath: path.join( ROOT, filePath ),
	} );
	return result.messages.map( ( m ) => m.ruleId ?? m.message ).sort();
}

describe( 'the TypeScript ESLint override', () => {
	// The first lint of each kind loads its parser and plugins.
	beforeAll( async () => {
		await rulesBroken( '' );
		await rulesBroken( '', 'src/__tests__/probe-3391.test.js' );
	}, 30000 );

	it( 'passes a clean .ts source', async () => {
		expect(
			await rulesBroken(
				source( 'list: string[]', 'return list.length;' )
			)
		).toEqual( [] );
	} );

	it( 'passes an unused argument named with a leading _', async () => {
		expect(
			await rulesBroken(
				source(
					'list: string[], _spare: number',
					'return list.length;'
				)
			)
		).toEqual( [] );
	} );

	it( 'refuses any other unused argument', async () => {
		expect(
			await rulesBroken(
				source( 'list: string[], spare: number', 'return list.length;' )
			)
		).toEqual( [ '@typescript-eslint/no-unused-vars' ] );
	} );

	it( 'passes a destructured parameter documented by its root alone', async () => {
		expect(
			await rulesBroken( `type Patch = { reach: number; spread: number };

/**
 * The area of a heron's patch.
 *
 * @param patch The patch.
 * @return Its area.
 */
export function area( { reach, spread }: Patch ): number {
	return reach * spread;
}
` )
		).toEqual( [] );
	} );

	it( 'passes a single cast', async () => {
		expect(
			await rulesBroken(
				source( 'list: unknown', 'return ( list as string[] ).length;' )
			)
		).toEqual( [] );
	} );

	it.each( [
		[
			'a non-null assertion',
			source( 'list: string[] | null', 'return list!.length;' ),
			'@typescript-eslint/no-non-null-assertion',
		],
		[
			'a cast through unknown',
			source(
				'list: number',
				'return ( list as unknown as string[] ).length;'
			),
			'no-restricted-syntax',
		],
		[
			'a cast through never',
			source(
				'list: number',
				'return ( list as never as string[] ).length;'
			),
			'no-restricted-syntax',
		],
		[
			'an angle-bracket cast through unknown',
			source(
				'list: number',
				'return ( < string[] >( < unknown >list ) ).length;'
			),
			'no-restricted-syntax',
		],
		[
			'an angle-bracket cast through never',
			source(
				'list: number',
				'return ( < string[] >( < never >list ) ).length;'
			),
			'no-restricted-syntax',
		],
		[
			'an explicit any',
			source( 'list: any', 'return list.length;' ),
			'@typescript-eslint/no-explicit-any',
		],
		[
			'a @ts-ignore',
			source( 'list: string[]', '// @ts-ignore\n\treturn list.length;' ),
			'@typescript-eslint/ban-ts-comment',
		],
		[
			'a @ts-expect-error',
			source(
				'list: string[]',
				'// @ts-expect-error -- a described suppression\n\treturn list.length;'
			),
			'@typescript-eslint/ban-ts-comment',
		],
		[
			'a @ts-nocheck',
			source(
				'list: string[]',
				'return list.length;',
				'// @ts-nocheck\n'
			),
			'@typescript-eslint/ban-ts-comment',
		],
	] )( 'refuses %s', async ( _what, text, rule ) => {
		expect( await rulesBroken( text ) ).toEqual( [ rule ] );
	} );

	it( 'reaches a .tsx source', async () => {
		expect(
			await rulesBroken(
				source( 'list: string[] | null', 'return list!.length;' ),
				'src/lint-probe-3391.tsx'
			)
		).toEqual( [ '@typescript-eslint/no-non-null-assertion' ] );
	} );

	it.each( [ 'js', 'jsx', 'ts', 'tsx' ] )(
		'holds a .test.%s file to the unit-test rules',
		async ( extension ) => {
			expect(
				await rulesBroken(
					"it.only( 'runs alone', () => {\n\texpect( 1 ).toBe( 1 );\n} );\n",
					`src/__tests__/probe-3391.test.${ extension }`
				)
			).toEqual( [ 'jest/no-focused-tests' ] );
		}
	);
} );
