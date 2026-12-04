/**
 * The browser REPL's front-end, in two forms over one tokenizer: `ShellNode`,
 * the live parser a typed line is filled into, and `parseStatements()`, the
 * side-effect-free reader a draft topology's TSL is parsed with.
 *
 * A typed line becomes ONE positional Message (ADR-2) filled into the sink the
 * host wires, which carries it on to `_command_interpreter`. Builtins (`print`,
 * `var`, `debug_level`) act and emit through `_stdout`, minting no Message
 * (ADR-13).
 *
 * The verb vocabulary mirrors PHP `Shell_Node`: ping / tell / send / send_eof /
 * request / cmd, plus the bare-command default that sends TM_COMMAND to the cwd.
 * TO is `prefix( path )` against that cwd, which starts empty (the local graph)
 * and a host moves with `cd`. FROM is the bare reply node `_output` (the
 * Dumper); scoping a reply to one SSE session is `_sse:{session}`'s job downstream.
 */

import { markLocal } from './command-auth';
import { Core } from './core';
import { attemptEach, messageOf, raise } from './failures';
import { MAX_DEBUG_LEVEL } from './dumper-node';
import { Node, serializeArg } from './node';
import { isDumperNode } from './node-kinds';
import {
	newMessage,
	TYPE,
	FROM,
	TO,
	ID,
	KEY,
	TIMESTAMP,
	VALUE,
	TM_COMMAND,
	TM_PING,
	TM_INFO,
	TM_BYTESTREAM,
	TM_STRUCT,
	TM_EOF,
	TM_REQUEST,
	TM_NOREPLY,
} from './message';
import type { Message } from './message';
import type { NodeSchemaRecord } from './node';
import names from './reserved-node-names.json';

/**
 * One canonical TSL statement: `verb` the canonical verb, `values` the
 * quote-stripped tokens, `spans` the same tokens verbatim, `raw` the canonical
 * single-line form, and `line` the 1-based first physical source line.
 */
export interface Statement {
	verb: string;
	values: string[];
	spans: string[];
	raw: string;
	line: number;
}

/** One token in both forms: `value` quote-stripped, `raw` its span verbatim. */
interface ScannedToken {
	value: string;
	raw: string;
}

/** The skin callbacks a host hands its Shell; each is optional. */
interface SkinHost {
	/** Prints the skin registry. */
	listSkins?: () => void;
	/** Applies the named skin, or refuses it. */
	setSkin?: ( name: string ) => void;
}

/** One statement's raw text, before tokenizing, and its first source line. */
interface IndexedStatement {
	/** The statement as written. */
	text: string;
	/** The 1-based first physical line of its run. */
	line: number;
}

/**
 * Verb aliases the interpreter's dispatch table resolves — the ONE table the
 * static front-end applies on the tokenized verb (make/connect/disconnect and
 * the command family). Mirrors PHP Shell_Node::VERB_ALIASES.
 */
const VERB_ALIASES: Record< string, string > = {
	make: 'make_node',
	connect: 'connect_node',
	disconnect: 'disconnect_node',
	command: 'command_node',
	cmd: 'command_node',
};

/**
 * The `var` grammar — `<name> [ <op> [ <value> ] ]`, carrying the operator set
 * of Shell3's `$H{'var'}`. Mirrors PHP Shell_Node::VAR_GRAMMAR.
 */
const VAR_GRAMMAR =
	/^([^\s=+\-*/.|]+(?:\.[^\s=+\-*/.|]+)*)\s*(\/\/=|\|\|=|[.+\-*/]=|\+\+|--|=)?([\s\S]*)$/;

/**
 * Per-quote-type escapes, following Shell3's string1/string2/string3
 * expansion. Double quotes expand sequences; single quotes and backticks stay
 * literal so a deferred `<token>` survives to its downstream binder. An
 * unlisted `\X` keeps both characters (Perl leaves it untouched too).
 */
const ESCAPES: Record< string, Record< string, string > > = {
	'"': {
		e: '\x1b',
		n: '\n',
		r: '\r',
		t: '\t',
		'"': '"',
		'\\': '\\',
		'<': '<',
		'>': '>',
	},
	"'": { "'": "'", '\\': '\\' },
	'`': { '`': '`', '\\': '\\' },
};

/**
 * The one tokenizer state machine ('/"/` + backslash escapes): splits on
 * unquoted whitespace; an empty quoted string still counts as a token. Yields
 * both forms per token — `value` (quote chars stripped, escapes resolved;
 * mirrors PHP Shell_Node::tokenize byte-for-byte) and `raw` (the span
 * verbatim, so quote TYPE survives: double quotes interpolate `<…>`, single
 * quotes/backticks defer them — see interpolate()).
 *
 * @param line Trimmed line.
 * @return Token pairs, plus the quote char of a run left open at EOL (or null).
 */
export function scanTokens( line: string ): {
	tokens: ScannedToken[];
	openQuote: string | null;
} {
	const tokens: ScannedToken[] = [];
	let buf = '';
	let raw = '';
	let inQuote: string | null = null;
	let inToken = false;
	for ( let i = 0; i < line.length; i++ ) {
		const ch = line[ i ];
		if ( null !== inQuote ) {
			// Escapes are quote-typed: only double quotes expand sequences.
			if ( '\\' === ch && i + 1 < line.length ) {
				const next = line[ ++i ];
				raw += ch + next;
				buf += ESCAPES[ inQuote ][ next ] ?? ch + next;
				continue;
			}
			raw += ch;
			if ( ch === inQuote ) {
				inQuote = null;
			} else {
				buf += ch;
			}
			continue;
		}
		// Shell3:411 string4 — `\X` is a literal X; a trailing `\` is skipped.
		if ( '\\' === ch && i + 1 < line.length ) {
			raw += ch + line[ i + 1 ];
			buf += line[ ++i ];
			inToken = true;
			continue;
		}
		// Shell3:303 — outside a quote, `#` comments out the rest.
		if ( '#' === ch ) {
			break;
		}
		if ( '"' === ch || "'" === ch || '`' === ch ) {
			inQuote = ch;
			inToken = true; // empty quoted string still counts as a token.
			raw += ch;
			continue;
		}
		if ( ' ' === ch || '\t' === ch ) {
			if ( inToken ) {
				tokens.push( { value: buf, raw } );
				buf = '';
				raw = '';
				inToken = false;
			}
			continue;
		}
		buf += ch;
		raw += ch;
		inToken = true;
	}
	if ( inToken ) {
		tokens.push( { value: buf, raw } );
	}
	return { tokens, openQuote: inQuote };
}

/**
 * Quote-aware tokenizer ('/"/`): splits on unquoted whitespace, strips the
 * quote chars; an empty quoted string still counts as a token. Mirrors PHP
 * Shell_Node::tokenize so verb/arg slicing matches byte-for-byte.
 *
 * @param line Interpolated, trimmed line.
 * @return Tokens with quote chars removed and runs collapsed.
 */
export function tokenize( line: string ): string[] {
	return scanTokens( line ).tokens.map( ( t ) => t.value );
}

/**
 * Inverse of tokenize() for a SINGLE token: quote and escape a value so
 * tokenize() delivers it back as one intact token — how the Inspector's Struct
 * prompt hands JSON to `send_struct` without escaping it itself. It is exactly
 * serializeArg, because the tokenizer resolves escapes: every value round-trips,
 * including one carrying every quote character.
 *
 * @param value The token to quote (e.g. a JSON string).
 * @return The value quoted and escaped for tokenize() to recover.
 */
export function quoteToken( value: string ): string {
	return serializeArg( value );
}

/**
 * Split a typed line on unquoted `;` into statements (quotes shield interior
 * `;`). Mirrors PHP Shell_Node::split_statements for a single line.
 *
 * @param line Raw line from the REPL input.
 * @return Zero or more individual statements.
 */
export function splitStatements( line: string ): string[] {
	const statements: string[] = [];
	let buf = '';
	let inQuote: string | null = null;
	for ( let i = 0; i < line.length; i++ ) {
		const ch = line[ i ];
		if ( null !== inQuote ) {
			// Keep `\`-escapes verbatim; an escaped quote must not close here.
			if ( '\\' === ch && i + 1 < line.length ) {
				buf += ch + line[ ++i ];
				continue;
			}
			buf += ch;
			if ( ch === inQuote ) {
				inQuote = null;
			}
			continue;
		}
		if ( '\\' === ch && i + 1 < line.length ) {
			buf += ch + line[ ++i ];
			continue;
		}
		// A `;` inside a comment tail must not split the statement.
		if ( '#' === ch ) {
			buf += line.slice( i );
			break;
		}
		if ( "'" === ch || '"' === ch || '`' === ch ) {
			inQuote = ch;
			buf += ch;
			continue;
		}
		if ( ';' === ch ) {
			const trimmed = buf.trim();
			if ( '' !== trimmed ) {
				statements.push( trimmed );
			}
			buf = '';
			continue;
		}
		buf += ch;
	}
	const tail = buf.trim();
	if ( '' !== tail ) {
		statements.push( tail );
	}
	return statements;
}

/**
 * splitStatements over a whole script, each statement carrying the 1-based
 * first physical line of its run — the only thing parseStatements needs that
 * splitStatements didn't already compute. Mirrors PHP
 * Shell_Node::split_statements_indexed (mid-quote newlines are token content).
 *
 * @param script Raw TSL text.
 * @return Indexed statement runs.
 */
function splitStatementsIndexed( script: string ): IndexedStatement[] {
	const statements: IndexedStatement[] = [];
	let buf = '';
	let inQuote: string | null = null;
	let stmtLine = 0;
	let lineNo = 0;
	for ( const line of String( script ).split( '\n' ) ) {
		lineNo++;
		if ( null !== inQuote ) {
			// Mid-quote: the newline is token content, keep accumulating.
			buf += '\n';
		} else {
			const leading = line.trim();
			if ( '' === leading ) {
				continue;
			}
			if ( '#' === leading[ 0 ] ) {
				// Whole-line comment — don't scan for `;` inside it.
				statements.push( { text: leading, line: lineNo } );
				continue;
			}
		}
		for ( let i = 0; i < line.length; i++ ) {
			const ch = line[ i ];
			if ( null !== inQuote ) {
				// An escaped quote must not close the run.
				if ( '\\' === ch && i + 1 < line.length ) {
					buf += ch + line[ ++i ];
					continue;
				}
				buf += ch;
				if ( ch === inQuote ) {
					inQuote = null;
				}
				continue;
			}
			if ( '\\' === ch && i + 1 < line.length ) {
				if ( 0 === stmtLine ) {
					stmtLine = lineNo;
				}
				buf += ch + line[ ++i ];
				continue;
			}
			// A `;` inside a comment tail must not split the statement.
			if ( '#' === ch ) {
				buf += line.slice( i );
				break;
			}
			if ( "'" === ch || '"' === ch || '`' === ch ) {
				if ( 0 === stmtLine ) {
					stmtLine = lineNo;
				}
				inQuote = ch;
				buf += ch;
				continue;
			}
			if ( ';' === ch ) {
				const trimmed = buf.trim();
				if ( '' !== trimmed ) {
					statements.push( { text: trimmed, line: stmtLine } );
				}
				buf = '';
				stmtLine = 0;
				continue;
			}
			if ( 0 === stmtLine && ' ' !== ch && '\t' !== ch ) {
				stmtLine = lineNo;
			}
			buf += ch;
		}
		if ( null === inQuote ) {
			const tail = buf.trim();
			if ( '' !== tail ) {
				statements.push( { text: tail, line: stmtLine } );
			}
			buf = '';
			stmtLine = 0;
		}
	}
	// EOF mid-quote: buildStatement gets the tail and throws on the open quote.
	const tail = buf.trim();
	if ( '' !== tail ) {
		statements.push( { text: tail, line: stmtLine } );
	}
	return statements;
}

/**
 * A line continues only on an ODD run of trailing backslashes — an even run is
 * escaped literals (`a\\` is one backslash, a complete line). Mirrors PHP
 * Shell_Node::is_continuation.
 *
 * @param line Statement text.
 * @return True when the next line splices onto this one.
 */
function isContinuation( line: string ): boolean {
	return 0 !== ( line.length - line.replace( /\\+$/, '' ).length ) % 2;
}

/**
 * Fold trailing-backslash continuations across the statement stream — the same
 * splice parse() performs, applied statelessly. The joined statement keeps the
 * FIRST physical line of its run. Mirrors PHP
 * Shell_Node::join_statement_continuations.
 *
 * @param indexed Indexed statements.
 * @return Continuation-joined statements.
 */
function joinStatementContinuations(
	indexed: IndexedStatement[]
): IndexedStatement[] {
	const out: IndexedStatement[] = [];
	let acc = '';
	let accLine = 0;
	for ( const statement of indexed ) {
		if ( 0 === accLine ) {
			accLine = statement.line;
		}
		const { text } = statement;
		if ( isContinuation( text ) ) {
			acc += text.slice( 0, -1 );
			continue;
		}
		out.push( { text: acc + text, line: accLine } );
		acc = '';
		accLine = 0;
	}
	if ( '' !== acc ) {
		// Runtime parity: a dangling continuation at EOF fails loud.
		throw new Error(
			`got EOF while waiting for tokens at line ${ accLine }`
		);
	}
	return out;
}

/**
 * The refusal a statement naming `<partition>` earns, or null — mirrors PHP
 * Shell_Node::eager_partition_refusal. The Shell would resolve it before the
 * node could tell the source is per-partition, so it is refused however it is
 * quoted or escaped; a comment is never scanned.
 *
 * @param tokens The statement's tokens.
 * @return The refusal, or null.
 */
function eagerPartitionRefusal( tokens: ScannedToken[] ): string | null {
	const named = tokens.find( ( t ) => t.value.includes( '<partition>' ) );
	return named
		? `"${ named.raw }": <partition> resolves before the node sees it; write {partition}`
		: null;
}

/**
 * Tokenize one joined statement and resolve its verb alias + cwd into the
 * canonical `{ verb, values, spans, raw, line }` record — mirrors PHP
 * Shell_Node::build_statement. Returns null for a comment/blank or a cd/chdir
 * (which only mutates the throwaway shell's cwd). Reuses the ShellNode's own
 * cd()/prefix() so the static and runtime paths route identically.
 *
 * The switch mirrors PHP's verb for verb, because the record has to MEAN what
 * the runtime that executes the statement means: replaying `raw` at the root
 * cwd mints the very Message parse() minted at the live cwd. Dispatch reads
 * token[0] and nothing else — `command_node foo ping` names a verb on foo, not
 * the Shell's `ping`.
 *
 * PHP's, not this file's parse(): every caller reads a TOPOLOGY, and a topology
 * runs on the PHP loader. So the two builtins parse() owns alone —
 * `list_skins`/`set_skin`, which style the browser host — are deliberately NOT
 * modelled here; a `.tsl` naming one gets the cwd command PHP will send.
 *
 * @param  shell The shared throwaway shell carrying the cwd.
 * @param  text  One joined statement.
 * @param  line  1-based first physical source line.
 * @return The canonical statement record, or null for a comment/blank/cd.
 * @throws {Error} On an unterminated quote at end-of-input.
 */
function buildStatement(
	shell: ShellNode,
	text: string,
	line: number
): Statement | null {
	if ( '' === text || '#' === text[ 0 ] ) {
		return null;
	}
	const scanned = scanTokens( text );
	if ( scanned.openQuote ) {
		throw new Error( `got EOF while waiting for tokens: ${ text.trim() }` );
	}
	if ( 0 === scanned.tokens.length ) {
		return null;
	}
	const refusal = eagerPartitionRefusal( scanned.tokens );
	if ( null !== refusal ) {
		throw new Error( refusal );
	}
	let [ tokenValues, tokenSpans ] = [
		scanned.tokens.map( ( t ) => t.value ),
		scanned.tokens.map( ( t ) => t.raw ),
	];
	const verb = VERB_ALIASES[ tokenValues[ 0 ] ] ?? tokenValues[ 0 ];
	let values;
	let spans;
	switch ( verb ) {
		case 'cd':
		case 'chdir':
			// RESOLVES against the cwd and mutates it; emits nothing.
			shell.path = shell.cd( shell.path, tokenValues[ 1 ] ?? '' );
			return null;
		case 'include':
		case 'var':
		case 'print':
		case 'clear':
		case 'debug_level':
		case 'status':
		case 'show_parse':
			// Builtin verbs: shell state, never a message.
			values = [ verb, ...tokenValues.slice( 1 ) ];
			spans = [ verb, ...tokenSpans.slice( 1 ) ];
			break;
		case 'command_node':
		case 'ping':
		case 'request':
		case 'request_node':
		case 'request_struct':
		case 'request_struct_node':
		case 'send':
		case 'send_node':
		case 'send_struct':
		case 'send_struct_node':
		case 'send_eof':
		case 'tell':
		case 'tell_node': {
			// parse() PREFIXES arg[0]; the tail stays opaque.
			const path = shell.prefix( tokenValues[ 1 ] ?? '' );
			values = [ verb, path, ...tokenValues.slice( 2 ) ];
			// path is a resolved VALUE; spans hold source text, so requote it.
			spans = [ verb, serializeArg( path ), ...tokenSpans.slice( 2 ) ];
			break;
		}
		case 'pwd':
			// parse() ignores pwd's tokens; the cwd IS the argument.
			tokenValues = '' === shell.path ? [ 'pwd' ] : [ 'pwd', shell.path ];
			tokenSpans =
				'' === shell.path
					? [ 'pwd' ]
					: [ 'pwd', serializeArg( shell.path ) ];
		// falls through to the cwd routing every bare command takes
		default: {
			// parse()'s default: TM_COMMAND at the cwd, named by verb.
			const head =
				'' === shell.path ? [] : [ 'command_node', shell.path ];
			// The cwd is a VALUE; spans hold source text, so requote it.
			const headSpans =
				'' === shell.path
					? []
					: [ 'command_node', serializeArg( shell.path ) ];
			values = [ ...head, verb, ...tokenValues.slice( 1 ) ];
			spans = [ ...headSpans, verb, ...tokenSpans.slice( 1 ) ];
			break;
		}
	}
	return {
		verb: values[ 0 ],
		values,
		spans,
		raw: spans.join( ' ' ).trim(),
		line,
	};
}

/**
 * The one static TSL statement front-end (JS side): split → join backslash
 * continuations → tokenize → resolve verb aliases + cwd, keeping BOTH token
 * forms. Mirrors PHP Shell_Node::parse_statements byte-for-byte and is
 * parity-pinned against it (tests/fixtures/statements). No side effects: no
 * interpolation, no vars, no node construction.
 *
 * Each statement is `{ verb, values, spans, raw, line }`: `verb` the canonical
 * verb; `values` the quote-stripped tokens (`values[0] === verb`, and for `cmd`
 * `values[1]` is the cwd-resolved path); `spans` the same tokens with quote
 * chars + escapes verbatim; `raw` the canonical single-line form; `line` the
 * 1-based first physical source line.
 *
 * @param  text Raw TSL text.
 * @return The canonical statement list, comments/blanks/cd dropped.
 * @throws {Error} On an unterminated quote at end-of-input.
 */
export function parseStatements( text: string ): Statement[] {
	const shell = new ShellNode();
	const statements: Statement[] = [];
	for ( const joined of joinStatementContinuations(
		splitStatementsIndexed( text )
	) ) {
		const statement = buildStatement( shell, joined.text, joined.line );
		if ( null !== statement ) {
			statements.push( statement );
		}
	}
	return statements;
}

/**
 * Serialize an argument that may already BE authored TSL.
 *
 * A draft keeps raw spans, quote characters intact, because the quote type
 * carries interpolation semantics — double quotes interpolate `<…>`, single
 * quotes and backticks defer. Re-quoting a span would change what it MEANS, so
 * a value that already tokenizes to itself as one span is emitted verbatim.
 *
 * @param value Raw span or plain value; a non-string, such as a schema's
 *              numeric default, is stringified.
 * @return The argument as it should appear in a TSL line.
 */
export function serializeDraftArg( value: unknown ): string {
	const s = String( value );
	const scanned = scanTokens( s );
	const spans = scanned.tokens.map( ( t ) => t.raw );
	// @longform An UNBALANCED quote scans self-identical, so emitting it
	// verbatim corrupts the .tsl. A `;` survives inside a token but SPLITS the
	// statement it lands on, so a bare one must be quoted too. `#` cannot
	// reach the bare test at all — scanTokens breaks the token there — and is
	// listed with it because `serializeArg` must quote both for the same
	// reason: they change the LINE, not the token.
	const bare = 1 === spans.length && scanned.tokens[ 0 ]?.value === s;
	const stable =
		1 === spans.length &&
		spans[ 0 ] === s &&
		! scanned.openQuote &&
		! ( bare && /[#;]/.test( s ) );
	return stable ? s : serializeArg( s );
}

/**
 * Whether an envelope override is set, as PHP Shell_Node's mint reads KEY, ID
 * and TIMESTAMP: empty, null and absent are blank, and anything else,
 * whitespace and '0' included, is a value.
 *
 * @param value An override.
 * @return True when it should be stamped.
 */
const filled = < T >( value: T | null | undefined ): value is T =>
	'' !== ( value ?? '' );

/**
 * Whether a FROM override is set, as PHP Shell_Node's mint reads it with `?:`:
 * blank as `filled()` is, and '0' too, because PHP's '0' is falsy.
 *
 * @param value A FROM override.
 * @return True when it should be stamped.
 */
const filledFrom = < T >( value: T | null | undefined ): value is T =>
	filled( value ) && '0' !== value;

/**
 * The REPL front-end Node: `fill( message )` turns the typed line carried in a
 * TM_BYTESTREAM VALUE into positional Messages filled into the sink. It holds
 * the state a line is parsed against — the cwd, the `var` namespace, the held
 * continuation — and doubles as the throwaway shell `parseStatements()` drives
 * the static TSL front-end with.
 *
 * Anonymous by contract: the name setter throws, because unaddressability is
 * the security boundary (ADR-7).
 */
export class ShellNode extends Node {
	/** The cwd bare commands route to by default. The host sets it. */
	declare path: string;

	/**
	 * `var`-set values, read back by `<name>` interpolation. PHP keeps them
	 * process-global in `Core::$var`; a browser shell owns its own.
	 */
	declare vars: Record< string, string >;

	/** Map `<config:key>` resolves through; a miss warns and yields ''. */
	declare config: Record< string, unknown >;

	/** Lines the local `status` builtin prints; the host fills them. */
	declare statusLines: string[];

	/**
	 * The `show_parse` toggle. PHP dumps every parsed line's tokens while it
	 * is on; nothing here reads the flag.
	 */
	declare showParse: boolean;

	/** Interactive REPLs want replies; a script or topology load unsets it. */
	declare _wantReply: boolean;

	/** Open-quote continuation (raw); the next line resumes it. */
	declare quoteContinuation: string;

	/** Open quote char while continuing ('' = none); drives the prompt. */
	declare pendingQuote: string;

	/** Backslash continuation: the next line splices on, no separator. */
	declare lineContinuation: string;

	/**
	 * A REPL prints a refusal and carries on; a topology load throws it, so a
	 * broken line never builds half a graph. Mirrors PHP's setter.
	 */
	declare _fatalErrors: boolean;

	/** Skin callbacks; the host owns the stylesheet and its storage. */
	declare host: SkinHost;

	/**
	 * Build an unwired shell — empty cwd, no vars, replies wanted, nothing
	 * pending. The host supplies the rest after construction: `path`, `config`,
	 * `statusLines`, `host`, and the `sink` the graph wires.
	 */
	constructor() {
		super();
		this.path = '';
		this.vars = {};
		this.config = {};
		this.statusLines = [];
		this.showParse = false;
		this._wantReply = true;
		this.quoteContinuation = '';
		this.pendingQuote = '';
		this.lineContinuation = '';
		this._fatalErrors = false;
		this.host = {};
	}

	/**
	 * The one entry point (ADR-1): a TM_BYTESTREAM whose VALUE is the typed
	 * line or script. Splits it into statements, parses each, and fills the
	 * sink with whatever became a Message, each inheriting the inbound KEY when
	 * it minted none. Builtins act and emit through `stdout()`; nothing comes
	 * back (ADR-13). TM_EOF reports a held continuation before it forwards, and
	 * anything that is not REPL input passes through rather than being dropped.
	 * Port of PHP `Shell_Node::fill()`.
	 *
	 * The Shell stays unnamed and unroutable, so a message can never ARRIVE
	 * here by routing: a caller either holds this reference or sinks into it.
	 *
	 * Every statement runs whatever an earlier one threw, and what any threw
	 * escapes after the last, as PHP's `attempt_each()` + `raise()` do.
	 *
	 * @param  message Positional Message carrying the line in VALUE.
	 * @throws {Error} What the statements threw; several as an AggregateError.
	 */
	fill( message: Message ): void {
		const sink = this.sink;
		if ( ! sink ) {
			throw new Error( 'fill requires a wired sink' );
		}
		const type = message[ TYPE ];
		const value = message[ VALUE ];
		if ( type & TM_EOF ) {
			// Input closed mid-statement: report before draining.
			this.flushPending();
			message[ FROM ] = this.replyFrom( names.OUTPUT );
			message[ TO ] = this.path;
			sink.fill( message );
			return;
		}
		if ( ! ( type & TM_BYTESTREAM ) || 'string' !== typeof value ) {
			// Not REPL input; PHP passes it through rather than dropping it.
			sink.fill( message );
			return;
		}
		raise(
			attemptEach( splitStatementsIndexed( value ), ( { text } ) => {
				const parsed = this.parse( text );
				if ( null === parsed ) {
					return;
				}
				this.counter++;
				if ( '' === parsed[ KEY ] ) {
					parsed[ KEY ] = message[ KEY ];
				}
				sink.fill( parsed );
			} )
		);
	}

	/**
	 * Parse one typed line into the positional Message it should send, or null
	 * when it produced none — a builtin that already acted, or empty input. An
	 * internal of `fill()`; nothing outside the node calls it (ADR-1).
	 *
	 * @param line Raw REPL line.
	 * @return A positional Message, or null.
	 */
	parse( line: string ): Message | null {
		let raw = line || '';
		// Backslash splice first (bash: hi\ + bye = hibye), mirroring PHP.
		if ( isContinuation( raw ) && '' === this.quoteContinuation ) {
			this.lineContinuation += raw.slice( 0, -1 );
			return null;
		}
		if ( '' !== this.lineContinuation ) {
			raw = this.lineContinuation + raw;
			this.lineContinuation = '';
		}
		if ( '' !== this.quoteContinuation ) {
			raw = this.quoteContinuation + '\n' + raw;
			this.quoteContinuation = '';
		}
		// Settle comments first: interpolating an inert line warns spuriously.
		const trimmedRaw = raw.trim();
		if ( ! trimmedRaw || '#' === trimmedRaw[ 0 ] ) {
			return null;
		}
		// An open quote is judged once the statement closes.
		const rawScan = scanTokens( raw );
		const refusal = eagerPartitionRefusal( rawScan.tokens );
		if ( ! rawScan.openQuote && null !== refusal ) {
			this.refuse( `${ refusal }\n` );
			return null;
		}
		// Interpolate first so `<var>` can expand into leading whitespace.
		const trimmed = this.interpolate( raw ).trim();
		if ( ! trimmed || '#' === trimmed[ 0 ] ) {
			return null;
		}
		const scanned = scanTokens( trimmed );
		if ( scanned.openQuote ) {
			// Tachikoma parity: continue on the next line; interpolate ONCE.
			this.quoteContinuation = raw;
			this.pendingQuote = scanned.openQuote;
			return null;
		}
		this.pendingQuote = '';
		const tokens = scanned.tokens.map( ( t ) => t.value );
		if ( 0 === tokens.length ) {
			return null;
		}
		const verb = tokens[ 0 ];
		const args = tokens.slice( 1 );
		// args[n] joined with single spaces, mirroring PHP implode(' ', slice).
		const join = ( from: number ) => args.slice( from ).join( ' ' );

		// `include` reads a topology file from disk — impossible in-browser.
		if ( 'include' === verb ) {
			this.refuse( 'include is not supported in the browser shell\n' );
			return null;
		}

		// PHP erases the terminal; in the browser the Dumper owns the display.
		if ( 'clear' === verb ) {
			Core.nodeOf( names.OUTPUT, isDumperNode )?.clear();
			return null;
		}

		// Shell3:1363 — verbatim; the caller supplies the newline. No `echo`.
		if ( 'print' === verb ) {
			this.stdout( join( 0 ) );
			return null;
		}

		if ( 'show_parse' === verb ) {
			this.showParse = ! this.showParse;
			this.stdout( `show_parse: ${ this.showParse ? 'on' : 'off' }\n` );
			return null;
		}

		if ( 'status' === verb ) {
			this.statusLines.forEach( ( l ) => this.stdout( `${ l }\n` ) );
			return null;
		}

		if ( 'var' === verb ) {
			return this.varCommand( join( 0 ) );
		}

		if ( 'debug_level' === verb ) {
			const arg = args[ 0 ] ?? '';
			// Digits only — parseInt would read `2abc` as 2 (PHP: ctype_digit).
			if (
				'' !== arg &&
				( ! /^\d+$/.test( arg ) || Number( arg ) > MAX_DEBUG_LEVEL )
			) {
				const usage = Array.from(
					{ length: MAX_DEBUG_LEVEL + 1 },
					( _, i ) => i
				).join( '|' );
				this.refuse( `usage: debug_level [${ usage }]\n` );
				return null;
			}
			const level = '' === arg ? null : Number( arg );
			const dumper = Core.node( names.OUTPUT );
			if ( ! isDumperNode( dumper ) ) {
				this.refuse( `debug_level: unknown node: ${ names.OUTPUT }\n` );
				return null;
			}
			// A bare `debug_level` toggles, as PHP's does.
			const toggled = dumper.debugLevelRef.current > 0 ? 0 : 1;
			dumper.setDebugLevel( null !== level ? level : toggled );
			this.stdout( `debug_level: ${ dumper.debugLevelRef.current }\n` );
			return null;
		}

		if ( 'debug_ui' === verb ) {
			const arg = args[ 0 ] ?? '';
			if ( '' !== arg && 'on' !== arg && 'off' !== arg ) {
				this.refuse( 'usage: debug_ui [on|off]\n' );
				return null;
			}
			const dumper = Core.node( names.OUTPUT );
			if ( ! isDumperNode( dumper ) ) {
				this.refuse( `debug_ui: unknown node: ${ names.OUTPUT }\n` );
				return null;
			}
			dumper.setDebugUi( '' === arg ? ! dumper.debugUi : 'on' === arg );
			this.stdout( `debug_ui: ${ dumper.debugUi ? 'on' : 'off' }\n` );
			return null;
		}

		// Skins belong to the host: it owns the stylesheet, the shell does not.
		if ( 'list_skins' === verb ) {
			this.host.listSkins?.();
			return null;
		}
		if ( 'set_skin' === verb ) {
			const skin = join( 0 );
			if ( '' === skin ) {
				this.refuse( 'usage: set_skin <name>\n' );
				return null;
			}
			this.host.setSkin?.( skin );
			return null;
		}

		// `cd` navigates the path tree locally (no message); `..` walks up.
		if ( 'cd' === verb || 'chdir' === verb ) {
			this.path = this.cd( this.path, args[ 0 ] ?? '' );
			return null;
		}

		const to = args[ 0 ] ?? '';
		// Shell3:2240-2242 — var scope; overriding FROM re-routes the reply.
		const message = newMessage();
		// eslint-disable-next-line @wordpress/no-unused-vars-before-return -- envelope() stamps every branch's message here
		const forged = this.envelope( message, to, {
			from: this.vars[ 'message.from' ],
			key: this.vars[ 'message.key' ],
			id: this.vars[ 'message.id' ],
			timestamp: this.vars[ 'message.timestamp' ],
		} );

		if ( 'cmd' === verb || 'command' === verb || 'command_node' === verb ) {
			const name = args[ 1 ] ?? '';
			if ( ! to || ! name ) {
				this.refuse( 'usage: cmd <path> <verb> [<args>]\n' );
				return null;
			}
			message[ TYPE ] = TM_COMMAND;
			message[ VALUE ] = { name, arguments: args.slice( 2 ) };
			return this.stampNoreply( message, forged );
		}

		if ( 'send' === verb || 'send_node' === verb ) {
			if ( ! to ) {
				this.refuse( 'usage: send <path> <bytes>\n' );
				return null;
			}
			message[ TYPE ] = TM_BYTESTREAM;
			// Line-terminate so line-oriented nodes don't merge sends.
			message[ VALUE ] = `${ join( 1 ) }\n`;
			return this.stampNoreply( message, forged );
		}

		if ( 'request' === verb || 'request_node' === verb ) {
			if ( ! to ) {
				this.refuse( 'usage: request <path> <args>\n' );
				return null;
			}
			message[ TYPE ] = TM_REQUEST;
			message[ VALUE ] = join( 1 );
			return this.stampNoreply( message, forged );
		}

		if ( 'tell' === verb || 'tell_node' === verb ) {
			if ( ! to ) {
				this.refuse( 'usage: tell <path> <bytes>\n' );
				return null;
			}
			message[ TYPE ] = TM_INFO;
			message[ VALUE ] = join( 1 );
			return this.stampNoreply( message, forged );
		}

		if ( /^(send|request)_struct(_node)?$/.test( verb ) ) {
			const structVerb = verb.replace( /_node$/, '' );
			if ( ! to ) {
				this.refuse( `usage: ${ structVerb } <path> <json>\n` );
				return null;
			}
			let value;
			try {
				value = JSON.parse( join( 1 ) );
			} catch ( e ) {
				this.refuse( `${ structVerb }: ${ messageOf( e ) }\n` );
				return null;
			}
			message[ TYPE ] =
				'request_struct' === structVerb
					? TM_REQUEST | TM_STRUCT
					: TM_STRUCT;
			message[ VALUE ] = value;
			return this.stampNoreply( message, forged );
		}

		if ( 'send_eof' === verb ) {
			if ( ! to ) {
				this.refuse( 'usage: send_eof <path>\n' );
				return null;
			}
			message[ TYPE ] = TM_EOF;
			return this.stampNoreply( message, forged );
		}

		if ( 'ping' === verb ) {
			message[ TYPE ] = TM_PING;
			// Receiver bounces TO=FROM; VALUE is the send timestamp for RTT.
			message[ VALUE ] = Date.now() / 1000;
			return this.stampNoreply( message, forged );
		}

		if ( 'pwd' === verb ) {
			// TO is the bare cwd (not prefixed); arguments echo the cwd.
			message[ TYPE ] = TM_COMMAND;
			message[ TO ] = this.path;
			message[ VALUE ] = {
				name: 'pwd',
				arguments: '' === this.path ? [] : [ this.path ],
			};
			return this.stampNoreply( message, forged );
		}

		// Bare command: TM_COMMAND at the cwd (path); args are the token tail.
		message[ TYPE ] = TM_COMMAND;
		message[ TO ] = this.prefix( '' );
		message[ VALUE ] = { name: verb, arguments: args };
		return this.stampNoreply( message, forged );
	}

	/**
	 * `var [ <name> [ <op> [ <value> ] ] ]` — follows Shell3's var_assignment,
	 * mirroring PHP Shell_Node::var_command. Bare lists every var; a name alone
	 * prints its value and autovivifies it to empty (Shell3.pm:2715); `<name> =`
	 * with no value DELETES it (Shell3.pm:2839); else the operator set applies.
	 *
	 * @param assignment The raw token tail.
	 * @return Always null: a var command prints through `stdout()` and mints no
	 *         Message.
	 */
	varCommand( assignment: string ): null {
		// trimStart only: a trailing whitespace VALUE must reach the grammar.
		const line = assignment.replace( /^\s+/, '' );
		if ( '' === line.replace( /\s+$/, '' ) ) {
			const text = Object.keys( this.vars )
				.sort()
				.map(
					( n ) =>
						`${ n }=${ String( this.vars[ n ] ).replace(
							/\n$/,
							''
						) }\n`
				)
				.join( '' );
			if ( '' !== text ) {
				this.stdout( text );
			}
			return null;
		}

		const m = VAR_GRAMMAR.exec( line );
		if ( ! m ) {
			this.refuse( 'var: expected <name> [ <op> [ <value> ] ]\n' );
			return null;
		}
		const [ , name, op = '', rest = '' ] = m;
		// Shell3:2825 — a value TOKEN sets (even if blank); none deletes.
		const hasValue = '' !== rest;
		if ( name.includes( ':' ) ) {
			this.refuse(
				`var: invalid name '${ name }' (':' is reserved for read-only namespaces like config:)\n`
			);
			return null;
		}
		// ltrim only: tokenize stripped the edges, so the tail is content.
		const value = rest.replace( /^\s+/, '' );

		if ( '' === op ) {
			// Shell3:630 fatals on trailing junk where an operator belongs.
			if ( '' !== value.trim() ) {
				this.refuse(
					`var: unexpected token in assignment: ${ value }\n`
				);
				return null;
			}
			// Reading defines the key — Shell3's `$hash->{$name} //= q()`.
			this.vars[ name ] ??= '';
			const read = String( this.vars[ name ] );
			// Printed verbatim: an empty value prints nothing at all.
			if ( '' !== read ) {
				this.stdout( read );
			}
			return null;
		}
		return this.operate( name, op, value, hasValue );
	}

	/**
	 * Shell3's `operate()` / `operate_with_value()` over one var.
	 *
	 * @param name     Var name.
	 * @param op       One of `= .= += -= *= /= //= ||= ++ --`.
	 * @param value    Right-hand side, already stripped.
	 * @param hasValue Whether a value token followed the operator; false selects
	 *                 the delete / `++` / `--` branch.
	 * @return Always null: every branch assigns or prints a usage error.
	 */
	operate(
		name: string,
		op: string,
		value: string,
		hasValue: boolean
	): null {
		const exists = name in this.vars;
		const current = exists ? String( this.vars[ name ] ) : '';
		// JS prints an integral Number without a fractional part, as Perl does.
		const num = ( s: string ) => Number( parseFloat( s ) ) || 0;

		if ( ! hasValue ) {
			// Valueless: only these three exist; the rest are usage errors.
			if ( '=' === op ) {
				delete this.vars[ name ];
			} else if ( '++' === op ) {
				this.vars[ name ] = String( num( current ) + 1 );
			} else if ( '--' === op ) {
				this.vars[ name ] = String( num( current ) - 1 );
			} else {
				this.refuse( `var: bad arguments: ${ op }\n` );
				return null;
			}
			return null;
		}

		switch ( op ) {
			case '=':
				this.vars[ name ] = value;
				return null;
			case '.=':
				this.vars[ name ] = exists ? `${ current } ${ value }` : value;
				return null;
			case '//=':
				if ( ! exists ) {
					this.vars[ name ] = value;
				}
				return null;
			case '||=':
				if ( '' === current || '0' === current ) {
					this.vars[ name ] = value;
				}
				return null;
			case '/=':
				if ( 0 === num( value ) ) {
					this.refuse( 'var: division by zero\n' );
					return null;
				}
				this.vars[ name ] = String( num( current ) / num( value ) );
				return null;
			case '+=':
				this.vars[ name ] = String( num( current ) + num( value ) );
				return null;
			case '-=':
				this.vars[ name ] = String( num( current ) - num( value ) );
				return null;
			case '*=':
				this.vars[ name ] = String( num( current ) * num( value ) );
				return null;
			default:
				this.refuse( `var: invalid operator: ${ op }\n` );
				return null;
		}
	}

	/**
	 * Quote-aware single-tier interpolation (mirrors PHP Shell_Node::interpolate,
	 * runs before tokenizing). Outside quotes and inside double quotes: `<name>` →
	 * vars, `<ns:key>` → resolveConfigToken, unknown → '' with a warning on
	 * stderr — neither branch may blank in silence. Inside single quotes or
	 * backticks the `<…>` is left LITERAL (standard shell semantics) so a token
	 * can be deferred to a downstream binder. Quote chars survive; tokenize()
	 * strips them. `parse()` refuses `<partition>` before this runs.
	 *
	 * @param line Raw line.
	 * @return Interpolated line.
	 */
	interpolate( line: string ): string {
		const token = /<([a-zA-Z_][a-zA-Z0-9_]*(?::[a-zA-Z_][a-zA-Z0-9_]*)?)>/y;
		let out = '';
		let literal: string | null = null; // active '/` span suppressing expansion.
		let i = 0;
		while ( i < line.length ) {
			const ch = line[ i ];
			if ( null !== literal ) {
				// `\'` is an escaped quote, not the span's end.
				if ( '\\' === ch && i + 1 < line.length ) {
					out += ch + line[ i + 1 ];
					i += 2;
					continue;
				}
				out += ch;
				if ( ch === literal ) {
					literal = null;
				}
				i++;
				continue;
			}
			// An escape pair passes through; tokenize() resolves it later.
			if ( '\\' === ch && i + 1 < line.length ) {
				out += ch + line[ i + 1 ];
				i += 2;
				continue;
			}
			// A comment tail is inert — copy it verbatim, expand nothing.
			if ( '#' === ch ) {
				return out + line.slice( i );
			}
			if ( "'" === ch || '`' === ch ) {
				literal = ch;
				out += ch;
				i++;
				continue;
			}
			if ( '<' === ch ) {
				token.lastIndex = i;
				const m = token.exec( line );
				if ( m ) {
					const key = m[ 1 ];
					const colon = key.indexOf( ':' );
					if ( -1 !== colon ) {
						out += this.resolveConfigToken(
							key.slice( 0, colon ),
							key.slice( colon + 1 )
						);
					} else {
						// get_shared: undefined warns, defined-empty is silent.
						if ( ! ( key in this.vars ) ) {
							// Raw like Shell3's `print {*STDERR}` — no prefix.
							Core._stderr(
								`WARNING: use of uninitialized value <${ key }>\n`
							);
						}
						out += String( this.vars[ key ] ?? '' );
					}
					i += m[ 0 ].length;
					continue;
				}
			}
			out += ch;
			i++;
		}
		return out;
	}

	/**
	 * Resolve a `<ns:key>` token, mirroring PHP Core::resolve_config_token in its
	 * non-strict form: an unresolvable token becomes '' with a warning per
	 * token, so a typo or a host that never handed the shell its map cannot
	 * blank a path in silence. PHP resolves through a namespace REGISTRY; the
	 * browser has exactly one namespace — `config`, the host-supplied map — so
	 * every other namespace is unknown here.
	 *
	 * @param ns  Namespace, the part before the colon.
	 * @param key Key within that namespace.
	 * @return The resolved value, or '' when the token is unresolvable.
	 */
	resolveConfigToken( ns: string, key: string ): string {
		if ( 'config' !== ns ) {
			Core.stderr(
				`resolve_config_token: unknown namespace <${ ns }:${ key }>`
			);
			return '';
		}
		const value = this.config[ key ];
		if ( null === value || undefined === value ) {
			Core.stderr(
				`resolve_config_token: resolver returned null for <${ ns }:${ key }>`
			);
			return '';
		}
		if ( 'object' === typeof value || 'function' === typeof value ) {
			Core.stderr(
				`resolve_config_token: resolver returned non-scalar for <${ ns }:${ key }>`
			);
			return '';
		}
		// PHP's `(string)` casts a bool to '1'/'', not JS's 'true'/'false'.
		if ( 'boolean' === typeof value ) {
			return value ? '1' : '';
		}
		return String( value );
	}

	/**
	 * Resolve a relative/absolute path against the cwd (mirrors PHP Shell_Node::cd).
	 * `/` resets to the browser-local graph root; `/x` is absolute; `..` walks up;
	 * anything else appends. The result is TO-ready (no leading/trailing slash).
	 *
	 * @param cwd  Current path.
	 * @param path The `cd` argument.
	 * @return The new cwd.
	 */
	cd( cwd: string, path: string ): string {
		if ( '/' !== path && '' !== path && '/' === path[ 0 ] ) {
			cwd = path;
		} else if ( '/' === path ) {
			cwd = '';
		} else if ( '' !== path && /^\.\.\/?/.test( path ) ) {
			cwd = cwd.replace( /\/?[^/]+$/, '' );
			path = path.replace( /^\.\.\/?/, '' );
			cwd = this.cd( cwd, path );
		} else if ( '' !== path ) {
			cwd += '/' + path;
		}
		return cwd.replace( /^\/+/, '' ).replace( /\/+$/, '' );
	}

	/**
	 * Stamp a fresh Message's envelope: FROM is the override or else this
	 * session's reply path, TO is `prefix( to )`, and KEY, ID and TIMESTAMP take
	 * their overrides only when filled, so a blank one keeps the mint's value.
	 * Blank means what PHP means: empty, null or absent; whitespace is a value.
	 * The one stamp both minters share — the builtins with the `message.*` vars,
	 * the Compose modal with its form — so a forged field means one thing.
	 * Forging ID and TIMESTAMP is deliberate: replaying a message is how a
	 * correlation- or time-dependent node is debugged.
	 *
	 * @param message             Positional Message, stamped in place.
	 * @param to                  Path relative to the cwd; '' is the bare cwd.
	 * @param overrides           Each blank or absent one keeps the default.
	 * @param overrides.from      FROM, the reply path.
	 * @param overrides.key       KEY.
	 * @param overrides.id        ID.
	 * @param overrides.timestamp TIMESTAMP, Unix seconds.
	 * @return Whether TIMESTAMP was forged, for the signer to keep.
	 */
	envelope(
		message: Message,
		to: string,
		{
			from,
			key,
			id,
			timestamp,
		}: {
			from?: string;
			key?: string;
			id?: string;
			timestamp?: string | number;
		}
	): boolean {
		message[ FROM ] = filledFrom( from )
			? from
			: this.replyFrom( names.OUTPUT );
		message[ TO ] = this.prefix( to );
		if ( filled( key ) ) {
			message[ KEY ] = key;
		}
		if ( filled( id ) ) {
			message[ ID ] = id; // contract-ok: a forged ID is a debugging tool
		}
		// The one decision a TIMESTAMP is forged; the minter hands it on.
		if ( ! filled( timestamp ) ) {
			return false;
		}
		message[ TIMESTAMP ] = timestamp;
		return true;
	}

	/**
	 * The FROM this session stamps: the bare reply node, unwrapped. A private
	 * per-session address is `_sse:{session}`'s job downstream, not the Shell's.
	 *
	 * @param replyNode Name of the node the reply should land on.
	 * @return The FROM path to stamp.
	 */
	replyFrom( replyNode: string ): string {
		return replyNode;
	}

	/**
	 * Slash-join the cwd with a path argument, dropping empty pieces — how a
	 * cwd-relative token becomes the TO a message carries.
	 *
	 * @param path Path relative to the cwd; '' yields the bare cwd.
	 * @return The joined path.
	 */
	prefix( path: string ): string {
		const parts: string[] = [];
		if ( '' !== this.path ) {
			parts.push( this.path );
		}
		if ( path ) {
			parts.push( path );
		}
		return parts.join( '/' );
	}

	/**
	 * Seal a minted Message: OR TM_NOREPLY onto a TM_COMMAND when want_reply is
	 * off (a no-op otherwise), then `markLocal()` it, which sets LOCAL and signs
	 * the command. Every mint branch returns through here, so every Message the
	 * Shell mints leaves signed — the minter signs, never the ingress (ADR-15).
	 * Mirrors PHP Shell_Node::stamp_noreply plus the `Command_Auth::sign()` PHP
	 * makes in `fill()`.
	 *
	 * @param message       Message to stamp in place.
	 * @param keepTimestamp Whether `envelope()` forged TIMESTAMP.
	 * @return The same message, so a mint branch can return it.
	 */
	stampNoreply( message: Message, keepTimestamp: boolean ): Message {
		const type = message[ TYPE ] ?? 0;
		if ( ! this._wantReply && type & TM_COMMAND ) {
			message[ TYPE ] = type | TM_NOREPLY;
		}
		return markLocal( message, keepTimestamp );
	}

	/**
	 * End-of-input gate: a held continuation at EOF is Tachikoma's
	 * `got EOF while waiting for tokens` — clear it and refuse it, as PHP's
	 * `flush_pending()` does.
	 *
	 * @throws {Error} On pending input when fatalErrors is on.
	 */
	flushPending(): void {
		const pending = (
			this.quoteContinuation || this.lineContinuation
		).trim();
		this.quoteContinuation = '';
		this.lineContinuation = '';
		this.pendingQuote = '';
		if ( '' === pending ) {
			return;
		}
		this.refuse( `got EOF while waiting for tokens: ${ pending }\n` );
	}

	/**
	 * Refuse a statement: a throw when loading a topology, where a skipped
	 * statement builds a graph other than the one written, and a line on the
	 * terminal in a REPL. Mirrors PHP `Shell_Node::refuse()`.
	 *
	 * @param  line The refusal, carrying its own newline.
	 * @throws {Error} When fatalErrors is on.
	 */
	refuse( line: string ): void {
		if ( this._fatalErrors ) {
			throw new Error( line.replace( /\n+$/, '' ) );
		}
		this.stdout( line );
	}

	/**
	 * Emit a line as a Message into `_stdout`, bypassing `_output`: the Dumper
	 * renders MESSAGES, and a builtin's output is text. Mirrors PHP
	 * `Shell_Node::stdout()`.
	 *
	 * @param text Line to print, newline included by the caller.
	 */
	stdout( text: string ): void {
		const stdout = Core.node( names.STDOUT );
		if ( ! stdout ) {
			return;
		}
		const m = newMessage();
		m[ TYPE ] = TM_BYTESTREAM;
		m[ VALUE ] = text;
		stdout.fill( m );
	}

	/**
	 * Is a statement still open?
	 *
	 * @return True while a quote or backslash continuation holds one.
	 */
	hasPending(): boolean {
		return '' !== this.quoteContinuation || '' !== this.lineContinuation;
	}

	/**
	 * The continuation prompt while a statement is held: the open quote char
	 * (`'> `) or a bare `> ` for a backslash splice; '' when nothing pends.
	 *
	 * @return Prompt text for the host to render.
	 */
	pendingPrompt(): string {
		if ( '' !== this.quoteContinuation ) {
			return `${ this.pendingQuote }> `;
		}
		return '' !== this.lineContinuation ? '> ' : '';
	}

	/**
	 * The node name, always the empty string the base constructor set — the
	 * setter below refuses every assignment.
	 *
	 * @return The empty name.
	 */
	get name(): string {
		return this._name;
	}

	/**
	 * Refuses every name: the Shell is the unnamed REPL front-end, and naming a
	 * node registers it as a routable destination. Unaddressability is the
	 * security boundary (ADR-7).
	 *
	 * @param  value The rejected name.
	 * @throws {Error} Always.
	 */
	set name( value: string ) {
		throw new Error( 'Shell must not be named' );
	}

	/**
	 * Instance accessor for the module-level quote-aware tokenizer, so a host
	 * holding only the shell can tokenize (mirrors PHP Shell_Node::tokenize).
	 *
	 * @param line Interpolated, trimmed line.
	 * @return Tokens with quote chars removed and runs collapsed.
	 */
	tokenize( line: string ): string[] {
		return tokenize( line );
	}

	/**
	 * Accessor (Tachikoma Shell want_reply): interactive sessions reply; scripts /
	 * topology loads don't. Pass a bool to set; call with no arg to read.
	 *
	 * @param value New want_reply, or undefined/null to read.
	 * @return The current want_reply.
	 */
	wantReply( value: boolean | null = null ): boolean {
		if ( null !== value ) {
			this._wantReply = value;
		}
		return this._wantReply;
	}

	/**
	 * Accessor: interactive sessions print a refusal and carry on; topology
	 * loads fail loud. Mirrors PHP `Shell_Node::fatal_errors()`.
	 *
	 * @param value New setting, or undefined/null to read.
	 * @return The setting in force.
	 */
	fatalErrors( value: boolean | null = null ): boolean {
		if ( null !== value ) {
			this._fatalErrors = value;
		}
		return this._fatalErrors;
	}

	/**
	 * Console-palette entry. `Hidden` keeps the anonymous Shell out of the
	 * palette; it takes no positional configuration.
	 *
	 * @return The node schema.
	 */
	static nodeSchema(): NodeSchemaRecord {
		return {
			category: 'Hidden',
			description: 'Anonymous, React-driven REPL parser.',
			arguments: [],
			commands: [],
		};
	}
}
