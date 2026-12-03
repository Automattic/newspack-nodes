#!/usr/bin/env node
/**
 * make-pot.mjs — write `languages/<slug>.pot` through WP-CLI's
 * `i18n make-pot`, with the strings of TypeScript sources included.
 *
 * WP-CLI scans `.js` and `.jsx` and never `.ts` or `.tsx`. This strips the
 * types from every `src/**\/*.{ts,tsx}` but `__tests__/` and `*.d.ts` into a
 * staging tree under `build/`, which mirrors each source path with a `.js` or
 * `.jsx` extension and keeps every line where it was (`retainLines`). In the
 * plugin's container it runs make-pot twice: once rooted at the staging tree,
 * whose references this rewrites to the TypeScript files they came from, and
 * once over the plugin as before, merging that rewritten `.pot` in, so the
 * audit reads every string and the JavaScript references stay as WP-CLI wrote
 * them. The staging tree and the container's temporary files are removed
 * whatever happens.
 *
 * The first run is rooted at the staging tree because Docker Desktop's file
 * share can keep a stale listing of a directory the container has read, such
 * as `build/`, which would hide a staging tree made inside it from a walk.
 *
 * The slug and the container are the `PLUGIN_SLUG` and `CONTAINER` that
 * `scripts/pre-push.local` declares. The container mounts the dndocker tree
 * at `/services`, so it reads the plugin at its path from there; WP-CLI runs
 * as the publisher the container's `PUB_ID` names, and the mount is
 * read-only, so each `.pot` comes back on stdout.
 *
 * Usage: node scripts/make-pot.mjs   (from the plugin directory)
 * Exit 0 with the `.pot` written; exit 1 naming what failed.
 */
// eslint-disable-next-line import/no-extraneous-dependencies -- @babel/core is a devDependency; the resolver names its @types package.
import { transformSync } from '@babel/core';
import { execFileSync } from 'node:child_process';
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import babelTypescript from './babel-typescript.cjs';
import { walkFiles } from './lib/walk-files.mjs';

const EXCLUDE = 'node_modules,build,vendor,tests,__tests__,release';
const TYPESCRIPT = /\.tsx?$/;
const ROOT_MOUNT = '/services/';

/**
 * Run make-pot over `$2` for the domain `$1`, with the flags after them, in a
 * fresh temporary directory: stdin is merged in, and stdout is the `.pot`.
 */
const IN_TMP =
	'tmp=$(mktemp -d "/tmp/$1.XXXXXX") || exit 1; ' +
	'slug=$1; source=$2; shift 2; cat > "$tmp/merge.pot" && ' +
	'wp i18n make-pot "$source" "$tmp/out.pot" "--domain=$slug" ' +
	'"--merge=$tmp/merge.pot" "$@" >&2 && cat "$tmp/out.pot"; status=$?; ' +
	'rm -f "$tmp/merge.pot" "$tmp/out.pot"; rmdir "$tmp"; exit $status';

/**
 * The constants `scripts/pre-push.local` declares, read as the hook reads
 * them, with `HOST` set to this machine's short name.
 *
 * @param {string} dir Plugin directory.
 * @return {{slug: string, container: string}} The plugin's slug and container.
 */
function localConstants( dir ) {
	const [ slug, container ] = execFileSync(
		'bash',
		[
			'-c',
			'HOST=$(hostname -s); . scripts/pre-push.local; ' +
				'printf "%s\\n" "${PLUGIN_SLUG:-}" "${CONTAINER:-}"',
		],
		{ cwd: dir, encoding: 'utf8' }
	).split( '\n' );
	if ( ! slug || ! container ) {
		throw new Error(
			'scripts/pre-push.local declares no PLUGIN_SLUG or no CONTAINER'
		);
	}
	return { slug, container };
}

/**
 * The plugin's path inside the container: its host path from `/services/` on.
 *
 * @param {string} dir Plugin directory, resolved.
 * @return {string} The container path.
 */
function containerPath( dir ) {
	const at = dir.indexOf( ROOT_MOUNT );
	if ( at < 0 ) {
		throw new Error( `${ dir } is not under a ${ ROOT_MOUNT } tree` );
	}
	return dir.slice( at );
}

/**
 * Strip the types from each TypeScript source into the staging tree.
 *
 * @param {string} dir   Plugin directory.
 * @param {string} stage Staging directory, relative to the plugin.
 * @param {Made}   made  Collects every file and directory made.
 * @return {Map<string,string>} Path in the stage => source path in the plugin.
 */
function stageTypescript( dir, stage, made ) {
	const sources = new Map();
	const exempt = ( path ) =>
		path.includes( '/__tests__/' ) || path.endsWith( '.d.ts' );
	for ( const source of walkFiles( join( dir, 'src' ), {
		match: TYPESCRIPT,
		exempt,
	} ) ) {
		const relative = source.slice( dir.length + 1 );
		const staged = relative
			.replace( /\.ts$/, '.js' )
			.replace( /\.tsx$/, '.jsx' );
		const { code } = transformSync( readFileSync( source, 'utf8' ), {
			filename: source,
			cwd: dir,
			babelrc: false,
			configFile: false,
			presets: [ babelTypescript ],
			retainLines: true,
		} );
		makeDirs( dir, dirname( join( stage, staged ) ), made );
		writeFileSync( join( dir, stage, staged ), code );
		made.files.push( join( stage, staged ) );
		sources.set( staged, relative );
	}
	return sources;
}

/**
 * Create a relative directory and every missing parent, recording each one.
 *
 * @param {string} dir      Plugin directory.
 * @param {string} relative Directory to create.
 * @param {Made}   made     Collects every directory made.
 */
function makeDirs( dir, relative, made ) {
	const top = mkdirSync( join( dir, relative ), { recursive: true } );
	if ( top === undefined ) {
		return;
	}
	const first = top.slice( dir.length + 1 );
	const dirs = [];
	for ( let path = relative; ; path = dirname( path ) ) {
		dirs.unshift( path );
		if ( path === first ) {
			break;
		}
	}
	made.dirs.push( ...dirs );
}

/**
 * The publisher a container runs WordPress as, its `PUB_ID`.
 *
 * @param {string} container Container name.
 * @return {string} The user name.
 * @throws {Error} When the container sets no `PUB_ID`.
 */
function publisherOf( container ) {
	const user = execFileSync(
		'docker',
		[ 'exec', container, 'sh', '-c', 'printf %s "${PUB_ID:-}"' ],
		{ encoding: 'utf8' }
	);
	if ( '' === user ) {
		throw new Error( `${ container } sets no PUB_ID to run WP-CLI as` );
	}
	return user;
}

/**
 * Run make-pot as the publisher in the container, from the plugin's directory.
 *
 * @param {Object}   where           Where to run.
 * @param {string}   where.container Container name.
 * @param {string}   where.user      The publisher WP-CLI runs as.
 * @param {string}   where.path      Plugin path inside the container.
 * @param {string}   where.slug      Text domain.
 * @param {string}   source          Directory to scan, relative to the plugin.
 * @param {string[]} flags           make-pot's other flags.
 * @param {string}   merge           A `.pot` to merge in; '' merges nothing.
 * @return {string} The `.pot` WP-CLI wrote.
 */
function makePot( { container, user, path, slug }, source, flags, merge ) {
	return execFileSync(
		'docker',
		[
			'exec',
			'-i',
			'-u',
			user,
			'-w',
			path,
			container,
			'sh',
			'-c',
			IN_TMP,
			'make-pot',
			slug,
			source,
			...flags,
		],
		{ encoding: 'utf8', input: merge, stdio: [ 'pipe', 'pipe', 'inherit' ] }
	);
}

/**
 * Point every reference of the staging run at its TypeScript source.
 *
 * @param {string}             pot     The `.pot` of the staging run.
 * @param {Map<string,string>} sources Path in the stage => source path.
 * @return {string} The `.pot` with each reference rewritten.
 */
function rewriteReferences( pot, sources ) {
	const rewrite = ( reference ) => {
		const colon = reference.lastIndexOf( ':' );
		const source = sources.get( reference.slice( 0, colon ) );
		if ( source === undefined ) {
			throw new Error( `no TypeScript source staged as ${ reference }` );
		}
		return source + reference.slice( colon );
	};
	return pot.replace(
		/^#: (.*)$/gm,
		( line, references ) =>
			'#: ' + references.split( ' ' ).map( rewrite ).join( ' ' )
	);
}

/**
 * Remove what staging made: every file, then each directory deepest first.
 *
 * @param {string} dir  Plugin directory.
 * @param {Made}   made Every file and directory made, each in creation order.
 */
function unstage( dir, made ) {
	for ( const file of made.files ) {
		rmSync( join( dir, file ), { force: true } );
	}
	for ( const madeDir of [ ...made.dirs ].reverse() ) {
		rmdirSync( join( dir, madeDir ) );
	}
}

/** @typedef {{files: string[], dirs: string[]}} Made */

const dir = realpathSync( process.cwd() );
const made = { files: [], dirs: [] };
try {
	const { slug, container } = localConstants( dir );
	const where = {
		container,
		user: publisherOf( container ),
		path: containerPath( dir ),
		slug,
	};
	makeDirs( dir, 'build', made );
	const stage = mkdtempSync( join( dir, 'build', 'make-pot-' ) ).slice(
		dir.length + 1
	);
	made.dirs.push( stage );
	const sources = stageTypescript( dir, stage, made );
	const staged = makePot( where, stage, [ '--skip-audit' ], '' );
	const pot = makePot(
		where,
		'.',
		[ `--exclude=${ EXCLUDE }` ],
		rewriteReferences( staged, sources )
	);
	mkdirSync( join( dir, 'languages' ), { recursive: true } );
	writeFileSync( join( dir, 'languages', `${ slug }.pot` ), pot );
} catch ( error ) {
	console.error( `make-pot: ${ error.message }` );
	process.exitCode = 1;
} finally {
	unstage( dir, made );
}
