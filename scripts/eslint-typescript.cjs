/**
 * The ESLint override every plugin adds for its `.ts` and `.tsx` sources.
 *
 * `@wordpress/eslint-plugin`'s `recommended` config already parses those files
 * with `@typescript-eslint/parser`; this entry refuses each way past the type
 * checker: an explicit `any`, a non-null `!`, a `@ts-ignore`,
 * `@ts-expect-error` or `@ts-nocheck`, and a cast through `unknown` or
 * `never`, written with `as` or angle brackets (`x as unknown as T`).
 * A destructured parameter is documented by its root alone, because its type
 * already names each member; a nested `@param` written anyway must name a
 * member the pattern declares, which the `local` plugin in
 * `scripts/eslint-plugin-local/` checks.
 *
 * It exports `override`, which a config lists among its `overrides`, and
 * `unusedVars`, the unused-variable options its `.ts` rule takes and which a
 * config hands its `.js` `no-unused-vars` too, so the two cannot drift.
 */

/** A `_`-prefixed argument holds a signature's position and goes unused. */
const unusedVars = { ignoreRestSiblings: true, argsIgnorePattern: '^_' };

const override = {
	files: [ '**/*.ts', '**/*.tsx' ],
	plugins: [ 'local' ],
	rules: {
		'@typescript-eslint/no-explicit-any': 'error',
		'@typescript-eslint/no-non-null-assertion': 'error',
		// The base rule, which a config's `rules` re-enables, double-counts.
		'no-unused-vars': 'off',
		'@typescript-eslint/no-unused-vars': [ 'error', unusedVars ],
		// The type names a destructured parameter's members; the root says why.
		'jsdoc/require-param': [ 'error', { checkDestructured: false } ],
		'jsdoc/check-param-names': [ 'error', { checkDestructured: false } ],
		'local/nested-param-names': 'error',
		'@typescript-eslint/ban-ts-comment': [
			'error',
			{
				'ts-expect-error': true,
				'ts-ignore': true,
				'ts-nocheck': true,
			},
		],
		'no-restricted-syntax': [
			'error',
			{
				selector:
					':matches(TSAsExpression, TSTypeAssertion)[expression.type=/^(TSAsExpression|TSTypeAssertion)$/][expression.typeAnnotation.type=/^TS(Unknown|Never)Keyword$/]',
				message:
					'A cast through unknown or never hides a type error; narrow the value instead.',
			},
		],
	},
};

module.exports = { override, unusedVars };
