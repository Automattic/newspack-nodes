/**
 * The browser REPL's command surface: the `CommandInterpreterNode` class, the
 * help text `help` answers with, and the name-to-class table `make_node`
 * resolves against.
 *
 * A graph mounts one of these as `_command_interpreter`, sinking into
 * `_router`. Here a typed line stops being transport and becomes an action on
 * the node table — construct, wire, rename, tear down, introspect — and the
 * result becomes a message addressed back to whoever asked, carrying
 * TO = the request's FROM so nothing has to correlate by id (ADR-7).
 */

import { isCommandAsk, isCommandStruct, markLocal } from './command-auth';
import { bindCommandArgs } from './command-args';
import { messageOf } from './failures';
import { Node, declaresArgs } from './node';
import type { NodeClass, NodeClassOrName, NodeSchemaRecord } from './node';
import type { NodeRegistry } from './node-registry';
import { TeeNode } from './tee-node';
import { TapNode } from './tap-node';
import { EchoNode } from './echo-node';
import { NullNode } from './null-node';
import { FetcherNode } from './fetcher-node';
import { TimerNode } from './timer-node';
import { Core } from './core';
import {
	dumpMetadataPayload,
	dumpOwnedPayload,
	MetadataNode,
} from './metadata-node';
import { DumperNode } from './dumper-node';
import { CompletionNode } from './completion-node';
import { PollerNode } from './poller-node';
import { DmesgNode } from './dmesg-node';
import { UptimeNode } from './uptime-node';
import { SseInNode } from './sse-in-node';
import { holdsStream } from './node-kinds';
import { RemoteLinkNode } from './remote-link-node';
import { RemoteIpcNode } from './remote-ipc-node';
import { HttpOutNode } from './http-out-node';
import { HeartbeatNode } from './heartbeat-node';
import { RouterNode } from './router-node';
import {
	TYPE,
	TIMESTAMP,
	FROM,
	TO,
	ID,
	KEY,
	VALUE,
	LOCAL,
	TM_COMMAND,
	TM_RESPONSE,
	TM_ERROR,
	TM_PING,
	TM_EOF,
	TM_NOREPLY,
	newMessage,
	asList,
	asString,
} from './message';
import type { Message } from './message';
import { isRecord } from './guards';

/**
 * One node's raw dispatch-profile record, as `_router` accumulates it.
 */
export interface ProfileInfo {
	/** Total self time, in seconds. */
	time: number;
	/** Dispatches recorded. */
	count: number;
	/** Mean self time per dispatch, in seconds. */
	avg: number;
	/** Clock reading of the first dispatch recorded. */
	oldest: number;
	/** Clock reading of the most recent dispatch. */
	timestamp: number;
}

/**
 * The derived facts one `list_profiles` row prints.
 */
export interface ProfileStats {
	/** Mean self time per dispatch, in seconds. */
	avg: number;
	/** Total self time, in seconds. */
	time: number;
	/** Dispatches recorded. */
	count: number;
	/** Seconds spanned by the records, oldest to newest. */
	window: number;
	/** Dispatches per second over that window; 1 when it cannot be measured. */
	rate: number;
	/** Whole seconds since the most recent dispatch. */
	age: number;
}

/**
 * A node class as `includeNodes` holds it: the Node constructor itself or a
 * subclass of it — exactly what `resolveClass` verifies — carrying the static
 * `nodeSchema()` the palette and `help` read. `typeof Node` also states the
 * Tachikoma no-arg ctor `makeNode` relies on, naming and `arguments=`-ing the
 * node only after constructing it. The schema is optional: a plugin may
 * register a class that documents nothing, and `help` falls back to an empty
 * schema for it.
 */
export type { NodeClass } from './node';

/**
 * A command-table entry: the interpreter, its tokens and the envelope, which
 * an inline `dispatch()` call has none of.
 */
type CommandHandler<
	N extends CommandInterpreterNode = CommandInterpreterNode,
> = ( node: N, args: string[], envelope: Message | null ) => unknown;

/** One `list_timers -s` row. */
interface TimerRow {
	id: null;
	active: boolean;
	interval_ms: number;
	mode: TimerNode[ 'mode' ];
	next_ms: null;
	oneshot: boolean;
	fires: number;
	type: string;
	name: string;
}

/** One `list_handles -s` row; `id` is the EventSource readyState's label. */
interface HandleRow {
	id: string;
	count: number;
	type: string;
	name: string;
}

/**
 * Each alias mapped to the canonical verb whose help text it shares.
 *
 * Kept in lockstep with the command table and the Shell builtins: an alias
 * missing here makes `help <alias>` answer "no such topic" for a command that
 * runs perfectly well.
 */
const ALIAS_TO_CANONICAL: Record< string, string > = {
	ls: 'list_nodes',
	dump: 'dump_node',
	make: 'make_node',
	connect: 'connect_node',
	disconnect: 'disconnect_node',
	remove: 'remove_node',
	rm: 'remove_node',
	move: 'move_node',
	mv: 'move_node',
	chdir: 'cd',
	tell: 'tell_node',
	send: 'send_node',
	command: 'command_node',
	cmd: 'command_node',
	request: 'request_node',
	send_struct_node: 'send_struct',
	request_struct_node: 'request_struct',
};

/**
 * Per-command help text, keyed by canonical verb, mirroring PHP's `$H`.
 *
 * Bare `help` tabulates these keys, so a command absent here is invisible to a
 * reader even though it dispatches.
 */
const HELP: Record< string, string > = {
	make_node: 'make_node <type> <name> [<arguments>]\n    alias: make\n',
	set_sink: 'set_sink <node> <target>\n',
	connect_node:
		"connect_node <node> [<target>]\n    alias: connect\n    note: <target> defaults to the issuing message's FROM.\n",
	disconnect_node:
		'disconnect_node <node> [<target>]\n    alias: disconnect\n',
	register: 'register <source name> <target name> <event>\n',
	unregister: 'unregister <source name> <target name> <event>\n',
	remove_node:
		'remove_node <node name> [<more names>...]\nremove_node -a <anchored regex glob>\n    aliases: remove, rm\n',
	move_node: 'move_node <node name> <new name>\n    aliases: move, mv\n',
	list_nodes:
		'list_nodes [ -clst ] [ <node name> ]\nlist_nodes -a [ -clst ] [ <regex glob> ]\n    -c show message counters\n    -l show counters and targets\n    -s show sinks\n    -t show targets\n    -a show all nodes matching regex glob\n    alias: ls\n',
	list_timers:
		'list_timers [-s]\n    note: all timers (ACTIVE, INTERVAL ms, MODE, ONESHOT, FIRES, TYPE, NAME).\n    -s: the same rows as a struct, for a view that wants to sort them.\n',
	list_handles:
		'list_handles [-s]\n    note: nodes holding an EventSource (STATE, COUNT msgs, TYPE, NAME).\n    -s: the same rows as a struct, for a view that wants to sort them.\n',
	profile:
		'profile [ on | off ]\n    no args: toggle _router dispatch profiling (per-node self time).\n    on|off:  idempotent set — the form scripts and UI use, since\n             a known desired state never races a stale toggle.\n    note: while on, _router times each dispatch; read the table\n          with list_profiles.\n',
	list_profiles:
		'list_profiles [-s] [ <regex glob> ]\n    note: per-node self-time table, slowest average first; `total`\n          shows only the --total-- row.\n    -s: the same rows as a struct, --total-- included, for a view\n        that wants to sort them.\n',
	dump_node: 'dump_node <node name> [<keys>]\n    alias: dump\n',
	dump_config:
		'dump_config [ <regex glob> ]\n    note: emits every node as round-trippable make_node / set_sink /\n          connect_node lines; an optional regex glob filters by name.\n',
	dump_metadata:
		'dump_metadata [<node> | -o <node>... | -s]\n    note: a JSON object keyed by node name, carrying `class`,\n          `counter`, `sink`, `target`, `debug_state` and `arguments`.\n    -o: each node named, then each sidecar it lists.\n    -s: the whole graph, then every sidecar at any depth.\n',
	trace: "trace [ <node name> [ <level> ] ]\n    no args: toggle this CommandInterpreter's debug_state.\n",
	pwd: 'pwd\n',
	log: 'log <message>\n    note: prints <message> to stderr (server-side debug log).\n',
	dmesg: 'dmesg\n    note: print the stderr tail for the current scope (last 100 lines).\n',
	include: 'include <file>\n',
	uptime: 'uptime\n',
	stats: 'stats [-a] [<regex>]\n    columns: NAME COUNT LGST_MSG READ WRITTEN.\n',
	help: 'help [ <topic> ]\n',

	// Shell builtins — Shell intercepts these; listed so `help` is complete.
	cd: 'cd [ <path> ]\n    alias: chdir\n',
	debug_level: 'debug_level [0|1|2]\n',
	debug_ui:
		'debug_ui [on|off]\n    note: shows UI-button commands and replies; no arg toggles.\n',
	tell_node: 'tell_node <path> <info>\n    alias: tell\n',
	send_node: 'send_node <path> <bytes>\n    alias: send\n',
	send_struct: 'send_struct <path> <json>\n',
	request_struct:
		'request_struct <path> <json>\n    alias: request_struct_node\n    note: emits TM_REQUEST|TM_STRUCT at prefix(<path>); VALUE is the\n          decoded JSON as given, e.g. {"ADD":{"k":["v",60]}}.\n',
	send_eof: 'send_eof <path>\n',
	command_node:
		'command_node <path> <verb> [<arguments>]\n    aliases: command, cmd\n',
	request_node: 'request_node <path> [<value>]\n    alias: request\n',
	// Not a Shell builtin: dispatched here, listed beside its inverse.
	reply_to:
		'reply_to <node path> <command>\n    note: runs <command> here but routes its reply to <node path>\n          (inverse of command_node).\n',
	ping: 'ping <path>\n',
	show_parse:
		'show_parse\n   note: toggles parsed command dump for every command.\n',
	status: 'status\n    note: local cli mode summary (no command sent).\n',
};

/**
 * Command dispatch over TM_COMMAND messages with an empty TO, mirroring PHP's
 * `Command_Interpreter_Node`.
 *
 * A command that returns answers TM_RESPONSE and a command that throws answers
 * TM_ERROR, which is why commands carry no try/catch of their own. A TM_PING or
 * TM_EOF with an empty TO bounces back along FROM; everything else reaches
 * the sink untouched.
 *
 * `commands( table )` MERGES over the base table where PHP's REPLACES it.
 * That divergence is real: don't assume one port's behaviour from the other.
 */
export class CommandInterpreterNode extends Node {
	/**
	 * Process-wide fallback gate, read when an instance does not set an
	 * `authorize` of its own; assigned below the class.
	 */
	declare static defaultAuthorize: ( ( message: Message ) => boolean ) | null;

	/** The `make_node` name-to-class table; assigned below the class. */
	declare static includeNodes: Record< string, NodeClass >;

	/** Merges node classes into `includeNodes`; assigned below the class. */
	declare static registerNodeClasses: (
		map: Record< string, NodeClass >
	) => Record< string, NodeClass >;

	/**
	 * Per-instance gate on who may issue a command. Null defers to the class
	 * default, and that in turn to the LOCAL taint check.
	 */
	declare authorize: ( ( message: Message ) => boolean ) | null;

	/** This instance's command table, which `commands()` merges over. */
	declare _commands: Record< string, CommandHandler< this > >;

	declare _childRegistry: NodeRegistry;

	/**
	 * Start with the base command table and no instance authorize override, so
	 * the class default decides who may issue commands.
	 */
	constructor() {
		super();
		this.authorize = null;
		this._commands = CommandInterpreterNode._defaultCommands();
	}

	/**
	 * Interpret a command addressed to this node; forward everything else.
	 *
	 * A message with a non-empty TO is in transit toward another node, so it
	 * goes to the sink even when it is a command — otherwise every interpreter
	 * on a path would eat commands meant for its downstream peers.
	 *
	 * @param message The 7-field positional message.
	 */
	fill( message: Message ): void {
		this.counter++;
		const type = message[ TYPE ];

		// TM_PING / TM_EOF with empty TO bounce back along FROM (RTT / drain).
		if ( type & ( TM_PING | TM_EOF ) && message[ TO ] === '' ) {
			message[ TO ] = message[ FROM ];
			if ( this.sink ) {
				this.sink.fill( message );
			}
			return;
		}

		// TM_ERROR is a reply too: TO an empty FROM it re-enters as a command.
		if ( ! isCommandAsk( message ) || message[ TO ] !== '' ) {
			if ( this.sink ) {
				this.sink.fill( message );
			}
			return;
		}
		this._interpret( message );
	}

	/**
	 * Authorize, resolve and run the command carried in VALUE, then respond.
	 *
	 * A throw from a command becomes a TM_ERROR reply: the central catch is the
	 * contract, which is why commands carry no try/catch of their own. A
	 * TM_NOREPLY command's refusal throws instead; see `_respond()`.
	 *
	 * @param message TM_COMMAND whose VALUE is `{ name, arguments }`.
	 */
	_interpret( message: Message ): void {
		// VALUE is the structured command object directly (no parse needed).
		const cmd = message[ VALUE ];
		if ( ! isCommandStruct( cmd ) ) {
			this.stderr( 'WARNING: invalid command struct' );
			return;
		}
		// The name as PHP reads it: `Core::as_string()`, own commands only.
		const name = asString( cmd.name );

		// Auth default: the LOCAL taint a Shell stamps; the wire has none.
		const authorize =
			this.authorize ??
			CommandInterpreterNode.defaultAuthorize ??
			( ( m: Message ) => m[ LOCAL ] !== undefined );
		if ( ! authorize( message ) ) {
			this._respond( message, name, `unauthorized: ${ name }`, TM_ERROR );
			return;
		}

		const command = Object.hasOwn( this._commands, name )
			? this._commands[ name ]
			: undefined;
		if ( typeof command !== 'function' ) {
			this._respond( message, name, `no such verb: ${ name }`, TM_ERROR );
			return;
		}
		// PHP's interpret(): array_values, each through Core::as_string().
		const args = asList( cmd.arguments ).map( asString );
		try {
			const result = command( this, args, message );
			this._respond( message, name, result, TM_RESPONSE );
		} catch ( e ) {
			// Newline-terminated, as PHP sends it: the payload prints verbatim.
			this._respond( message, name, `${ messageOf( e ) }\n`, TM_ERROR );
		}
	}

	/**
	 * Route a command's result back to whoever asked, as TM_COMMAND|kind.
	 *
	 * An empty result sends nothing. A TM_NOREPLY request gets no message at
	 * all, so a TM_ERROR cannot carry its failure: the refusal throws to
	 * whatever filled the command, as PHP's `interpret()` does, and a broken
	 * line fails the load instead of building half a graph.
	 *
	 * @param  message The request being answered.
	 * @param  name    Verb name, echoed in the response VALUE.
	 * @param  payload Command result: a reply string or a struct.
	 * @param  kind    TM_RESPONSE or TM_ERROR.
	 * @throws {Error} The refusal of a TM_NOREPLY command.
	 */
	_respond(
		message: Message,
		name: string,
		payload: unknown,
		kind: number
	): void {
		if ( payload === '' || payload === undefined ) {
			return;
		}
		// One terminator per string reply; structs untouched. Mirrors PHP.
		if ( typeof payload === 'string' && ! payload.endsWith( '\n' ) ) {
			payload += '\n';
		}
		const inType = message[ TYPE ];
		if ( ( typeof inType === 'number' ? inType : 0 ) & TM_NOREPLY ) {
			if ( kind & TM_ERROR ) {
				throw new Error( String( payload ).trimEnd() );
			}
			return;
		}
		const resp = newMessage();
		resp[ TYPE ] = TM_COMMAND | kind;
		resp[ TIMESTAMP ] = Core.now();
		resp[ FROM ] = this.name;
		resp[ TO ] = message[ FROM ];
		resp[ ID ] = message[ ID ];
		resp[ KEY ] = message[ KEY ];
		// Response VALUE echoes request `arguments` (targeted vs full reply).
		const asked = message[ VALUE ];
		const rawArgs = isRecord( asked ) ? asked.arguments : undefined;
		const reqArgs = asList( rawArgs ).map( asString );
		resp[ VALUE ] = { name, arguments: reqArgs, payload };
		if ( this.sink ) {
			this.sink.fill( resp );
		}
	}

	/**
	 * `make_node <type> <name> [args]` — spread the remaining tokens to the
	 * constructor, then name and sink the node.
	 *
	 * Every refusal — bad arity, unknown class, name collision — throws, which
	 * the caller turns into TM_ERROR.
	 *
	 * @param args Command tokens: type, name, then constructor args.
	 * @return 'ok'.
	 */
	_cmdMakeNode( args: string[] ): string {
		if ( args.length < 2 ) {
			throw new Error(
				'usage: make_node <type> <name> [<ctor_args>...]'
			);
		}
		const [ type, name ] = args;
		this.makeNode( type, name, args.slice( 2 ) );
		return 'ok';
	}

	/**
	 * Programmatic node construction — what the `make_node` command delegates to.
	 * A node whose arguments throw is torn down before the throw escapes, so a
	 * bad make_node leaves no half-built node behind.
	 *
	 * @param type Shell class name, as `make_node` spells it — or the class
	 *             itself. A caller that already HOLDS the class hands it over:
	 *             the name map is a static per bundle, so a name registered in
	 *             one bundle does not resolve in another, and a station tab
	 *             builds its graph through whichever interpreter it was handed.
	 * @param name Name to register the node under.
	 * @param args Constructor argument tokens.
	 * @return The constructed node, named and sunk to this interpreter; an
	 *         instance of `type` when the class itself was handed over.
	 */
	makeNode< C extends NodeClass >(
		type: C,
		name: string,
		args?: string[]
	): InstanceType< C >;

	/**
	 * Build a node from a class or a shell name, for a caller handed either.
	 *
	 * @param type Shell class name, or the class itself.
	 * @param name Name to register the node under.
	 * @param args Constructor argument tokens.
	 * @return The constructed node, named and sunk to this interpreter.
	 */
	makeNode( type: NodeClassOrName, name: string, args?: string[] ): Node;

	/**
	 * The one body behind both signatures above.
	 *
	 * @param type Shell class name, or the class itself.
	 * @param name Name to register the node under.
	 * @param args Constructor argument tokens.
	 * @return The constructed node, named and sunk to this interpreter.
	 */
	makeNode( type: NodeClassOrName, name: string, args: string[] = [] ): Node {
		const NodeClass =
			'function' === typeof type
				? type
				: CommandInterpreterNode.resolveClass( type );
		if ( ! NodeClass ) {
			throw new Error( `unknown class: ${ type }` );
		}
		const node = new NodeClass();
		// Pin only a NON-default table; else dump_node grows a `registry` row.
		if ( this.childRegistry !== Core.registry ) {
			node.registry = this.childRegistry;
		}
		node.name = name;
		try {
			node.arguments = Array.isArray( args ) ? args : [];
		} catch ( error ) {
			node.removeNode();
			throw error;
		}
		node.sink = this;
		this._wireConfig( node );
		// The sink dump_config may omit: the one make_node wired.
		if ( ( this.debugState ?? 0 ) > 0 ) {
			// Trace level is stamped from outside; classes never declare it.
			node.debugState = this.debugState;
		}
		return node;
	}

	/**
	 * Give a node this interpreter builds its `:config`. A draft overrides
	 * it, since a document describes nodes and never holds their interpreters.
	 *
	 * @param node The node just named and sunk.
	 */
	_wireConfig( node: Node ): void {
		CommandInterpreterNode.wireConfig( node );
	}

	/**
	 * Build `node`'s `:config`, the twin of PHP `auto_wire_interpreter()`: an
	 * interpreter answering the commands its schema declares with a handler and
	 * no others, in the node's own table, patroned by it and sinking where it
	 * sinks, so a reply goes back TO its asker. A command declaring `args` has
	 * its tokens bound by `bindCommandArgs()` before its handler runs, as
	 * PHP's `dispatch()` binds them (ADR-25); one declaring none gets its
	 * tokens. A node without a declared command gets no `:config`.
	 *
	 * @param node A named node.
	 */
	static wireConfig( node: Node ): void {
		const ctor = node.constructor;
		const commands: Record< string, CommandHandler > = {};
		for ( const spec of ctor.nodeSchema?.().commands ?? [] ) {
			if ( declaresArgs( spec ) ) {
				const { args: specs, handler } = spec;
				if ( 'function' === typeof handler ) {
					commands[ spec.name ] = ( config, args, envelope ) =>
						handler(
							config,
							bindCommandArgs( specs, args ),
							envelope
						);
				}
			} else if ( 'function' === typeof spec.handler ) {
				commands[ spec.name ] = spec.handler;
			}
		}
		if ( 0 === Object.keys( commands ).length ) {
			return;
		}
		const config = new CommandInterpreterNode();
		config._commands = commands;
		if ( node.registry !== Core.registry ) {
			config.registry = node.registry;
		}
		config.patron = node;
		config.name = Node.siblingNameOf( node.name, 'config' );
		config.sink = node.sink;
		node.interpreter = config;
	}

	/**
	 * The name table this interpreter's commands operate on, and that the nodes it
	 * makes register in. Defaults to its OWN registry, so a live interpreter is
	 * unchanged.
	 *
	 * These are two different things and conflating them is a bug: a draft
	 * interpreter lives in Core under one reserved name while its contents live
	 * somewhere Core cannot see — exactly a Tachikoma Job, whose node sits in
	 * the parent's table while its process owns its own.
	 *
	 * @return The registry.
	 */
	get childRegistry(): NodeRegistry {
		return this._childRegistry ?? this.registry;
	}

	/**
	 * Point this interpreter's commands at a name table other than its own.
	 *
	 * @param registry The registry the commands operate on.
	 */
	set childRegistry( registry: NodeRegistry ) {
		this._childRegistry = registry;
	}

	/**
	 * State snapshot for `dump_node`, with the command table masked: it is a table
	 * of every base closure, machinery rather than state worth printing.
	 *
	 * @param options Passed through to `Node.dumpNode()`.
	 * @return The snapshot.
	 */
	dumpNode( options = {} ) {
		const snapshot = super.dumpNode( options );
		snapshot._commands = '{...}';
		return snapshot;
	}

	/**
	 * Getter/setter for the command table; passing a table merges (extends) it over
	 * the base defaults.
	 *
	 * @param table Command table to merge, or null to read.
	 * @return The current command table.
	 */
	commands(
		table: Record< string, CommandHandler< this > > | null = null
	): Record< string, CommandHandler< this > > {
		if ( table !== null ) {
			this._commands = { ...this._commands, ...table };
		}
		return this._commands;
	}

	/**
	 * Dispatch a command by name (inline call path, mirrors PHP dispatch()).
	 *
	 * @param name     Verb name.
	 * @param args     Pre-split argument tokens.
	 * @param envelope Inbound message, or null for inline calls.
	 * @return Command result.
	 */
	dispatch(
		name: string,
		args: string[] = [],
		envelope: Message | null = null
	): unknown {
		const command = this._commands[ name ];
		if ( typeof command !== 'function' ) {
			throw new Error( `unknown command: ${ name }` );
		}
		return command( this, args, envelope );
	}

	/**
	 * A fresh copy of the base command table, aliases included.
	 *
	 * Each handler takes `( self, args, envelope )`, so a static command reads the
	 * interpreter it was called on rather than a captured instance.
	 *
	 * This is PHP's `$C` less the two commands that govern a server process:
	 * `secure` and `insecure` ratchet a command surface a browser tab does not
	 * have.
	 *
	 * @return Verb name to handler.
	 */
	static _defaultCommands(): Record< string, CommandHandler > {
		return {
			make_node: ( self, args ) => self._cmdMakeNode( args ),
			make: ( self, args ) => self._cmdMakeNode( args ),
			pwd: ( self, args, env ) =>
				CommandInterpreterNode._cmdPwd( args, env ),
			set_sink: ( self, args ) =>
				CommandInterpreterNode._cmdSetSink( args, self.childRegistry ),
			connect_node: ( self, args, env ) =>
				CommandInterpreterNode._cmdConnect(
					args,
					self.childRegistry,
					env
				),
			connect: ( self, args, env ) =>
				CommandInterpreterNode._cmdConnect(
					args,
					self.childRegistry,
					env
				),
			disconnect_node: ( self, args, env ) =>
				CommandInterpreterNode._cmdDisconnect(
					args,
					self.childRegistry,
					env
				),
			disconnect: ( self, args, env ) =>
				CommandInterpreterNode._cmdDisconnect(
					args,
					self.childRegistry,
					env
				),
			register: ( self, args ) =>
				CommandInterpreterNode._cmdRegister( args, self.childRegistry ),
			unregister: ( self, args ) =>
				CommandInterpreterNode._cmdUnregister(
					args,
					self.childRegistry
				),
			move_node: ( self, args ) => self._cmdMove( args ),
			move: ( self, args ) => self._cmdMove( args ),
			mv: ( self, args ) => self._cmdMove( args ),
			remove_node: ( self, args ) => self._cmdRemove( args ),
			remove: ( self, args ) => self._cmdRemove( args ),
			rm: ( self, args ) => self._cmdRemove( args ),
			list_nodes: ( self, args, env ) => self._cmdList( args, env ),
			ls: ( self, args, env ) => self._cmdList( args, env ),
			list_timers: ( self, args ) =>
				CommandInterpreterNode._cmdListTimers(
					args.includes( '-s' ),
					self.childRegistry
				),
			list_handles: ( self, args ) =>
				CommandInterpreterNode._cmdListHandles(
					args.includes( '-s' ),
					self.childRegistry
				),
			profile: ( self, args ) =>
				CommandInterpreterNode._cmdProfile(
					args[ 0 ] ?? '',
					self.childRegistry
				),
			list_profiles: ( self, args ) =>
				CommandInterpreterNode._cmdListProfiles(
					args.find( ( a ) => '-s' !== a ) ?? '',
					args.includes( '-s' ),
					self.childRegistry
				),
			log: ( self, args ) => {
				self.stderr( args.join( ' ' ) );
				return '';
			},
			dmesg: () => CommandInterpreterNode._cmdDmesg(),
			dump_node: ( self, args ) =>
				CommandInterpreterNode._cmdDumpNode( args, self.childRegistry ),
			dump: ( self, args ) =>
				CommandInterpreterNode._cmdDumpNode( args, self.childRegistry ),
			dump_metadata: ( self, args ) =>
				CommandInterpreterNode._cmdDumpMetadata(
					args,
					self.childRegistry
				),
			dump_config: ( self, args ) =>
				CommandInterpreterNode._cmdDumpConfig(
					args[ 0 ] ?? '',
					self.childRegistry
				),
			stats: ( self, args ) => self._cmdStats( args ),
			uptime: () => CommandInterpreterNode._cmdUptime(),
			trace: ( self, args ) => self._cmdTrace( args ),
			help: ( self, args, env ) =>
				CommandInterpreterNode._cmdHelp( args, env ),
			reply_to: ( self, args ) => self._cmdReplyTo( args ),
		};
	}

	/**
	 * `reply_to <path> <cmd>` — run <cmd> here but route its reply to <path>,
	 * the inverse of command_node. The synthetic command carries FROM=<path>,
	 * and TO=FROM replies do the rest.
	 *
	 * @param args Command tokens: reply path, verb, then the command's args.
	 * @return '' when it ran, or the nesting-refusal line.
	 */
	_cmdReplyTo( args: string[] ): string {
		const path = args[ 0 ] ?? '';
		const verb = args[ 1 ] ?? '';
		if ( '' === path || '' === verb ) {
			throw new Error( 'usage: reply_to <node path> <command>' );
		}
		// reply_to re-enters _interpret(); refuse to nest (stack blowup).
		if ( 'reply_to' === verb ) {
			throw new Error( 'reply_to cannot invoke reply_to' );
		}
		const m = newMessage();
		m[ TYPE ] = TM_COMMAND;
		m[ FROM ] = path;
		m[ VALUE ] = { name: verb, arguments: args.slice( 2 ) };
		markLocal( m );
		this.fill( m );
		return '';
	}

	/**
	 * `pwd` — the current path and the path a reply would travel back along.
	 *
	 * @param args     Command tokens; the first replaces the '/' default.
	 * @param envelope The inbound message, read for its FROM.
	 * @return ` <cwd> -> <from>`.
	 */
	static _cmdPwd( args: string[], envelope: Message | null ): string {
		const path = args[ 0 ] ?? '';
		const cwd = '' === path ? '/' : path;
		const from = ( envelope && envelope[ FROM ] ) || '';
		return ` ${ cwd } -> ${ from }`;
	}

	/**
	 * `set_sink <node> <target>` — wire a node's physical next hop.
	 *
	 * @param args     Command tokens: source name, then sink name.
	 * @param registry Name table both nodes must live in.
	 * @return 'ok'; every refusal throws.
	 */
	static _cmdSetSink( args: string[], registry: NodeRegistry ): string {
		const parts = args;
		const name = parts[ 0 ] ?? '';
		const target = parts.slice( 1 ).join( ' ' );
		if ( '' === name || '' === target ) {
			throw new Error( 'usage: set_sink <node> <target>' );
		}
		const src = registry.node( name );
		const dst = registry.node( target );
		if ( null === src || null === dst ) {
			throw new Error( 'unknown node' );
		}
		src.sink = dst;
		return 'ok';
	}

	/**
	 * `connect_node <node> [<target>]` — set the logical TO path a node stamps.
	 *
	 * @param args     Command tokens: node name, then target path.
	 * @param registry Name table the node lives in.
	 * @param envelope Inbound message; its FROM is the default target.
	 * @return 'ok'; every refusal throws.
	 */
	static _cmdConnect(
		args: string[],
		registry: NodeRegistry,
		envelope: Message | null
	): string {
		const parts = args;
		const name = parts[ 0 ] ?? '';
		if ( '' === name ) {
			throw new Error( 'usage: connect_node <node> [<target>]' );
		}
		const src = registry.node( name );
		if ( null === src ) {
			throw new Error( `unknown node: ${ name }` );
		}
		let target = parts.slice( 1 ).join( ' ' );
		// A missing target defaults to the issuing message's FROM.
		if ( '' === target ) {
			target = ( envelope && envelope[ FROM ] ) || '';
			if ( '' === target ) {
				throw new Error( 'usage: connect_node <node> [<target>]' );
			}
		}
		// Every node implements connectNode; dispatch uniformly, no branch.
		src.connectNode( target );
		return 'ok';
	}

	/**
	 * `disconnect_node <node> [<target>]` — drop a target from a node.
	 *
	 * Omitting the target clears a single-target node, or removes the issuing
	 * FROM from a fan-out node's list.
	 *
	 * @param args     Command tokens: node name, then target path.
	 * @param registry Name table the node lives in.
	 * @param envelope Inbound message; its FROM is the default target.
	 * @return 'ok'; every refusal throws.
	 */
	static _cmdDisconnect(
		args: string[],
		registry: NodeRegistry,
		envelope: Message | null
	): string {
		const parts = args;
		const name = parts[ 0 ] ?? '';
		if ( '' === name ) {
			throw new Error( 'usage: disconnect_node <node> [<target>]' );
		}
		const src = registry.node( name );
		if ( null === src ) {
			throw new Error( `unknown node: ${ name }` );
		}
		let target = parts.slice( 1 ).join( ' ' );
		// On a Tee, a missing target drops the issuing FROM from the fan-out.
		if ( '' === target && Array.isArray( src.target ) ) {
			target = ( envelope && envelope[ FROM ] ) || '';
			if ( '' === target ) {
				throw new Error( 'usage: disconnect_node <node> [<target>]' );
			}
		}
		src.disconnectNode( target );
		return 'ok';
	}

	/**
	 * `register <source> <target> <event>` — subscribe a node to another node's
	 * event. The command's argument order is source-first; Node.register() takes
	 * the event first, so the two are not the same order.
	 *
	 * The target is validated in the registry notify() resolves against, not
	 * this one, or the listener would drop silently at delivery time.
	 *
	 * @param args     Command tokens: source, target, then event name.
	 * @param registry Name table the source lives in.
	 * @return 'ok'; every refusal throws.
	 */
	static _cmdRegister( args: string[], registry: NodeRegistry ): string {
		const parts = args;
		const source = parts[ 0 ] ?? '';
		if ( '' === source ) {
			throw new Error(
				'usage: register <source name> <target name> <event>'
			);
		}
		const src = registry.node( source );
		if ( null === src ) {
			throw new Error( `unknown node: ${ source }` );
		}
		const target = parts[ 1 ] ?? '';
		if ( '' === target ) {
			throw new Error(
				'usage: register <source name> <target name> <event>'
			);
		}
		// Validate where notify() RESOLVES, or a listener drops silently.
		if ( null === src.registry.node( target ) ) {
			throw new Error( `unknown node: ${ target }` );
		}
		src.register( parts.slice( 2 ).join( ' ' ), target );
		return 'ok';
	}

	/**
	 * `unregister <source> <target> <event>` — drop a listener from a node.
	 *
	 * The target is not checked for existence: dropping the registration of a
	 * node that is already gone is exactly the case worth supporting.
	 *
	 * @param args     Command tokens: source, target, then event name.
	 * @param registry Name table the source lives in.
	 * @return 'ok'; every refusal throws.
	 */
	static _cmdUnregister( args: string[], registry: NodeRegistry ): string {
		const parts = args;
		const source = parts[ 0 ] ?? '';
		if ( '' === source ) {
			throw new Error(
				'usage: unregister <source name> <target name> <event>'
			);
		}
		const src = registry.node( source );
		if ( null === src ) {
			throw new Error( `unknown node: ${ source }` );
		}
		const target = parts[ 1 ] ?? '';
		if ( '' === target ) {
			throw new Error(
				'usage: unregister <source name> <target name> <event>'
			);
		}
		src.unregister( parts.slice( 2 ).join( ' ' ), target );
		return 'ok';
	}

	/**
	 * `move_node <old> <new>` — rename a node in place. Node's name setter
	 * re-keys the registry and rejects a collision, so this only resolves. An
	 * owned sibling is refused, as PHP refuses it: its owner addresses it by
	 * the name it spells.
	 *
	 * @param args Command tokens: current name, then new name.
	 * @return 'ok'; every refusal throws.
	 */
	_cmdMove( args: string[] ): string {
		const [ name, newName ] = args;
		if ( ! name || ! newName ) {
			throw new Error( 'usage: move_node <node name> <new name>' );
		}
		const node = this.childRegistry.node( name );
		if ( null === node ) {
			throw new Error( `can't find node "${ name }"` );
		}
		if ( node.patron ) {
			throw new Error(
				`refusing to rename owned node: ${ name }, owned by ${ node.patron.name }`
			);
		}
		node.name = newName;
		return 'ok';
	}

	/**
	 * `remove_node <name>...` or `remove_node -a <regex>` — full teardown of
	 * each named node. An unnamed node is skipped; one that cannot be found,
	 * or an owned sibling, which only its owner tears down, as in PHP, is
	 * reported without stopping the rest.
	 *
	 * @param args Node names, or `-a` and an anchored regex glob.
	 * @return A line per removal and per failure; 'ok' or 'no matches' when there are none.
	 */
	_cmdRemove( args: string[] ): string {
		if ( 0 === args.length ) {
			throw new Error( 'usage: remove_node <node name>' );
		}

		let listMatches = false;
		let glob = '';
		if ( '-a' === ( args[ 0 ] ?? '' ) ) {
			listMatches = true;
			glob = args[ 1 ] ?? '';
			if ( '' === glob ) {
				throw new Error(
					'usage: remove_node -a <anchored regex glob>'
				);
			}
		}

		let names: string[];
		if ( listMatches ) {
			names = [];
			let re: RegExp | null = null;
			try {
				re = new RegExp( `^${ glob }$` );
			} catch ( e ) {
				re = null;
			}
			if ( re ) {
				for ( const candidate of this.childRegistry.nodes.keys() ) {
					if ( re.test( candidate ) ) {
						names.push( candidate );
					}
				}
			}
			names.sort();
		} else {
			names = args;
		}

		const removed: string[] = [];
		const errors: string[] = [];
		for ( const name of names ) {
			if ( '' === name ) {
				continue;
			}
			const node = this.childRegistry.node( name );
			if ( null === node ) {
				errors.push( `can't find node "${ name }"` );
				continue;
			}
			if ( node.patron ) {
				errors.push(
					`refusing to destroy owned node: ${ name }, owned by ${ node.patron.name }`
				);
				continue;
			}
			// Full teardown, own name LAST (PHP Node::remove_node).
			node.removeNode();
			removed.push( `removed ${ name }` );
		}

		if ( listMatches && 0 === removed.length && 0 === errors.length ) {
			return 'no matches';
		}
		const out = [ ...removed, ...errors ].join( '\n' );
		return '' === out ? 'ok' : out;
	}

	/**
	 * `list_nodes` / `ls` — bare lists this interpreter's own children,
	 * `-a [<glob>]` lists every node, and a name lists the nodes sunk to it.
	 *
	 * A KEY of 'completion' forces bare names over the whole table and ignores
	 * the column flags, which is what `cd <tab>` needs to see `_`-nodes.
	 *
	 * @param args Command tokens: `-aclst` flags and name globs.
	 * @param env  Inbound message; its KEY selects completion mode.
	 * @return Bare names, or the aligned table once a flag adds a column.
	 */
	_cmdList( args: string[], env: Message | null ): string {
		// Completion mode: bare node names only, ignoring -clst column flags.
		const isCompletion = env && env[ KEY ] === 'completion'; // contract-ok: a request mode, not a reply demux
		let listMatches = false;
		let showCount = false;
		let showSink = false;
		let showTarget = false;
		const argv: string[] = [];

		for ( const tok of args ) {
			const m = /^-([aclst]+)$/.exec( tok );
			if ( m ) {
				for ( const opt of m[ 1 ] ) {
					if ( 'a' === opt ) {
						listMatches = true;
					}
					if ( 'c' === opt ) {
						showCount = true;
					}
					if ( 'l' === opt ) {
						showCount = true;
						showTarget = true;
					}
					if ( 's' === opt ) {
						showSink = true;
					}
					if ( 't' === opt ) {
						showTarget = true;
					}
				}
				continue;
			}
			argv.push( tok );
		}

		// Completion: bare names, no flags, list ALL so `cd <tab>` sees _nodes.
		if ( isCompletion ) {
			showCount = false;
			showSink = false;
			showTarget = false;
			listMatches = true;
		}

		const dirs: string[] = [];
		const header: string[] = [];
		const anyExtra = showCount || showSink || showTarget;
		if ( showCount ) {
			dirs.push( 'right' );
			header.push( 'COUNT' );
		}
		dirs.push( 'left' );
		header.push( 'NAME' );
		if ( showSink ) {
			dirs.push( 'left' );
			header.push( 'SINK' );
		}
		if ( showTarget ) {
			dirs.push( 'left' );
			header.push( 'TARGET' );
		}

		if ( ! listMatches && argv.length > 0 ) {
			for ( const name of argv ) {
				if ( null === this.childRegistry.node( name ) ) {
					throw new Error( `can't find node "${ name }"` );
				}
			}
		}

		const globs = 0 === argv.length ? [ null ] : argv;
		const allNames = [ ...this.childRegistry.nodes.keys() ].sort();
		const rows: string[][] = [];

		for ( const glob of globs ) {
			let matched = false;
			let re: RegExp | null = null;
			if ( listMatches && null !== glob ) {
				try {
					re = new RegExp( glob );
				} catch ( e ) {
					re = null;
				}
			}
			for ( const name of allNames ) {
				const node = this.childRegistry.node( name );
				if ( null === node ) {
					continue;
				}
				const sinkName =
					node.sink && node.sink.name ? node.sink.name : '';
				const targetVal = node.target;
				let targetStr = '';
				if ( Array.isArray( targetVal ) ) {
					targetStr = targetVal.join( ', ' );
				} else if (
					'string' === typeof targetVal &&
					'' !== targetVal
				) {
					targetStr = targetVal;
				}

				if ( listMatches ) {
					if ( null !== glob && ( ! re || ! re.test( name ) ) ) {
						continue;
					}
				} else if ( null === glob ) {
					if ( this.name !== sinkName ) {
						continue;
					}
				} else if ( glob !== sinkName ) {
					continue;
				}

				matched = true;
				const row: string[] = [];
				if ( showCount ) {
					row.push( String( node.counter ?? 0 ) );
				}
				row.push( name );
				if ( showSink ) {
					row.push( '' !== sinkName ? `> ${ sinkName }` : '- ' );
				}
				if ( showTarget ) {
					row.push( '' !== targetStr ? `-> ${ targetStr }` : '- ' );
				}
				rows.push( row );
			}
			if ( listMatches && null !== glob && ! matched ) {
				rows.push( [ 'no matches' ] );
			}
		}

		if ( ! anyExtra ) {
			return rows.map( ( r ) => r[ 0 ] ).join( '\n' );
		}
		return CommandInterpreterNode._tabulate( dirs, header, rows );
	}

	/**
	 * `dmesg` — the bounded stderr tail Core keeps for this process.
	 *
	 * @return The recent log lines, each already newline-terminated.
	 */
	static _cmdDmesg(): string {
		const recent = Core.recentLog;
		return Array.isArray( recent ) ? recent.join( '' ) : '';
	}

	/**
	 * `dump_node <name> [<keys>]` — the class as a header line, then the node's
	 * state as pretty JSON. Keys are sorted so the output stays stable across
	 * nodes with different ancestries; naming keys narrows the body to those,
	 * and returns a field the class omits from the whole dump. An unknown node
	 * and an unknown key each throw.
	 *
	 * @param args     Command tokens: node name, then the keys to keep.
	 * @param registry Name table the node lives in.
	 * @return The dump, or 'no node specified' when the name is missing.
	 */
	static _cmdDumpNode( args: string[], registry: NodeRegistry ): string {
		const parts = args;
		const name = parts[ 0 ] ?? '';
		if ( '' === name ) {
			return 'no node specified';
		}
		const node = registry.node( name );
		if ( null === node ) {
			throw new Error( `can't find node "${ name }"` );
		}
		let wanted = parts.slice( 1 );
		const snapshot = node.dumpNode( { keys: wanted } );

		// The class heads the dump (first line); pull it out of the body keys.
		const klass = snapshot.class ?? '';
		delete snapshot.class;
		// `class` always in the header; requesting it as a key is a no-op.
		wanted = wanted.filter( ( k ) => 'class' !== k );

		// Alphabetical so output is stable across differing ancestries.
		const ordered: Record< string, unknown > = {};
		for ( const k of Object.keys( snapshot ).sort() ) {
			ordered[ k ] = snapshot[ k ];
		}

		let body: Record< string, unknown > = ordered;
		if ( wanted.length > 0 ) {
			for ( const k of wanted ) {
				if ( ! ( k in ordered ) ) {
					throw new Error( `can't find key "${ k }"` );
				}
			}
			body = {};
			for ( const k of wanted ) {
				body[ k ] = ordered[ k ];
			}
		}

		return `${ klass } ${ JSON.stringify( body, null, 4 ) }`;
	}

	/**
	 * `dump_config [<glob>]` — every node as round-trippable make_node /
	 * set_sink / connect_node lines.
	 *
	 * The backbone is skipped, and so is anything a patron manages: replaying
	 * the patron's own line recreates its sidecars.
	 *
	 * @param glob     Regex filter on node names; '' emits all, and a bad pattern emits none.
	 * @param registry Name table to walk.
	 * @return The config lines.
	 */
	static _cmdDumpConfig( glob = '', registry: NodeRegistry ): string {
		const pattern = ( glob || '' ).trim();
		let re: RegExp | null = null;
		if ( pattern ) {
			// Regex glob on node names; a bad pattern matches nothing.
			try {
				re = new RegExp( pattern );
			} catch {
				return '';
			}
		}
		let out = '';
		for ( const [ name, node ] of registry.nodes ) {
			// Skip the backbone only; _output is a real, dumpable node.
			if ( '_command_interpreter' === name || '_router' === name ) {
				continue;
			}
			if ( re && ! re.test( name ) ) {
				continue; // regex-glob filter — skip names not matching.
			}
			// Omit patron-managed sidecars; patron's config recreates them.
			if ( node.patron ) {
				continue;
			}
			if ( 'function' === typeof node.dumpConfig ) {
				out += node.dumpConfig();
			}
		}
		return out;
	}

	/**
	 * `dump_metadata [<node>]` — the per-node snapshot the dashboards read;
	 * `dump_metadata -o <node>...` answers each node and the sidecars it lists,
	 * and `dump_metadata -s` the whole snapshot and every sidecar at any depth.
	 *
	 * @param  args     The tokens: `-o` and nodes, `-s`, one node, or none.
	 * @param  registry Name table to walk.
	 * @return Metadata keyed by node name.
	 * @throws {Error} When `-s` comes with anything else.
	 */
	static _cmdDumpMetadata( args: string[], registry: NodeRegistry ) {
		const names = args.filter( ( a ) => '' !== a && '-s' !== a );
		const sidecars = args.includes( '-s' );
		if ( sidecars && names.length ) {
			throw new Error( 'dump_metadata -s takes no node' );
		}
		if ( names.includes( '-o' ) ) {
			const owners = names.filter( ( a ) => '-o' !== a );
			return dumpOwnedPayload( owners, registry );
		}
		return dumpMetadataPayload( names[ 0 ] ?? '', registry, { sidecars } );
	}

	/**
	 * `stats [-a] [<regex>]` — per-node counters as an aligned table.
	 *
	 * @param args Command tokens: `-a` and a regex for every match, else a sink name.
	 * @return The rendered table.
	 */
	_cmdStats( args: string[] ): string {
		let listMatches = false;
		const argv: string[] = [];
		for ( const tok of args ) {
			if ( '-a' === tok ) {
				listMatches = true;
				continue;
			}
			argv.push( tok );
		}
		const glob = argv[ 0 ] ?? null;
		const header = [ 'NAME', 'COUNT', 'LGST_MSG', 'READ', 'WRITTEN' ];
		const dirs = [ 'left', 'right', 'right', 'right', 'right' ];
		const rows: string[][] = [];
		const allNames = [ ...this.childRegistry.nodes.keys() ].sort();
		let re: RegExp | null = null;
		if ( listMatches && null !== glob ) {
			try {
				re = new RegExp( glob );
			} catch ( e ) {
				re = null;
			}
		}
		for ( const name of allNames ) {
			const node = this.childRegistry.node( name );
			if ( null === node ) {
				throw new Error( 'command-interpreter-node: node missing' );
			}
			const sinkName = node.sink && node.sink.name ? node.sink.name : '';
			if ( listMatches ) {
				if ( null !== glob && ( ! re || ! re.test( name ) ) ) {
					continue;
				}
			} else {
				const expected = glob ?? this.name;
				if ( expected !== sinkName ) {
					continue;
				}
			}
			rows.push( [
				name,
				String( node.counter ?? 0 ),
				String( node.largestMsgSent ?? 0 ),
				String( node.bytesRead ?? 0 ),
				String( node.bytesWritten ?? 0 ),
			] );
		}
		return CommandInterpreterNode._tabulate( dirs, header, rows );
	}

	/**
	 * `trace [<node> [<level>]]` — toggle or set a debug_state level.
	 *
	 * Without an argument it toggles this interpreter; a bare number sets it;
	 * `*` applies one level to every node in the table.
	 *
	 * @param args Command tokens: node name, `*`, or a level.
	 * @return The resulting state line.
	 */
	_cmdTrace( args: string[] ): string {
		const parts = args;
		const first = parts[ 0 ] ?? '';

		if ( '' === first ) {
			const next = ( this.debugState ?? 0 ) > 0 ? 0 : 1;
			this.debugState = next;
			return `_command_interpreter debug_state: ${ next }`;
		}

		const second = parts.slice( 1 ).join( ' ' );
		if ( '*' === first ) {
			let next;
			if ( '' === second ) {
				next = ( this.debugState ?? 0 ) > 0 ? 0 : 1;
			} else {
				// Match PHP (int) + max(0,…): non-numeric is 0, never negative.
				next = Math.max( 0, parseInt( second, 10 ) || 0 );
			}
			let count = 0;
			for ( const [ , node ] of this.childRegistry.nodes ) {
				node.debugState = next;
				count++;
			}
			// Terse summary, not a per-node roster (ls lists them).
			return `debug_state ${ next } on ${ count } nodes`;
		}
		if ( /^\d+$/.test( first ) && '' === second ) {
			this.debugState = parseInt( first, 10 );
			return `_command_interpreter debug_state: ${ this.debugState }`;
		}

		const node = this.childRegistry.node( first );
		if ( null === node ) {
			throw new Error( `unknown node: ${ first }` );
		}
		let next;
		if ( '' === second ) {
			next = ( node.debugState ?? 0 ) > 0 ? 0 : 1;
		} else {
			// Match PHP (int) + max(0,…): non-numeric is 0, never negative.
			next = Math.max( 0, parseInt( second, 10 ) || 0 );
		}
		node.debugState = next;
		return `${ first } debug_state: ${ next }`;
	}

	/**
	 * `help [<topic>]` — bare tabulates every command name; a topic returns its
	 * help text, or, for a node type, its schema rendered as documentation.
	 *
	 * A KEY of 'completion' returns bare verb names from the dispatch table
	 * rather than the help topics, so aliases are offered too.
	 *
	 * @param args Command tokens: the topic to look up.
	 * @param env  Inbound message; its KEY selects completion mode.
	 * @return The help text, or the no-such-topic line.
	 */
	static _cmdHelp( args: string[], env: Message | null ): string {
		// Completion: bare sorted verb names, newline-separated, no help text.
		const isCompletion = env && env[ KEY ] === 'completion'; // contract-ok: a request mode, not a reply demux
		if ( isCompletion ) {
			// From the command table (not help-topic) so aliases are listed.
			return Object.keys( CommandInterpreterNode._defaultCommands() )
				.sort()
				.join( '\n' );
		}
		const topic = args[ 0 ] ?? '';
		if ( '' === topic ) {
			const names = Object.keys( HELP ).sort();
			const rows: string[][] = [];
			let row: string[] = [];
			names.forEach( ( n, i ) => {
				row.push( n );
				if ( 0 === ( i + 1 ) % 4 ) {
					rows.push( row );
					row = [];
				}
			} );
			if ( row.length > 0 ) {
				rows.push( row );
			}
			return [
				'### COMMANDS ###',
				CommandInterpreterNode._tabulate(
					[ 'left', 'left', 'left', 'left' ],
					null,
					rows
				),
			].join( '\n' );
		}
		const key = ALIAS_TO_CANONICAL[ topic ] ?? topic;
		if ( key in HELP ) {
			return HELP[ key ];
		}
		const NodeClass = CommandInterpreterNode.resolveClass( topic );
		if ( NodeClass ) {
			const schema = NodeClass.nodeSchema?.() ?? {
				category: '',
				description: '',
				arguments: [],
				commands: [],
				registrations: [],
				accepts_fill: true,
				has_target: true,
			};
			return CommandInterpreterNode._renderNodeSchema( topic, schema );
		}
		throw new Error( `no such topic: "${ topic }"` );
	}

	/**
	 * Render a node type's schema as a help block, with the same sections and
	 * alignment as PHP's help. A section with no entries is omitted entirely.
	 *
	 * @param type   Shell class name being documented.
	 * @param schema The type's nodeSchema() return value.
	 * @return The help block.
	 */
	static _renderNodeSchema( type: string, schema: NodeSchemaRecord ): string {
		const category =
			null !== schema.category && undefined !== schema.category
				? ` — ${ CommandInterpreterNode._schemaText(
						schema.category
				  ) }`
				: '';
		const out = [ `### ${ type }${ category } ###` ];
		if ( null !== schema.description && undefined !== schema.description ) {
			out.push(
				CommandInterpreterNode._schemaText( schema.description ) + '\n'
			);
		}

		const flags: string[] = [];
		for ( const flag of [ 'accepts_fill', 'has_target' ] ) {
			if ( null !== schema[ flag ] && undefined !== schema[ flag ] ) {
				flags.push(
					`${ flag }=${ schema[ flag ] ? 'true' : 'false' }`
				);
			}
		}
		if ( flags.length > 0 ) {
			out.push( flags.join( '  ' ) + '\n' );
		}

		const argRows: string[][] = [];
		for ( const arg of CommandInterpreterNode._schemaList(
			schema,
			'arguments'
		) ) {
			if ( ! isRecord( arg ) || Array.isArray( arg ) ) {
				continue;
			}
			let spec = '';
			if ( arg.required ) {
				spec = 'required';
			} else if (
				Object.prototype.hasOwnProperty.call( arg, 'default' )
			) {
				spec = `=${ CommandInterpreterNode._renderDefault(
					arg.default
				) }`;
			}
			argRows.push( [
				CommandInterpreterNode._schemaText( arg.name ),
				CommandInterpreterNode._schemaText( arg.type ),
				spec,
				CommandInterpreterNode._schemaText( arg.description ),
			] );
		}
		if ( argRows.length > 0 ) {
			out.push( 'ARGUMENTS' );
			out.push(
				CommandInterpreterNode._tabulate(
					[ 'left', 'left', 'left', 'left' ],
					null,
					argRows
				)
			);
		}

		for ( const [ field, label ] of [
			[ 'commands', 'COMMANDS' ],
			[ 'requests', 'REQUESTS' ],
		] ) {
			const rows: string[][] = [];
			for ( const entry of CommandInterpreterNode._schemaList(
				schema,
				field
			) ) {
				if ( ! isRecord( entry ) || Array.isArray( entry ) ) {
					continue;
				}
				rows.push( [
					CommandInterpreterNode._schemaText( entry.name ),
					CommandInterpreterNode._schemaText( entry.description ),
				] );
			}
			if ( rows.length > 0 ) {
				out.push( label );
				out.push(
					CommandInterpreterNode._tabulate(
						[ 'left', 'left' ],
						null,
						rows
					)
				);
			}
		}

		const registrations = CommandInterpreterNode._schemaList(
			schema,
			'registrations'
		);
		if ( registrations.length > 0 ) {
			out.push(
				`REGISTRATIONS: ${ registrations
					.map( CommandInterpreterNode._schemaText )
					.join( ', ' ) }`
			);
		}
		return out.join( '\n' );
	}

	/**
	 * One list-valued schema section, copied. A section that is missing or not
	 * an array reads as empty, so a partial schema still renders.
	 *
	 * @param schema The node schema.
	 * @param key    Section name, e.g. 'arguments'.
	 * @return The section's entries.
	 */
	static _schemaList( schema: NodeSchemaRecord, key: string ): unknown[] {
		const section = schema[ key ];
		return Array.isArray( section ) ? [ ...section ] : [];
	}

	/**
	 * Render a schema argument's declared default for the help table.
	 *
	 * @param value The declared default.
	 * @return Its printable form.
	 */
	static _renderDefault( value: unknown ): string {
		if ( 'boolean' === typeof value ) {
			return value ? 'true' : 'false';
		}
		if ( Array.isArray( value ) ) {
			return '[]';
		}
		return CommandInterpreterNode._schemaText( value );
	}

	/**
	 * Coerce a schema field to display text. Anything with no useful string
	 * form — object, function, symbol, null — renders empty rather than as
	 * '[object Object]'.
	 *
	 * @param value The schema field.
	 * @return The text.
	 */
	static _schemaText( value: unknown ): string {
		if ( 'boolean' === typeof value ) {
			return value ? '1' : '';
		}
		if (
			null === value ||
			undefined === value ||
			'object' === typeof value ||
			'function' === typeof value ||
			'symbol' === typeof value
		) {
			return '';
		}
		return String( value );
	}

	/**
	 * Column-aligned table rendering; the last left-aligned column isn't padded.
	 *
	 * @param dirs   One per column ('left' or 'right').
	 * @param header Optional header row; null skips it.
	 * @param rows   Row arrays.
	 * @return Rendered table.
	 */
	static _tabulate(
		dirs: string[],
		header: unknown[] | null,
		rows: unknown[][]
	): string {
		const ncols = dirs.length;
		const max = new Array( ncols ).fill( 0 );
		if ( null !== header ) {
			header.forEach( ( val, col ) => {
				max[ col ] = Math.max( max[ col ], String( val ).length );
			} );
		}
		for ( const row of rows ) {
			row.forEach( ( val, col ) => {
				if ( col >= ncols ) {
					return;
				}
				max[ col ] = Math.max( max[ col ], String( val ).length );
			} );
		}

		const formatRow = ( row: unknown[] ) => {
			const parts: string[] = [];
			for ( let col = 0; col < ncols; col++ ) {
				const val = String( row[ col ] ?? '' );
				const dir = dirs[ col ] ?? 'left';
				const last = col === ncols - 1;
				if ( 'right' === dir ) {
					parts.push( val.padStart( max[ col ], ' ' ) );
				} else if ( last ) {
					parts.push( val );
				} else {
					parts.push( val.padEnd( max[ col ], ' ' ) );
				}
			}
			return parts.join( ' ' );
		};

		let out = '';
		if ( null !== header ) {
			out += formatRow( header ) + '\n';
		}
		for ( const row of rows ) {
			out += formatRow( row ) + '\n';
		}
		return out;
	}

	/**
	 * `list_timers [-s]` — every Timer node in the table. MODE tells an own
	 * event-framework slot apart from a router hitchhike.
	 *
	 * @param structured Return the rows themselves, for a view that sorts them.
	 * @param registry   Name table to walk; Core's by default.
	 * @return The table, or the rows when structured.
	 */
	static _cmdListTimers(
		structured = false,
		registry: NodeRegistry = Core.registry
	) {
		if ( structured ) {
			return CommandInterpreterNode._timerRows( registry );
		}
		const rows = CommandInterpreterNode._timerRows( registry ).map(
			( r ) => [
				r.active ? 'yes' : 'no',
				String( r.interval_ms ),
				r.mode,
				r.oneshot ? 'yes' : 'no',
				String( r.fires ),
				r.type,
				r.name,
			]
		);
		rows.sort( ( a, b ) => a[ 6 ].localeCompare( b[ 6 ] ) );
		return CommandInterpreterNode._tabulate(
			[ 'right', 'right', 'right', 'right', 'right', 'right', 'left' ],
			[
				'ACTIVE',
				'INTERVAL',
				'MODE',
				'ONESHOT',
				'FIRES',
				'TYPE',
				'NAME',
			],
			rows
		);
	}

	/**
	 * `list_handles [-s]` — the nodes holding an EventSource. STATE is that
	 * source's readyState, which is how a stuck stream shows itself.
	 *
	 * @param structured Return the rows themselves, for a view that sorts them.
	 * @param registry   Name table to walk; Core's by default.
	 * @return The table, or the rows when structured.
	 */
	static _cmdListHandles(
		structured = false,
		registry: NodeRegistry = Core.registry
	) {
		if ( structured ) {
			return CommandInterpreterNode._handleRows( registry );
		}
		const rows = CommandInterpreterNode._handleRows( registry ).map(
			( r ) => [
				r.id, // the EventSource readyState label (CONNECTING/OPEN/CLOSED)
				String( r.count ),
				r.type,
				r.name,
			]
		);
		rows.sort( ( a, b ) => a[ 3 ].localeCompare( b[ 3 ] ) );
		return CommandInterpreterNode._tabulate(
			[ 'right', 'right', 'right', 'left' ],
			[ 'STATE', 'COUNT', 'TYPE', 'NAME' ],
			rows
		);
	}

	/**
	 * The six facts `list_profiles` prints, derived from one raw record. The
	 * text table and `-s` both render THIS derivation, so the two can never
	 * disagree about what a row means.
	 *
	 * @param info One node's raw profile record.
	 * @param now  Clock reading `age` is measured back from.
	 * @return The derived stats.
	 */
	static _profileStats( info: ProfileInfo, now: number ): ProfileStats {
		const window = info.timestamp - info.oldest;
		return {
			avg: info.avg,
			time: info.time,
			count: info.count,
			window,
			rate: window > 0 && info.count > 1 ? info.count / window : 1,
			age: Math.trunc(
				info.timestamp > 0 ? Math.max( 0, now - info.timestamp ) : 0
			),
		};
	}

	/**
	 * The `--total--` record: summed time and count over the widest
	 * timestamp..oldest span any of the records covers.
	 *
	 * @param infos The matched raw records.
	 * @return A synthetic record standing for all of them.
	 */
	static _profileTotal( infos: ProfileInfo[] ): ProfileInfo {
		let time = 0;
		let count = 0;
		let timestamp = 0;
		let oldest = 0;
		for ( const info of infos ) {
			time += info.time;
			count += info.count;
			timestamp = Math.max( timestamp, info.timestamp );
			oldest =
				0 === oldest ? info.oldest : Math.min( oldest, info.oldest );
		}
		return {
			avg: count > 0 ? time / count : 0,
			time,
			count,
			timestamp,
			oldest,
		};
	}

	/**
	 * Keyed rows for `list_timers`, one per Timer node; `next_ms` is always
	 * null, since this runtime does not record when a timer next fires.
	 *
	 * @param registry Name table to walk; Core's by default.
	 * @return The rows.
	 */
	static _timerRows( registry: NodeRegistry = Core.registry ): TimerRow[] {
		const rows: TimerRow[] = [];
		for ( const [ name, node ] of registry.nodes ) {
			if ( ! ( node instanceof TimerNode ) ) {
				continue;
			}
			rows.push( {
				id: null,
				active: 'inactive' !== node.mode,
				interval_ms: node.interval_ms ?? 0,
				mode: node.mode,
				next_ms: null,
				oneshot: !! node.oneshot,
				fires: node.fireCount ?? 0,
				type: node.constructor.name,
				name,
			} );
		}
		return rows;
	}

	/**
	 * Keyed rows for `list_handles`, one per node holding an EventSource; `id`
	 * carries that source's readyState as its label.
	 *
	 * @param registry Name table to walk; Core's by default.
	 * @return The rows.
	 */
	static _handleRows( registry: NodeRegistry = Core.registry ): HandleRow[] {
		const states = [ 'CONNECTING', 'OPEN', 'CLOSED' ];
		const rows: HandleRow[] = [];
		for ( const [ name, node ] of registry.nodes ) {
			if ( ! holdsStream( node ) || ! node._es ) {
				continue;
			}
			rows.push( {
				id:
					states[ node._es.readyState ] ??
					String( node._es.readyState ),
				count: node.counter ?? 0,
				type: node.constructor.name,
				name,
			} );
		}
		return rows;
	}

	/**
	 * profile [on|off] — toggle or set _router dispatch profiling.
	 *
	 * Bare `profile` toggles (Tachikoma's `debug_state`-precedent); explicit
	 * `on`/`off` is an idempotent set the form scripts + UI use, so a caller
	 * that knows its desired state never races a stale toggle. A deliberate
	 * single-command divergence from Tachikoma's enable/disable pair.
	 *
	 * @param arg      '' (toggle), 'on', or 'off'.
	 * @param registry Graph to check for a router; Core's default.
	 * @return The reply line.
	 */
	static _cmdProfile(
		arg: string,
		registry: NodeRegistry = Core.registry
	): string {
		// Process-wide, so only a graph that OWNS the router may toggle it.
		if ( null === registry.node( '_router' ) ) {
			throw new Error( "can't find _router" );
		}
		const on = null !== RouterNode.profiles();
		let want;
		if ( '' === arg ) {
			want = ! on;
		} else if ( 'on' === arg ) {
			want = true;
		} else if ( 'off' === arg ) {
			want = false;
		} else {
			throw new Error( 'usage: profile [ on | off ]' );
		}
		if ( want === on ) {
			return want
				? 'profiling already enabled\n'
				: 'profiling already disabled\n';
		}
		RouterNode.profiles( want ? {} : null );
		return want ? 'profiling enabled\n' : 'profiling disabled\n';
	}

	/**
	 * `list_profiles [-s] [<glob>]` — the per-node self-time table, slowest
	 * average first, closed by a `--total--` row. The glob `total` shows only
	 * that row, over every profile.
	 *
	 * @param glob       Regex filter on node names; '' matches every profile.
	 * @param structured Return the rows themselves, `--total--` included.
	 * @param registry   Name table that must own `_router`.
	 * @return The table, or the rows when structured.
	 */
	static _cmdListProfiles(
		glob: string,
		structured = false,
		registry: NodeRegistry = Core.registry
	) {
		if ( null === registry.node( '_router' ) ) {
			throw new Error( "can't find _router" );
		}
		// Core.now() (not wall time) so a shadowed clock stays deterministic.
		const start = Core.now();
		const profiles = RouterNode.profiles() ?? {};
		const matched = Object.entries( profiles ).filter(
			( [ key ] ) =>
				'' === glob ||
				'total' === glob ||
				new RegExp( glob ).test( key )
		);
		const stats = ( info: ProfileInfo ) =>
			CommandInterpreterNode._profileStats( info, start );
		const totals = stats(
			CommandInterpreterNode._profileTotal(
				matched.map( ( e ) => e[ 1 ] )
			)
		);

		const listed =
			'total' === glob
				? []
				: matched
						.map( ( [ key, info ] ): [ string, ProfileStats ] => [
							key,
							stats( info ),
						] )
						.sort( ( a, b ) => b[ 1 ].avg - a[ 1 ].avg );
		if ( structured ) {
			return listed
				.map( ( [ key, r ] ) => ( { ...r, what: key } ) )
				.concat( [ { ...totals, what: '--total--' } ] );
		}
		const rows = listed.map( ( [ key, r ] ) =>
			CommandInterpreterNode._profileRow( r, key )
		);
		rows.push( CommandInterpreterNode._profileRow( totals, '--total--' ) );

		return (
			CommandInterpreterNode._tabulate(
				[
					'right',
					'right',
					'right',
					'right',
					'right',
					'right',
					'left',
				],
				[ 'AVERAGE', 'TIME', 'COUNT', 'WINDOW', 'RATE', 'AGE', 'WHAT' ],
				rows
			) +
			`\nreturned ${ listed.length } profiles in ${ (
				Core.now() - start
			).toFixed( 4 ) } seconds\n`
		);
	}

	/**
	 * One `list_profiles` row: the shared stats struct, formatted.
	 *
	 * @param r    Derived stats for one profile.
	 * @param what The node name, or '--total--'.
	 * @return The row's cells, in header order.
	 */
	static _profileRow( r: ProfileStats, what: string ): string[] {
		return [
			r.avg.toFixed( 6 ),
			r.time.toFixed( 2 ),
			String( r.count ),
			r.window.toFixed( 2 ),
			r.rate.toFixed( 2 ),
			String( r.age ),
			what,
		];
	}

	/**
	 * `uptime` — the wall clock, plus how long since Core's baseline was set.
	 *
	 * @return `HH:MM:SS  up <elapsed>`.
	 */
	static _cmdUptime(): string {
		const now = Core.now();
		const init = 'number' === typeof Core.initTime ? Core.initTime : now;
		const uptime = Math.floor( now - init );
		const clock = new Date( now * 1000 ).toISOString().slice( 11, 19 );
		return `${ clock }  up ${ CommandInterpreterNode._formatUptime(
			uptime
		) }\n`;
	}

	/**
	 * Render an elapsed count the way `uptime` does, coarsening as it grows:
	 * seconds, then minutes, then hours, then days and a clock.
	 *
	 * @param seconds Whole seconds elapsed.
	 * @return The formatted duration.
	 */
	static _formatUptime( seconds: number ): string {
		const pad = ( n: number ) => String( n ).padStart( 2, '0' );
		if ( seconds < 60 ) {
			return `${ pad( seconds ) }s`;
		}
		if ( seconds < 3600 ) {
			const m = Math.floor( seconds / 60 );
			return `${ m }m ${ pad( seconds % 60 ) }s`;
		}
		if ( seconds < 86400 ) {
			const h = Math.floor( seconds / 3600 );
			const m = Math.floor( ( seconds % 3600 ) / 60 );
			return `${ h }h ${ pad( m ) }m`;
		}
		const d = Math.floor( seconds / 86400 );
		const rem = seconds - d * 86400;
		const clock = new Date( rem * 1000 ).toISOString().slice( 11, 19 );
		return `${ d }d ${ clock }`;
	}

	/**
	 * Resolve a shell class name to its Node class — the flat-table stand-in
	 * for Tachikoma's `@INC` require.
	 *
	 * The own-property check keeps an inherited name such as `constructor` from
	 * resolving, and anything that is not Node or a Node subclass is refused
	 * rather than constructed.
	 *
	 * @param type Shell class name, as `make_node` spells it.
	 * @return The class, or null when nothing valid is registered.
	 */
	static resolveClass( type: string ): NodeClass | null {
		if (
			! Object.prototype.hasOwnProperty.call(
				CommandInterpreterNode.includeNodes,
				type
			)
		) {
			return null;
		}
		const NodeClass = CommandInterpreterNode.includeNodes[ type ];
		if (
			'function' !== typeof NodeClass ||
			( Node !== NodeClass && ! ( NodeClass.prototype instanceof Node ) )
		) {
			return null;
		}
		return NodeClass;
	}

	/**
	 * Schema for the console palette. Hidden, because an interpreter is placed
	 * implicitly beside the node it serves rather than dragged onto a canvas.
	 *
	 * @return The node schema.
	 */
	static nodeSchema(): NodeSchemaRecord {
		return {
			category: 'Hidden',
			description:
				'Command dispatch — placed implicitly as sibling of patron nodes; not draggable.',
			arguments: [],
			commands: [],
			accepts_fill: false,
			has_target: false,
		};
	}
}

/**
 * Process-wide fallback gate, read when an instance does not set an `authorize`
 * of its own. Null leaves the LOCAL taint check in force, which is what a
 * browser tab wants: a Shell mints every command in-process and stamps LOCAL,
 * and nothing arriving over the wire carries it (ADR-15).
 *
 * The seam is static so a host can tighten every interpreter in the bundle at
 * once, including the ones a dashboard builds later.
 */
CommandInterpreterNode.defaultAuthorize = null;

/**
 * The `make_node` name-to-class table — a flat map standing in for Tachikoma's
 * `@INC` require, since a browser bundle has no autoloader to search.
 *
 * It is a per-bundle static, so a name one bundle registers does not resolve
 * in another (ADR-16).
 */
CommandInterpreterNode.includeNodes = {
	Node,
	CommandInterpreter: CommandInterpreterNode,
	Completion: CompletionNode,
	Dmesg: DmesgNode,
	Dumper: DumperNode,
	Echo: EchoNode,
	Fetcher: FetcherNode,
	Heartbeat: HeartbeatNode,
	HttpOut: HttpOutNode,
	Metadata: MetadataNode,
	Null: NullNode,
	Poller: PollerNode,
	RemoteIpc: RemoteIpcNode,
	RemoteLink: RemoteLinkNode,
	SseIn: SseInNode,
	Tap: TapNode,
	Tee: TeeNode,
	Timer: TimerNode,
	Uptime: UptimeNode,
};

/**
 * Merge a plugin's node classes into `includeNodes` and hand the map back.
 *
 * Returning the map is what lets one declaration serve both surfaces: a NAME
 * is what TSL and the palette spell, while a hook building a graph
 * programmatically hands `makeNode` the CLASS instead (ADR-16).
 *
 * @param map Node classes keyed by shell name.
 * @return The same map.
 */
CommandInterpreterNode.registerNodeClasses = function (
	map: Record< string, NodeClass >
): Record< string, NodeClass > {
	Object.assign( CommandInterpreterNode.includeNodes, map );
	return map;
};
