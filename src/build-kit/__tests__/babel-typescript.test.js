/**
 * jest compiles a `.ts` module through `babel.config.js` with the semantics
 * esbuild's `TS_SEMANTICS` gives the bundle: a `declare` field emits nothing,
 * so a subclass keeps the value its base assigned, and an import naming only
 * a type stays, so the imported module still runs.
 */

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
