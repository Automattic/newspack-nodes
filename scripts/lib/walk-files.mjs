/**
 * The one directory walk the lint gates share.
 *
 * `lint-contract`, `lint-comments` and `lint-styles` each read a different set
 * of files but prune the same trees: `node_modules` holds tens of thousands of
 * files against a checkout's few hundred sources, and the rest are generated
 * or vendored, so a hit there would name an artefact instead of its source;
 * `.superpowers` is the git-ignored agent workspace.
 * A caller passes only what differs, the extensions it reads and the paths it
 * exempts.
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** The extension of a JavaScript or TypeScript source, as a pattern body. */
export const SOURCE_EXT = '[cm]?[jt]sx?';

/** A path that names a JavaScript or TypeScript source. */
export const SOURCE_FILE = new RegExp( `\\.${ SOURCE_EXT }$` );

/** Directories that every gate skips. */
const SKIP_DIRS = new Set( [
	'node_modules',
	'vendor',
	'.git',
	'.superpowers',
	'build',
	'release',
] );

/**
 * Every file under a directory that matches and is not exempt, depth-first.
 * A directory that does not exist yields nothing.
 *
 * @param {string}                   dir              Directory to walk.
 * @param {Object}                   options          What this gate reads.
 * @param {RegExp}                   options.match    Pattern a file path must satisfy.
 * @param {function(string):boolean} [options.exempt] True for a path to skip.
 * @return {IterableIterator<string>} Paths of the files found.
 */
export function* walkFiles( dir, { match, exempt = () => false } ) {
	if ( ! existsSync( dir ) ) {
		return;
	}
	for ( const entry of readdirSync( dir, { withFileTypes: true } ) ) {
		const full = join( dir, entry.name );
		if ( entry.isDirectory() ) {
			if ( ! SKIP_DIRS.has( entry.name ) ) {
				yield* walkFiles( full, { match, exempt } );
			}
		} else if ( entry.isFile() && match.test( full ) && ! exempt( full ) ) {
			yield full;
		}
	}
}
