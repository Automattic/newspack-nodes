/* @jest-environment node */
// Node env (not jsdom): TypeScript reads the configs from disk.

/**
 * `scripts/tsconfig.consumer.json` resolves every path it holds from the
 * consumer's own directory, never from the `scripts/` the file sits in, so a
 * consumer extending its synced copy reaches the sibling substrate, the CI
 * checkout and its own `@types/react`.
 */

const fs = require( 'node:fs' );
const os = require( 'node:os' );
const path = require( 'node:path' );
const ts = require( 'typescript' );

const SCRIPTS = path.resolve( __dirname, '../../../scripts' );

/**
 * Parse a consumer's `tsconfig.check.json` that extends the shared file, the
 * consumer laid out as a sibling plugin does, under a temporary directory.
 *
 * @param {string} root A temporary directory the caller removes.
 * @return {{ dir: string, parsed: import('typescript').ParsedCommandLine }} The
 *         consumer's directory and its parsed config.
 */
function parseConsumer( root ) {
	const dir = path.join( root, 'plugin-7731' );
	fs.mkdirSync( path.join( dir, 'scripts' ), { recursive: true } );
	fs.mkdirSync( path.join( dir, 'src' ) );
	for ( const file of [ 'tsconfig.base.json', 'tsconfig.consumer.json' ] ) {
		fs.copyFileSync(
			path.join( SCRIPTS, file ),
			path.join( dir, 'scripts', file )
		);
	}
	fs.writeFileSync( path.join( dir, 'src/probe-4417.ts' ), 'export {};\n' );
	fs.mkdirSync( path.join( dir, 'src/__tests__' ) );
	fs.writeFileSync(
		path.join( dir, 'src/__tests__/probe-4417.test.ts' ),
		'export {};\n'
	);
	const config = path.join( dir, 'tsconfig.check.json' );
	fs.writeFileSync(
		config,
		JSON.stringify( { extends: './scripts/tsconfig.consumer.json' } )
	);
	const parsed = ts.getParsedCommandLineOfConfigFile(
		config,
		{},
		{ ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} }
	);
	return { dir, parsed };
}

describe( 'the shared consumer tsconfig', () => {
	let root;
	let dir;
	let parsed;

	beforeAll( () => {
		root = fs.realpathSync(
			fs.mkdtempSync( path.join( os.tmpdir(), 'tscfg-' ) )
		);
		( { dir, parsed } = parseConsumer( root ) );
	} );

	afterAll( () => {
		fs.rmSync( root, { recursive: true } );
	} );

	it( 'parses without a diagnostic', () => {
		expect( parsed.errors ).toEqual( [] );
	} );

	/**
	 * Where TypeScript looks for one `paths` key's candidates.
	 *
	 * @param {string} key The `paths` key.
	 * @return {string[]} Each candidate as an absolute path.
	 */
	const located = ( key ) =>
		parsed.options.paths[ key ].map( ( one ) =>
			path.resolve( parsed.options.pathsBasePath, one )
		);

	it.each( [
		[ '@newspack-nodes/runtime', 'src/runtime/index' ],
		[ '@newspack-nodes/runtime/guards', 'src/runtime/guards' ],
		[ '@newspack-nodes/debug-overlay', 'src/debug-overlay/DebugOverlay' ],
		[ '@newspack-nodes/shared/*', 'src/shared/*' ],
		[ '@newspack-nodes/shared', 'src/shared' ],
	] )(
		'resolves %s to the sibling, then the CI checkout',
		( key, target ) => {
			expect( located( key ) ).toEqual( [
				path.resolve( dir, '../newspack-nodes', target ),
				path.resolve( dir, '.newspack-nodes', target ),
			] );
		}
	);

	it.each( [
		[ 'react', 'node_modules/@types/react' ],
		[ 'react/*', 'node_modules/@types/react/*' ],
	] )( "pins %s to the consumer's own @types/react", ( key, target ) => {
		expect( located( key ) ).toEqual( [ path.resolve( dir, target ) ] );
	} );

	it( 'declares no alias the tests above leave unchecked', () => {
		expect( Object.keys( parsed.options.paths ).sort() ).toEqual( [
			'@newspack-nodes/debug-overlay',
			'@newspack-nodes/runtime',
			'@newspack-nodes/runtime/guards',
			'@newspack-nodes/shared',
			'@newspack-nodes/shared/*',
			'react',
			'react/*',
		] );
	} );

	it( "includes the consumer's sources and leaves its tests out", () => {
		expect( parsed.fileNames ).toEqual( [ `${ dir }/src/probe-4417.ts` ] );
	} );
} );
