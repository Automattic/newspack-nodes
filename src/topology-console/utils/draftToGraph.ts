/**
 * draftToGraph — the document's READ, and the only thing outside the runtime
 * that touches a draft interpreter's internals.
 *
 * The console's view layer wants `{ nodes, edges, includes, … }`; the draft is
 * a node table. This is the whole adapter between them, and it is a READ: it
 * derives, never decides. Anything that looks like a decision here belongs in
 * the interpreter, where a TSL command can reach it.
 *
 * `seededInvocationsFor`, `declaredInvocationsFor` and `seededEdges` exist on
 * the interpreter FOR this function — they are its read API, not incidental
 * accessors. Nothing else should call them, and `DraftContext` is the only
 * caller of this module for a live document, so the boundary holds by having
 * exactly one crossing.
 *
 * `_repl` is NOT added here. The worker's auto-mounted anchor is a canvas
 * fact, not something a topology file says, and a document read that invents
 * a node is a document read that lies.
 *
 * `x`/`y` are always zero. Positions are layout, saved and loaded separately
 * from the document — a node's coordinates are not something a topology file
 * says, so they are not something the draft knows.
 */

import {
	ADD_SOURCE,
	REMOVE_SOURCE,
	foldSource,
} from '../../runtime/broker-sources';
import { bindCommandArgs } from '../../runtime/command-args';
import { DraftInterpreterNode } from '../../runtime/draft-interpreter-node';
import { declaresArgs, targetsOf } from '../../runtime/node';
import { tokenize } from '../../runtime/shell-node';
import { StubNode } from '../../runtime/stub-node';
import { CONFIG_TARGET_VERB_RE, withConfigEdges } from './consoleGraph';
import type {
	CatalogEntry,
	Invocation,
	TopologyExpansion,
} from '../../runtime/draft-interpreter-node';
import type { DeclaredSource } from '../../runtime/broker-sources';
import type { MetadataGraphEdge } from '../../runtime/metadata-node';
import type {
	CanvasGraph,
	CanvasNode,
	ConfigOverride,
	NodeInvocation,
} from './consoleGraph';

/** An edge the draft draws, its roles always listed. */
type RoledEdge = ReturnType< DraftInterpreterNode[ 'seededEdges' ] >[ number ];

/** One draft node record: every field a document declares for it. */
interface DraftNode extends CanvasNode {
	name: string;
	/** Always 0: positions are layout, not document. */
	x: number;
	/** Always 0. */
	y: number;
	/** The first target, '' for none. */
	target: string;
	also: string[];
	ctorArgs: string[];
	commandInvocations: NodeInvocation[];
}

/** The console's draft graph: the document, read. */
export interface DraftGraph extends CanvasGraph {
	nodes: DraftNode[];
	/** The document's top-level includes. */
	includes: string[];
	frontmatter: Record< string, string >;
	secureLevel: string;
	configOverrides: ConfigOverride[];
	resolvedConfigEdges: MetadataGraphEdge[] | null;
}

/**
 * One command invocation in the shape the Inspector renders and edits.
 *
 * `viaConfig` rides along because it records the `:config` spelling the file
 * used, and `dumpDocument` writes that same spelling back.
 *
 * @param inv A declared or seeded invocation.
 * @return Its display shape.
 */
function invocation( inv: Invocation ): Invocation {
	// COPY: the graph becomes the dirty-check baseline.
	return {
		verb: inv.verb,
		args: ( inv.args ?? [] ).slice(),
		viaConfig: inv.viaConfig,
	};
}

/**
 * The value a span holds, as the runtime reads it: a quoted span unquoted.
 *
 * @param span An argument, as written.
 * @return Its value.
 */
function valueOf( span: string ) {
	return tokenize( String( span ) )[ 0 ] ?? '';
}

/**
 * The sources a node's `add_source` and `remove_source` lines leave, as
 * written and in order: a broker's, or a Vault_Group's, which the group
 * forwards to its child class. Each line is bound as its command binds it and
 * folded by `foldSource()`, the one rule the link's commands and PHP
 * `Remote_Broker_Node::fold_source()` apply: at partition 0 for a class whose
 * schema marks an argument `partition: 'bound'`, as a PHP broker's roots are,
 * and with none bound for any other, as a browser link refuses
 * `{partition}`. Where the load refuses
 * a line, and the analyzer the whole topology, this reader skips that line
 * and folds on, so a draft mid-edit keeps drawing; a class whose catalog
 * entry declares neither command draws nothing.
 *
 * @param className   The node's shell class.
 * @param spans       Its constructor arguments, as written.
 * @param invocations Its invocations, in reading order.
 * @param catalog     Class catalog entries.
 * @return The sources, in order.
 */
function sourcesOf(
	className: string,
	spans: string[],
	invocations: Invocation[],
	catalog: CatalogEntry[]
) {
	const commandClass =
		'Vault_Group' === className ? valueOf( spans[ 0 ] ?? '' ) : className;
	const entry = catalog.find( ( c ) => c.shell_name === commandClass );
	const commands = entry?.commands ?? [];
	const partition = ( entry?.arguments ?? [] ).some(
		( argument ) => 'bound' === argument.partition
	)
		? 0
		: null;
	let sources: DeclaredSource[] = [];
	for ( const inv of invocations ) {
		const command = [ ADD_SOURCE, REMOVE_SOURCE ].includes( inv.verb )
			? commands.find( ( c ) => c.name === inv.verb )
			: null;
		if ( ! inv.viaConfig || ! command || ! declaresArgs( command ) ) {
			continue;
		}
		try {
			const bound = bindCommandArgs(
				command.args,
				inv.args.map( valueOf )
			);
			// A line that binds no source or no target draws nothing.
			if ( null === bound.remote_log || null === bound.local_node ) {
				continue;
			}
			sources = foldSource(
				sources,
				inv.verb,
				bound.remote_log,
				bound.local_node,
				partition
			);
		} catch {
			// The load refuses this line; the rest still draw.
		}
	}
	return sources;
}

/**
 * Seeded edges with the `pair` role taken off each edge from `from` to a
 * target in `targets`, and an edge left with no role dropped.
 *
 * @param seeded  The seeded edges.
 * @param from    The node the edges leave.
 * @param targets The targets to take back.
 * @return The seeded edges that stand.
 */
function withoutPairs( seeded: RoledEdge[], from: string, targets: string[] ) {
	return seeded
		.map( ( e ) =>
			e.from === from && targets.includes( e.to )
				? { ...e, roles: e.roles.filter( ( r ) => 'pair' !== r ) }
				: e
		)
		.filter( ( e ) => e.roles.length > 0 );
}

/**
 * Read a draft interpreter into the graph the console draws.
 *
 * Every node in the interpreter's own registry becomes one record. The first
 * target is `target` and the rest are `also`, while `edges` carries a
 * `connect` entry for each of them, so a fan-out node keeps every connection
 * it declared. A broker draws a `pair` edge to each target its `add_source`
 * and `remove_source` lines leave, read in order, once each; a file's own
 * `remove_source` takes back an include's source, and its seeded edge with
 * it. A borrowed node — one an include supplies — carries `origin`,
 * `via` and `fansOut` as well, and the invocations that include supplied are
 * marked `seeded`: the flag is what lets the Inspector lock those rows and
 * drop them before a save writes the document's own half back.
 *
 * A `set_*target` command on a borrowed node ALSO becomes a `configOverrides`
 * entry, because the expansion may already carry a config-role edge for that
 * slot and an edge list cannot express vacating one: `withConfigEdges` does
 * that before drawing the new endpoint. An argument-less setter rides with an
 * empty `to`, which is the document saying the slot is now empty.
 *
 * @param interpreter The draft interpreter to read.
 * @return `{ nodes, edges, includes, frontmatter, secureLevel,
 *         configOverrides, resolvedConfigEdges }` — the console's draft
 *         graph, config edges already folded in.
 */
export function draftToGraph( interpreter: DraftInterpreterNode ): DraftGraph {
	const nodes: DraftNode[] = [];
	const edges: RoledEdge[] = [];
	const configOverrides: ConfigOverride[] = [];
	let seeded = interpreter.seededEdges();
	const drawn = ( from: string, to: string ) =>
		[ ...edges, ...seeded ].some(
			( e ) =>
				e.from === from && e.to === to && e.roles.includes( 'pair' )
		);

	for ( const [ name, node ] of interpreter.childRegistry.nodes ) {
		const declared = interpreter.declaredInvocationsFor( name );
		const included = interpreter.seededInvocationsFor( name );
		const stub = node instanceof StubNode && node.borrowed ? node : null;
		const borrowed = null !== stub;
		const targets = targetsOf( node );
		nodes.push( {
			id: name,
			name,
			class: node.shellClassName(),
			x: 0,
			y: 0,
			target: targets[ 0 ] ?? '',
			also: targets.slice( 1 ),
			ctorArgs: ( node.arguments || [] ).slice(),
			commandInvocations: [
				...included.map( ( inv ) => ( {
					...invocation( inv ),
					seeded: true,
				} ) ),
				...declared.map( invocation ),
			],
			...( stub
				? {
						origin: stub.origin || [],
						via: stub.via || [],
						fansOut: stub.fansOut,
				  }
				: {} ),
		} );
		for ( const to of targets ) {
			edges.push( { from: name, to, roles: [ 'connect' ] } );
		}
		const targetsLeft = ( invocations: Invocation[] ) =>
			sourcesOf(
				node.shellClassName(),
				node.arguments || [],
				invocations,
				interpreter.catalog
			).map( ( s ) => s.target );
		const before = targetsLeft( included );
		const after = targetsLeft( [ ...included, ...declared ] );
		// The file's own lines may take an include's sources back.
		seeded = withoutPairs(
			seeded,
			name,
			before.filter( ( to ) => ! after.includes( to ) )
		);
		// A borrowed broker's include sources arrive as seeded edges.
		for ( const to of after ) {
			if ( ! drawn( name, to ) ) {
				edges.push( { from: name, to, roles: [ 'pair' ] } );
			}
		}
		// A borrowed node's slot may already hold an edge the include drew.
		if ( borrowed ) {
			for ( const inv of declared ) {
				if ( inv.viaConfig && CONFIG_TARGET_VERB_RE.test( inv.verb ) ) {
					configOverrides.push( {
						from: name,
						slot: inv.verb,
						to: inv.args[ 0 ] || '',
					} );
				}
			}
		}
	}

	return withConfigEdges( {
		nodes,
		edges: [ ...edges, ...seeded ],
		includes: interpreter.includes.slice(),
		frontmatter: { ...interpreter.frontmatter },
		secureLevel: interpreter.secureLevel,
		configOverrides,
		resolvedConfigEdges: interpreter.resolvedConfigEdges,
	} );
}

/**
 * Read a stored TSL source into a graph, composed with its include expansion.
 *
 * The interpreter it builds is a throwaway, so reading a file registers
 * nothing: it names itself `_command_interpreter` in a registry of its own,
 * never in Core, and never touches the document the console is editing.
 *
 * @param tsl                 Topology source.
 * @param expansion           `topologies expand` result for its includes, or null.
 * @param catalog             Class catalog: which classes fan out, and which take `add_source` and `remove_source`.
 * @param resolvedConfigEdges Server-resolved `<ns:key>` targets.
 * @return The console's graph shape.
 */
export function graphFromTsl(
	tsl: string,
	expansion: TopologyExpansion | null,
	catalog: CatalogEntry[],
	resolvedConfigEdges: MetadataGraphEdge[] | null = null
) {
	if ( ! Array.isArray( catalog ) ) {
		throw new Error( 'graphFromTsl needs the class catalog.' );
	}
	const interpreter = new DraftInterpreterNode();
	interpreter.catalog = catalog;
	interpreter.load( tsl || '', expansion, resolvedConfigEdges );
	return draftToGraph( interpreter );
}
