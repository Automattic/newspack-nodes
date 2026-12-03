/**
 * The `@babel/preset-typescript` entry every plugin's `babel.config.js` lists
 * among its presets.
 *
 * It strips types from `.ts` and `.tsx` files alone, with the semantics
 * esbuild's `TS_SEMANTICS` in `src/build-kit/index.mjs` gives the bundle: a
 * `declare` field emits nothing (`allowDeclareFields`), and an import is
 * removed only when written `import type` (`onlyRemoveTypeImports`).
 *
 * Babel resolves the preset's name from the config listing it, so each plugin
 * loads its own installed copy.
 */

module.exports = [
	'@babel/preset-typescript',
	{ onlyRemoveTypeImports: true, allowDeclareFields: true },
];
