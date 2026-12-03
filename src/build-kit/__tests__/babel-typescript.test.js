/**
 * jest compiles a `.ts` module through `babel.config.js` with the semantics
 * esbuild's `TS_SEMANTICS` gives the bundle: a `declare` field emits nothing,
 * so a subclass keeps the value its base assigned, and an import naming only
 * a type stays, so the imported module still runs.
 */

const path = require( 'node:path' );

describe( 'babel-jest over a .ts module', () => {
	beforeEach( () => {
		delete globalThis.effectRan;
		jest.resetModules();
	} );

	it( 'keeps the value a base assigns to a declared field', () => {
		const { Child } = require( './fixtures/ts-babel/declared' );
		expect( new Child().label ).toBe( 'base-label-8143' );
	} );

	it( 'keeps an import that names only a type', () => {
		require( './fixtures/ts-babel/declared' );
		expect( globalThis.effectRan ).toBe( 'effect-ran-5530' );
	} );
} );

/**
 * Every plugin's `babel.config.js` lists the one preset entry in
 * `scripts/babel-typescript.cjs`, which carries both options on.
 */
describe( 'the shared preset-typescript entry', () => {
	const root = path.resolve( __dirname, '../../..' );
	const shared = () =>
		require( path.join( root, 'scripts/babel-typescript.cjs' ) );

	it( 'turns both TS_SEMANTICS options on', () => {
		expect( shared() ).toEqual( [
			'@babel/preset-typescript',
			{ onlyRemoveTypeImports: true, allowDeclareFields: true },
		] );
	} );

	it.each( [
		'babel.config.js',
		'examples/example-ai-newsletter/babel.config.js',
	] )( '%s lists it', ( file ) => {
		expect( require( path.join( root, file ) ).presets ).toContain(
			shared()
		);
	} );
} );
