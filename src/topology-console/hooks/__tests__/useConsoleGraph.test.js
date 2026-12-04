/* global requestAnimationFrame */
/**
 * useConsoleGraph tests — the in-browser node graph. SseIn is mocked with a fake
 * connector (the EventSource bits) so the session wrap/routing logic still runs;
 * Router, CommandInterpreter, Dumper, Metadata, Uptime, RemoteIpc (composing the
 * fake SseIn + a real HttpOut + Heartbeat), and the anonymous Shell are real.
 * Reserved node names come from runtime/reserved-node-names.json.
 *
 * The worker attachment is one RemoteIpc per active worker (named `{topology}.p{N}`);
 * the session's own worker is always present. The active RemoteIpc owns the single
 * live SseIn — `lastConnector` is its composed SseIn child (`{reader}:sse-in`).
 */

import { render, renderHook, act, waitFor } from '@testing-library/react';
import { Core } from '../../../runtime/core';
import { RouterNode } from '../../../runtime/router-node';
import { CommandInterpreterNode } from '../../../runtime/command-interpreter-node';
import { mountExospine } from '../../../runtime/exospine';
import { DumperNode } from '../../../runtime/dumper-node';
import { MetadataNode } from '../../../runtime/metadata-node';
import { UptimeNode } from '../../../runtime/uptime-node';
import { CompletionNode } from '../../../runtime/completion-node';
import { RemoteIpcNode } from '../../../runtime/remote-ipc-node';
import { ShellNode } from '../../../runtime/shell-node';
import names from '../../../runtime/reserved-node-names.json';
import * as wire from '../../../runtime/message';
import { installFakeCommandWire } from '@newspack-nodes/shared/test-utils/fakeCommandWire';
import { nextTask as oneTask } from '@newspack-nodes/shared/test-utils/nextTask';

// The wire wraps the payload into a reply Message itself.
const reply = ( payload ) => payload;

// The command wire is faked, not the client — commands travel the real graph
// and their replies come back addressed `TO = FROM`. beforeEach answers the
// background topology seed so it is a real no-op, not a swallowed failure.
// mockSend sees the verb in the `{ to, verb, args }` shape the assertions read.
const mockSend = jest.fn();

let lastConnector = null;

// FakeEventSource: real `msg` frame → route-by-TO, not empty-name stamp path.
class FakeEventSource {
	constructor( url ) {
		this.url = url;
		this.listeners = {};
		this.closed = false;
		FakeEventSource.last = this;
	}
	addEventListener( name, cb ) {
		( this.listeners[ name ] ||= [] ).push( cb );
	}
	close() {
		this.closed = true;
	}
	dispatch( name, data ) {
		( this.listeners[ name ] || [] ).forEach( ( cb ) => cb( { data } ) );
	}
}

jest.mock( '../../../runtime/sse-in-node', () => {
	// Extend the REAL SseInNode; only start/close bookkeeping layered on.
	const { SseInNode: RealSseIn } = jest.requireActual(
		'../../../runtime/sse-in-node'
	);
	class FakeSseIn extends RealSseIn {
		constructor() {
			super();
			this.started = false;
			this.closed = false;
			this.startCount = 0;
			lastConnector = this;
		}
		// Read-back of the ctor-time config, held as public properties.
		get opts() {
			return {
				subscribe: this.subscribe,
				baseUrl: this.baseUrl,
				nonce: this.nonce,
			};
		}
		start() {
			this.started = true;
			this.startCount += 1;
			super.start();
		}
		close() {
			this.closed = true;
			super.close();
		}
		emitConnected() {
			// Complete lease envelope; _applyConnected fires CONNECTED.
			this._applyConnected(
				`SESSION ${ this.presentedSession } SLOT 1 ` +
					'OWNER 9007199254740993 SUBSCRIPTIONS x INTERVAL 2000'
			);
		}
	}
	return { SseInNode: FakeSseIn };
} );

import { useConsoleGraph } from '../useConsoleGraph';
import { FORCE_POLLER, useForceRows } from '../useForceRows';

// The handle jest.setup.js issues every test's command session under.
const HARNESS_SESSION = 'e2e11111e2e22222e2e33333e2e44444';
import {
	invalidateExpandedIncludes,
	useExpandedIncludes,
} from '../useExpandedIncludes';

beforeEach( () => {
	// Dumper persists its transcript to localStorage; isolate it per test.
	window.localStorage.clear();
	Core.reset();
	lastConnector = null;
	RemoteIpcNode.active = null;
	FakeEventSource.last = null;
	global.EventSource = FakeEventSource;
	window.NewspackNodesData = { restUrl: '/wp-json/', nonce: 'NONCE' };
	// The expansion cache is module-level and outlives an `it` block.
	invalidateExpandedIncludes();
	mockSend.mockReset();
	installFakeCommandWire( ( m ) =>
		mockSend( {
			to: String( m[ wire.TO ] ),
			verb: m[ wire.VALUE ]?.name,
			args: m[ wire.VALUE ]?.arguments,
		} )
	);
	// Leave the background seed OUTSTANDING by default: a structure-only test
	// asserts synchronously, and an answer landing later would publish into
	// React outside its act(). A retried read waits out its retry window, so
	// an unanswered ask costs one command, not one per tick. The seed's own
	// tests install a wire that answers.
	mockSend.mockImplementation( ( message ) =>
		'topologies' === message?.to && 'get' === message?.verb
			? new Promise( () => {} )
			: undefined
	);
} );

const EMPTY_CATALOG = { classes: [], loading: false, error: null };
const EMPTY_INCLUDES = [];

// The seed asks on the router tick; drive one rather than waiting it out.
const tickRouter = () =>
	act( async () => {
		Core.node( names.ROUTER ).fireCb();
		await Promise.resolve();
	} );

// An unlocked send leaves on the next task, as it does in production.
const nextTask = () => act( oneTask );

// @longform
// Stop the Router's own cadence once the console has armed it, so every POST
// a test counts is one it asked for: the tick lands just after each grid
// boundary, and one passing mid-test would post the polls again.
const holdTick = () => Core.node( names.ROUTER ).stopTimer();

// The console mounts the expand hook beside this one, and it is what answers a
// key the seed's include-expansion fallback parks. Mirror that here.
const renderGraph = ( props = {} ) =>
	renderHook(
		( p ) => (
			useExpandedIncludes( EMPTY_INCLUDES ),
			useConsoleGraph( {
				topology: 'demo',
				partition: 0,
				enabled: true,
				debugLevelRef: { current: 0 },
				catalog: EMPTY_CATALOG,
				...p,
			} )
		),
		{ initialProps: props }
	);

// The composed HttpOut of the session worker's RemoteIpc — where sends land.
const httpOf = () => Core.node( names.HTTP );

// The one door (ADR-1): a typed line rides into the Shell in a TM_BYTESTREAM.
function typeLine( shell, line ) {
	const m = wire.newMessage();
	m[ wire.TYPE ] = wire.TM_BYTESTREAM;
	m[ wire.VALUE ] = line;
	shell.fill( m );
}

describe( 'useConsoleGraph — graph topology', () => {
	it( 'mounts the spine + the session worker RemoteIpc under the reserved node names', () => {
		renderGraph();
		expect( Core.node( names.ROUTER ) ).toBeInstanceOf( RouterNode );
		expect( Core.node( names.COMMAND_INTERPRETER ) ).toBeInstanceOf(
			CommandInterpreterNode
		);
		expect( Core.node( names.OUTPUT ) ).toBeInstanceOf( DumperNode );
		expect( Core.node( names.METADATA ) ).toBeInstanceOf( MetadataNode );
		expect( Core.node( names.UPTIME ) ).toBeInstanceOf( UptimeNode );
		expect( Core.node( names.COMPLETION ) ).toBeInstanceOf(
			CompletionNode
		);
		expect( Core.node( 'demo.p0' ) ).toBeInstanceOf( RemoteIpcNode );
		// No top-level `_sse`, but `_http`/`_heartbeat` are shared singletons.
		expect( Core.node( names.SSE ) ).toBeNull();
		expect( Core.node( names.HTTP ) ).toBe( Core.node( names.HTTP ) );
		expect( Core.node( names.HEARTBEAT ) ).toBe(
			Core.node( 'demo.p0' ).heartbeat
		);
	} );

	it( 'aims _http at its _output, so unaddressed server output lands there', () => {
		renderGraph();
		expect( httpOf().target ).toBe( names.OUTPUT );
	} );

	it( 'keeps _http aimed at its _output across a Reset Graph', async () => {
		renderGraph();
		await act( async () => Core.bumpGraphGeneration() );
		expect( httpOf().target ).toBe( names.OUTPUT );
	} );

	it( 'aims _http back at _null when its view goes, the backbone standing', () => {
		const { rerender } = renderGraph();
		rerender( { topology: 'demo', partition: 0, enabled: false } );
		expect( httpOf() ).not.toBeNull();
		expect( httpOf().target ).toBe( names.NULL );
	} );

	it( 'creates one RemoteIpc per active worker (plus the session worker)', () => {
		renderGraph( {
			topology: 'demo',
			partition: 0,
			workers: [ 'demo.p0', 'other.p1' ],
		} );
		expect( Core.node( 'demo.p0' ) ).toBeInstanceOf( RemoteIpcNode );
		expect( Core.node( 'other.p1' ) ).toBeInstanceOf( RemoteIpcNode );
	} );

	it( 'bumping the graph generation tears down + rebuilds the graph around the KEPT Router', async () => {
		renderGraph();
		const first = Core.node( names.ROUTER );
		expect( first ).toBeInstanceOf( RouterNode );
		await act( async () => Core.bumpGraphGeneration() );
		const second = Core.node( names.ROUTER );
		expect( second ).toBeInstanceOf( RouterNode );
		// The graph is rebuilt around a KEPT Router: it is the page's one
		// heartbeat, and every poller in the graph hitchhikes its TIMER.
		expect( second ).toBe( first );
		expect( second.mode ).toBe( 'event_framework' );
	} );

	it( 'builds the substrate soft-nodes via interpreter.makeNode (Dumper stays new+named for the debugLevelRef)', () => {
		const spy = jest.spyOn( CommandInterpreterNode.prototype, 'makeNode' );
		try {
			renderGraph();
			const built = spy.mock.calls.map( ( c ) => c[ 0 ] );
			// Every builder hands makeNode the class, never a name (ADR-16).
			for ( const type of [
				MetadataNode,
				UptimeNode,
				CompletionNode,
				RemoteIpcNode,
			] ) {
				expect( built ).toContain( type );
			}
			expect( built ).not.toContain( 'Completion' );
			// Dumper needs the debugLevelRef, so it stays bare new + setName.
			expect( built ).not.toContain( DumperNode );
			expect( Core.node( names.OUTPUT ).debugLevelRef ).toEqual( {
				current: 0,
			} );
		} finally {
			spy.mockRestore();
		}
	} );

	it( 'mounts the _cwd indirection node sinking into the interpreter', () => {
		renderGraph();
		const cwd = Core.node( names.CWD );
		expect( cwd ).not.toBeNull();
		expect( cwd.sink ).toBe( Core.node( names.COMMAND_INTERPRETER ) );
	} );

	it( 'seeds _cwd.target to the bare session worker reader', () => {
		renderGraph( { topology: 'demo', partition: 2 } );
		expect( Core.node( names.CWD ).target ).toBe( 'demo.p2' );
	} );

	it( 'points the canvas poll nodes at _cwd (no pollTo)', () => {
		renderGraph();
		expect( Core.node( names.METADATA ).target ).toBe( names.CWD );
		expect( Core.node( names.UPTIME ).target ).toBe( names.CWD );
		expect( Core.node( names.METADATA ).pollTo ).toBeUndefined();
		expect( Core.node( names.UPTIME ).pollTo ).toBeUndefined();
	} );

	it( 'wires the session RemoteIpc sink → _command_interpreter (rule #2)', () => {
		renderGraph();
		expect( Core.node( 'demo.p0' ).sink ).toBe(
			Core.node( names.COMMAND_INTERPRETER )
		);
	} );

	it( 'sinks every node into the interpreter — _router is the only node with no sink (rule #2)', () => {
		renderGraph();
		const interpreter = Core.node( names.COMMAND_INTERPRETER );
		for ( const name of [
			names.OUTPUT,
			names.COMPLETION,
			names.METADATA,
			names.UPTIME,
			'demo.p0',
		] ) {
			expect( Core.node( name ).sink ).toBe( interpreter );
		}
		expect( Core.node( names.ROUTER ).sink ).toBeNull();
		expect( interpreter.sink ).toBe( Core.node( names.ROUTER ) );
	} );

	// Tachikoma rule #2: everything sinks into the interpreter, which sinks into
	// the router; ONLY the router has neither. `_stdout` is sunk into the
	// interpreter too, as PHP's TTY_Out_Node is, although StdoutNode overrides
	// fill() and never reads its sink, so an unsunk one would break nothing.
	it( 'sinks every named node into the interpreter; only _router has none', () => {
		renderGraph();

		const sinkless = [ ...Core.nodes.entries() ]
			.filter( ( [ name, node ] ) => name && ! node.sink )
			.map( ( [ name ] ) => name );

		expect( sinkless ).toEqual( [ names.ROUTER ] );
	} );

	it( 'wires Shell.sink → gate → _command_interpreter → _router', () => {
		const { result } = renderGraph();
		const shell = result.current.shell;
		expect( shell ).toBeInstanceOf( ShellNode );
		// The sink is the console's UNNAMED outgoing gate; the Tap is next.
		expect( shell.sink.name ).toBe( '' );
		expect( shell.sink.sink ).toBe( Core.node( names.CONSOLE_TAP ) );
		expect( Core.node( names.COMMAND_INTERPRETER ).sink ).toBe(
			Core.node( names.ROUTER )
		);
	} );

	/**
	 * A permanently-stable ref to the gate would let a rebuild replace it
	 * without the consumer's configure-effect re-running: the NEW gate would
	 * keep sseGuard / onRefused null, and a worker-addressed command would go
	 * out with no SSE session instead of being refused.
	 */
	it( 'hands back the LIVE gate, so a rebuild is visible to the consumer', () => {
		const { result, rerender } = renderGraph( { topology: 'demo' } );
		const first = result.current.outgoing;
		expect( first ).toBe( result.current.shell.sink );

		act( () => {
			rerender( {
				topology: 'other',
				partition: 0,
				enabled: true,
				debugLevelRef: { current: 0 },
				catalog: EMPTY_CATALOG,
			} );
		} );

		expect( result.current.outgoing ).not.toBe( first );
		expect( result.current.outgoing ).toBe( result.current.shell.sink );
	} );

	it( 'subscribes the active connector to {topology}.p{N} with baseUrl + nonce', () => {
		renderGraph( { topology: 'demo', partition: 3 } );
		// First poll/connect boots the session worker's stream.
		expect( lastConnector.opts.subscribe ).toEqual( [ 'demo.p3' ] );
		expect( lastConnector.opts.baseUrl ).toBe( '/wp-json/' );
		expect( lastConnector.opts.nonce ).toBe( 'NONCE' );
	} );

	it( 'makes each RemoteIpc with a token-free (worker-only) argument token', () => {
		renderGraph( { topology: 'demo', partition: 3 } );
		// baseUrl/nonce come from the localized global, NOT make_node tokens.
		expect( Core.node( 'demo.p3' ).arguments ).toEqual( [ 'demo.p3' ] );
	} );

	it( 'sets the Shell cwd path to the bare session worker reader', () => {
		const { result } = renderGraph( { topology: 'demo', partition: 2 } );
		expect( result.current.shell.path ).toBe( 'demo.p2' );
	} );
} );

describe( 'useConsoleGraph — TIMER batch lock/flush pairing', () => {
	it( 'batches one tick of the active worker polls into a SINGLE postBatch', async () => {
		renderGraph();
		holdTick();
		// Let /auth land: a node with no session mints nothing.
		await act( async () => {} );
		act( () => lastConnector.emitConnected() );
		const postBatch = jest.fn().mockResolvedValue( [] );
		httpOf().client = { postBatch };
		// Point the cwd at the active worker so polls route to its HttpOut.
		Core.node( names.CWD ).target = 'demo.p0';
		// The mount's own tick already polled; Metadata self-throttles to its
		// 1s interval off Core.now(), so step past it to get a second ask.
		const realNow = Date.now;
		Date.now = () => realNow() + 2000;
		// One Router TIMER tick: every poll rides ONE POST via active HttpOut.
		try {
			act( () => Core.node( names.ROUTER ).fireCb() );
		} finally {
			Date.now = realNow;
		}
		expect( postBatch ).toHaveBeenCalledTimes( 1 );
		const { VALUE } = require( '../../../runtime/message' );
		const verbNames = postBatch.mock.calls[ 0 ][ 0 ]
			.map( ( m ) => m && m[ VALUE ] && m[ VALUE ].name )
			.filter( Boolean );
		expect( verbNames ).toContain( 'dump_metadata' );
	} );
} );

describe( 'useConsoleGraph — connection state', () => {
	it( 'starts in connecting status with no session', () => {
		const { result } = renderGraph();
		expect( result.current.status ).toBe( 'connecting' );
		expect( result.current.sseSession ).toBeNull();
	} );

	it( 'flips to open and exposes the session once the connected envelope lands', () => {
		const { result } = renderGraph();
		act( () => lastConnector.emitConnected() );
		expect( result.current.status ).toBe( 'open' );
		expect( result.current.sseSession ).toBe( HARNESS_SESSION );
	} );

	it( 'exposes the connected session (the active RemoteIpc reads it from its SseIn)', () => {
		const { result } = renderGraph();
		act( () => lastConnector.emitConnected() );
		expect( result.current.sseSession ).toBe( HARNESS_SESSION );
		expect( Core.node( 'demo.p0' ).session() ).toBe( HARNESS_SESSION );
	} );

	it( 'holds a Heartbeat slot on the active worker after the connected handshake (slot keepalive)', () => {
		renderGraph();
		// Connected envelope carries slot 1; Heartbeat keeps that slot alive.
		act( () => lastConnector.emitConnected() );
		expect( Core.node( 'demo.p0' ).heartbeat.slot ).toBe( 1 );
	} );

	it( 'reports open with no session without an enabled stream', () => {
		const { result } = renderGraph( { streamEnabled: false } );
		expect( result.current.sseSession ).toBeNull();
		expect( result.current.status ).toBe( 'open' );
	} );

	it( 'reports connecting on an enabled stream until its session lands', () => {
		const { result } = renderGraph( { streamEnabled: true } );
		expect( result.current.status ).toBe( 'connecting' );
		act( () => lastConnector.emitConnected() );
		expect( result.current.status ).toBe( 'open' );
	} );

	it( 'reports closed in edit mode, even with no stream enabled', () => {
		const { result } = renderGraph( {
			streamEnabled: false,
			enabled: false,
		} );
		expect( result.current.status ).toBe( 'closed' );
	} );

	it( 'resets the displayed session when a steal closes the active worker (onClose)', async () => {
		const { result } = renderGraph( {
			topology: 'demo',
			partition: 0,
			workers: [ 'demo.p0', 'other.p1' ],
		} );
		// Settle the mount's coalesced tick before driving the stream.
		await act( async () => {} );
		// Session worker connects → session displayed.
		act( () => Core.node( 'demo.p0' ).connect() );
		act( () => Core.node( 'demo.p0' ).sseIn.emitConnected() );
		expect( result.current.sseSession ).toBe( HARNESS_SESSION );
		// Stealing to the other worker closes demo.p0; onClose clears the session.
		act( () => Core.node( 'other.p1' ).connect() );
		expect( result.current.sseSession ).toBeNull();
	} );
} );

describe( 'useConsoleGraph — visibility-gated streaming', () => {
	const setVisibility = ( state ) => {
		Object.defineProperty( document, 'visibilityState', {
			value: state,
			configurable: true,
		} );
		act( () => {
			document.dispatchEvent( new Event( 'visibilitychange' ) );
		} );
	};

	// Other suites assume a visible tab; reset after each visibility test.
	afterEach( () => setVisibility( 'visible' ) );

	it( 'opens the stream on mount when visible and streaming', () => {
		renderGraph( { streamEnabled: true } );
		expect( lastConnector.started ).toBe( true );
	} );

	it( 'closes the stream and clears the session when the tab is hidden', () => {
		const { result } = renderGraph( { streamEnabled: true } );
		act( () => lastConnector.emitConnected() );
		expect( result.current.sseSession ).toBe( HARNESS_SESSION );
		setVisibility( 'hidden' );
		expect( lastConnector.closed ).toBe( true );
		expect( result.current.sseSession ).toBeNull();
	} );

	it( 'reopens the stream when the tab becomes visible again', () => {
		renderGraph( { streamEnabled: true } );
		setVisibility( 'hidden' );
		lastConnector.startCount = 0;
		setVisibility( 'visible' );
		expect( lastConnector.startCount ).toBe( 1 );
	} );

	it( 'stops the router tick when hidden, so every poller stops with it', async () => {
		// Pollers hitchhike the tick — dump_metadata (1s), uptime (5s), dmesg
		// (10s), topologies dump (10s). Gating only the SSE would leave a
		// hidden console POSTing all of them. (The heartbeat is silent anyway:
		// closing the stream calls clearSlot, which stopTimers on the last
		// lease.) Gating the tick they share stops them coherently.
		renderGraph( { streamEnabled: true } );
		const router = Core.node( names.ROUTER );
		expect( router.mode ).not.toBe( 'inactive' );

		// Prove the mechanism, not just the router's own flag: a hitchhiking
		// poller fires from notify_timer, so a stopped tick must silence it.
		const metadata = Core.node( names.METADATA );
		const before = metadata.counter;
		await act( async () => router.fireCb() );
		expect( metadata.counter ).toBeGreaterThan( before );

		// …so an inactive router is a silent poller: notify_timer only runs
		// from the router's own fire path.
		setVisibility( 'hidden' );
		expect( router.mode ).toBe( 'inactive' );

		// Resuming must repaint: at cwd '/' this poll is LOCAL (it
		// dumps the browser's own graph, no request), so pausing it while
		// hidden is only acceptable if it comes straight back.
		setVisibility( 'visible' );
		expect( router.mode ).not.toBe( 'inactive' );
		const resumed = metadata.counter;
		// Metadata self-throttles to its own 1s interval off Core.now(), so a
		// frozen clock hides the resume. Step past it.
		const realNow = Date.now;
		Date.now = () => realNow() + 2000;
		try {
			await act( async () => router.fireCb() );
		} finally {
			Date.now = realNow;
		}
		expect( metadata.counter ).toBeGreaterThan( resumed );
	} );

	it( 'fires every slow poller at once when the tab is shown again', async () => {
		renderGraph( { streamEnabled: true } );
		const router = Core.node( names.ROUTER );
		const dmesg = Core.node( names.DMESG );
		await act( async () => router.fireCb() );
		const before = dmesg.fireCount;

		setVisibility( 'hidden' );
		setVisibility( 'visible' );
		await act( async () => {} );

		expect( dmesg.fireCount ).toBe( before + 1 );
	} );

	it( 'gates the tick in EDIT mode too, where the catalog poller lives on', () => {
		// `enabled` is false in edit mode (mode !== 'edit'), but
		// useTopologyCatalog deliberately keeps its 10s router-hitchhiking
		// poll mounted there. Honouring `enabled` would leave the leak open on
		// the one path guaranteed to still be polling.
		renderGraph( { enabled: false } );
		const router = Core.node( names.ROUTER );

		setVisibility( 'hidden' );
		expect( router.mode ).toBe( 'inactive' );
		// The tick interval survives the pause: a bare setTimer() hitchhike
		// reads it, and would inherit 0 from stopTimer.
		expect( router.interval_ms ).toBe( 1000 );

		setVisibility( 'visible' );
		expect( router.mode ).not.toBe( 'inactive' );
	} );

	it( 'does NOT open the stream while streaming is off, even when visible', () => {
		renderGraph( { streamEnabled: false } );
		// The session worker's RemoteIpc EXISTS (it's always mounted)…
		expect( Core.node( 'demo.p0' ) ).toBeInstanceOf( RemoteIpcNode );
		setVisibility( 'hidden' );
		setVisibility( 'visible' );
		// Streaming off: connect() never ran; no SseIn child built (null).
		expect( Core.node( 'demo.p0' ).sseIn ).toBeNull();
		expect( lastConnector ).toBeNull();
	} );
} );

describe( 'useConsoleGraph — reply routing through _router', () => {
	// Data-plane frames coalesce onto the next animation frame; flush it.
	const flushFrame = () =>
		act(
			async () =>
				await new Promise( ( resolve ) =>
					requestAnimationFrame( () => resolve() )
				)
		);

	it( 'an SSE reply with TO=_output lands in the Dumper transcript', async () => {
		renderGraph();
		// Packed `msg` via EventSource → route-by-TO, not empty-name stamp.
		const {
			newMessage,
			pack,
			TYPE,
			TO,
			VALUE,
			TM_BYTESTREAM,
		} = require( '../../../runtime/message' );
		const m = newMessage();
		m[ TYPE ] = TM_BYTESTREAM;
		m[ TO ] = names.OUTPUT;
		m[ VALUE ] = 'hello from worker';
		act( () => FakeEventSource.last.dispatch( 'msg', pack( m ) ) );
		await flushFrame();
		expect( Core.node( names.OUTPUT ).transcript ).toEqual( [
			expect.objectContaining( {
				kind: 'recv',
				text: 'hello from worker',
			} ),
		] );
	} );

	it( 'reports the lines a worker stream skipped as unparseable in the transcript', async () => {
		renderGraph();
		const m = wire.newMessage();
		m[ wire.TYPE ] = wire.TM_INFO;
		m[ wire.KEY ] = 'unparseable_lines';
		m[ wire.VALUE ] = 'COUNT 3';
		act( () =>
			FakeEventSource.last.dispatch( 'unparseable_lines', wire.pack( m ) )
		);
		await flushFrame();
		expect( Core.node( names.OUTPUT ).transcript ).toEqual( [
			expect.objectContaining( {
				kind: 'error',
				text: 'demo.p0: 3 unparseable line(s) skipped',
			} ),
		] );
	} );

	it( 'an SSE broadcast with empty TO lands in the Dumper transcript', async () => {
		renderGraph();
		// Empty TO falls back to the connector's target (_output) in Node.fill.
		const {
			newMessage,
			pack,
			TYPE,
			TO,
			VALUE,
			TM_BYTESTREAM,
		} = require( '../../../runtime/message' );
		const m = newMessage();
		m[ TYPE ] = TM_BYTESTREAM;
		m[ TO ] = ''; // broadcast — unaddressed
		m[ VALUE ] = 'broadcast from worker';
		act( () => FakeEventSource.last.dispatch( 'msg', pack( m ) ) );
		await flushFrame();
		expect( Core.node( names.OUTPUT ).transcript ).toEqual( [
			expect.objectContaining( {
				kind: 'recv',
				text: 'broadcast from worker',
			} ),
		] );
	} );

	it( 'an SSE reply with TO=_metadata lands in the Metadata node (not the transcript)', () => {
		renderGraph();
		const {
			newMessage,
			pack,
			TYPE,
			TO,
			VALUE,
			TM_STRUCT,
		} = require( '../../../runtime/message' );
		const m = newMessage();
		m[ TYPE ] = TM_STRUCT;
		m[ TO ] = names.METADATA;
		m[ VALUE ] = { n1: { class: 'Echo', counter: 1, target: '' } };
		act( () => FakeEventSource.last.dispatch( 'msg', pack( m ) ) );
		expect( Core.node( names.METADATA ).metadata.nodes ).toHaveLength( 1 );
		expect( Core.node( names.OUTPUT ).transcript ?? [] ).toHaveLength( 0 );
	} );

	it( 'seeds the Metadata node with the topology TSL on mount (instant structure before dump_metadata)', async () => {
		const tsl = 'make_node Echo greeter\n';
		// Answer the seed ONLY: a blanket reply answers every poll too.
		mockSend.mockImplementation( ( msg ) =>
			'topologies' === msg?.to && 'get' === msg?.verb
				? Promise.resolve(
						reply( {
							name: 'demo',
							source: 'user',
							tsl,
						} )
				  )
				: undefined
		);
		renderGraph();
		await tickRouter();
		// Fired topologies `get` — same direct REST command edit mode uses.
		expect( mockSend ).toHaveBeenCalledWith(
			expect.objectContaining( {
				to: 'topologies',
				verb: 'get',
				args: [ 'demo' ],
			} )
		);
		// The .tsl's own nodes seed the canvas before dump_metadata lands.
		const seeded = Core.node( names.METADATA ).metadata;
		expect( seeded.nodes.map( ( n ) => n.id ) ).toContain( 'greeter' );
	} );

	it( 'does NOT seed the Metadata node at the local root (cwd "/") — only at a worker scope', async () => {
		// Answer the seed ONLY: a blanket reply answers every poll too.
		mockSend.mockImplementation( ( msg ) =>
			'topologies' === msg?.to && 'get' === msg?.verb
				? Promise.resolve(
						reply( {
							name: 'demo',
							source: 'user',
							tsl: 'make_node Echo greeter\n',
						} )
				  )
				: undefined
		);
		renderGraph();
		// cd / before the seed resolves; seeding topology paints wrong graph.
		Core.node( names.CWD ).target = '';
		await tickRouter();
		// At the local root the poll answers itself in-browser and publishes
		// the BROWSER's own graph, so the slot is not empty — what must be
		// absent is the topology's own node.
		const published = Core.node( names.METADATA ).metadata?.nodes ?? [];
		expect( published.map( ( n ) => n.id ) ).not.toContain( 'greeter' );
	} );

	it( 'an SSE reply with TO=_completion lands in the Completion node (not the transcript)', () => {
		renderGraph();
		const {
			newMessage,
			pack,
			TYPE,
			TO,
			KEY,
			VALUE,
			TM_COMMAND,
			TM_RESPONSE,
		} = require( '../../../runtime/message' );
		const m = newMessage();
		m[ TYPE ] = TM_COMMAND | TM_RESPONSE;
		m[ TO ] = names.COMPLETION;
		m[ KEY ] = 'completion';
		m[ VALUE ] = { name: 'help', payload: 'connect\nconnect_node' };
		act( () => FakeEventSource.last.dispatch( 'msg', pack( m ) ) );
		expect( Core.node( names.COMPLETION ).candidates.candidates ).toEqual( [
			'connect',
			'connect_node',
		] );
		expect( Core.node( names.OUTPUT ).transcript ?? [] ).toHaveLength( 0 );
	} );

	it( 'a typed Shell command flows Shell → interpreter → Router → RemoteIpc → POST', async () => {
		const { result } = renderGraph();
		holdTick();
		// Let /auth land: a node with no session mints nothing.
		await act( async () => {} );
		act( () => lastConnector.emitConnected() );
		const postBatch = jest.fn().mockResolvedValue( [] );
		httpOf().client = { postBatch };
		act( () => {
			typeLine( result.current.shell, 'ls -al' );
		} );
		await nextTask();
		expect( postBatch ).toHaveBeenCalledTimes( 1 );
		const batch = postBatch.mock.calls[ 0 ][ 0 ];
		const { FROM, TO, VALUE } = require( '../../../runtime/message' );
		// connect_worker_input leads; the routed command follows.
		expect( batch[ 0 ][ VALUE ].name ).toBe( 'connect_worker_input' );
		expect( batch[ 0 ][ VALUE ].arguments ).toEqual( [ 'demo.p0' ] );
		expect( batch[ 1 ][ TO ] ).toBe( 'demo.p0' );
		expect( batch[ 1 ][ VALUE ].name ).toBe( 'ls' );
		// RemoteIpc wrapped the bare `_output` FROM into the reply address.
		expect( batch[ 1 ][ FROM ] ).toBe(
			`${ names.SSE }:${ HARNESS_SESSION }/_output`
		);
	} );

	it( 'ls -a at the local root (cd /) lists EVERY in-browser node in the transcript', () => {
		const { result } = renderGraph();
		act( () => typeLine( result.current.shell, 'cd /' ) ); // empty cwd → local
		act( () => typeLine( result.current.shell, 'ls -a' ) );
		const transcript = Core.node( names.OUTPUT ).transcript;
		const recv = transcript.find( ( e ) => e.kind === 'recv' );
		expect( recv ).toBeTruthy();
		expect( recv.text ).toContain( names.COMMAND_INTERPRETER );
		expect( recv.text ).toContain( names.OUTPUT );
		expect( recv.text ).toContain( 'demo.p0' );
	} );

	it( 'ls -c at the local root renders the full _cmdList COUNT column (not a flat name dump)', () => {
		const { result } = renderGraph();
		act( () => typeLine( result.current.shell, 'cd /' ) );
		act( () => typeLine( result.current.shell, 'ls -c' ) );
		const transcript = Core.node( names.OUTPUT ).transcript;
		const recv = transcript.find( ( e ) => e.kind === 'recv' );
		expect( recv ).toBeTruthy();
		expect( recv.text ).toContain( 'COUNT' );
		expect( recv.text ).toContain( 'NAME' );
	} );

	it( 'bare ls at the local root lists the interpreter siblings, not _router', () => {
		const { result } = renderGraph();
		act( () => typeLine( result.current.shell, 'cd /' ) );
		act( () => typeLine( result.current.shell, 'ls' ) );
		const transcript = Core.node( names.OUTPUT ).transcript;
		const recv = transcript.find( ( e ) => e.kind === 'recv' );
		expect( recv ).toBeTruthy();
		expect( recv.text ).toContain( names.METADATA );
		expect( recv.text ).toContain( names.UPTIME );
		expect( recv.text ).toContain( names.OUTPUT );
		// _router is the ONLY node with no sink → never an interpreter sibling.
		expect( recv.text.split( '\n' ) ).not.toContain( names.ROUTER );
	} );
} );

describe( 'useConsoleGraph — _cwd re-stamping routes every scope', () => {
	const {
		newMessage,
		TYPE,
		FROM,
		TO,
		VALUE,
		LOCAL,
		TM_COMMAND,
	} = require( '../../../runtime/message' );

	// A poll addressed to `_cwd` (FROM=_metadata), as the poll nodes emit it.
	const cwdPoll = () => {
		const m = newMessage();
		m[ TYPE ] = TM_COMMAND;
		m[ FROM ] = names.METADATA;
		m[ TO ] = names.CWD;
		m[ VALUE ] = { name: 'dump_metadata', arguments: [] };
		m[ LOCAL ] = true;
		return m;
	};

	it( 'a worker cwd re-stamps the poll TO out to the worker and POSTs (reply rides the stream)', async () => {
		renderGraph();
		holdTick();
		// Let /auth land: a node with no session mints nothing.
		await act( async () => {} );
		act( () => lastConnector.emitConnected() );
		const postBatch = jest.fn().mockResolvedValue( [] );
		httpOf().client = { postBatch };
		// cd onto a worker: gating sets `_cwd.target` to the bare reader.
		Core.node( names.CWD ).target = 'demo.p0';
		act( () => {
			Core.node( names.COMMAND_INTERPRETER ).fill( cwdPoll() );
		} );
		await nextTask();
		expect( postBatch ).toHaveBeenCalledTimes( 1 );
		const batch = postBatch.mock.calls[ 0 ][ 0 ];
		const routed = batch.find(
			( m ) => m && m[ VALUE ] && 'dump_metadata' === m[ VALUE ].name
		);
		expect( routed ).toBeTruthy();
		expect( routed[ TO ] ).toBe( 'demo.p0' );
		// FROM survived the `_cwd` hop; RemoteIpc wrapped it with the session.
		expect( routed[ FROM ] ).toBe(
			`${ names.SSE }:${ HARNESS_SESSION }/${ names.METADATA }`
		);
	} );

	it( 'the local root (_cwd.target = "") interprets the poll in-browser (no POST)', async () => {
		renderGraph();
		holdTick();
		act( () => lastConnector.emitConnected() );
		// The mount's own sends leave before the spy goes in.
		await nextTask();
		const postBatch = jest.fn().mockResolvedValue( [] );
		httpOf().client = { postBatch };
		// cd /: the gating effect leaves `_cwd.target` empty (local root).
		Core.node( names.CWD ).target = '';
		act( () => {
			Core.node( names.COMMAND_INTERPRETER ).fill( cwdPoll() );
		} );
		await nextTask();
		expect( postBatch ).not.toHaveBeenCalled();
		expect( Core.node( names.METADATA ).metadata ).toBeDefined();
	} );
} );

describe( 'useConsoleGraph — station transcript persistence [87]', () => {
	const {
		saveStationTranscript,
	} = require( '../../core/consolePersistence' );

	it( 'restores the persisted station transcript into the Dumper on mount', () => {
		saveStationTranscript( [ { kind: 'recv', text: 'last session' } ] );
		renderGraph();
		expect( Core.node( names.OUTPUT ).transcript ).toEqual( [
			expect.objectContaining( { kind: 'recv', text: 'last session' } ),
		] );
	} );

	it( 'keeps the transcript across a worker switch (partition-change rebuild)', () => {
		const { rerender } = renderGraph( { partition: 0 } );
		act( () =>
			Core.node( names.OUTPUT ).append( {
				kind: 'sent',
				text: 'survive the switch',
			} )
		);
		// Switching workers tears down + rebuilds the backbone (fresh Dumper).
		act( () =>
			rerender( {
				topology: 'demo',
				partition: 1,
				enabled: true,
				debugLevelRef: { current: 0 },
			} )
		);
		expect( Core.node( names.OUTPUT ).transcript ).toEqual( [
			expect.objectContaining( { text: 'survive the switch' } ),
		] );
	} );
} );

describe( 'useConsoleGraph — lifecycle', () => {
	// The backbone belongs to the page and stands either way; `enabled=false`
	// means no VIEW nodes and no stream. Edit mode still saves, deletes and
	// expands, and those commands need somewhere to sink.
	it( 'short-circuits when enabled=false: no view nodes, status closed', () => {
		const { result } = renderGraph( { enabled: false } );
		expect( result.current.status ).toBe( 'closed' );
		expect( result.current.sseSession ).toBeNull();
		expect( result.current.shell ).toBeNull();
		expect( Core.node( names.OUTPUT ) ).toBeNull();
		expect( Core.node( names.METADATA ) ).toBeNull();
		expect( Core.node( 'demo.p0' ) ).toBeNull();
		expect( lastConnector ).toBeNull();
	} );

	it( 'closes the connector and unregisters every node on unmount', () => {
		const { unmount } = renderGraph();
		const connector = lastConnector;
		unmount();
		expect( connector.closed ).toBe( true );
		expect( Core.node( names.ROUTER ) ).not.toBeNull();
		expect( Core.node( names.COMMAND_INTERPRETER ) ).toBeNull();
		expect( Core.node( names.OUTPUT ) ).toBeNull();
		expect( Core.node( 'demo.p0' ) ).toBeNull();
		expect( RemoteIpcNode.active ).toBeNull();
	} );

	it( 'tears down the shared _http/_heartbeat singletons on unmount (no orphan for the next tab to collide with)', () => {
		const { unmount } = renderGraph();
		// The session RemoteIpc composed the shared singletons on connect.
		expect( Core.node( names.HTTP ) ).not.toBeNull();
		expect( Core.node( names.HEARTBEAT ) ).not.toBeNull();
		unmount();
		// Must NOT survive unmount: next tab's makeNode collides with orphan.
		expect( Core.node( names.HTTP ) ).toBeNull();
		expect( Core.node( names.HEARTBEAT ) ).toBeNull();
	} );

	it( 're-mounts cleanly when the partition changes (no name collision)', () => {
		const { rerender } = renderGraph( { partition: 0 } );
		const first = lastConnector;
		expect( () =>
			rerender( {
				topology: 'demo',
				partition: 1,
				enabled: true,
				debugLevelRef: { current: 0 },
			} )
		).not.toThrow();
		expect( first.closed ).toBe( true );
		expect( lastConnector ).not.toBe( first );
		expect( lastConnector.opts.subscribe ).toEqual( [ 'demo.p1' ] );
		expect( Core.node( names.OUTPUT ) ).toBeInstanceOf( DumperNode );
	} );

	it( 'tearing down on enabled→false unregisters nodes + closes the stream', () => {
		const { rerender } = renderGraph( { enabled: true } );
		const connector = lastConnector;
		act( () => {
			rerender( {
				topology: 'demo',
				partition: 0,
				enabled: false,
				debugLevelRef: { current: 0 },
			} );
		} );
		expect( connector.closed ).toBe( true );
		expect( Core.node( names.OUTPUT ) ).toBeNull();
		expect( Core.node( 'demo.p0' ) ).toBeNull();
	} );
} );

describe( 'useConsoleGraph — SSE stream gating (cwd is a worker)', () => {
	const rerenderProps = ( streamEnabled ) => ( {
		topology: 'demo',
		partition: 0,
		enabled: true,
		debugLevelRef: { current: 0 },
		streamEnabled,
	} );

	it( 'does NOT open the stream when streamEnabled is false (cwd not a worker)', () => {
		renderGraph( { streamEnabled: false } );
		// RemoteIpc mounted; connect() never ran, so no SseIn child was built.
		expect( Core.node( 'demo.p0' ) ).toBeInstanceOf( RemoteIpcNode );
		expect( Core.node( 'demo.p0' ).sseIn ).toBeNull();
		expect( lastConnector ).toBeNull();
	} );

	it( 'opens the stream when streamEnabled flips true (cd back onto a worker)', () => {
		const { rerender } = renderGraph( { streamEnabled: false } );
		act( () => rerender( rerenderProps( true ) ) );
		expect( lastConnector.started ).toBe( true );
	} );

	it( 'closes the stream and resets the session when streamEnabled flips false', () => {
		const { result, rerender } = renderGraph( { streamEnabled: true } );
		act( () => lastConnector.emitConnected() );
		expect( result.current.sseSession ).toBe( HARNESS_SESSION );
		act( () => rerender( rerenderProps( false ) ) );
		expect( lastConnector.closed ).toBe( true );
		expect( result.current.sseSession ).toBeNull();
	} );
} );

describe( 'useConsoleGraph — the pre-dump_metadata seed', () => {
	it( 'resolves a tokenized top-level override on a borrowed seed node', async () => {
		mockSend.mockImplementation( ( msg ) => {
			if ( 'topologies' === msg?.to && 'get' === msg?.verb ) {
				return Promise.resolve(
					reply( {
						name: 'demo',
						source: 'user',
						tsl:
							'include wombat-seed-base\n' +
							'cmd cobalt-borrowed-source-619:config set_stats_target <wombat_seed:stats_sink>\n',
						expanded: {
							nodes: [
								'cobalt-borrowed-source-619',
								'amber-old-stats-731',
								'violet-resolved-stats-947',
							].map( ( name ) => ( {
								name,
								class: 'Echo',
								args: [],
								origin: [ 'wombat-seed-base' ],
								via: [ 'wombat-seed-base' ],
							} ) ),
							edges: [
								{
									from: 'cobalt-borrowed-source-619',
									to: 'amber-old-stats-731',
									roles: [ 'config' ],
									config_slots: [ 'set_stats_target' ],
								},
							],
						},
						resolved_config_edges: [
							{
								from: 'cobalt-borrowed-source-619',
								to: 'violet-resolved-stats-947',
								roles: [ 'config' ],
								config_slots: [ 'set_stats_target' ],
							},
						],
					} )
				);
			}
			return undefined;
		} );

		renderGraph();
		await tickRouter();

		await waitFor( () => {
			const seeded = Core.node( names.METADATA )?.metadata;
			const source = seeded?.nodes.find(
				( node ) => 'cobalt-borrowed-source-619' === node.id
			);
			expect( source?.origin ).toEqual( [ 'wombat-seed-base' ] );
			expect( seeded?.edges ).toContainEqual( {
				from: 'cobalt-borrowed-source-619',
				to: 'violet-resolved-stats-947',
				roles: [ 'config' ],
				config_slots: [ 'set_stats_target' ],
			} );
		} );
	} );

	it( 'surfaces a missing resolved-edge contract as a seed error', async () => {
		mockSend.mockImplementation( ( msg ) => {
			if ( 'topologies' === msg?.to && 'get' === msg?.verb ) {
				return Promise.resolve(
					reply( {
						name: 'demo',
						source: 'user',
						tsl: [
							'make_node Echo indigo-source-863',
							'cmd indigo-source-863:config set_errors_target <wombat_seed:required_errors_sink>',
						].join( '\n' ),
						expanded: { nodes: [], edges: [] },
					} )
				);
			}
			return undefined;
		} );

		const { result } = renderGraph();
		await tickRouter();

		await waitFor( () => {
			expect( result.current.seedError?.message ).toBe(
				'Missing resolved_config_edges in topologies get response.'
			);
		} );
		expect( Core.node( names.METADATA )?.metadata ).toBeNull();
	} );

	it( 'resolves a flat topology own-node config target without making the node borrowed', async () => {
		const catalog = {
			loading: false,
			error: null,
			classes: [
				{
					shell_name: 'Wombat_Flame_Builder_619',
					fans_out: false,
					commands: [
						{
							name: 'set_stats_target',
							args: [ { type: 'node_name' } ],
						},
					],
				},
				{ shell_name: 'Echo', fans_out: false, commands: [] },
			],
		};
		mockSend.mockImplementation( ( msg ) => {
			if ( 'topologies' === msg?.to && 'get' === msg?.verb ) {
				return Promise.resolve(
					reply( {
						name: 'demo',
						source: 'user',
						tsl: [
							'make_node Wombat_Flame_Builder_619 cerulean-flame-builder-619',
							'make_node Echo violet-stats-sink-947',
							'cmd cerulean-flame-builder-619:config set_stats_target <wombat_seed:stats_sink>',
						].join( '\n' ),
						expanded: { nodes: [], edges: [] },
						resolved_config_edges: [
							{
								from: 'cerulean-flame-builder-619',
								to: 'violet-stats-sink-947',
								origin: [ 'demo' ],
								roles: [ 'config' ],
								config_slots: [ 'set_stats_target' ],
							},
						],
					} )
				);
			}
			return undefined;
		} );

		renderGraph( { catalog } );
		await tickRouter();

		await waitFor( () => {
			const seeded = Core.node( names.METADATA )?.metadata;
			const source = seeded?.nodes.find(
				( node ) => 'cerulean-flame-builder-619' === node.id
			);
			expect( source?.borrowed ).not.toBe( true );
			expect( seeded?.edges ).toContainEqual( {
				from: 'cerulean-flame-builder-619',
				to: 'violet-stats-sink-947',
				virtual: true,
			} );
			expect( seeded?.edges ).not.toContainEqual(
				expect.objectContaining( {
					to: '<wombat_seed:stats_sink>',
				} )
			);
		} );
	} );

	it( 'waits for the PHP catalog before folding a custom Tee seed', async () => {
		mockSend.mockImplementation( ( msg ) => {
			if ( 'topologies' === msg?.to && 'get' === msg?.verb ) {
				return Promise.resolve(
					reply( {
						name: 'demo',
						source: 'user',
						tsl: [
							'make_node WombatSeedFanout731 zebra-fanout',
							'make_node Echo giraffe-target',
							'make_node Echo llama-target',
							'connect_node zebra-fanout giraffe-target',
							'connect_node zebra-fanout llama-target',
						].join( '\n' ),
						expanded: { nodes: [], edges: [] },
					} )
				);
			}
			return undefined;
		} );

		const { result, rerender } = renderGraph( {
			catalog: { classes: [], loading: true, error: null },
		} );
		await tickRouter();
		await act( async () => {
			await Promise.resolve();
		} );
		expect( Core.node( names.METADATA )?.metadata ).toBeNull();

		await act( async () => {
			rerender( {
				topology: 'demo',
				partition: 0,
				enabled: true,
				debugLevelRef: { current: 0 },
				catalog: {
					loading: false,
					error: null,
					classes: [
						{ shell_name: 'WombatSeedFanout731', fans_out: true },
						{ shell_name: 'Echo', fans_out: false },
					],
				},
			} );
		} );

		await waitFor( () => {
			const seeded = Core.node( names.METADATA )?.metadata;
			expect(
				seeded.edges.filter( ( edge ) => edge.from === 'zebra-fanout' )
			).toHaveLength( 2 );
		} );
		expect( result.current.seedError ).toBeNull();
	} );

	// A refused catalog holds the paint for the same reason a loading one does;
	// the refusal itself is surfaced by whoever owns the catalog slice.
	it( 'leaves the pre-metadata seed gated on a refused catalog', async () => {
		mockSend.mockImplementation( ( msg ) => {
			if ( 'topologies' === msg?.to && 'get' === msg?.verb ) {
				return Promise.resolve(
					reply( {
						name: 'demo',
						source: 'user',
						tsl: 'make_node WombatFailedFanout947 zebra-fanout\n',
						expanded: { nodes: [], edges: [] },
					} )
				);
			}
			return undefined;
		} );

		renderGraph( {
			catalog: {
				classes: [],
				loading: false,
				error: 'seed-catalog-sentinel-947 failed',
			},
		} );
		await tickRouter();
		await act( async () => {
			await Promise.resolve();
		} );

		expect( Core.node( names.METADATA )?.metadata ).toBeNull();
	} );

	it( 'seeds the EXPANDED graph, so an include-only topology paints in one shot', async () => {
		// combined.tsl owns one node and borrows the rest. Seeding the parsed file
		// alone paints that sliver + _repl, and everything else pops in on the next
		// dump_metadata — the staged paint. The seed must expand its includes.
		mockSend.mockImplementation( ( msg ) => {
			if ( 'topologies' === msg?.to && 'get' === msg?.verb ) {
				// `topologies get` ships the expansion with the file; the
				// seed uses it rather than asking a second time.
				return Promise.resolve(
					reply( {
						name: 'demo',
						source: 'user',
						tsl: 'include zebra-base\nmake_node Tee wombat:tee\n',
						expanded: {
							nodes: [
								{
									name: 'zebra:consumer',
									class: 'Consumer',
									args: [],
									origin: [ 'zebra-base' ],
									via: [ 'zebra-base' ],
								},
							],
							edges: [],
							tree: { 'zebra-base': {} },
							hulls: {},
						},
					} )
				);
			}
			if ( 'topologies' === msg?.to && 'expand' === msg?.verb ) {
				return Promise.resolve(
					reply( {
						nodes: [
							{
								name: 'zebra:consumer',
								class: 'Consumer',
								args: [],
								origin: [ 'zebra-base' ],
								via: [ 'zebra-base' ],
							},
						],
						edges: [],
						tree: { 'zebra-base': {} },
					} )
				);
			}
			return undefined;
		} );

		renderGraph();
		await tickRouter();

		// The include expansion is a second ask, so a second tick away.
		await waitFor(
			() => {
				const seeded = Core.node( names.METADATA )?.metadata;
				const ids = ( seeded?.nodes || [] ).map( ( n ) => n.id );
				expect( ids ).toContain( 'wombat:tee' );
				expect( ids ).toContain( 'zebra:consumer' );
			},
			{ timeout: 6000 }
		);
	} );

	it( 'uses the expansion `get` ships, without a second round trip', async () => {
		// Two SEQUENTIAL round trips before the first paint is what made an
		// include-based topology feel slow next to a flat one.
		mockSend.mockImplementation( ( msg ) => {
			if ( 'topologies' === msg?.to && 'get' === msg?.verb ) {
				return Promise.resolve(
					reply( {
						name: 'demo',
						source: 'user',
						tsl: 'include zebra-base\nmake_node Tee wombat:tee\n',
						includes: [ 'zebra-base' ],
						expanded: {
							nodes: [
								{
									name: 'zebra:consumer',
									class: 'Consumer',
									args: [],
									origin: [ 'zebra-base' ],
									via: [ 'zebra-base' ],
								},
							],
							edges: [],
							tree: { 'zebra-base': {} },
						},
					} )
				);
			}
			return undefined;
		} );

		renderGraph();
		await tickRouter();

		await waitFor( () => {
			const seeded = Core.node( names.METADATA )?.metadata;
			expect( ( seeded?.nodes || [] ).map( ( n ) => n.id ) ).toContain(
				'zebra:consumer'
			);
		} );
		expect(
			mockSend.mock.calls.filter( ( c ) => 'expand' === c[ 0 ]?.verb )
		).toHaveLength( 0 );
	} );
} );

// A canvas's own poller mounts beneath the console, so its effects run first.
describe( 'useConsoleGraph — a poller beneath it', () => {
	const DEBUG_LEVEL = { current: 0 };
	const Canvas = ( { resetKey } ) => {
		useForceRows( true, resetKey );
		return null;
	};
	const Console = ( { partition, shown } ) => {
		useConsoleGraph( {
			topology: 'quay',
			partition,
			enabled: true,
			debugLevelRef: DEBUG_LEVEL,
			catalog: EMPTY_CATALOG,
		} );
		return shown ? <Canvas resetKey={ `quay.p${ partition }` } /> : null;
	};
	// A page offers Reset Graph only while its backbone's owner rebuilds.
	let page;
	beforeEach( () => {
		page = mountExospine( () => {} );
	} );
	const mount = async () => {
		const { rerender } = render( <Console partition={ 3 } /> );
		rerender( <Console partition={ 3 } shown /> );
		// The tick a mount asks for runs before anything else happens.
		await act( async () => {} );
		return rerender;
	};
	// The poller's one ask reached a standing _cwd: a miss would warn.
	const standing = () => {
		const cwd = Core.node( names.CWD );
		const poller = Core.node( FORCE_POLLER );
		return {
			scope: cwd.target,
			sunk: cwd.sink === Core.node( names.COMMAND_INTERPRETER ),
			asks: poller.target,
			about: poller.subject,
			asked: poller.counter,
		};
	};
	const at = ( partition ) => ( {
		scope: `quay.p${ partition }`,
		sunk: true,
		asks: names.CWD,
		about: `quay.p${ partition }`,
		asked: 1,
	} );

	afterEach( () => page.teardown() );

	it( 'asks through the _cwd it builds', async () => {
		await mount();
		expect( standing() ).toEqual( at( 3 ) );
	} );

	it( 'survives another partition', async () => {
		const rerender = await mount();
		rerender( <Console partition={ 5 } shown /> );
		await act( async () => {} );
		expect( standing() ).toEqual( at( 5 ) );
	} );

	it( 'survives a Reset Graph', async () => {
		await mount();
		const before = Core.node( names.CWD );
		await act( async () => {
			[ ...Core.nodes.values() ].forEach( ( n ) => n.removeNode() );
			Core.bumpGraphGeneration();
		} );
		expect( Core.node( names.CWD ) ).not.toBe( before );
		expect( standing() ).toEqual( at( 3 ) );
	} );
} );
