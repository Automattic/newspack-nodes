/**
 * This example's `babel.config.js` compiles the substrate's `.ts` modules,
 * which its suite imports through `@newspack-nodes/*`, with the semantics the
 * substrate's own config gives them: a `declare` field emits nothing, so a
 * subclass keeps the value its base assigned.
 */

describe( 'babel-jest over a substrate .ts module', () => {
	it( 'keeps the value a base assigns to a declared field', () => {
		const {
			Child,
		} = require( '../../../../../src/build-kit/__tests__/fixtures/ts-babel/declared' );
		expect( new Child().label ).toBe( 'base-label-8143' );
	} );
} );
