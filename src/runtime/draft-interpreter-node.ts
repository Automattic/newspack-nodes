/**
 * DraftInterpreterNode — the console's edit buffer, as an interpreter.
 *
 * Edit mode and live mode send the SAME commands; the difference is which
 * interpreter they reach, which is a cwd. This is the edit-mode one. It differs
 * from the live interpreter in exactly four ways, each deliberate:
 *
 *   1. **`make_node` stubs.** A server topology names `Partition`, `Topic`,
 *      `Consumer`, `Job_Worker` — no JS implementation. A stub carries the
 *      declared class and arguments so every structural command still applies.
 *   2. **`move_node` rewrites references.** Live it is `$node->name($new)` and
 *      nothing else, stranding every target that named the old node — faithful
 *      to Tachikoma, and indefensible in an editor.
 *   3. **Replace operations.** TSL edits one thing per line; an editor holds
 *      the whole map. `command_node` only appends and has no removal
 *      spelling, and `secure` cannot undeclare — `insecure` declares a THIRD
 *      state, not the absence of a line — so `replaceInvocations` and
 *      `clearSecureLevel` are methods, not commands: a spelling for either would
 *      put words in the grammar that a topology cannot contain.
 *      `replaceFrontmatter` is the weaker case, and says so: `var <name> =`
 *      DOES delete, so replacing a whole map is expressible as a diff. It
 *      stays because the settings panel already holds the map, not because
 *      the grammar is missing anything. `load` replaces a whole document,
 *      which is why loading is not a command either.
 *   4. **Document commands.** `var`, `include`, `remove_include` and `secure`
 *      belong to a FILE, not a graph, and touch no node table. `secure` is a
 *      one-way ratchet live, because that irreversibility is the security
 *      property; here it edits a line, both directions. `var` implements the
 *      Shell's assignment and its valueless-`=` delete, and nothing else —
 *      `++`, the compound assignments and the bare-name read-and-autovivify
 *      are an interactive REPL's business, not a frontmatter line's.
 *
 * Its nodes live in its own registry, so a draft `firehose` is not the live
 * one — and the interpreter itself lives in a THIRD table, holding the
 * canonical `_command_interpreter` name without ever entering Core or the
 * document it edits. That name is what lets `dump_config` tell the sink
 * `make_node` wired from one a document stated: every draft node sinks into
 * `_command_interpreter`, exactly as it reads in the TSL.
 */

import { CommandInterpreterNode } from './command-interpreter-node';
import { targetsOf } from './node';
import type { ArgumentSpec, CommandSpec, Node } from './node';
import { NodeRegistry } from './node-registry';
import { StubNode } from './stub-node';
import { markLocal } from './command-auth';
import { messageOf } from './failures';
import { parseStatements, serializeDraftArg, tokenize } from './shell-node';
import type { Statement } from './shell-node';
import type { MetadataGraphEdge } from './metadata-node';
import {
	isRecord,
	isStringList,
	optionalIs,
	newMessage,
	TYPE,
	VALUE,
	TM_COMMAND,
	TM_NOREPLY,
} from './message';
import names from './reserved-node-names.json';

/**
 * One `command_node` statement a node carries, declared or seeded.
 */
export interface Invocation {
	/** Verb name. */
	verb: string;
	/** Argument tokens; a declared one keeps its quote span. */
	args: string[];
	/** True when the target carried `:config`. */
	viaConfig: boolean;
}

/**
 * One statement the draft refused, for the editor to show.
 */
export interface Refusal {
	/** Source line the statement starts on. */
	line: number;
	/** The statement as written. */
	statement: string;
	/** Why it was refused. */
	message: string;
}

/** One node a `topologies expand` result declares, as the draft reads it. */
interface ExpandedNode {
	/** Registered name. */
	name: string;
	/** Declared class. */
	class: string;
	/** Constructor arguments. */
	args?: string[];
	/** Top-level includes that supplied it. */
	origin?: string[];
	/** Include chain down to its declaring file. */
	via?: string[];
	/** Whether the class fans out; the catalog decides when absent. */
	fans_out?: boolean;
	/** The `command_node` invocations its include carries. */
	commands?: Array< { verb: string; args?: string[]; viaConfig?: boolean } >;
}

/**
 * @param value A node a `topologies expand` answer carries.
 * @return Whether it is an `ExpandedNode`.
 */
export function isExpandedNode( value: unknown ): value is ExpandedNode {
	if ( ! isRecord( value ) ) {
		return false;
	}
	const { args, origin, via, commands } = value;
	return (
		'string' === typeof value.name &&
		'string' === typeof value.class &&
		( undefined === args || isStringList( args ) ) &&
		( undefined === origin || isStringList( origin ) ) &&
		( undefined === via || isStringList( via ) ) &&
		optionalIs( value.fans_out, 'boolean' ) &&
		( undefined === commands ||
			( Array.isArray( commands ) && commands.every( isInvocation ) ) )
	);
}

/**
 * @param value One of an expanded node's `commands`.
 * @return Whether it is a `command_node` invocation.
 */
function isInvocation( value: unknown ): boolean {
	return (
		isRecord( value ) &&
		'string' === typeof value.verb &&
		( undefined === value.args || isStringList( value.args ) ) &&
		optionalIs( value.viaConfig, 'boolean' )
	);
}

/** A `topologies expand` result: what a file's includes supply. */
export interface TopologyExpansion {
	/** Every node the includes declare. */
	nodes?: ExpandedNode[];
	/** Every edge the includes wire. */
	edges?: MetadataGraphEdge[];
}

/** A baseline edge kept verbatim: one carrying a role other than connect. */
type SeededEdge = MetadataGraphEdge & { roles: string[] };

/** One class catalog entry, as far as the draft and its readers read it. */
export interface CatalogEntry {
	shell_name: string;
	fans_out?: boolean;
	commands?: CommandSpec[];
	arguments?: ArgumentSpec[];
	accepts_fill?: boolean;
	has_target?: boolean;
	[ key: string ]: unknown;
}

/**
 * Spans back to values, through the one tokenizer.
 *
 * `run()` carries SPANS so a node argument keeps its quote type, which is
 * interpolation semantics. The document commands name things instead — `include
 * "shared"` includes `shared` — so they read the value.
 *
 * @param args Raw spans.
 * @return Unquoted values.
 */
function unquoteAll( args: string[] ): string[] {
	return args.map( ( span ) => tokenize( String( span ) )[ 0 ] ?? '' );
}

/** A bare `secure`: a CLIMB, distinct from any absolute `secure <n>`. */
const SECURE_BARE = 'secure';

/** The `:config` interpreter suffix a `command_node` path may carry. */
const CONFIG_SUFFIX = ':config';

/**
 * The console's edit buffer: a CommandInterpreterNode over a draft document.
 *
 * It answers the same commands the live interpreter does, over its own node
 * registry, and adds what a FILE has and a graph does not — frontmatter,
 * includes, a `secure` level, and the invocations a save writes back. See the
 * file header for the four deliberate divergences from the live interpreter.
 */
export class DraftInterpreterNode extends CommandInterpreterNode {
	declare frontmatter: Record< string, string >;

	declare includes: string[];

	declare secureLevel: string;

	declare _invocations: Map< string, Invocation[] >;

	declare _seeded: Map< string, Invocation[] >;

	declare _seededEdges: SeededEdge[];

	declare resolvedConfigEdges: MetadataGraphEdge[] | null;

	declare catalog: CatalogEntry[];

	/** What the last `run` or `load` refused. */
	declare refusals: Refusal[];

	/**
	 * Start an empty document with the draft-only commands registered.
	 *
	 * The document state — frontmatter, includes, secure level, invocations,
	 * seeded expansion — is what `load()` resets; the command table is not.
	 */
	constructor() {
		super();
		// Its CONTENTS live here; it lives where it is named.
		this.childRegistry = new NodeRegistry();
		// A THIRD table, its own: holds the name, never the document.
		this.registry = new NodeRegistry();
		this.name = names.COMMAND_INTERPRETER;
		this.frontmatter = {};
		this.includes = [];
		this.secureLevel = '';
		// What the FILE declares; `_seeded` is what its includes supply.
		this._invocations = new Map();
		this._seeded = new Map();
		// Non-routing baseline edges; a target list cannot express them.
		this._seededEdges = [];
		// Server-resolved `<ns:key>` config targets for the expansion.
		this.resolvedConfigEdges = null;
		// `make_node`'s catalog; `move_node` reads it for node references.
		this.catalog = [];
		this.refusals = [];
		this.commands( {
			var: ( self, args ) => self._cmdVar( unquoteAll( args ) ),
			include: ( self, args ) => self._cmdInclude( unquoteAll( args ) ),
			remove_include: ( self, args ) =>
				self._cmdRemoveInclude( unquoteAll( args ) ),
			secure: ( self, args ) =>
				self._cmdDraftSecure( unquoteAll( args ) ),
			insecure: ( self ) => self._cmdDraftSecure( [ 'insecure' ] ),
			// `cmd` and `command` canonicalise to this in the tokenizer.
			command_node: ( self, args ) => self._cmdCommandNode( args ),
			set_arguments: ( self, args ) => self._cmdSetArguments( args ),
			set: ( self, args ) => self._cmdSetArguments( args ),
		} );
	}

	/**
	 * Run a typed TSL line, as the Shell would. A line the parser refuses — an
	 * open quote, a `<partition>` — runs nothing and is the one refusal.
	 *
	 * @param line One statement, or several the Shell's `;` split separates.
	 */
	run( line: string ): void {
		this.refusals = [];
		let statements;
		try {
			statements = parseStatements( line );
		} catch ( e ) {
			this.refusals.push( {
				line: 1,
				statement: line.trim(),
				message: messageOf( e ),
			} );
			return;
		}
		for ( const statement of statements ) {
			this._runStatement( statement );
		}
	}

	/**
	 * Replace the whole document. Loading is not a command — see DraftContext.
	 *
	 * The expansion is seeded FIRST, because that is when an `include` happens:
	 * its nodes exist by the time the file's own `connect_node` names one. The
	 * file's edge operations then fold over the expansion through the nodes'
	 * own `connectNode`/`disconnectNode`, so only the parser implements
	 * that ordering.
	 *
	 * @param tsl                 Topology source.
	 * @param baseline            `topologies expand` result.
	 * @param resolvedConfigEdges Server-resolved `<ns:key>` targets.
	 */
	load(
		tsl: string,
		baseline: TopologyExpansion | null = null,
		resolvedConfigEdges: MetadataGraphEdge[] | null = null
	): void {
		// Parse BEFORE clearing, or a failed load wipes the document.
		const statements = parseStatements( tsl );

		this.resolvedConfigEdges = resolvedConfigEdges;
		this.refusals = [];
		this.frontmatter = {};
		this.includes = [];
		this.secureLevel = '';
		this._invocations = new Map();
		this._seeded = new Map();
		this._seededEdges = [];
		for ( const name of [ ...this.childRegistry.nodes.keys() ] ) {
			this.childRegistry.node( name )?.removeNode();
		}
		this._seedExpansion( baseline );
		for ( const statement of statements ) {
			this._runStatement( statement );
		}
	}

	/**
	 * Fill one already-parsed statement, as the Shell would.
	 *
	 * A TM_NOREPLY refusal throws, which fails a topology load. A draft is a
	 * document being edited, so a broken statement must not stop the rest:
	 * the refusal is recorded in `refusals`, naming the statement and its
	 * line, for the editor to show.
	 *
	 * @param statement From `parseStatements`.
	 */
	_runStatement( statement: Statement ): void {
		const [ verb ] = statement.values;
		const m = newMessage();
		// NOREPLY: no sink, so a routed reply would go nowhere.
		m[ TYPE ] = TM_COMMAND | TM_NOREPLY;
		// SPANS, not values: the quote type is meaning, not decoration.
		m[ VALUE ] = { name: verb, arguments: statement.spans.slice( 1 ) };
		try {
			this.fill( markLocal( m ) );
		} catch ( e ) {
			this.refusals.push( {
				line: statement.line,
				statement: statement.raw,
				message: messageOf( e ),
			} );
		}
	}

	/**
	 * Build the borrowed half of the graph from a `topologies expand` result.
	 *
	 * @param baseline The expansion, or null for a file with no includes.
	 */
	_seedExpansion( baseline: TopologyExpansion | null ): void {
		for ( const record of baseline?.nodes ?? [] ) {
			const node = new StubNode();
			node.registry = this.childRegistry;
			node.shellName = record.class;
			node.name = record.name;
			node.arguments = record.args ?? [];
			node.origin = record.origin ?? [];
			node.via = record.via ?? [];
			node.fansOut =
				record.fans_out ?? this._catalogFansOut( record.class );
			node.sink = this;
			this._seeded.set(
				record.name,
				( record.commands ?? [] ).map( ( v ) => ( {
					verb: v.verb,
					args: v.args ?? [],
					viaConfig: v.viaConfig ?? true,
				} ) )
			);
		}
		for ( const edge of baseline?.edges ?? [] ) {
			const roles = edge.roles ?? [ 'connect' ];
			// BOTH is legal: wire the connect half, keep the slots verbatim.
			const rest = roles.filter( ( r ) => 'connect' !== r );
			if ( rest.length ) {
				this._seededEdges.push( { ...edge, roles: rest } );
			}
			if ( roles.includes( 'connect' ) ) {
				this.childRegistry.node( edge.from )?.connectNode( edge.to );
			}
		}
	}

	/**
	 * Declare a node, stubbing any class this runtime cannot build.
	 *
	 * A class with no JS implementation is a node to DESCRIBE, not an error, so
	 * an unresolvable type becomes a StubNode carrying the declared class and
	 * arguments. Re-declaring a name an include seeded CLAIMS it: the borrowed
	 * node is torn down, its edges are inherited by the replacement, and a
	 * failed build puts it back. A replacement that cannot keep an inherited
	 * edge is built without it, and the statement is refused naming each one.
	 *
	 * @param  args `<type> <name> [<ctor args>...]`, as spans.
	 * @return The reply line.
	 * @throws {Error} When the build fails, or drops an inherited edge.
	 */
	_cmdMakeNode( args: string[] ): string {
		// Declaring a seeded name CLAIMS it; omitting it later erases it.
		if ( args.length < 2 ) {
			return super._cmdMakeNode( args );
		}
		const [ type, name ] = args;
		const seeded = this.childRegistry.node( name );
		const claimed =
			seeded instanceof StubNode && seeded.borrowed ? seeded : null;
		// COPY, and keep them: an identical redeclaration is legal TSL.
		const inherited = claimed ? targetsOf( claimed ) : [];
		const seededCommands = this._seeded.get( name );
		claimed?.removeNode();
		this._seeded.delete( name );

		let result;
		try {
			result = CommandInterpreterNode.resolveClass( type )
				? super._cmdMakeNode( args )
				: this._makeStub( type, name, args.slice( 2 ) );
		} catch ( e ) {
			// Put it back; losing BOTH would save the node out missing.
			this._restoreClaimed( claimed, name, seededCommands, inherited );
			throw e;
		}
		const built = this.childRegistry.node( name );
		if ( ! built ) {
			this._restoreClaimed( claimed, name, seededCommands, inherited );
			return result;
		}
		if ( claimed ) {
			// The claiming file's own sources replace the include's.
			this._seededEdges = this._seededEdges
				.map( ( edge ) =>
					edge.from === name
						? {
								...edge,
								roles: edge.roles.filter(
									( r ) => 'pair' !== r
								),
						  }
						: edge
				)
				.filter( ( edge ) => edge.roles.length > 0 );
		}
		for ( const target of inherited ) {
			built.connectNode( target );
		}
		const kept = targetsOf( built );
		const lost = inherited.filter( ( t ) => ! kept.includes( t ) );
		if ( lost.length ) {
			throw new Error( `${ name } cannot keep ${ lost.join( ', ' ) }` );
		}
		return result;
	}

	/**
	 * Undo a claim whose replacement never arrived.
	 *
	 * @param claimed     The borrowed node that was torn down.
	 * @param name        Its name.
	 * @param invocations Its seeded invocations.
	 * @param targets     The edges the include wired.
	 */
	_restoreClaimed(
		claimed: StubNode | null,
		name: string,
		invocations: Invocation[] | undefined,
		targets: string[]
	): void {
		if ( ! claimed ) {
			return;
		}
		claimed.registry = this.childRegistry;
		claimed.name = name;
		for ( const target of targets ) {
			claimed.connectNode( target );
		}
		if ( invocations ) {
			this._seeded.set( name, invocations );
		}
	}

	/**
	 * Build the node for a class this runtime has no implementation of.
	 *
	 * @param type Declared class name.
	 * @param name Node name.
	 * @param ctor Constructor arguments, as spans.
	 * @return The reply line.
	 */
	_makeStub( type: string, name: string, ctor: string[] ): string {
		const node = new StubNode();
		node.registry = this.childRegistry;
		node.shellName = type;
		// A stub fan-out class still has to APPEND, not replace.
		node.fansOut = this._catalogFansOut( type );
		node.name = name;
		node.arguments = ctor;
		node.sink = this;
		return 'ok';
	}

	/**
	 * Whether a class fans out, per the catalog; `Tee` when it says nothing.
	 *
	 * A custom Tee/Tap subclass is only distinguishable from a plain sink by
	 * its catalog entry, so a seed built before the catalog arrives would wire
	 * a fan-out node as a single-target one and silently drop its edges.
	 *
	 * @param className Declared class name.
	 * @return True when `connect_node` should append.
	 */
	_catalogFansOut( className: string ): boolean {
		const entry = ( this.catalog || [] ).find(
			( c ) => c.shell_name === className
		);
		return entry ? !! entry.fans_out : 'Tee' === className;
	}

	/**
	 * Rename a node and every reference to it. See divergence 2.
	 *
	 * Live, `move_node` renames and nothing else, stranding every target,
	 * `node_name` command argument and seeded edge that named the old node. Here
	 * they all follow the rename, so the saved file still connects.
	 *
	 * @param args `<old name> <new name>`.
	 * @return The reply line; references move only on `ok`.
	 */
	_cmdMove( args: string[] ): string {
		const [ from, to ] = args;
		// _invocations outlives its node, so a document name can be taken.
		if ( from && to && from !== to && this._invocations.has( to ) ) {
			throw new Error(
				`node name collision: ${ to } already has declarations`
			);
		}
		const result = super._cmdMove( args );
		if ( 'ok' !== result || ! from || ! to ) {
			return result;
		}
		for ( const map of [ this._invocations, this._seeded ] ) {
			const moved = map.get( from );
			if ( undefined !== moved ) {
				map.set( to, moved );
				map.delete( from );
			}
		}

		this._renameInvocationRefs( from, to );
		this._seededEdges = this._seededEdges.map( ( e ) => ( {
			...e,
			from: e.from === from ? to : e.from,
			to: e.to === from ? to : e.to,
		} ) );

		for ( const [ , node ] of this.childRegistry.nodes ) {
			if ( Array.isArray( node.target ) ) {
				node.target = node.target.map( ( t ) =>
					t === from ? to : t
				);
			} else if ( node.target === from ) {
				node.target = to;
			}
		}
		return result;
	}

	/**
	 * Point every `node_name`-typed command argument at the new name.
	 *
	 * @param from Old node name.
	 * @param to   New node name.
	 */
	_renameInvocationRefs( from: string, to: string ): void {
		const byClass = new Map< string, CatalogEntry >(
			( this.catalog || [] ).map( ( c ) => [ c.shell_name, c ] )
		);
		for ( const [ name, node ] of this.childRegistry.nodes ) {
			const spec = byClass.get( node.shellClassName() )?.commands;
			if ( ! spec ) {
				continue;
			}
			for ( const inv of this._invocations.get( name ) ?? [] ) {
				const argSpec = spec.find( ( v ) => v.name === inv.verb )?.args;
				argSpec?.forEach( ( a, i ) => {
					if ( 'node_name' === a.type && inv.args[ i ] === from ) {
						// COPY: this array IS the dirty-check baseline.
						inv.args = inv.args.slice();
						inv.args[ i ] = to;
					}
				} );
			}
		}
	}

	/**
	 * Drop an include, and every node the remaining includes do not supply.
	 *
	 * A borrowed node left behind would be saved back as the file's own, so a
	 * node whose origins are now all gone is removed outright.
	 *
	 * @param args `<topology>`.
	 * @return The reply line.
	 */
	_cmdRemoveInclude( args: string[] ): string {
		const name = args[ 0 ] ?? '';
		this.includes = this.includes.filter( ( n ) => n !== name );
		// Its nodes go with it, or a save writes them out as the file's own.
		const orphaned: string[] = [];
		for ( const [ node, held ] of this.childRegistry.nodes ) {
			const origin = held instanceof StubNode ? held.origin : [];
			if (
				origin.includes( name ) &&
				! origin.some( ( o ) => this.includes.includes( o ) )
			) {
				orphaned.push( node );
			}
		}
		if ( orphaned.length ) {
			this._cmdRemove( orphaned );
		}
		return 'ok';
	}

	/**
	 * Remove nodes, and every reference to what actually went.
	 *
	 * References follow a removal as they follow a rename: declared and seeded
	 * invocations, seeded edges, and other nodes' targets all lose the dead
	 * names. `-a <glob>` removes names the arguments never mention, so the set
	 * is taken by differencing the registry, not read off `args`.
	 *
	 * @param args `<node name>...`, or `-a <anchored regex glob>`.
	 * @return The reply line.
	 */
	_cmdRemove( args: string[] ): string {
		const before = new Set< string >( this.childRegistry.nodes.keys() );
		const result = super._cmdRemove( args );
		// What actually WENT: `-a <glob>` removes names args never mention.
		const gone = [ ...before ].filter(
			( name ) => ! this.childRegistry.nodes.has( name )
		);
		for ( const name of gone ) {
			this._invocations.delete( name );
			this._seeded.delete( name );
		}
		const dead = new Set( gone );
		this._seededEdges = this._seededEdges.filter(
			( e ) => ! dead.has( e.from ) && ! dead.has( e.to )
		);
		for ( const [ , node ] of this.childRegistry.nodes ) {
			if ( Array.isArray( node.target ) ) {
				node.target = node.target.filter( ( t ) => ! dead.has( t ) );
			} else if ( dead.has( node.target ) ) {
				node.target = '';
			}
		}
		return result;
	}

	/**
	 * The document as TSL — the whole file, in the order one requires.
	 *
	 * Not `dump_config`, which groups statements per node. A topology file has
	 * a required order, and `secure` must come last or it disables `make_node`
	 * for everything after it.
	 *
	 * An EMPTY frontmatter value is quoted, not written bare: `var x = ` is the
	 * valueless DELETE form, so dumping it bare would make every save of a
	 * loaded document drop the key — turning an explicit empty override back
	 * into "fall back to the config default", which is the exact distinction
	 * the delete form exists to draw. PHP re-joins tokens, so only what would
	 * end the line, or vanish from it, needs the quotes.
	 *
	 * A baseline edge this document no longer declares is written as an
	 * explicit `disconnect_node` line, because a Tee's `connect_node` APPENDS
	 * and absolute state therefore cannot express a removal. Without includes
	 * there is nothing to remove FROM, and a dropped edge is a line not
	 * written.
	 *
	 * @param baseline The `topologies expand` result a fresh load starts from;
	 *                 omit it for a file that includes nothing.
	 * @return TSL, or '' for an empty document.
	 */
	dumpDocument( baseline: TopologyExpansion | null = null ): string {
		const lines: string[] = [];
		for ( const [ name, value ] of Object.entries( this.frontmatter ) ) {
			// Only what would END the line, or vanish, needs quoting.
			const raw = String( value );
			const safe =
				'' === raw || /[#;'"`\\]/.test( raw )
					? serializeDraftArg( raw )
					: raw;
			lines.push( `var ${ name } = ${ safe }` );
		}
		for ( const name of this.includes ) {
			lines.push( `include ${ name }` );
		}
		const edges: string[] = [];
		for ( const [ name, node ] of this.childRegistry.nodes ) {
			// An include declares the borrowed node; the file never does.
			if ( ! ( node instanceof StubNode && node.borrowed ) ) {
				lines.push( DraftInterpreterNode._makeNodeLine( node ) );
			}
			// A sink the document STATED, not the one make_node wired.
			const sinkName = node.sink?.name ?? '';
			if ( sinkName && names.COMMAND_INTERPRETER !== sinkName ) {
				lines.push( `set_sink ${ name } ${ sinkName }` );
			}
			for ( const inv of this.declaredInvocationsFor( name ) ) {
				lines.push( DraftInterpreterNode._commandLine( name, inv ) );
			}
			for ( const t of targetsOf( node ) ) {
				edges.push( `connect_node ${ name } ${ t }` );
			}
		}
		// Declarations for a name without a node still belong to the file.
		for ( const [ orphan, list ] of this._invocations ) {
			if ( this.childRegistry.node( orphan ) ) {
				continue;
			}
			for ( const inv of list ) {
				lines.push( DraftInterpreterNode._commandLine( orphan, inv ) );
			}
		}
		const have = new Set( edges );
		// ROUTING only: a config edge is never what a dropped line dropped.
		const base = new Set< string >(
			( baseline?.edges ?? [] )
				.filter( ( e ) =>
					( e.roles ?? [ 'connect' ] ).includes( 'connect' )
				)
				.map( ( e ) => `connect_node ${ e.from } ${ e.to }` )
		);
		// A dropped edge needs saying; an added one is just its own line.
		for ( const was of base ) {
			if ( ! have.has( was ) ) {
				lines.push(
					was.replace( /^connect_node /, 'disconnect_node ' )
				);
			}
		}
		lines.push( ...edges.filter( ( e ) => ! base.has( e ) ) );
		if ( this.secureLevel ) {
			lines.push(
				'insecure' === this.secureLevel ||
					SECURE_BARE === this.secureLevel
					? this.secureLevel
					: `secure ${ this.secureLevel }`
			);
		}
		return lines.length ? lines.join( '\n' ) + '\n' : '';
	}

	/**
	 * Only the invocations the DOCUMENT declares — what a save writes back.
	 *
	 * @param name Node name.
	 * @return Its declared invocations; empty for a node with none.
	 */
	declaredInvocationsFor( name: string ): Invocation[] {
		return this._invocations.get( name ) ?? [];
	}

	/**
	 * A draft describes a node, so it builds no `:config`: that interpreter
	 * belongs to the live graph, and a document holding one would save it as a line.
	 */
	_wireConfig(): void {}

	/**
	 * Every command invocation a node carries, in declaration order.
	 *
	 * The expansion's first, then the file's — reading order, and the order
	 * they would run in. `dumpDocument` writes only the file's half back.
	 *
	 * @param name Node name.
	 * @return Seeded then declared; empty for a node with none.
	 */
	invocationsFor( name: string ): Invocation[] {
		return [
			...( this._seeded.get( name ) ?? [] ),
			...( this._invocations.get( name ) ?? [] ),
		];
	}

	/**
	 * Baseline edges that carry no routing — config slots, kept verbatim.
	 *
	 * @return Edge records from the expansion.
	 */
	seededEdges(): SeededEdge[] {
		return this._seededEdges;
	}

	/**
	 * Only the invocations an INCLUDE supplies — not the document's to write.
	 *
	 * @param name Node name.
	 * @return Its seeded invocations; empty for a node with none.
	 */
	seededInvocationsFor( name: string ): Invocation[] {
		return this._seeded.get( name ) ?? [];
	}

	/**
	 * One statement form, two readings.
	 *
	 * `command_node <node>:config <verb> [args]` is the normal case — the command
	 * goes to the node's `:config` interpreter. A bare `<node>` target is how an
	 * INTERPRETER-class node takes commands directly. The tokenizer canonicalises
	 * `cmd` and `command` to `command_node`, so there is nothing else to catch.
	 *
	 * @param args `<node>[:config] <verb> [<args>...]`, as spans.
	 * @return The reply line.
	 */
	_cmdCommandNode( args: string[] ): string {
		const [ path, verb, ...rest ] = args;
		if ( ! path || ! verb ) {
			throw new Error(
				'usage: command_node <node>[:config] <verb> [<args>...]'
			);
		}
		const viaConfig = String( path ).endsWith( CONFIG_SUFFIX );
		const name = viaConfig
			? String( path ).slice( 0, -CONFIG_SUFFIX.length )
			: path;
		// No node yet ≠ wrong line; dropping it would strip the file's own.
		const list = this._invocations.get( name ) ?? [];
		list.push( { verb, args: rest, viaConfig } );
		this._invocations.set( name, list );
		return 'ok';
	}

	/**
	 * `set_arguments <node> [args…]` — rewrite a node's constructor args.
	 *
	 * Tachikoma's command, aliased `set`. The tokens are stored as SPANS, the way
	 * `make_node` stores them, so `_makeNodeLine` writes them back without
	 * re-quoting a value whose quote type carries its interpolation semantics.
	 *
	 * @param args `<node name> [<arguments>...]`, as spans.
	 * @return The reply line.
	 */
	_cmdSetArguments( args: string[] ): string {
		const [ name, ...rest ] = args;
		if ( ! name ) {
			throw new Error(
				'usage: set_arguments <node name> [<arguments>...]'
			);
		}
		const node = this.childRegistry.node( name );
		if ( ! node ) {
			throw new Error( `unknown node: ${ name }` );
		}
		node.arguments = rest;
		return 'ok';
	}

	/**
	 * Replace a node's declared invocations wholesale. See divergence 3.
	 *
	 * @param name Node name.
	 * @param list The node's whole declared set.
	 */
	replaceInvocations( name: string, list: Invocation[] ): void {
		this._invocations.set( name, list.slice() );
	}

	/**
	 * Replace the frontmatter wholesale. See divergence 3.
	 *
	 * @param map Name → value.
	 */
	replaceFrontmatter( map: Record< string, string > ): void {
		this.frontmatter = { ...map };
	}

	/**
	 * One `command_node` statement.
	 *
	 * @param name Node the command is aimed at.
	 * @param inv  The invocation to write.
	 * @return The statement.
	 */
	static _commandLine( name: string, inv: Invocation ): string {
		const target = inv.viaConfig ? `${ name }${ CONFIG_SUFFIX }` : name;
		return [
			'command_node',
			target,
			inv.verb,
			...Array.from( inv.args, ( a ) => serializeDraftArg( a ?? '' ) ),
		].join( ' ' );
	}

	/**
	 * The `make_node` line that re-declares a node.
	 *
	 * Not `dumpConfig()`: a draft's arguments are raw SPANS, and re-quoting
	 * one would change what it means.
	 *
	 * @param node The node to declare.
	 * @return One `make_node` statement.
	 */
	static _makeNodeLine( node: Node ): string {
		const head = `make_node ${ node.shellClassName() } ${ node.name }`;
		const args = node.arguments.map( serializeDraftArg ).join( ' ' );
		return args ? `${ head } ${ args }` : head;
	}

	/**
	 * The topologies a TSL source includes, without loading it.
	 *
	 * The expansion has to be FETCHED before a load can seed it, and the only
	 * way to know what to fetch is to read the file's `include` lines first.
	 *
	 * @param tsl Topology source.
	 * @return Included topology names, in order, deduplicated.
	 */
	static includesOf( tsl: string ): string[] {
		const named: string[] = [];
		for ( const { verb, values } of parseStatements( tsl || '' ) ) {
			if ( 'include' === verb && values.length >= 2 ) {
				if ( ! named.includes( values[ 1 ] ) ) {
					named.push( values[ 1 ] );
				}
			}
		}
		return named;
	}

	/**
	 * `var <name> = [<value>]` — set one frontmatter entry, or delete it.
	 *
	 * Mirror of PHP `frontmatter()`: the tail is re-joined and split on the
	 * FIRST `=`, so a value may contain further ones. A valueless `=` DELETES,
	 * as it does in both Shells (Shell3.pm:2839).
	 *
	 * The discriminator is the UNTRIMMED tail, which is the token count in
	 * disguise: `= ""` unquotes to an empty token that still joins a separating
	 * space, while a bare `=` joins nothing at all. Trim first and the two
	 * collapse — and "set empty" would silently eat the delete.
	 *
	 * @param args Token array after the verb, unquoted.
	 * @return The reply line.
	 */
	_cmdVar( args: string[] ): string {
		const assignment = args.join( ' ' );
		const eq = assignment.indexOf( '=' );
		const name = -1 === eq ? '' : assignment.slice( 0, eq ).trim();
		// A compound operator leaves its head on the key; refuse, never coin.
		if ( ! /^[A-Za-z_]\w*$/.test( name ) ) {
			throw new Error( 'usage: var <name> = <value>' );
		}
		const tail = assignment.slice( eq + 1 );
		if ( '' === tail ) {
			delete this.frontmatter[ name ];
			return 'ok';
		}
		// A computed key keeps `__proto__` an own entry, never the prototype.
		this.frontmatter = { ...this.frontmatter, [ name ]: tail.trim() };
		return 'ok';
	}

	/**
	 * `include <topology>` — declare an include, once, in reading order.
	 *
	 * Declaring it does not seed its nodes: the expansion has to be fetched,
	 * which is why `load()` takes a baseline. See `includesOf`.
	 *
	 * @param args Token array after the verb, unquoted.
	 * @return The reply line.
	 */
	_cmdInclude( args: string[] ): string {
		const name = args[ 0 ] ?? '';
		if ( ! name ) {
			throw new Error( 'usage: include <topology>' );
		}
		if ( ! this.includes.includes( name ) ) {
			this.includes.push( name );
		}
		return 'ok';
	}

	/**
	 * `secure [<level>]` / `insecure` — set the document's secure declaration.
	 *
	 * Stored EXACTLY as written, because the two spellings are not synonyms:
	 * `cmd_secure()` reads a bare `secure` as a CLIMB (current + 1, capped 3)
	 * and `secure <n>` as an absolute set. Every stock topology writes the bare
	 * form, so rewriting it would diff every file a save touches.
	 *
	 * Freely reversible here, both directions: this edits a line. Live it is a
	 * one-way ratchet, because that irreversibility is the security property.
	 * `insecure` reaches this command with the literal level `insecure`.
	 *
	 * @param  args Token array after the verb, unquoted.
	 * @return The reply line.
	 * @throws {Error} On a level `cmd_secure()` would refuse.
	 */
	_cmdDraftSecure( args: string[] ): string {
		const level = args[ 0 ] ?? '';
		if ( '' !== level && SECURE_BARE !== level && 'insecure' !== level ) {
			if ( ! /^\d+$/.test( level ) || 1 > Number( level ) ) {
				throw new Error( 'invalid secure level' );
			}
		}
		this.secureLevel = '' === level ? SECURE_BARE : level;
		return 'ok';
	}

	/**
	 * Undeclare `secure` entirely. See divergence 3: every spelling of the command
	 * DECLARES something, so "no line at all" has no TSL spelling.
	 */
	clearSecureLevel(): void {
		this.secureLevel = '';
	}
}
