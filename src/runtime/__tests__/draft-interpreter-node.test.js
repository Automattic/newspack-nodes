/**
 * DraftInterpreterNode — the console's edit buffer as an interpreter.
 *
 * Edit mode and live mode send the same commands to different interpreters,
 * and the difference is a cwd. This is the edit-mode
 * one: it owns its own name table, answers the graph commands against stubs for
 * classes the browser cannot build, and answers the DOCUMENT commands — `var`,
 * `include`, `remove_include`, `secure` — which touch no node table at all.
 *
 * `dumpDocument()` writes the document. It is not `dump_config`: a topology
 * file has a required statement order (vars, includes, nodes, edges, `secure`
 * last, because `secure 1` disables `make_node`) and `dump_config` groups by
 * node instead.
 */

import { Core } from '../core';
import { StubNode } from '../stub-node';
import {
	DraftInterpreterNode,
	isExpandedNode,
} from '../draft-interpreter-node';
import names from '../reserved-node-names.json';

// A draft reports every non-`ok` reply; some cases refuse deliberately.
beforeEach( () => {
	Core.reset();
	jest.spyOn( Core, 'stderr' ).mockImplementation( () => {} );
} );
afterEach( () => jest.restoreAllMocks() );

// It names itself `_command_interpreter` in its own registry; renaming it here
// would put the interpreter in its own dump as an ordinary node.
const draft = () => new DraftInterpreterNode();

describe( 'isExpandedNode', () => {
	it( 'knows a node, with or without its optional fields', () => {
		expect( isExpandedNode( { name: 'weka-2', class: 'Echo' } ) ).toBe(
			true
		);
		expect(
			isExpandedNode( {
				name: 'weka-2',
				class: 'Echo',
				args: [ 'x' ],
				origin: [ 'base' ],
				via: [ 'base', 'leaf' ],
				fans_out: true,
				commands: [
					{ verb: 'set_target', args: [ 'y' ], viaConfig: true },
				],
			} )
		).toBe( true );
	} );

	it.each( [
		[ 'no class', { name: 'weka-2' } ],
		[ 'a numeric argument', { name: 'w', class: 'Echo', args: [ 4 ] } ],
		[ 'a string fan-out', { name: 'w', class: 'Echo', fans_out: 'yes' } ],
		[
			'a command naming no verb',
			{ name: 'w', class: 'Echo', commands: [ { args: [] } ] },
		],
		[ 'null', null ],
	] )( 'refuses %s', ( _what, value ) => {
		expect( isExpandedNode( value ) ).toBe( false );
	} );
} );

/**
 * The interpreter holds the canonical name in a home table of its own, so a
 * `load()` clearing the document cannot take the name with it. Were it in the
 * table it clears, every node it wires would read as an implicit sink after a
 * load only by accident — an empty sink name short-circuits the same guard.
 */
describe( 'the interpreter keeps its own name across a load', () => {
	it( 'is still `_command_interpreter`, and stays out of the document', () => {
		const d = draft();
		d.load( 'make_node Tee cerulean-fanout-619' );
		expect( d.name ).toBe( names.COMMAND_INTERPRETER );
		expect( [ ...d.childRegistry.nodes.keys() ] ).toEqual( [
			'cerulean-fanout-619',
		] );
		// And the document it just loaded still dumps as written.
		expect(
			d.childRegistry.node( 'cerulean-fanout-619' ).dumpConfig()
		).toBe( 'make_node Tee cerulean-fanout-619\n' );
	} );
} );

describe( 'graph commands', () => {
	it( 'stubs a class the browser cannot build, and keeps its name', () => {
		const d = draft();

		d.run( 'make_node Partition firehose firehose.p0' );

		const node = d.childRegistry.node( 'firehose' );
		expect( node ).toBeInstanceOf( StubNode );
		expect( node.shellName ).toBe( 'Partition' );
		expect( Core.node( 'firehose' ) ).toBeNull();
	} );

	it( 'rewrites references on move_node — an editor may not strand edges', () => {
		// The documented divergence from the live interpreter, which does
		// `$node->name($new)` and nothing else. Silently breaking the topology
		// being edited is not a defensible editor.
		const d = draft();
		d.run( 'make_node Tee fan' );
		d.run( 'make_node Partition flames flames.log' );
		d.run( 'connect_node fan flames' );

		d.run( 'move_node flames flame-builder' );

		expect( d.childRegistry.node( 'fan' ).target ).toEqual( [
			'flame-builder',
		] );
	} );
} );

describe( 'a typed line the parser refuses', () => {
	it( 'is a refusal the editor shows, and builds nothing', () => {
		const d = draft();

		expect( () =>
			d.run( 'make_node Partition egret-5517 /l/egret.p<partition>' )
		).not.toThrow();

		expect( d.refusals ).toEqual( [
			{
				line: 1,
				statement:
					'make_node Partition egret-5517 /l/egret.p<partition>',
				message:
					'"/l/egret.p<partition>": <partition> resolves before the node sees it; write {partition}',
			},
		] );
		expect( d.childRegistry.node( 'egret-5517' ) ).toBeNull();
	} );
} );

describe( 'document commands touch no node table', () => {
	it( 'var, include, remove_include and secure', () => {
		const d = draft();

		d.run( 'var num_partitions = 4' );
		d.run( 'include topic-probe' );
		d.run( 'include job-intake' );
		d.run( 'remove_include topic-probe' );
		d.run( 'secure 2' );

		expect( d.frontmatter ).toEqual( { num_partitions: '4' } );
		expect( d.includes ).toEqual( [ 'job-intake' ] );
		expect( d.secureLevel ).toBe( '2' );
		expect( d.childRegistry.nodes.size ).toBe( 0 );
	} );

	it( 'keeps a var named __proto__ as an entry of its own', () => {
		const d = draft();

		d.run( 'var __proto__ = kea' );

		expect( Object.hasOwn( d.frontmatter, '__proto__' ) ).toBe( true );
		expect( d.frontmatter.__proto__ ).toBe( 'kea' );
		expect( d.dumpDocument() ).toContain( 'var __proto__ = kea' );
	} );

	it( 'secure is freely reversible here, unlike the live ratchet', () => {
		// Live it climbs 1..3 and never descends, and that irreversibility is
		// the security property. In a draft it edits a line of a file.
		const d = draft();

		d.run( 'secure 3' );
		d.run( 'secure 1' );

		expect( d.secureLevel ).toBe( '1' );
	} );
} );

describe( 'command_node — one statement, two readings', () => {
	it( 'records a command the tokenizer canonicalised from `cmd`', () => {
		// `cmd` and `command` are not separate commands: parseStatements rewrites
		// both to `command_node`, so there is one handler and one grammar.
		const d = draft();
		d.run( 'make_node Partition firehose firehose.p0' );

		d.run( 'cmd firehose void_warranty' );

		expect( d.invocationsFor( 'firehose' ) ).toEqual( [
			{ verb: 'void_warranty', args: [], viaConfig: false },
		] );
	} );

	it( 'routes a :config target to the sidecar, and remembers which', () => {
		// A normal node takes commands through `<name>:config`; a bare target is
		// how an INTERPRETER-class node takes them directly. dumpDocument has
		// to emit back whichever the topology wrote.
		const d = draft();
		d.run( 'make_node Tee fan' );

		d.run( 'command_node fan:config set_target flames' );

		expect( d.invocationsFor( 'fan' ) ).toEqual( [
			{ verb: 'set_target', args: [ 'flames' ], viaConfig: true },
		] );
	} );

	it( 'keeps a line for a target without a node', () => {
		// An expansion that has not arrived leaves the borrowed node absent.
		// Refusing the line would strip the file's own config on save.
		const d = draft();

		d.run( 'command_node nope:config set_x 1' );

		expect( d.dumpDocument() ).toBe( 'command_node nope:config set_x 1\n' );
	} );

	it( 'emits each back after its make_node, sidecar suffix preserved', () => {
		const d = draft();
		d.run( 'make_node Partition firehose firehose.p0' );
		d.run( 'cmd firehose void_warranty' );
		d.run( 'command_node firehose:config set_target fan' );

		expect( d.dumpDocument() ).toBe(
			[
				'make_node Partition firehose firehose.p0',
				'command_node firehose void_warranty',
				'command_node firehose:config set_target fan',
				'',
			].join( '\n' )
		);
	} );

	it( "drops a node's declarations when the node goes", () => {
		const d = draft();
		d.run( 'make_node Partition firehose firehose.p0' );
		d.run( 'cmd firehose void_warranty' );

		d.run( 'remove_node firehose' );

		expect( d.invocationsFor( 'firehose' ) ).toEqual( [] );
		expect( d.dumpDocument() ).toBe( '' );
	} );

	it( 'carries declarations across a rename, like the edges do', () => {
		const d = draft();
		d.run( 'make_node Partition flames flames.log' );
		d.run( 'cmd flames void_warranty' );

		d.run( 'move_node flames flame-builder' );

		expect( d.invocationsFor( 'flame-builder' ) ).toEqual( [
			{ verb: 'void_warranty', args: [], viaConfig: false },
		] );
	} );
} );

describe( 'the two commands an editor needs and TSL only appends', () => {
	it( "set_arguments replaces a node's constructor args", () => {
		// Tachikoma has it, aliased `set`, and an editor rewriting ctor args
		// needs it.
		const d = draft();
		d.run( 'make_node Partition firehose old.log 100' );

		d.run( 'set_arguments firehose new.log 200' );

		expect( d.dumpDocument() ).toBe(
			'make_node Partition firehose new.log 200\n'
		);
	} );

	it( 'set_arguments with no args clears them', () => {
		const d = draft();
		d.run( 'make_node Partition firehose old.log' );

		d.run( 'set_arguments firehose' );

		expect( d.dumpDocument() ).toBe( 'make_node Partition firehose\n' );
	} );

	it( 'replaceInvocations swaps the whole declared list', () => {
		// `command_node` only ever appends, and a topology file cannot say
		// "forget the previous cmd lines" — so replacement is an EDITOR
		// operation with no TSL spelling, and it is a method, not a command.
		const d = draft();
		d.run( 'make_node Partition firehose firehose.p0' );
		d.run( 'cmd firehose void_warranty' );

		d.replaceInvocations( 'firehose', [
			{
				verb: 'set_stats_partition',
				args: [ 'stats.p0' ],
				viaConfig: true,
			},
		] );

		expect( d.dumpDocument() ).toBe(
			[
				'make_node Partition firehose firehose.p0',
				'command_node firehose:config set_stats_partition stats.p0',
				'',
			].join( '\n' )
		);
	} );
} );

describe( 'dumpDocument', () => {
	it( 'emits the statement order a topology file requires', () => {
		const d = draft();
		d.run( 'var num_partitions = 4' );
		d.run( 'include topic-probe' );
		d.run( 'make_node Topic firehose firehose.p0' );
		d.run( 'make_node Tee fan' );
		d.run( 'connect_node firehose fan' );
		d.run( 'secure 2' );

		expect( d.dumpDocument() ).toBe(
			[
				'var num_partitions = 4',
				'include topic-probe',
				'make_node Topic firehose firehose.p0',
				'make_node Tee fan',
				'connect_node firehose fan',
				'secure 2',
				'',
			].join( '\n' )
		);
	} );

	it( 'round-trips: its own output re-evaluates to itself', () => {
		const d = draft();
		d.run( 'var num_partitions = 4' );
		d.run( 'include topic-probe' );
		d.run( 'make_node Topic firehose firehose.p0' );
		d.run( 'make_node Consumer reader firehose' );
		d.run( 'connect_node reader firehose' );
		d.run( 'secure 2' );
		const first = d.dumpDocument();

		Core.reset();
		const reloaded = draft();
		reloaded.load( first );

		expect( reloaded.dumpDocument() ).toBe( first );
	} );

	// An `include` is the only thing a fresh load starts from, so it is the
	// only thing an edge can be dropped FROM. With no includes, an edge the
	// document does not declare is simply a line not written.
	const EXPANSION = {
		nodes: [
			{ name: 'fan', class: 'Tee', fans_out: true, origin: [ 'shared' ] },
			{ name: 'a', class: 'Partition', origin: [ 'shared' ] },
			{ name: 'b', class: 'Partition', origin: [ 'shared' ] },
		],
		edges: [
			{ from: 'fan', to: 'a' },
			{ from: 'fan', to: 'b' },
		],
	};

	it( 'emits disconnect_node for an edge the baseline had and we do not', () => {
		// `connect_node` APPENDS on a Tee, so dropping an edge is not the
		// absence of a line — it needs an explicit disconnect against the
		// expansion. Absolute state cannot express a removal.
		const d = draft();
		d.load( 'include shared', EXPANSION );

		d.run( 'disconnect_node fan b' );

		expect( d.dumpDocument( EXPANSION ) ).toContain(
			'disconnect_node fan b'
		);
	} );

	it( 'emits no disconnect when nothing was dropped', () => {
		const d = draft();
		d.load( 'include shared', EXPANSION );

		expect( d.dumpDocument( EXPANSION ) ).not.toContain(
			'disconnect_node'
		);
	} );

	it( 'does not restate an edge the expansion already supplies', () => {
		const d = draft();
		d.load( 'include shared', EXPANSION );

		expect( d.dumpDocument( EXPANSION ) ).toBe( 'include shared\n' );
	} );

	it( 'is empty for an empty document, not a stray newline', () => {
		expect( draft().dumpDocument() ).toBe( '' );
	} );
} );
