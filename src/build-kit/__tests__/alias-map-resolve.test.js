/* @jest-environment node */
// Node env (not jsdom): esbuild won't run under jsdom.

/**
 * An alias target names no extension, so esbuild and jest each resolve it as
 * they would any import: to the `.ts` or the `.js` file the base holds.
 */

const fs = require( 'node:fs/promises' );
const os = require( 'node:os' );
const path = require( 'node:path' );
const { runCLI } = require( 'jest' );
const { esbuildAlias } = require( '../alias-map.cjs' );
const { createJestConfig } = require( '../jest.cjs' );

const ROOT = path.resolve( __dirname, '../../..' );

/**
 * Bundle one import of `@newspack-nodes/runtime` against a base.
 *
 * @param {string} base Absolute substrate `src` directory.
 * @return {Promise<string>} The bundle's text.
 */
async function bundleRuntime( base ) {
	const esbuild = ( await import( 'esbuild' ) ).default;
	const result = await esbuild.build( {
		stdin: {
			contents:
				"import { marker } from '@newspack-nodes/runtime';\n" +
				'globalThis.marker = marker;\n',
			resolveDir: base,
		},
		bundle: true,
		write: false,
		logLevel: 'silent',
		alias: esbuildAlias( base ),
	} );
	return result.outputFiles[ 0 ].text;
}

/**
 * Run a one-test jest project in the base, its `@newspack-nodes/*` surface
 * mapped by `createJestConfig()`, whose test imports the runtime alias and
 * expects the marker.
 *
 * The temp base holds no environment, setup file or babel config, so the run
 * takes node's environment, no setup and this repo's `babel.config.js`, and
 * prints no report into the outer run's.
 *
 * @param {string} base   Absolute substrate `src` directory.
 * @param {string} marker The value the runtime target exports.
 * @return {Promise<Object>} The run's aggregated results.
 */
async function jestRunRuntime( base, marker ) {
	await fs.mkdir( path.join( base, '__tests__' ) );
	await fs.writeFile(
		path.join( base, '__tests__/alias.test.js' ),
		"import { marker } from '@newspack-nodes/runtime';\n" +
			"test( 'reads the target', () => {\n" +
			`\texpect( marker ).toBe( '${ marker }' );\n` +
			'} );\n'
	);
	const config = {
		...createJestConfig( { aliasBase: base } ),
		rootDir: base,
		reporters: [],
		testEnvironment: 'node',
		setupFilesAfterEnv: [],
		transform: {
			'\\.m?[jt]sx?$': [
				require.resolve( 'babel-jest' ),
				{ configFile: path.join( ROOT, 'babel.config.js' ) },
			],
		},
	};
	const { results } = await runCLI(
		{ config: JSON.stringify( config ), runInBand: true, silent: true },
		[ base ]
	);
	return results;
}

const TS = "export const marker: string = 'ts-runtime-6127';\n";
const JS = "export const marker = 'js-runtime-4402';\n";

describe.each( [
	[ 'index.ts alone', { '.ts': TS }, 'ts-runtime-6127' ],
	[ 'index.js alone', { '.js': JS }, 'js-runtime-4402' ],
	[ 'index.ts beside index.js', { '.ts': TS, '.js': JS }, 'ts-runtime-6127' ],
] )( 'runtime/%s', ( _what, files, marker ) => {
	let base;

	beforeEach( async () => {
		base = await fs.realpath(
			await fs.mkdtemp( path.join( os.tmpdir(), 'alias-map-' ) )
		);
		await fs.mkdir( path.join( base, 'runtime' ) );
		for ( const [ extension, contents ] of Object.entries( files ) ) {
			await fs.writeFile(
				path.join( base, `runtime/index${ extension }` ),
				contents
			);
		}
	} );

	afterEach( async () => {
		await fs.rm( base, { recursive: true, force: true } );
	} );

	it( 'is the file esbuild bundles', async () => {
		expect( await bundleRuntime( base ) ).toContain( marker );
	} );

	it( 'is the file jest loads', async () => {
		const results = await jestRunRuntime( base, marker );
		expect( results.numPassedTests ).toBe( 1 );
	}, 30000 );
} );

/**
 * Bundle one entry against the substrate's own `src`, as a consumer's build
 * resolves it.
 *
 * @param {string} contents The entry's source.
 * @return {Promise<{ text: string, inputs: string[] }>} The bundle and the
 *         files it read.
 */
async function bundleReal( contents ) {
	const esbuild = ( await import( 'esbuild' ) ).default;
	const base = path.join( ROOT, 'src' );
	const result = await esbuild.build( {
		stdin: { contents, resolveDir: base, loader: 'ts' },
		absWorkingDir: ROOT,
		bundle: true,
		write: false,
		metafile: true,
		logLevel: 'silent',
		external: [ '@wordpress/*', 'react', 'react-dom', 'react/*' ],
		alias: esbuildAlias( base ),
	} );
	return {
		text: result.outputFiles[ 0 ].text,
		inputs: Object.keys( result.metafile.inputs ),
	};
}

describe( '@newspack-nodes/runtime/guards', () => {
	it( 'bundles the guard kit and no other runtime module', async () => {
		const { text, inputs } = await bundleReal(
			"import { shaped, isString } from '@newspack-nodes/runtime/guards';\n" +
				'globalThis.isKea8851 = shaped( { kea: isString } );\n'
		);
		expect( inputs.sort() ).toEqual( [
			'<stdin>',
			'src/runtime/guards.ts',
		] );
		expect( text ).not.toContain( 'api-fetch' );
		expect( text ).toContain( 'isKea8851' );
	} );
} );
