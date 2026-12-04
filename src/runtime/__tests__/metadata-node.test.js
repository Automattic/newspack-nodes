/**
 * Metadata node tests — the `_metadata` node. `_router` delivers the
 * dump_metadata poll reply (a POSITIONAL Message); the node parses the graph
 * and publishes it for the canvas
 * ( useNodeField( '_metadata', isMetadataNode, 'metadata' ) ).
 * Never touches the transcript.
 */

import {
	MetadataNode,
	dumpMetadataPayload,
	isMetadataGraphEdge,
	parseMetadata,
	computePollIntervalMs,
} from '../metadata-node';
import { Node } from '../node';
import { TimerNode } from '../timer-node';
import { RouterNode } from '../router-node';
import { Core } from '../core';
import names from '../reserved-node-names.json';
import { DumperNode } from '../dumper-node';
import { SseInNode } from '../sse-in-node';
import { EchoNode } from '../echo-node';
import {
	newMessage,
	TYPE,
	FROM,
	TO,
	VALUE,
	TM_STRUCT,
	TM_COMMAND,
	TM_RESPONSE,
} from '../message';

function msg( type, value ) {
	const m = newMessage();
	m[ TYPE ] = type;
	m[ VALUE ] = value;
	return m;
}

describe( 'isMetadataGraphEdge', () => {
	it( 'knows an edge, with or without its optional fields', () => {
		expect( isMetadataGraphEdge( { from: 'kea-3', to: 'tui-8' } ) ).toBe(
			true
		);
		expect(
			isMetadataGraphEdge( {
				from: 'kea-3',
				to: 'tui-8',
				registration: true,
				event: 'shuffle',
				virtual: false,
				roles: [ 'config' ],
				config_slots: [ 'set_stats_target' ],
			} )
		).toBe( true );
	} );

	it.each( [
		[ 'no target', { from: 'kea-3' } ],
		[ 'a numeric source', { from: 7, to: 'tui-8' } ],
		[ 'a role that is not a string', { from: 'a', to: 'b', roles: [ 3 ] } ],
		[ 'an event that is not a string', { from: 'a', to: 'b', event: 1 } ],
		[ 'a list', [ 'kea-3', 'tui-8' ] ],
	] )( 'refuses %s', ( _what, value ) => {
		expect( isMetadataGraphEdge( value ) ).toBe( false );
	} );
} );

describe( 'Metadata node', () => {
	afterEach( () => {
		Core.reset();
	} );

	it( 'holds no per-name answer state, which the canvas never reads', () => {
		const node = new MetadataNode();
		node.fill( msg( TM_STRUCT, { n1: { class: 'Echo', counter: 5 } } ) );
		expect( 'answered' in node ).toBe( false );
	} );

	it( 'parses a bare dump_metadata struct VALUE into the metadata state', () => {
		const node = new MetadataNode();
		node.fill(
			msg( TM_STRUCT, {
				n1: { class: 'Echo', counter: 5, target: 'n2' },
				n2: { class: 'Echo', counter: 3, target: '' },
			} )
		);
		const meta = node.metadata;
		expect( meta.nodes ).toHaveLength( 2 );
		expect( meta.edges ).toEqual( [ { from: 'n1', to: 'n2' } ] );
	} );

	it( 'publishes only a reply naming the subject it asks about now', () => {
		const node = new MetadataNode();
		node.subject = 'vat-2290:lid';
		const late = msg( TM_STRUCT, { 'vat-2290:spout': { class: 'Echo' } } );
		late[ TO ] = encodeURIComponent( 'vat-2290:spout' );
		node.fill( late );
		expect( node.metadata ).toBeNull();
		const due = msg( TM_STRUCT, { 'vat-2290:lid': { class: 'Table' } } );
		due[ TO ] = encodeURIComponent( 'vat-2290:lid' );
		node.fill( due );
		expect( node.metadata.nodes.map( ( n ) => n.id ) ).toEqual( [
			'vat-2290:lid',
		] );
	} );

	it( 'unwraps a {name,payload} command-response envelope', () => {
		const node = new MetadataNode();
		node.fill(
			msg( TM_COMMAND | TM_RESPONSE, {
				name: 'dump_metadata',
				payload: { n1: { class: 'Echo', counter: 7, target: '' } },
			} )
		);
		expect( node.metadata.nodes ).toHaveLength( 1 );
	} );

	it( 'ignores a JSON-string payload: dump_metadata answers a struct', () => {
		const node = new MetadataNode();
		node.fill(
			msg( TM_COMMAND | TM_RESPONSE, {
				name: 'dump_metadata',
				payload: JSON.stringify( {
					'osprey-6614': { class: 'Echo', counter: 9 },
				} ),
			} )
		);
		expect( node.metadata ).toBeNull();
		expect( node.rawMap ).toBeNull();
	} );

	it( 'ignores an empty / null payload (no canvas churn)', () => {
		const node = new MetadataNode();
		node.fill( msg( TM_STRUCT, '' ) );
		node.fill( msg( TM_STRUCT, null ) );
		expect( node.metadata ).toBeNull();
	} );

	it( 'assigns a new graph and notifies `metadata` on each reply', () => {
		const node = new MetadataNode();
		const seen = [];
		node.register( 'metadata', 'probe-5150', () =>
			seen.push( node.metadata )
		);
		node.fill( msg( TM_STRUCT, { n5150: { class: 'Echo', target: '' } } ) );
		node.optimisticPatch( 'n5151', { class: 'Tee', target: '' } );
		expect( seen ).toHaveLength( 2 );
		expect( seen[ 1 ] ).not.toBe( seen[ 0 ] );
		expect( node.setStateCache.metadata ).toBeUndefined();
	} );

	it( 'dumpNode omits the graph, the raw map and the reply', () => {
		const node = new MetadataNode();
		node.fill( msg( TM_STRUCT, { n5150: { class: 'Echo', target: '' } } ) );
		const dump = node.dumpNode();
		expect( dump ).not.toHaveProperty( 'metadata' );
		expect( dump ).not.toHaveProperty( 'rawMap' );
		expect( dump ).not.toHaveProperty( 'snapshot' );
		expect( dump ).not.toHaveProperty( 'reply' );
		expect( dump ).toHaveProperty( 'registrations' );
		expect( dump ).toHaveProperty( 'setStateCache' );
	} );

	it( 'pre-declares the `metadata` event so useNodeField can subscribe', () => {
		const node = new MetadataNode();
		expect( node.registrations.metadata ).toBeDefined();
	} );

	it( 'works as a real sink target (router → metadata.fill)', () => {
		const node = new MetadataNode();
		const router = new Node();
		router.sink = node;
		router.fill(
			msg( TM_STRUCT, { n1: { class: 'Echo', counter: 1, target: '' } } )
		);
		expect( node.metadata.nodes ).toHaveLength( 1 );
	} );

	it( 'increments the base Node counter on each fill', () => {
		const node = new MetadataNode();
		node.fill( msg( TM_STRUCT, { n1: { class: 'Echo' } } ) );
		node.fill( msg( TM_STRUCT, { n1: { class: 'Echo' } } ) );
		expect( node.counter ).toBe( 2 );
	} );

	describe( 'optimisticPatchAll', () => {
		it( 'patches every non-header entry in ONE publish', () => {
			const node = new MetadataNode();
			node.rawMap = {
				_header: { ts: 9 },
				alpha: { class: 'Echo_Node', debug_state: 0 },
				beta: { class: 'Tee_Node', debug_state: 0 },
			};
			let publishes = 0;
			node.register( 'metadata', 'probe-count', () => publishes++ );
			node.optimisticPatchAll( { debug_state: 3 } );
			expect( publishes ).toBe( 1 );
			expect( node.rawMap.alpha.debug_state ).toBe( 3 );
			expect( node.rawMap.beta.debug_state ).toBe( 3 );
			expect( node.rawMap._header.debug_state ).toBeUndefined();
		} );
	} );

	describe( 'fire() poll emission', () => {
		it( 'emits a dump_metadata TM_COMMAND addressed to this.target (the _cwd indirection)', () => {
			const node = new MetadataNode();
			node.name = '_metadata';
			const sent = [];
			node.sink = { fill: ( m ) => sent.push( m ) };
			node.target = '_cwd';
			node.fire();
			expect( sent ).toHaveLength( 1 );
			const m = sent[ 0 ];
			expect( m[ TYPE ] ).toBe( TM_COMMAND );
			expect( m[ VALUE ].name ).toBe( 'dump_metadata' );
			expect( m[ TO ] ).toBe( '_cwd' );
			expect( m[ FROM ] ).toBe( '_metadata' );
		} );

		// The cadence itself belongs to TimerNode: `fireCb` decides when
		// `fire()` runs, on the shared grid, and these cases are covered where
		// that lives (timer-node.test.js). What is tested here is what Metadata
		// itself does with a tick: mint the command at the live cwd.
		it( 'mints dump_metadata at the cwd every time it is fired', () => {
			const node = new MetadataNode();
			node.name = '_metadata';
			const sent = [];
			node.sink = { fill: ( m ) => sent.push( m ) };
			node.target = '_cwd';
			node.fire();
			node.fire();
			expect( sent ).toHaveLength( 2 );
			expect( sent[ 1 ][ TO ] ).toBe( '_cwd' );
			expect( sent[ 1 ][ VALUE ].name ).toBe( 'dump_metadata' );
		} );

		it( 'emits nothing when there is no sink', () => {
			const node = new MetadataNode();
			node.target = '_cwd';
			expect( () => node.fire() ).not.toThrow();
		} );
	} );

	describe( 'computePollIntervalMs (a rung per node count)', () => {
		it( 'polls a graph of 200 nodes or fewer every 2s', () => {
			expect( computePollIntervalMs( 0 ) ).toBe( 2000 );
			expect( computePollIntervalMs( 137 ) ).toBe( 2000 );
			expect( computePollIntervalMs( 200 ) ).toBe( 2000 );
		} );

		it( 'climbs 5s, 10s, 30s and 60s as the graph grows', () => {
			expect( computePollIntervalMs( 201 ) ).toBe( 5000 );
			expect( computePollIntervalMs( 500 ) ).toBe( 5000 );
			expect( computePollIntervalMs( 501 ) ).toBe( 10000 );
			expect( computePollIntervalMs( 1000 ) ).toBe( 10000 );
			expect( computePollIntervalMs( 1001 ) ).toBe( 30000 );
			expect( computePollIntervalMs( 3000 ) ).toBe( 30000 );
			expect( computePollIntervalMs( 3001 ) ).toBe( 60000 );
			expect( computePollIntervalMs( 6000 ) ).toBe( 60000 );
		} );

		it( 'past a minute, rounds the cost up to whole minutes', () => {
			expect( computePollIntervalMs( 6001 ) ).toBe( 120000 );
			expect( computePollIntervalMs( 19437 ) ).toBe( 240000 );
		} );
	} );

	describe( 'fill() scales the poll interval to graph size', () => {
		it( 'sets pollIntervalMs from the parsed node count on each response', () => {
			const node = new MetadataNode();
			const payload = {};
			for ( let i = 0; i < 1700; i++ ) {
				payload[ `n${ i }` ] = { class: 'Echo', target: '' };
			}
			node.fill( msg( TM_STRUCT, payload ) );
			// 1700 nodes -> the 30s rung.
			expect( node.pollIntervalMs ).toBe( 30000 );
		} );
	} );

	describe( 'TimerNode integration (router-hitchhike via notify_timer)', () => {
		afterEach( () => Core.reset() );

		it( 'is a TimerNode subclass', () => {
			expect( new MetadataNode() ).toBeInstanceOf( TimerNode );
		} );

		it( 'setTimer() registers on the router TIMER; notify_timer fires the poll', () => {
			const router = new RouterNode();
			router.name = names.ROUTER;
			router.stopTimer();
			const node = new MetadataNode();
			node.name = names.METADATA;
			const sent = [];
			node.sink = { fill: ( m ) => sent.push( m ) };
			node.target = names.CWD;
			node.setTimer();
			router.notifyTimer();
			expect( sent ).toHaveLength( 1 );
			expect( sent[ 0 ][ VALUE ].name ).toBe( 'dump_metadata' );
			node.stopTimer();
		} );

		// @longform A cd has to repaint at once, and the base throttle is what
		// makes that a question: a tick it swallows never reaches `fire()`, so
		// the node cannot notice the change itself. The console marks the poll
		// DUE where it repoints `_cwd`, which is the one place that knows.
		it( 'polls on the next tick after markDue(), whatever the cadence', () => {
			const nowSpy = jest.spyOn( Core, 'now' );
			const router = new RouterNode();
			router.name = names.ROUTER;
			router.stopTimer();
			const cwd = new Node();
			cwd.name = names.CWD;
			cwd.target = '_sse/a';
			const node = new MetadataNode();
			node.name = names.METADATA;
			const sent = [];
			node.sink = { fill: ( m ) => sent.push( m ) };
			node.target = names.CWD;
			node.setTimer( 30000 );

			nowSpy.mockReturnValue( 100 );
			router.notifyTimer();
			expect( sent ).toHaveLength( 1 );

			nowSpy.mockReturnValue( 101 );
			router.notifyTimer(); // inside the 30s period → throttled
			expect( sent ).toHaveLength( 1 );

			cwd.target = '_sse/b'; // user cd'd; the console marks it due
			node.markDue();
			nowSpy.mockReturnValue( 102 );
			router.notifyTimer();
			expect( sent ).toHaveLength( 2 );
			node.stopTimer();
			nowSpy.mockRestore();
		} );

		it( 'removeNode unregisters from the router TIMER (no leak)', () => {
			const router = new RouterNode();
			router.name = names.ROUTER;
			router.stopTimer();
			const node = new MetadataNode();
			node.name = names.METADATA;
			node.sink = { fill: () => {} };
			node.setTimer();
			node.removeNode();
			expect( names.METADATA in router.registrations.TIMER ).toBe(
				false
			);
			expect( () => router.notifyTimer() ).not.toThrow();
		} );
	} );

	describe( 'dumpMetadataPayload port flags', () => {
		afterEach( () => Core.reset() );

		it( 'emits has_target:false for a node whose schema declares it (Dumper)', () => {
			const node = new DumperNode();
			node.name = '_output';
			const meta = dumpMetadataPayload()._output;
			expect( meta.has_target ).toBe( false );
			// Dumper omits accepts_fill, so it defaults true.
			expect( meta.accepts_fill ).toBe( true );
		} );

		it( 'emits accepts_fill:false for a node whose schema declares it (SseIn)', () => {
			const node = new SseInNode();
			node.name = '_sse';
			const meta = dumpMetadataPayload()._sse;
			expect( meta.accepts_fill ).toBe( false );
			// SseIn declares has_target:true.
			expect( meta.has_target ).toBe( true );
		} );

		it( 'defaults both flags to true for a plain node with no static schema (Echo)', () => {
			const node = new EchoNode();
			node.name = 'probe';
			const meta = dumpMetadataPayload().probe;
			expect( meta.accepts_fill ).toBe( true );
			expect( meta.has_target ).toBe( true );
		} );
	} );

	describe( 'dumpMetadataPayload( name ) single-node filter', () => {
		afterEach( () => Core.reset() );

		it( 'returns only the named node', () => {
			new EchoNode().name = 'keep';
			new EchoNode().name = 'other';
			expect( Object.keys( dumpMetadataPayload( 'keep' ) ) ).toEqual( [
				'keep',
			] );
		} );

		it( 'returns an empty map for an unknown node', () => {
			new EchoNode().name = 'keep';
			expect( dumpMetadataPayload( 'ghost' ) ).toEqual( {} );
		} );
	} );

	describe( 'dumpMetadataPayload registrations', () => {
		afterEach( () => Core.reset() );

		it( 'emits node-name registrations and omits closures', () => {
			const emitter = new EchoNode();
			emitter.name = 'emitter';
			emitter.registrations = { EVT: {} };
			new EchoNode().name = 'listener';
			emitter.register( 'EVT', 'listener' );
			emitter.register( 'EVT', 'closure', () => {} );

			expect( dumpMetadataPayload().emitter.registrations ).toEqual( {
				EVT: [ 'listener' ],
			} );
		} );

		it( 'omits the registrations field for a node with none', () => {
			new EchoNode().name = 'plain';
			expect( 'registrations' in dumpMetadataPayload().plain ).toBe(
				false
			);
		} );
	} );

	describe( 'optimisticPatch (local edits, no round-trip)', () => {
		// Seed the kept rawMap via a normal full-poll reply.
		function seed( node, payload ) {
			const m = newMessage();
			m[ TYPE ] = TM_COMMAND | TM_RESPONSE;
			m[ VALUE ] = { name: 'dump_metadata', arguments: '', payload };
			node.fill( m );
		}

		it( 'leaves the poll snapshot alone, so rates sample real replies only', () => {
			const node = new MetadataNode();
			seed( node, { a: { class: 'Echo', counter: 4242, target: '' } } );
			const polled = node.snapshot;
			expect( polled.nodes[ 0 ].count ).toBe( 4242 );
			let notified = 0;
			node.register( 'snapshot', 'probe-snapshot', () => notified++ );
			node.optimisticPatch( 'a', { debug_state: 3 } );
			node.optimisticPatchAll( { debug_state: 1 } );
			expect( node.snapshot ).toBe( polled );
			expect( node.metadata ).not.toBe( polled );
			expect( notified ).toBe( 0 );
		} );

		it( 'adds a newly-dropped node, keeping the others', () => {
			const node = new MetadataNode();
			seed( node, { a: { class: 'Echo', target: '' } } );
			node.optimisticPatch( 'c', { class: 'Tee', target: '' } );
			const meta = node.metadata;
			expect( meta.nodes.map( ( n ) => n.id ).sort() ).toEqual( [
				'a',
				'c',
			] );
			expect( meta.nodes.find( ( n ) => n.id === 'c' ).class ).toBe(
				'Tee'
			);
		} );

		it( 'sets a connection (merges target) so the edge appears at once', () => {
			const node = new MetadataNode();
			seed( node, {
				a: { class: 'Echo', counter: 7, target: '' },
				b: { class: 'Echo', target: '' },
			} );
			node.optimisticPatch( 'a', { target: 'b' } );
			const meta = node.metadata;
			expect( meta.edges ).toContainEqual( { from: 'a', to: 'b' } );
			// Shallow-merge keeps the rest of the node's metadata (counter).
			expect( meta.nodes.find( ( n ) => n.id === 'a' ).count ).toBe( 7 );
		} );

		it( 'clears a connection (empty target) so the edge disappears', () => {
			const node = new MetadataNode();
			seed( node, { a: { class: 'Echo', target: 'b' } } );
			node.optimisticPatch( 'a', { target: '' } );
			expect( node.metadata.edges ).toHaveLength( 0 );
		} );

		it( 'removes a node when patched with null', () => {
			const node = new MetadataNode();
			seed( node, {
				a: { class: 'Echo', target: '' },
				b: { class: 'Echo', target: '' },
			} );
			node.optimisticPatch( 'b', null );
			expect( node.metadata.nodes.map( ( n ) => n.id ) ).toEqual( [
				'a',
			] );
		} );

		it( 'does not rescale the poll interval', () => {
			const node = new MetadataNode();
			seed( node, { a: { class: 'Echo', target: '' } } );
			node.pollIntervalMs = 30000;
			node.optimisticPatch( 'a', { target: 'b' } );
			expect( node.pollIntervalMs ).toBe( 30000 );
		} );

		it( 'ignores an empty name', () => {
			const node = new MetadataNode();
			seed( node, { a: { class: 'Echo', target: '' } } );
			node.optimisticPatch( '', { target: 'b' } );
			expect( node.metadata.nodes.map( ( n ) => n.id ) ).toEqual( [
				'a',
			] );
		} );
	} );

	describe( 'parseMetadata port flags', () => {
		it( 'carries accepts_fill / has_target onto the graph node', () => {
			const { nodes } = parseMetadata( {
				src: { class: 'Source', accepts_fill: false, has_target: true },
			} );
			expect( nodes[ 0 ].accepts_fill ).toBe( false );
			expect( nodes[ 0 ].has_target ).toBe( true );
		} );

		it( 'defaults both flags to true when the meta omits them', () => {
			const { nodes } = parseMetadata( {
				plain: { class: 'Echo' },
			} );
			expect( nodes[ 0 ].accepts_fill ).toBe( true );
			expect( nodes[ 0 ].has_target ).toBe( true );
		} );
	} );

	describe( 'parseMetadata carries the raw target', () => {
		it( 'carries an array target (Tee-family fan-out signal) onto the graph node', () => {
			const { nodes } = parseMetadata( {
				tee: { class: 'Tee', target: [ 'a', 'b' ] },
			} );
			expect( nodes[ 0 ].target ).toEqual( [ 'a', 'b' ] );
		} );

		it( 'carries a string target onto the graph node', () => {
			const { nodes } = parseMetadata( {
				echo: { class: 'Echo', target: 'next' },
			} );
			expect( nodes[ 0 ].target ).toBe( 'next' );
		} );
	} );

	describe( 'parseMetadata hides process scaffolding', () => {
		it( 'drops the backbone but keeps the TSL-declared Topic_Probe visible', () => {
			// The probe is declared in topology TSL (`include topic-probe`): it
			// is an ordinary declared node and renders like one.
			const { nodes, edges } = parseMetadata( {
				_command_interpreter: {
					class: 'Command_Interpreter',
					sink: '_router',
				},
				_router: { class: 'Router' },
				topicprobe: { class: 'Topic_Probe', target: 'topicprobe:log' },
				'topicprobe:log': { class: 'Partition' },
				firehose: { class: 'Consumer', target: 'request-builder' },
				'request-builder': { class: 'Request_Builder' },
			} );
			const ids = nodes.map( ( n ) => n.id ).sort();
			expect( ids ).toEqual( [
				'firehose',
				'request-builder',
				'topicprobe',
				'topicprobe:log',
			] );
			// The probe→log edge renders; nothing references the backbone.
			const touched = edges.flatMap( ( e ) => [ e.from, e.to ] );
			expect( touched ).toContain( 'topicprobe' );
			expect( touched ).not.toContain( '_router' );
		} );

		const BACKBONE = {
			_command_interpreter: { class: 'Command_Interpreter' },
			_router: { class: 'Router' },
			'press-6140': { class: 'Crawler', sink: '_command_interpreter' },
		};

		it( 'drops only the names it is given', () => {
			const { nodes } = parseMetadata(
				{ ...BACKBONE, _header: { profiling: true } },
				new Set( [ '_router' ] )
			);
			expect( nodes.map( ( n ) => n.id ) ).toEqual( [
				'_command_interpreter',
				'press-6140',
			] );
		} );

		it( 'publishes a graph without the names its class hides', () => {
			class InterpreterShownNode extends MetadataNode {
				hidden = new Set( [ '_router' ] );
			}
			const shown = new InterpreterShownNode();
			shown.fill( msg( TM_STRUCT, BACKBONE ) );
			const usual = new MetadataNode();
			usual.fill( msg( TM_STRUCT, BACKBONE ) );
			const ids = ( graph ) => graph.nodes.map( ( n ) => n.id );
			expect( ids( shown.metadata ) ).toEqual( [
				'_command_interpreter',
				'press-6140',
			] );
			expect( ids( shown.snapshot ) ).toEqual( ids( shown.metadata ) );
			expect( ids( usual.metadata ) ).toEqual( [ 'press-6140' ] );
			expect( [ ...MetadataNode.prototype.hidden ].sort() ).toEqual( [
				'_command_interpreter',
				'_router',
			] );
		} );
	} );
} );
