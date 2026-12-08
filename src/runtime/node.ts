/**
 * `Node` — the base class every browser-side node extends, and the module-level
 * rules that belong beside it: the credential mask the drop audit and
 * `dump_node` share, and the TSL quoting `dumpConfig()` round-trips through.
 *
 * Counterpart of PHP `Newspack_Nodes\Node`. Both runtimes drive the same graph,
 * and a rule spelled twice drifts, so `MAX_FROM_SIZE`, the redaction rule and
 * the argument quoting each name their PHP twin.
 */

import { markLocal, readyToMint } from './command-auth';
import { Core } from './core';
import {
	FROM,
	TO,
	TYPE,
	KEY,
	VALUE,
	TM_COMMAND,
	TM_ERROR,
	TM_INFO,
	TM_REQUEST,
	TM_RESPONSE,
	newMessage,
	typeLabels,
	asString,
} from './message';
import type { Message } from './message';
import type { NodeRegistry } from './node-registry';
import type { CommandInterpreterNode } from './command-interpreter-node';
import names from './reserved-node-names.json';
import { isRecord } from './guards';

/**
 * One positional argument a node declares in its `nodeSchema()`.
 */
export interface ArgumentSpec {
	/** Node property the token is assigned to. */
	name: string;
	/** `int`, `float`, `bool`; anything else is a string. */
	type?: string;
	/** Value taken when this position went unfilled and some token arrived. */
	default?: unknown;
	/** Throw when this position goes unfilled. */
	required?: boolean;
	/** Whatever else the console reads off the spec. */
	[ key: string ]: unknown;
}

/** What every command declaration carries, whatever its handler takes. */
interface CommandSpecBase {
	/** The verb. */
	name: string;
	/** Whatever else the console reads off the spec. */
	[ key: string ]: unknown;
}

/** A command declaring `args`: its handler gets them bound by name. */
export interface BoundCommandSpec extends CommandSpecBase {
	/** Declared arguments, bound by name before the handler runs. */
	args: ArgumentSpec[];
	/** Runs the command: the `:config`, the bound args, the envelope. */
	handler?: (
		config: CommandInterpreterNode,
		args: Record< string, string | null >,
		envelope: Message | null
	) => unknown;
}

/** A command declaring no `args`: its handler gets the raw tokens. */
interface TokenCommandSpec extends CommandSpecBase {
	/** Never declared. */
	args?: undefined;
	/** Runs the command: the `:config`, the tokens, the envelope. */
	handler?: (
		config: CommandInterpreterNode,
		args: string[],
		envelope: Message | null
	) => unknown;
}

/**
 * One command a node declares in its `nodeSchema()`, answered by its
 * `:config` when it carries a handler.
 */
export type CommandSpec = BoundCommandSpec | TokenCommandSpec;

/**
 * Whether a command declares `args`, so its handler takes them bound by name.
 *
 * @param spec One command declaration.
 * @return True when its tokens are bound before the handler runs.
 */
export function declaresArgs( spec: CommandSpec ): spec is BoundCommandSpec {
	return Array.isArray( spec.args );
}

/**
 * What a subclass's static `nodeSchema()` returns, as far as this file reads it.
 */
export interface NodeSchemaRecord {
	/** Positional argument specs, in order. */
	arguments?: ArgumentSpec[];
	/** Events `register()` will accept. */
	registrations?: string[];
	/** Commands its `:config` answers. */
	commands?: CommandSpec[];
	/** The palette group the console files the class under. */
	category?: string;
	/** One line saying what the class does. */
	description?: string;
	/** Whether a card draws an input port; absent reads as true. */
	accepts_fill?: boolean;
	/** Whether a card draws an output port; absent reads as true. */
	has_target?: boolean;
	/** Whatever else the console reads: the visibility flags. */
	[ key: string ]: unknown;
}

/**
 * The static hook a subclass may declare. It belongs to the subclass, never to
 * `Node`, so the base reads it off `this.constructor` optionally.
 */
interface SchemaHook {
	/** The subclass's schema. */
	nodeSchema?: () => NodeSchemaRecord;
}

/** A node class, with the schema hook a subclass may declare. */
export type NodeClass = typeof Node & SchemaHook;

/** A node class, or the name a bundle registered it under (ADR-16). */
export type NodeClassOrName = string | NodeClass;

/**
 * The name a stub carries: a node standing in for a class this runtime cannot
 * construct declares the class it STANDS FOR.
 */
export interface ShellNamed {
	/** Class name TSL uses in the ctor's place. */
	shellName?: string;
}

/** Longest FROM path `stampMessage()` builds before it drops the message. */
export const MAX_FROM_SIZE = 1024;

/**
 * Types whose VALUE the `dropMessage()` audit line carries. The four control
 * planes say in one line what was lost; a bytestream or struct payload is bulk
 * data that would bury the reason beside it.
 */
const DROP_PAYLOAD_TYPES = TM_INFO | TM_REQUEST | TM_ERROR | TM_COMMAND;

/**
 * A command as the audit line says it: the verb and its arguments, which is
 * `$command->name . q( ) . $command->arguments` in Tachikoma's `drop_message`.
 *
 * The rest of a TM_COMMAND VALUE is the signing envelope — nonce, signature,
 * session handle — and none of it says what was lost. Encoding the whole VALUE
 * put all three on stderr, and on the REST command path into the response body,
 * where the `SECRET_NAME_PATTERNS` entries never match to mask them. The
 * command's own `payload` goes with them: Tachikoma prints neither, and a
 * credential reaches a command through it as readily as through an argument.
 *
 * The caller redacts the WHOLE VALUE first, so a secret keyed by name at any
 * depth of `arguments` is masked as surely as a `--password=…` token. A keyed
 * map yields its values, and each becomes a token as PHP `Core::as_string()`
 * makes one, so both ports print the same line for the same VALUE — save the
 * order of a map with integer-like keys, which `Object.values()` puts first
 * and ascending where PHP keeps insertion order; such a map already breaks
 * the token-array contract.
 *
 * A request's object VALUE without a verb is summarised all the same, its verb
 * '', because a request is what carries the envelope; a response without one
 * prints whole.
 *
 * @param value   The redacted message VALUE.
 * @param request Whether the message is a request, not a reply.
 * @return `name arguments`, quoted as PHP `Node::command_summary()` quotes
 *   them, for a request's object VALUE or a named one; else it unchanged.
 */
function commandSummary( value: unknown, request: boolean ): unknown {
	if ( ! isRecord( value ) || ( ! request && ! ( 'name' in value ) ) ) {
		return value;
	}
	const args =
		null !== value.arguments && 'object' === typeof value.arguments
			? Object.values( value.arguments )
			: [];
	return serializeArgs( [
		asString( value.name ?? '' ),
		...args.map( asString ),
	] );
}

/**
 * Whether a schema keeps its class off every console surface — the palette,
 * the canvas, a `sidecars` list and the class catalog — as PHP
 * `Node::hidden()` decides.
 *
 * @param schema What a class's `nodeSchema()` returned.
 * @return True for a `hidden` schema.
 */
export function isHidden(
	schema: NodeSchemaRecord | null | undefined
): boolean {
	return true === schema?.hidden;
}

/**
 * A node's outgoing targets as a list, whichever shape `target` is in —
 * `Node.target` is `string|string[]`, so every reader needs this and only one
 * should own it.
 *
 * @param node Any node (or node-shaped record).
 * @return Its targets; empty when unset.
 */
export function targetsOf(
	node: { target?: string | string[] } | null | undefined
): string[] {
	const none: string[] = [];
	return none.concat( node?.target ?? [] ).filter( Boolean );
}

/**
 * A guard telling one node kind by members only that kind carries together. A
 * registry spans bundles and each bundle inlines its own classes, so the test
 * is the members, never `instanceof`.
 *
 * @param members Methods or fields the kind declares and `Node` does not.
 * @return The guard; null answers false.
 */
export function kindGuard< T extends Node >(
	...members: [
		Exclude< keyof T, keyof Node >,
		...Exclude< keyof T, keyof Node >[],
	]
): ( node: Node | null ) => node is T {
	return ( node: Node | null ): node is T =>
		null !== node && members.every( ( member ) => member in node );
}

/** What a redacted credential renders as (PHP Node::REDACTED). */
export const REDACTED = '<redacted>';

/** What a function renders as; PHP prints a closure `(Closure)`. */
const CLOSURE = '(closure)';

/**
 * Mask credentials in a value, mirroring PHP `Node::redact_secrets()` by the
 * one rule `Core.isSecretProperty()` owns. Two shapes carry them: a
 * secret-named key, and a `--password=…` argument token, which is how the
 * Vault admin UI sends them. The name survives; only the value goes. A
 * function has no printable form, so it renders as `(closure)` at any depth.
 *
 * @param value Any VALUE, at any depth.
 * @return The same shape with credential values masked.
 */
function redactSecrets( value: unknown ): unknown {
	if ( 'function' === typeof value ) {
		return CLOSURE;
	}
	if ( Array.isArray( value ) ) {
		return value.map( redactSecrets );
	}
	if ( isRecord( value ) ) {
		const out: Record< string, unknown > = {};
		for ( const [ key, item ] of Object.entries( value ) ) {
			out[ key ] = Core.isSecretProperty( key )
				? REDACTED
				: redactSecrets( item );
		}
		return out;
	}
	if ( 'string' === typeof value && value.startsWith( '--' ) ) {
		const eq = value.indexOf( '=' );
		if ( -1 !== eq && Core.isSecretProperty( value.slice( 2, eq ) ) ) {
			return value.slice( 0, eq + 1 ) + REDACTED;
		}
	}
	return value;
}

/**
 * `redactSecrets()` for text that will not parse, such as a reply cut short:
 * the same two shapes, a secret-named key's string value and a `--name=value`
 * token, matched in the raw JSON text, an unterminated value included.
 *
 * @param text Raw, possibly truncated, JSON text.
 * @return The text with credential values masked.
 */
export function redactSecretText( text: string ): string {
	return text
		.replace(
			/"((?:[^"\\]|\\.)*)"(\s*:\s*)"(?:[^"\\]|\\.)*("?)/g,
			( match, key, colon, close ) =>
				Core.isSecretProperty( key )
					? `"${ key }"${ colon }"${ REDACTED }${ close }`
					: match
		)
		.replace( /--([\w-]+)=(?:[^"\\\s]|\\.)*/g, ( match, name ) =>
			Core.isSecretProperty( name ) ? `--${ name }=${ REDACTED }` : match
		);
}

/**
 * dump_node's credential mask, mirroring PHP `Node::dump_node()`: a non-empty
 * secret-NAMED property is masked whole, anything else goes through the same
 * `redactSecrets()` the drop audit uses, so a secret nested in an ordinary
 * property (a `--password=…` token in arguments) is caught too. An empty
 * credential stays visible — there is nothing to leak and its absence is state.
 *
 * @param key   Property name.
 * @param value Property value.
 * @return The value, masked where it carries a credential.
 */
function maskForDump( key: string, value: unknown ): unknown {
	const nonEmpty =
		( 'string' === typeof value && '' !== value ) ||
		( Array.isArray( value ) && 0 !== value.length );
	return Core.isSecretProperty( key ) && nonEmpty
		? REDACTED
		: redactSecrets( value );
}

/**
 * `sink` is declared here rather than in the class body because `RouterNode`
 * overrides it with an accessor pair, which a class property would forbid.
 * `constructor` is declared here because a class may not name a field so.
 */
export interface Node {
	/** The physical next hop `fill()` forwards to; a node, not a path. */
	sink: Node | null;
	/** The node's class, read for its static schema hook. */
	constructor: NodeClass;
}

/**
 * The base contract every runtime node honors: `fill( message )`.
 *
 * A node connects two ways — `sink`, the node reference `fill()` forwards to,
 * and `target`, the path stamped into `message[ TO ]` when TO is empty
 * (ADR-7). The rest of this class is the machinery every subclass inherits: the
 * registration/notify table, FROM stamping, rate-limited logging, and the
 * `dump_config` / `dump_node` serialization.
 */
export class Node {
	declare _name: string;

	/**
	 * Where this node routes: one path, or many on a fan-out node. The base
	 * itself reads both shapes — `dumpConfig` branches on `Array.isArray`,
	 * `fill` guards with `typeof` — so a subclass assigning an array is
	 * honouring the contract, not breaking it.
	 */
	declare target: string | string[];

	declare _counter: number;

	declare _bytesRead: number;

	declare _bytesWritten: number;

	declare _largestMsgSent: number;

	/** Listeners by event, then by listener id; `null` means node-name mode. */
	declare registrations: Record<
		string,
		Record< string, ( ( payload: unknown ) => unknown ) | null >
	>;

	/** Last payload per event, so a late `register()` gets current state. */
	declare setStateCache: Record< string, string | number >;

	/** Non-zero traces every `setState()` to stderr. */
	declare debugState: number;

	/** The node this one is plumbing for; set hides it from the canvas. */
	declare patron: Node | null;

	/** The `{name}:config` sibling interpreter, torn down with this node. */
	declare interpreter: CommandInterpreterNode | null;

	declare _arguments: string[];

	declare _registry: NodeRegistry;

	/**
	 * Builds the empty node: no sink, no target, zeroed stats, and the
	 * registration allow-list seeded from the subclass `nodeSchema()`.
	 */
	constructor() {
		this._name = '';
		this.sink = null;
		this.target = '';
		this._counter = 0;
		this._bytesRead = 0;
		this._bytesWritten = 0;
		this._largestMsgSent = 0;
		this.registrations = {};
		this.setStateCache = {};
		this.debugState = 0;
		this.patron = null;
		this.interpreter = null;
		this._arguments = [];
		this.seedRegistrations();
	}

	/**
	 * Get/set the node's argument token list — the trivial Tachikoma getter/setter.
	 * It stores the token array and does NOT parse it. A node that wants positional
	 * config mixes in `SchemaReflection`, whose setter walks the tokens onto the
	 * properties its `nodeSchema()` declares.
	 *
	 * @return Last-set argument tokens.
	 */
	get arguments(): string[] {
		return this._arguments ?? [];
	}

	/**
	 * Store the token list verbatim. Anything but an array clears it, so a
	 * caller that hands over a raw line gets no arguments rather than one
	 * argument that is the whole line.
	 *
	 * @param value Argument tokens as the shell tokenized them.
	 */
	set arguments( value: string[] ) {
		this._arguments = Array.isArray( value ) ? value : [];
	}

	/**
	 * Forward a message to the wired sink, addressing it to this node's
	 * `target` when the message carries no TO of its own.
	 *
	 * Nothing comes back: a node cannot observe what its sink did with the
	 * message, and an outcome travels as a message of its own (ADR-13).
	 *
	 * @param  message The 7-field positional message, mutated in place.
	 * @throws {Error} When the node has no sink.
	 */
	fill( message: Message ): void {
		if ( ! this.sink ) {
			throw new Error( 'fill requires a wired sink' );
		}
		if (
			'' === message[ TO ] &&
			'string' === typeof this.target &&
			this.target
		) {
			message[ TO ] = this.target;
		}
		this.counter++;
		this.sink.fill( message );
	}

	/**
	 * Seed the runtime registration allow-list from the subclass nodeSchema()'s
	 * `registrations` — the single source of valid events (mirrors PHP
	 * seed_registrations()). A node just declares its events; register() then
	 * rejects anything not seeded here.
	 */
	seedRegistrations(): void {
		const ctor = this.constructor;
		const events = ctor.nodeSchema?.().registrations ?? [];
		for ( const event of events ) {
			this.registrations[ event ] = {};
		}
	}

	/**
	 * Register a listener for a pre-declared `event`. `cb === null` selects
	 * node-name dispatch; a cached setState payload is delivered immediately.
	 *
	 * @param  event    Pre-declared event name on this node.
	 * @param  listener Listener id; node-name mode needs a registered node name.
	 * @param  cb       Closure dispatch when truthy; node-name dispatch when null.
	 * @throws {Error} When `event` was never seeded — a typo would otherwise
	 *                 register a listener that is never notified.
	 */
	register(
		event: string,
		listener: string,
		cb: ( ( payload: unknown ) => unknown ) | null = null
	): void {
		if ( ! ( event in this.registrations ) ) {
			throw new Error( `no such event: ${ event }` );
		}
		this.registrations[ event ][ listener ] = cb;
		if ( event in this.setStateCache ) {
			this._notifyRegistered(
				event,
				listener,
				this.setStateCache[ event ]
			);
		}
	}

	/**
	 * Notify `event` and cache the payload, so a listener registering later
	 * receives the current state instead of waiting for the next change.
	 *
	 * State is a string or a number — what PHP's `set_state( string, string )`
	 * and Tachikoma's hold — and `debug_state` traces every transition.
	 * Structured data is not state: it lives in a node field, published with
	 * `ReactBridge`'s `setField()` and read through `useNodeField()`, so
	 * `dump_node` finds it where it lives rather than in a cache.
	 *
	 * @param  event   Pre-declared event name on this node.
	 * @param  payload Current state; rides as the TM_INFO VALUE.
	 * @throws {Error} When `payload` is neither a string nor a number.
	 */
	setState( event: string, payload: string | number = '' ): void {
		if ( 'string' !== typeof payload && 'number' !== typeof payload ) {
			throw new Error(
				`${
					this.name
				} setState( ${ event } ): state is a string or a number, got ${
					null === payload ? 'null' : typeof payload
				}`
			);
		}
		this.setStateCache[ event ] = payload;
		if ( ( this.debugState ?? 0 ) > 0 ) {
			const detail = String( payload );
			this.stderr(
				`DEBUG: ${ event }${ '' !== detail ? ` ${ detail }` : '' }`
			);
		}
		this.notify( event, payload );
	}

	/**
	 * Deliver `payload` to every listener on `event`. A listener that answers
	 * false is dropped — that is how a stale registration retires itself.
	 *
	 * @param event   Event name; an unseeded event notifies nobody.
	 * @param payload Closure argument, or the TM_INFO VALUE; empty by default,
	 *                as PHP's `Node::notify` defaults it.
	 */
	notify( event: string, payload: unknown = '' ): void {
		const listeners = this.registrations[ event ];
		if ( ! listeners ) {
			return;
		}
		for ( const listener of Object.keys( listeners ) ) {
			const keep = this._notifyRegistered( event, listener, payload );
			if ( false === keep ) {
				delete this.registrations[ event ][ listener ];
			}
		}
	}

	/**
	 * Deliver one notification: to the registered closure, or — in node-name
	 * mode — as a TM_INFO message straight to the named node.
	 *
	 * @param event    Event name.
	 * @param listener Listener id; a node name in node-name mode.
	 * @param payload  Closure argument, or the TM_INFO VALUE.
	 * @return False when the listener should be dropped: the named node is
	 *         gone, or the closure said so.
	 */
	_notifyRegistered( event: string, listener: string, payload: unknown ) {
		const cb = this.registrations[ event ]?.[ listener ];
		if ( 'function' === typeof cb ) {
			return cb( payload );
		}
		const target = this.registry.node( listener );
		if ( ! target ) {
			// Stale listener could fire on every notify — rate-limit.
			Core.printLessOften(
				`WARNING: ${ listener } forgot to unregister from ${ event } on ${ this.name }`
			);
			return false;
		}
		const msg = newMessage();
		msg[ TYPE ] = TM_INFO;
		msg[ FROM ] = this.name;
		msg[ KEY ] = event;
		msg[ VALUE ] = payload;
		target.fill( msg );
		return true;
	}

	/**
	 * Prepend `name` to the message's FROM path — the breadcrumb trail a
	 * TO=FROM reply walks back.
	 *
	 * @param message The 7-field positional message, mutated on success.
	 * @param name    Name to prepend; empty is a programming error.
	 * @return False when the message was dropped instead of stamped.
	 */
	stampMessage( message: Message, name: string ): boolean {
		if ( '' === name ) {
			this.stderr(
				`ERROR: ${ this.constructor.name } stampMessage() called with empty name`
			);
			return false;
		}
		const from = message[ FROM ];
		const next = '' === from ? name : `${ name }/${ from }`;
		if ( next.length > MAX_FROM_SIZE ) {
			this.printLessOften(
				`ERROR: path exceeded ${ MAX_FROM_SIZE } bytes; dropping from: `,
				next
			);
			return false;
		}
		message[ FROM ] = next;
		return true;
	}

	/**
	 * Drop a message with a rate-limited audit line (PHP Node::drop_message).
	 * PHP's `$tail` argument has no browser caller, so it has no twin here.
	 *
	 * @param message The 7-field positional message being discarded.
	 * @param error   Reason; `NOT_AVAILABLE` prints without a WARNING.
	 */
	dropMessage( message: Message, error: string ): void {
		const type = message[ TYPE ];
		const labels = typeLabels( type );
		const typeStr = labels.length ? labels.join( '|' ) : 'TYPE_UNKNOWN';

		const prefix =
			'NOT_AVAILABLE' === error ? error : `WARNING: ${ error }`;
		const parts = [ `${ prefix } -`, typeStr ];
		if ( '' !== message[ FROM ] ) {
			parts.push( `from: ${ message[ FROM ] }` );
		}
		if ( '' !== message[ TO ] ) {
			parts.push( `to: ${ message[ TO ] }` );
		}
		const value = message[ VALUE ];
		if ( type & DROP_PAYLOAD_TYPES && '' !== value ) {
			const redacted = redactSecrets( value );
			const shown =
				type & TM_COMMAND
					? commandSummary(
							redacted,
							0 === ( type & ( TM_RESPONSE | TM_ERROR ) )
					  )
					: redacted;
			const valueStr = isRecord( shown )
				? JSON.stringify( shown )
				: String( shown );
			parts.push( `payload: ${ valueStr }` );
		}

		// Key on the REASON alone: TYPE is a bitmask the SENDER picks.
		const [ head, ...rest ] = parts;
		const tail = rest.length ? ' ' + rest.join( ' ' ) : '';
		this.printLessOften( head, tail );
	}

	/**
	 * Emit a stderr line tagged with this node's midfix, via Core's stderr.
	 *
	 * @param text Line to emit; nothing at all when empty or nullish.
	 */
	stderr( text: string | null ): void {
		if ( '' === text || null === text || undefined === text ) {
			return;
		}
		Core.stderr( this.logMidfix( text ) );
	}

	/**
	 * Node-keyed rate-limited logging (per-node via logMidfix). Only `text`
	 * keys the throttle, through `Core.firstInWindow`; head and tail are tagged
	 * together, as PHP `Node::print_less_often` does, so they print as one line.
	 *
	 * @param text  Line to log; Core collapses the repeats.
	 * @param extra Variable tail printed beside it, never keyed.
	 */
	printLessOften( text: string, ...extra: string[] ): void {
		const key = this.logMidfix( text );
		if ( Core.firstInWindow( key ) ) {
			Core.stderr( this.logMidfix( text + extra.join( '' ) ) );
		}
	}

	/**
	 * Per-node mid-line tag (PHP Node::log_midfix): `{name}: ` on each line.
	 *
	 * The tag is dropped when the process is already named after this node,
	 * which would otherwise say the name twice on every line.
	 *
	 * @param msg Message to tag; nullish returns the bare midfix.
	 * @return Every line of `msg` tagged, or the midfix alone.
	 */
	logMidfix( msg: string | null = null ): string {
		let midfix = '';
		if (
			'' !== this.name &&
			! new RegExp(
				'^' + this.name.replace( /[.*+?^${}()|[\]\\]/g, '\\$&' ) + '\\b'
			).test( Core.argv0() )
		) {
			midfix = `${ this.name }: `;
		}
		if ( null === msg || undefined === msg ) {
			return midfix;
		}
		const chomped = msg.replace( /\n+$/, '' );
		return midfix + chomped.split( '\n' ).join( '\n' + midfix ) + '\n';
	}

	/**
	 * Emit round-trippable config: make_node + set_sink? + connect_node lines.
	 *
	 * The `set_sink` line is skipped when the sink is the command interpreter:
	 * `make_node` wires that one itself, so the line would restate a default on
	 * every load.
	 *
	 * @return TSL that rebuilds this node, each line newline-terminated.
	 */
	dumpConfig(): string {
		let out = commandLine(
			'make_node',
			this.shellClassName(),
			this.name,
			...this.arguments
		);

		const sinkName = this.sink && this.sink.name ? this.sink.name : '';
		const implicit = names.COMMAND_INTERPRETER === sinkName;
		if ( '' !== sinkName && ! implicit ) {
			out += commandLine( 'set_sink', this.name, sinkName );
		}

		if ( Array.isArray( this.target ) ) {
			for ( const owner of this.target ) {
				if ( owner ) {
					out += commandLine( 'connect_node', this.name, owner );
				}
			}
		} else if ( 'string' === typeof this.target && '' !== this.target ) {
			out += commandLine( 'connect_node', this.name, this.target );
		}

		return out;
	}

	/**
	 * The class name TSL calls this node — what `make_node` would name.
	 *
	 * `Node` suffix stripped; a stub declares the class it STANDS FOR, which is
	 * why this cannot just read the constructor.
	 *
	 * @return The shell-facing class name.
	 */
	shellClassName(): string {
		const node: Node & ShellNamed = this;
		return (
			node.shellName ||
			this.constructor.name.replace( /Node$/, '' ) ||
			this.constructor.name
		);
	}

	/**
	 * Build a TM_COMMAND, mark it LOCAL and sign it. Mirrors
	 * Tachikoma::Node::command, which likewise signs at build — available on
	 * every Node so the Shell and overlay callers issue commands without
	 * hand-building messages.
	 *
	 * Completing here (rather than leaving a separate mint step) is safe because
	 * LOCAL cannot leave the process: `pack()` slices to the canonical seven
	 * fields on the way out, and `unpack()` truncates the eighth a peer claims
	 * on the way in. The signature covers only the SEMANTICS — ts, name,
	 * arguments, nonce — so a caller may still rewrite TO/FROM afterwards,
	 * which the Shell and RemoteIpc both do.
	 *
	 * Returns null when there is no session yet, and asks for one. Signing is
	 * synchronous and cannot wait for /auth, so the caller holds instead — a poll
	 * skips the tick and carries it on the next one, by which time the re-auth
	 * this triggered has landed. Emitting unsigned would only earn a refusal.
	 *
	 * @param  name Command verb (e.g. 'connect_node').
	 * @param  args Positional argument tokens (the verb classifies them).
	 * @return A signed, LOCAL-marked Message, or null if unauthenticated.
	 * @throws {Error} When `args` is not a token array.
	 */
	command( name: string, args: string[] = [] ): Message | null {
		if ( ! Array.isArray( args ) ) {
			throw new Error(
				`command args must be a token array, got ${ typeof args } for verb "${ name }"`
			);
		}
		if ( ! readyToMint() ) {
			return null;
		}
		const m = newMessage();
		m[ TYPE ] = TM_COMMAND;
		m[ FROM ] = this.name;
		m[ TO ] = 'string' === typeof this.target ? this.target : '';
		m[ VALUE ] = { name, arguments: args };
		return markLocal( m );
	}

	/**
	 * Messages this node has passed on. Leaf I/O nodes bump the byte/size
	 * stats; composites aggregate their children's.
	 *
	 * @return Messages forwarded since construction.
	 */
	get counter(): number {
		return this._counter;
	}

	/**
	 * @param v Messages forwarded.
	 */
	set counter( v: number ) {
		this._counter = v;
	}

	/**
	 * @return Bytes this node has read off its source.
	 */
	get bytesRead(): number {
		return this._bytesRead;
	}

	/**
	 * @param v Bytes read.
	 */
	set bytesRead( v: number ) {
		this._bytesRead = v;
	}

	/**
	 * @return Bytes this node has written to its destination.
	 */
	get bytesWritten(): number {
		return this._bytesWritten;
	}

	/**
	 * @param v Bytes written.
	 */
	set bytesWritten( v: number ) {
		this._bytesWritten = v;
	}

	/**
	 * @return Size of the largest single message this node has sent.
	 */
	get largestMsgSent(): number {
		return this._largestMsgSent;
	}

	/**
	 * @param v Size of the largest message sent.
	 */
	set largestMsgSent( v: number ) {
		this._largestMsgSent = v;
	}

	/**
	 * @return The name this node is registered under; empty until one is
	 *         assigned.
	 */
	get name(): string {
		return this._name;
	}

	/**
	 * The name table this node lives in; Core's unless told otherwise.
	 *
	 * An interpreter that owns a registry hands it to the nodes it makes, and
	 * those become invisible to every other registry — which is how an edit
	 * buffer and a live graph both hold a node called `firehose`.
	 *
	 * @return The registry.
	 */
	get registry(): NodeRegistry {
		return this._registry ?? Core.registry;
	}

	/**
	 * Put this node in another name table, before it has a name.
	 *
	 * @param  registry The registry to join.
	 * @throws {Error} When the node is already named — it would stay registered
	 *                 in the table it is leaving.
	 */
	set registry( registry: NodeRegistry ) {
		if ( '' !== this._name ) {
			throw new Error( 'registry must be set before name' );
		}
		this._registry = registry;
	}

	/**
	 * Register this node under `name`, or rename it if it already has one,
	 * its `:config` with it, as PHP's `set_sibling_names()` renames a
	 * patron's siblings.
	 *
	 * @param  name The new name.
	 * @throws {Error} When `name`, or its `:config`'s, is already registered
	 *   in its table, or holds the Router's `/`; nothing is renamed.
	 */
	set name( name: string ) {
		if ( String( name ).includes( '/' ) ) {
			throw new Error(
				`node name ${ name } holds a /, which the Router reads as a path separator`
			);
		}
		const registry = this.registry;
		const previous = this._name;
		const config =
			name !== previous &&
			this.interpreter?.name === Node.siblingNameOf( previous, 'config' )
				? this.interpreter
				: null;
		const configName = Node.siblingNameOf( name, 'config' );
		const taken =
			( name !== previous && null !== registry.node( name ) && name ) ||
			( config &&
				null !== config.registry.node( configName ) &&
				configName );
		if ( taken ) {
			throw new Error(
				`node name collision: ${ taken } already registered`
			);
		}
		this._name = name;
		if ( registry.node( previous ) === this ) {
			registry.renameNode( previous, name );
		} else {
			registry.registerNode( name, this );
		}
		if ( config ) {
			config.name = configName;
		}
	}

	/**
	 * Drop one listener from one event; an unknown pair is a no-op.
	 *
	 * @param event    Event name.
	 * @param listener Listener id given to `register()`.
	 */
	unregister( event: string, listener: string ): void {
		if ( this.registrations[ event ] ) {
			delete this.registrations[ event ][ listener ];
		}
	}

	/**
	 * Node-name listeners keyed by event; closures excluded, empty omitted.
	 *
	 * @return Listener node names, per event.
	 */
	registeredListeners(): Record< string, string[] > {
		const out: Record< string, string[] > = {};
		for ( const [ event, listeners ] of Object.entries(
			this.registrations
		) ) {
			const listenerNames: string[] = [];
			for ( const [ listener, cb ] of Object.entries( listeners ) ) {
				if ( null === cb ) {
					listenerNames.push( listener );
				}
			}
			if ( listenerNames.length ) {
				out[ event ] = listenerNames;
			}
		}
		return out;
	}

	/**
	 * Set the single string target (PHP Node::connect_node); override point.
	 *
	 * @param target Path stamped into TO when a message carries none.
	 */
	connectNode( target: string ): void {
		this.target = target;
	}

	/**
	 * Clear target (PHP Node::disconnect_node); Tee overrides to prune one.
	 *
	 * @param _target Ignored here — the one target Tee would prune.
	 */
	disconnectNode( _target = '' ): void {
		this.target = '';
	}

	/**
	 * Serializable state snapshot for the `dump_node` command: every own field,
	 * plus the subclass name under `class`. A node reference renders as
	 * '{...}' instead of recursing into a second node's whole state, and every
	 * value passes through `maskForDump()`, since an operator reads this —
	 * which is also where a function, at any depth, becomes '(closure)', as
	 * PHP renders one `(Closure)`.
	 *
	 * @param options Snapshot options.
	 * @return Field names to their displayable values.
	 */
	dumpNode( {
		skip = new Set(),
	}: {
		/** Fields asked for by name; only a class that omits any reads it. */
		keys?: string[];
		/** Fields to leave out, unread. */
		skip?: Set< string >;
	} = {} ): Record< string, unknown > {
		const ctor = this.constructor;
		const snapshot: Record< string, unknown > = {
			class: ctor?.name ?? 'Node',
		};
		for ( const key of Object.keys( this ) ) {
			// Skipped before the mask: it copies the whole value it is handed.
			if ( skip.has( key ) ) {
				continue;
			}
			const val: unknown = Reflect.get( this, key );
			if ( 'sink' === key ) {
				snapshot.sink = isRecord( val ) && val.name ? val.name : '';
				continue;
			}
			// `_foo` field with a public `foo` accessor: snapshot the public.
			const pub = key.slice( 1 );
			if ( '_' === key[ 0 ] && pub in this ) {
				const pubVal: unknown = Reflect.get( this, pub );
				if ( 'function' !== typeof pubVal ) {
					snapshot[ pub ] = maskForDump( pub, pubVal );
					continue;
				}
			}
			// Any reference to another node (patron, interpreter, sub-nodes).
			if ( val instanceof Node ) {
				snapshot[ key ] = '{...}';
				continue;
			}
			snapshot[ key ] = maskForDump( key, val );
		}
		return snapshot;
	}

	/**
	 * Teardown. Order matters: own name LAST (in-flight lookups see null).
	 */
	removeNode(): void {
		this.registrations = {};
		this.setStateCache = {};
		this.sink = null;
		this.target = '';
		this.patron = null;
		// Cascade-unregister the sibling interpreter; avoids recycle collision.
		if ( this.interpreter && '' !== this.interpreter.name ) {
			this.interpreter.registry.unregisterNode( this.interpreter.name );
		}
		this.interpreter = null;
		if ( '' !== this.name ) {
			this.registry.unregisterNode( this.name );
			this._name = '';
		}
	}

	/**
	 * `{patron}:{suffix}`, a sibling's name; twin of PHP
	 * `Node::sibling_name_of()`.
	 *
	 * @param patron The publishing node's name.
	 * @param suffix The suffix that follows it.
	 * @return The sibling's name.
	 */
	static siblingNameOf( patron: string, suffix: string ): string {
		return `${ patron }:${ suffix }`;
	}
}

/**
 * Quote+escape one token so the escape-aware tokenizer recovers it exactly: a
 * bare quote char or backslash is a tokenizer metachar too, not just whitespace
 * — quote on any, then escape the backslash and the wrapping `'`. Inverse of
 * tokenize(); mirrors PHP Node::serialize_args.
 *
 * @param token The token to serialize.
 * @return The token, quoted+escaped when it carries a metachar.
 */
export function serializeArg( token: string ): string {
	const s = String( token );
	// Empty vanishes on tokenize; `#`/`;` change the LINE, `<` interpolates.
	if ( '' !== s && ! /[\s'"`\\#;<]/.test( s ) ) {
		return s;
	}
	return "'" + s.replace( /\\/g, '\\\\' ).replace( /'/g, "\\'" ) + "'";
}

/**
 * Serialization anchor for a node's argument tokens (mirror of PHP
 * Node::serialize_args): the ONE place tokens re-join into a line.
 *
 * @param tokens Argument tokens.
 * @return Space-joined line, each token quoted+escaped as needed.
 */
function serializeArgs( tokens: string[] ): string {
	return tokens.map( serializeArg ).join( ' ' );
}

/**
 * One replayable TSL line from its tokens. A command line IS an argv — the verb,
 * the type, the name and the arguments are all just tokens, so every one of them
 * goes through the same quoting. `make_node Echo echo foo bar` reads as if `echo`
 * were the name and `foo bar` the arguments; the command's actual arguments are
 * all four. Mirror of PHP Node::command_line (public there: subclass
 * dump_config overrides call it; JS nodes never emit command lines).
 *
 * @param tokens Tokens of the line, verb first.
 * @return The quoted line, newline-terminated.
 */
function commandLine( ...tokens: string[] ): string {
	return serializeArgs( tokens ) + '\n';
}
