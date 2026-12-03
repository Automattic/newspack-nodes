#!/usr/bin/env node
/**
 * lint-contract — fail the build on the ADR violations that REVIEW KEEPS
 * PASSING, because they are not bugs.
 *
 * Most of RULES catches one shape. A reply is already addressed: the server
 * echoes `TO = FROM`, so it lands on the node that minted it, and its VALUE
 * carries the verb and the arguments it answered. A correlation table, a
 * minted id, a parked resolver pair, a registry of pending replies and a KEY
 * demux each re-derive that by hand. Each one WORKS, which is why a
 * correctness review nods it through and why this gate exists instead.
 *
 * Three more rules cover the two other decisions with that property: the
 * wall-clock timer grid (ADR-17), and node-class resolution by NAME (ADR-16).
 * A subclass computing its own boundary, or a hook naming a class, works
 * until a second cadence or a second bundle arrives.
 *
 * Six rules read PHP: a command checking its own role, which `dispatch()` does
 * against the role the command declares (ADR-26); a durable arm built outside the
 * Table that owns it (ADR-24); a log stamp spelled by hand (ADR-29); a class
 * taking `Fanout_Targets` without ever fanning out, which declares a target
 * that is not read by any delivery (ADR-19); a command signed outside
 * `Command_Auth`, whose `mint_for()` is the one signed mint (ADR-15); and an
 * index walked by hand outside `Partition_Node`, where `locate_by()` and
 * `read_many()` find and read keyed records (ADR-18).
 *
 * See ADR-7, AGENTS.md ("A reply is already addressed — never correlate it")
 * and docs/architecture-guide.md on the response envelope.
 *
 * RULES grows from `/adr-review`: a violation that reaches a human reviewer is a
 * shape this file did not know about. A proposed rule ships with the count of
 * conformant lines it would ALSO flag, because a rule with false positives just
 * teaches everyone to write `contract-ok:` and then the gate means nothing.
 *
 *     node scripts/lint-contract.mjs [paths…]
 *
 * With no paths it walks `src/`, `examples/` and `includes/`; lint-staged
 * hands it the staged files. Every
 * violation prints as `file:line [id] why` and the process exits 1. One line
 * may opt out with `contract-ok:` and a reason on it; a whole file that
 * implements the routing belongs in EXEMPT instead.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { SOURCE_EXT, SOURCE_FILE, walkFiles } from './lib/walk-files.mjs';

/**
 * The plugin directory the gate runs in. Violations are reported relative to
 * it, and the search for a substrate runtime starts from it.
 */
const ROOT = process.cwd();

/**
 * Files that implement the routing itself, matched as whole paths. TimerNode
 * owns the wall-clock grid and the runtime's index re-exports its phase
 * (ADR-17), and this file spells every forbidden shape out as a regex. A file
 * that trips a rule on a line or two stays scanned and opts those lines out
 * with `contract-ok:`: the interpreter reads the `completion` KEY as a request
 * mode, and the Shell stamps the ID a REPL session forges.
 */
const EXEMPT = [
	new RegExp( `^src/runtime/(timer-node|index)\\.${ SOURCE_EXT }$` ),
	/^scripts\/lint-contract\.mjs$/,
];

/**
 * Violating files queued for deletion, each mapped to what replaces it. Kept
 * apart from EXEMPT and reported on EVERY run: a violation parked in a quiet
 * allow-list is how a gate ends up certifying the shape it was built to catch.
 * An entry goes when its file does, and empty is the goal.
 *
 * @type {Object<string,string>}
 */
const CONDEMNED = {};

/**
 * The interpreter declaration BUILTIN reads its class names out of: this
 * repo's own runtime, the sibling substrate a consumer builds against, or the
 * `.newspack-nodes` checkout a consumer's release workflow clones. Undefined
 * for a plugin with none of the three.
 */
const RUNTIME = [
	join( ROOT, 'src/runtime/command-interpreter-node' ),
	join( ROOT, '../newspack-nodes/src/runtime/command-interpreter-node' ),
	join( ROOT, '.newspack-nodes/src/runtime/command-interpreter-node' ),
]
	.flatMap( ( stem ) => [ `${ stem }.ts`, `${ stem }.js` ] )
	.find( existsSync );

/**
 * The class names a runtime file declares in its `includeNodes` table: the
 * object literal after `X.includeNodes =` or a typed `static includeNodes: T =`,
 * whose entries are `Name,` or `Name: Class,`, read with comments removed. A
 * type operator after the closing brace falls outside the match. A file with no
 * table, an empty one, or an entry it cannot read as a bare name (a spread, a
 * quoted key) fails the gate: a quiet partial set would pass every name lookup.
 *
 * @param {string} file The runtime file to read.
 * @return {Set<string>} The table's keys.
 */
function classTable( file ) {
	const refuse = ( why ) => {
		console.error( `lint-contract: ${ relative( ROOT, file ) }: ${ why }` );
		process.exit( 1 );
	};
	const body = readFileSync( file, 'utf8' )
		.replace( /\/\*[\s\S]*?\*\//g, '' )
		.replace( /\/\/.*$/gm, '' )
		.match(
			/(?:\.|\bstatic\s+)includeNodes\s*(?::(?:[^={};\n]|=>)+)?=\s*\{([^}]*)\}/
		)?.[ 1 ];
	const names = new Set();
	for ( const entry of ( body ?? '' ).split( /[,\n]/ ) ) {
		const name = entry.trim().replace( /\s*:.*$/, '' );
		if ( name && ! /^\w+$/.test( name ) ) {
			refuse( `cannot read the includeNodes entry ${ name }` );
		}
		if ( name ) {
			names.add( name );
		}
	}
	if ( ! names.size ) {
		refuse( 'no includeNodes class table found' );
	}
	return names;
}

/**
 * The runtime's own node classes, read from the `includeNodes` declaration.
 * Every bundle ships them, so resolving one of these by name is safe (ADR-16).
 *
 * Null when the substrate is out of reach: no checkout beside the plugin or
 * in `.newspack-nodes` (cache-cozy in CI). The two rules that need the names
 * then stand down rather than the whole gate exiting: six rules running beats
 * eight not running. A runtime that IS present and yields no table fails the
 * gate, because the same two rules would pass on a layout change.
 *
 * @type {Set<string>|null}
 */
const BUILTIN = RUNTIME ? classTable( RUNTIME ) : null;

if ( ! RUNTIME ) {
	console.warn(
		'lint-contract: no substrate runtime class table; skipping name-lookup-in-hook'
	);
}

/**
 * A PHP source with its comments removed, so a call a docblock or a trailing
 * comment only names does not count as one. PHP's own tokenizer does the
 * stripping through `php -w`, so a `/*`, `//` or `#` inside a string, a
 * heredoc or a nowdoc stays code; `-w` also collapses whitespace, which
 * callers here never read. A missing `php` throws rather than passing the file.
 *
 * @param {string} text A file's whole text.
 * @return {string} The text with every comment removed.
 */
const withoutComments = ( text ) =>
	execFileSync( 'php', [ '-w' ], { input: text, encoding: 'utf8' } );

/**
 * The rules, each a regex tested against a single source line of the language
 * `lang` names, JavaScript when absent. `id` names the shape in the output,
 * `why` is the sentence a developer reads there, and an optional `skip`
 * receives the match, the file and the file's whole text and waves a hit
 * through — how the two name-lookup rules let the builtin classes past, the
 * arm rule its Table, and the fan-out rule a file whose code, comments
 * aside, does fan out.
 */
const RULES = [
	{
		// @longform
		// Accumulating INTO a prior map is the table; one built fresh from a
		// single reply is a payload — `{ [args[0]]: … }` keys SSE positions.
		id: 'reply-keyed-map',
		test: /\.\.\.\s*\w[^,]*,\s*\[\s*(?:args|arguments)\s*\[\s*0\s*\]\s*\]\s*:|\[\s*(?:args|arguments)\s*\[\s*0\s*\]\s*\]\s*=(?!=)/,
		why: 'filing a reply under its own argument builds a correlation table; the reply already landed on the node that asked (ADR-7)',
	},
	{
		id: 'resolver-pair',
		test: /\{\s*resolve\s*,\s*reject\s*\}/,
		why: 'parking a promise resolver pairs a reply to a caller by order or key; the reply already landed on the node that asked (ADR-7)',
	},
	{
		id: 'promise-registry',
		test: /(waiters|inflight|inFlight|awaiting|pendingReplies)\w*(Ref)?\s*=\s*(useRef\(\s*)?\[|\.(push|shift)\(\s*\{\s*resolve/,
		why: 'a registry of pending resolvers pairs replies by order or id; read the verb and arguments off the reply instead',
	},
	{
		// @longform
		// Copying an ID ACROSS (`reply[ID] = sent[ID]`) is the echo the
		// envelope specifies, and a breadcrumb through `formatPosition()` is
		// a record's place (ADR-30); the lookaheads span the whitespace, or
		// `\s*` collapses to empty and the assertion passes on the space.
		id: 'op-id',
		test: /\[\s*ID\s*\]\s*=(?!=)(?!\s*\w+\s*\[\s*ID\s*\])(?!\s*formatPosition\s*\()/,
		why: 'minting a correlation id into message[ID]; TO=FROM is the return address',
	},
	{
		id: 'grid-math',
		test: /\bnextBoundary\b/,
		why: 'the wall-clock grid lives in TimerNode; a subclass picks a harmonic interval and never computes a boundary (ADR-17)',
	},
	{
		// @longform
		// Both operators, one order. The Yoda form cannot be mechanized: a
		// demux (`'completion' === m[ KEY ]`) and a presence check
		// (`'' === m[ KEY ]`) are the same shape, so a rule matching both
		// would flag conformant code and teach everyone `contract-ok:`.
		id: 'key-demux',
		test: /\[\s*KEY\s*\]\s*[!=]==/,
		why: 'using KEY to tell replies apart; KEY is a client tag, not a demultiplexer',
	},
	{
		// The same break one hop out: an option carrying the name.
		id: 'name-lookup-in-option',
		test: /\b(?:viewClass|viewType|nodeClass)\s*:\s*'([A-Z]\w*)'/,
		skip: ( match ) => ! BUILTIN?.size || BUILTIN.has( match[ 1 ] ),
		why: "naming a bundle-registered node class in a hook option: the class map is a per-bundle static, so a station tab building its graph through another bundle's interpreter cannot resolve it — pass the class",
	},
	{
		id: 'name-lookup-in-hook',
		test: /makeNode\(\s*'([A-Z]\w*)'/,
		skip: ( match ) => ! BUILTIN?.size || BUILTIN.has( match[ 1 ] ),
		why: "resolving a bundle-registered node class by NAME: the class map is a per-bundle static, so a station tab building its graph through another bundle's interpreter cannot resolve it — hand makeNode the class",
	},
	{
		id: 'scope-check-in-handler',
		lang: 'php',
		test: /scope_covers\(\s*Capabilities::\$session_scope|Capabilities::require\(/,
		skip: ( match, rel ) => 'includes/class-capabilities.php' === rel,
		why: 'a command checking its own role: declare the role in node_schema and dispatch() refuses it (ADR-26)',
	},
	{
		id: 'durable-arm-outside-table',
		lang: 'php',
		test: /new\s+\\?(?:Newspack_Nodes\\)?(?:Wpdb|Sqlite)_Arm\s*\(/,
		skip: ( match, rel ) => 'includes/class-table-node.php' === rel,
		why: 'a durable arm built outside its Table: build the Table, which owns the arm, its keys and its counters (ADR-24)',
	},
	{
		id: 'stamp-grammar-outside-discovery',
		lang: 'php',
		test: new RegExp(
			[
				/SOURCES_PREFIX\s*\.\s*['"]:/,
				/str_starts_with\s*\([^;]*SOURCES_PREFIX/,
				/Log_Discovery::(?:GROUPS|STAMP_PREFIXES)\b/,
				/'logs'\s*[!=]==\s*\$group\b/,
				/\$group\s*[!=]==\s*['"](?:logs|offsets|deadletter|sources)['"]/,
				/['"]sources['"]\s*[!=]==|[!=]==\s*['"]sources['"]/,
				/explode\(\s*['"][:/]['"]\s*,\s*\$(?:stamp|sub|subscription)\b/,
				/\{\$group\}\//,
				/['"](?:sources|offsets|deadletter|remote)\//,
				/\}\/(?:logs|offsets|deadletter)['"/]|['"]\/(?:logs|offsets|deadletter)['"]/,
			]
				.map( ( shape ) => shape.source )
				.join( '|' )
		),
		skip: ( match, rel ) => 'includes/class-log-discovery.php' === rel,
		why: "a log stamp written, parsed or joined to a root by hand: Log_Discovery::stamp_for() writes it and remote_for() a spoke log's name, split() reads it, dir_of() and dirs_matching() resolve it, root() joins a root (ADR-29)",
	},
	{
		id: 'fanout-without-fanout',
		lang: 'php',
		test: /^\s*use\s+\\?(?:Newspack_Nodes\\)?Fanout_Targets\s*[;,{]/,
		skip: ( match, rel, text ) =>
			/\b(?:live_targets|send_signed)\s*\(/.test(
				withoutComments( text )
			),
		why: 'a class taking Fanout_Targets that never fans out: its connect_node stores a target that is not read by any delivery; declare what it writes in extra_targets() (ADR-19)',
	},
	{
		// The blocking operator probe signs its one synchronous POST itself.
		id: 'signed-mint-outside-command-auth',
		lang: 'php',
		test: /\bCommand_Auth::sign_for\s*\(/,
		skip: ( match, rel ) =>
			'includes/class-command-auth.php' === rel ||
			'includes/class-http-out-node.php' === rel,
		why: 'a command signed by hand: Command_Auth::mint_for() checks the session, builds the TM_COMMAND and signs it, the one signed mint (ADR-15)',
	},
	{
		// The tombstone fold reads every line, so it walks by design.
		id: 'index-walk-outside-partition',
		lang: 'php',
		test: /->scan_index\s*\(/,
		skip: ( match, rel ) =>
			'includes/class-partition-node.php' === rel ||
			'includes/trait-dead-letter-queue.php' === rel,
		why: 'resolving keys by walking an index by hand: locate_by( $extract, $wanted ) finds them and read_many() reads them (ADR-18)',
	},
];

/** The language a file is scanned as, by its extension; null for neither. */
const langOf = ( file ) => {
	if ( /\.php$/.test( file ) ) {
		return 'php';
	}
	return SOURCE_FILE.test( file ) ? 'js' : null;
};

/**
 * Is this a test file? A `__tests__` or `tests/` file spells the forbidden
 * shapes out on purpose — a PHP test builds an arm directly, and a JS test
 * stamps `message[ ID ]` and calls `makeNode( 'Dumper' )` to prove the
 * runtime resolves a name.
 */
const isTestPath = ( file ) => /__tests__|\/tests\//.test( file );

/** Is this a file the gate scans: a JS or PHP source that is not a test? */
const isScanned = ( file ) => langOf( file ) && ! isTestPath( file );

/**
 * The roots the no-argument scan walks: the plugin's own JS, and any bundled
 * example's. An example is the code a reader copies, so a violation there
 * teaches itself onward, and scanning only `src/` would let one sit there
 * while `npm run lint:js` reports clean. `walk()` returns nothing for
 * a root that does not exist, so a plugin with no examples scans the same.
 */
const SCAN_ROOTS = [ 'src', 'examples', 'includes' ];

/**
 * The files to scan: the paths given on the command line, or everything under
 * SCAN_ROOTS. lint-staged passes staged paths, tests included, so both
 * entrances filter.
 */
const targets = process.argv.slice( 2 ).length
	? process.argv.slice( 2 ).filter( isScanned )
	: SCAN_ROOTS.flatMap( ( root ) => [
			...walkFiles( join( ROOT, root ), {
				match: new RegExp( `\\.(php|${ SOURCE_EXT })$` ),
				exempt: isTestPath,
			} ),
	  ] );

/** Violations found. One is enough to exit 1. */
let failed = 0;

/** CONDEMNED files met on this run, warned about once the scan is done. */
const parked = [];
for ( const file of targets ) {
	const rel = relative( ROOT, file );
	if ( EXEMPT.some( ( exempt ) => exempt.test( rel ) ) ) {
		continue;
	}
	if ( CONDEMNED[ rel ] ) {
		parked.push( `${ rel } — ${ CONDEMNED[ rel ] }` );
		continue;
	}
	const lang = langOf( file );
	const text = readFileSync( file, 'utf8' );
	const lines = text.split( '\n' );
	lines.forEach( ( line, i ) => {
		// Prose is not code; failing a build over a docblock teaches docblocks.
		const code = line.trim();
		if (
			line.includes( 'contract-ok:' ) ||
			code.startsWith( '*' ) ||
			code.startsWith( '//' ) ||
			code.startsWith( '#' ) ||
			code.startsWith( '/*' )
		) {
			return;
		}
		for ( const rule of RULES ) {
			if ( ( rule.lang ?? 'js' ) !== lang ) {
				continue;
			}
			const match = rule.test.exec( line );
			if ( match && ! rule.skip?.( match, rel, text ) ) {
				console.error(
					`${ rel }:${ i + 1 }  [${ rule.id }]  ${ rule.why }`
				);
				failed++;
			}
		}
	} );
}

for ( const entry of parked ) {
	console.warn(
		`contract lint: NOT SCANNED, awaiting deletion — ${ entry }`
	);
}

if ( failed ) {
	console.error(
		`\n${ failed } contract violation(s). A reply carries the verb and the arguments it answered; read those.`
	);
	process.exit( 1 );
}
console.log( 'contract lint clean' );
