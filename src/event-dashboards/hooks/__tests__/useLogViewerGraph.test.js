/**
 * useLogViewerGraph tests — the Log Viewer dashboard graph clipped onto the
 * substrate's canonical rule-#2 backbone (`_command_interpreter → _router`):
 * the `log-viewer:stream` Tee and the `log-viewer:view` view-model node,
 * riding the page's one stream link, `_stream`.
 *
 * The page link composes its own `_stream:sse-in` (held as `link.sseIn`,
 * registered but patron-owned — no canvas churn) and SHARES `_http`
 * (HttpOut) + `_heartbeat` (Heartbeat) singletons, wiring the connected lease
 * to that shared heartbeat. Envelope→row shaping is inlined into the view.
 *
 * EventSource is faked via `global.EventSource`; SseInNode's connection logic
 * (already covered by the substrate's `sse-in-node.test.js`) is unmocked
 * here — we drive a `msg` event through the fake EventSource and assert it
 * routes the page link → view. The link opens once per tick, so a
 * test flushes the microtask before it reads the fake.
 */

import { renderHook, act, waitFor } from '@testing-library/react';
import {
	newMessage,
	pack,
	TYPE,
	KEY,
	VALUE,
	TO,
	FROM,
	ID,
	TM_INFO,
	TM_BYTESTREAM,
} from '../../../runtime/message';
import { installFakeCommandWire } from '@newspack-nodes/shared/test-utils/fakeCommandWire';
import { Core } from '../../../runtime/core';
import { SEEK_END } from '../../../runtime/sse-in-node';
import { mountExospine } from '../../../runtime/exospine';
import { Node } from '../../../runtime/node';
import { useNodeField } from '../../../runtime/react';
import names from '../../../runtime/reserved-node-names.json';
import { holdRouterCadence } from '@newspack-nodes/shared/test-utils/holdRouterCadence';

// Minimal FakeEventSource — same shape as the substrate's sse-in-node.test.
class FakeEventSource {
	constructor( url ) {
		this.url = url;
		this.listeners = {};
		this.closed = false;
		FakeEventSource.last = this;
		FakeEventSource.instances.push( this );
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

beforeEach( () => {
	Core.reset();
	// A test asks for every POST counted here.
	holdRouterCadence();
	FakeEventSource.last = null;
	FakeEventSource.instances = [];
	global.EventSource = FakeEventSource;
	window.NewspackNodesData = { restUrl: '/wp-json/', nonce: 'NONCE' };
} );

import { useLogViewerGraph } from '../useLogViewerGraph';
import { isLogViewerViewNode } from '../../nodes/log-viewer-view-node';

const INTERPRETER = '_command_interpreter';
const ROUTER = '_router';
const LINK = names.STREAM;
// SseIn is patron-owned; HttpOut + Heartbeat are shared singletons.
const HTTP = names.HTTP;
const HEARTBEAT = names.HEARTBEAT;
const VIEW = 'log-viewer:view';
const TEE = 'log-viewer:stream';
const LEASE_OWNER = '9007199254740993';

// The seam is the WIRE: the graph packs, POSTs and unpacks for real, so
// HttpOut, the router and the interpreter all run. `wire.batches` is what was
// posted.
function installWire( payloadByVerb = {} ) {
	return installFakeCommandWire(
		( m ) =>
			payloadByVerb[ m[ VALUE ]?.name ] ?? payloadByVerb._default ?? null
	);
}

// Build a connected envelope as a flat string (TM_INFO values are strings).
function connectedEnvelope( { slot = 3, owner = LEASE_OWNER } = {} ) {
	const value =
		`SESSION e2e11111e2e22222e2e33333e2e44444 SLOT ${ slot } OWNER ${ owner } ` +
		'SUBSCRIPTIONS firehose.p0 INTERVAL 2000';
	const m = newMessage();
	m[ TYPE ] = TM_INFO;
	m[ KEY ] = 'connected';
	m[ VALUE ] = value;
	return m;
}

function mountGraph() {
	return renderHook( () => useLogViewerGraph() );
}

const oneLogReply = () => [ { key: 'firehose.p0', label: 'firehose.p0' } ];

// Drive document.visibilityState, as a tab hidden or shown would.
const setVisibility = async ( state ) => {
	Object.defineProperty( document, 'visibilityState', {
		value: state,
		configurable: true,
	} );
	await act( async () => {
		document.dispatchEvent( new Event( 'visibilitychange' ) );
	} );
};

describe( 'useLogViewerGraph — exospine + RemoteLink wiring', () => {
	test( 'mounts the backbone + the view, riding the page link', async () => {
		installWire( { list_logs: oneLogReply() } );
		mountGraph();
		await act( async () => {} );
		const interpreter = Core.node( INTERPRETER );
		expect( interpreter ).toBeTruthy();
		expect( Core.node( ROUTER ) ).toBeTruthy();
		// The view sinks into the interpreter.
		expect( Core.node( VIEW ) ).toBeTruthy();
		expect( Core.node( VIEW ).sink ).toBe( interpreter );
		// The composed SseIn is the page link's patron-owned `_stream:sse-in`.
		const link = Core.node( LINK );
		expect( Core.node( 'log-viewer:link' ) ).toBeNull();
		expect( link.sseIn ).toBeTruthy();
		expect( Core.node( '_stream:sse-in' ) ).toBe( link.sseIn );
		// HttpOut + Heartbeat are SHARED singletons sinking into the backbone.
		for ( const name of [ HTTP, HEARTBEAT ] ) {
			const node = Core.node( name );
			expect( node ).toBeTruthy();
			expect( node.sink ).toBe( interpreter );
		}
		expect( Core.node( HTTP ) ).not.toBeNull();
		expect( link.heartbeat ).toBe( Core.node( HEARTBEAT ) );
	} );

	test( 'steers flow with targets: page link → stream Tee → view; shared heartbeat → _http/workers', async () => {
		installWire( { list_logs: oneLogReply() } );
		mountGraph();
		await act( async () => {} );
		// The link routes this graph's frames to the Tee, which fans to the view.
		expect(
			[ ...Core.node( LINK ).tees.values() ].some( ( stampTee ) =>
				stampTee.target.includes( TEE )
			)
		).toBe( true );
		expect( Core.node( TEE ).target ).toEqual( [ VIEW ] );
		expect( Core.node( HEARTBEAT ).target ).toBe( `${ HTTP }/workers` );
	} );

	test( 'does NOT mount log-viewer:route or log-viewer:transform (chain collapsed into view)', async () => {
		installWire( { list_logs: oneLogReply() } );
		mountGraph();
		await act( async () => {} );
		expect( Core.node( 'log-viewer:route' ) ).toBeNull();
		expect( Core.node( 'log-viewer:transform' ) ).toBeNull();
	} );

	test( 'inserts an inspectable Tee on the stream edge: link → tee → view', async () => {
		installWire( { list_logs: oneLogReply() } );
		mountGraph();
		await act( async () => {} );
		const interpreter = Core.node( INTERPRETER );
		const tee = Core.node( TEE );
		// A named Tee sits on the stream path, sinking into the backbone.
		expect( tee ).toBeTruthy();
		expect( tee.constructor.name ).toBe( 'TeeNode' );
		expect( tee.sink ).toBe( interpreter );
		// The link routes frames to the Tee, not straight to the view.
		expect(
			[ ...Core.node( LINK ).tees.values() ].some( ( stampTee ) =>
				stampTee.target.includes( TEE )
			)
		).toBe( true );
		// The Tee forwards to the view (pure pass-through, single target).
		expect( tee.target ).toEqual( [ VIEW ] );
	} );

	test( 'a delivered log envelope still reaches the view through the Tee', async () => {
		installWire( { list_logs: oneLogReply() } );
		mountGraph();
		await act( async () => {} );
		FakeEventSource.last.dispatch(
			'connected',
			pack( connectedEnvelope() )
		);
		const env = newMessage();
		env[ TYPE ] = TM_BYTESTREAM;
		env[ KEY ] = 'p0';
		env[ FROM ] = 'firehose.p0';
		env[ VALUE ] = 'through the tee';
		FakeEventSource.last.dispatch( 'msg', pack( env ) );
		const view = Core.node( VIEW );
		expect( view.lines ).toHaveLength( 1 );
		expect( view.lines[ 0 ].content ).toBe( 'p0: through the tee' );
	} );

	test( 'connecting a second target to the Tee fans the live stream out without disturbing the view', async () => {
		installWire( { list_logs: oneLogReply() } );
		mountGraph();
		await act( async () => {} );
		// A debug-overlay `connect <tee> <watcher>` appends a second target.
		const watcher = new Node();
		watcher.name = 'watcher';
		const seen = [];
		watcher.fill = ( m ) => seen.push( m[ VALUE ] );
		Core.node( TEE ).connectNode( 'watcher' );

		FakeEventSource.last.dispatch(
			'connected',
			pack( connectedEnvelope() )
		);
		const env = newMessage();
		env[ TYPE ] = TM_BYTESTREAM;
		env[ KEY ] = 'p0';
		env[ FROM ] = 'firehose.p0';
		env[ VALUE ] = 'watched line';
		FakeEventSource.last.dispatch( 'msg', pack( env ) );

		// The watcher saw the raw stream AND the view still rendered the line.
		expect( seen ).toContain( 'watched line' );
		expect( Core.node( VIEW ).lines ).toHaveLength( 1 );
	} );

	test( 'the composed HttpOut reaches the wire with nothing injected', async () => {
		const wire = installWire( { list_logs: oneLogReply() } );
		mountGraph();
		await act( async () => {} );
		// HttpOut defaults its own client, so the POST is the whole proof.
		expect( Core.node( HTTP ).client ).toBeTruthy();
		expect( wire.batches.flat() ).not.toHaveLength( 0 );
	} );

	test( 'fires list_logs on mount addressed to raw-logs and pushes it into the view', async () => {
		const wire = installWire( {
			list_logs: [
				{ key: 'firehose.p0', label: 'firehose.p0' },
				{ key: 'errors.p0', label: 'errors.p0' },
			],
		} );
		mountGraph();
		await act( async () => {} );
		const listMsg = wire.batches
			.flat()
			.find( ( m ) => 'list_logs' === m[ VALUE ]?.name );
		expect( listMsg ).toBeTruthy();
		expect( listMsg[ TO ] ).toBe( 'raw-logs' );
		// It left through the Log Viewer's own Tap.
		expect( Core.node( 'log-viewer:shell' ).counter ).toBe( 1 );
		// View got the logs list and defaulted the selection to logs[0].key.
		const view = Core.node( VIEW );
		expect( view.view.logs ).toHaveLength( 2 );
		expect( view.view.selected ).toBe( 'firehose.p0' );
	} );

	test( 'opens an EventSource against /messages/stream?subscribe={selected-log}', async () => {
		installWire( { list_logs: oneLogReply() } );
		mountGraph();
		await act( async () => {} );
		expect( FakeEventSource.last ).toBeTruthy();
		expect( FakeEventSource.last.url ).toContain(
			'newspack-nodes/v1/messages/stream'
		);
		expect( FakeEventSource.last.url ).toContain( 'subscribe=firehose.p0' );
	} );

	test( 'the page link reports a token-free (subscribe-only) argument string', async () => {
		installWire( { list_logs: oneLogReply() } );
		mountGraph();
		await act( async () => {} );
		// baseUrl/nonce come from the localized global, NOT make_node tokens.
		// Only the subscription, and it reports the one streaming —
		// the page link is built bare and the catalog's pick configures it.
		expect( Core.node( LINK ).arguments ).toEqual( [ 'firehose.p0' ] );
		expect( 'endpoint' in Core.node( LINK ) ).toBe( false );
	} );

	test( 'lists registry sources beside the dirs, and defaults to the first AVAILABLE row', async () => {
		installWire( {
			list_logs: [
				{ key: 'sources:debug', label: 'debug', available: false },
				{ key: 'sources:php', label: 'php', available: true },
			],
		} );
		mountGraph();
		await act( async () => {} );
		expect( Core.node( VIEW ).view.selected ).toBe( 'sources:php' );
		expect( FakeEventSource.last.url ).toContain(
			`subscribe=${ encodeURIComponent( 'sources:php' ) }`
		);
	} );

	test( 'step while paused reads a source through raw-logs read_message', async () => {
		const stepped = newMessage();
		stepped[ TYPE ] = TM_BYTESTREAM;
		stepped[ FROM ] = 'sources:php';
		stepped[ ID ] = '4242:100:20';
		stepped[ VALUE ] = 'stepped line 977\n';
		const payload = {
			list_logs: [
				{ key: 'sources:php', label: 'php', available: true },
			],
		};
		const wire = installWire( payload );
		const { result } = mountGraph();
		await act( async () => {} );
		const live = newMessage();
		live[ TYPE ] = TM_BYTESTREAM;
		live[ FROM ] = 'sources:php';
		live[ ID ] = '4242:80:20';
		live[ VALUE ] = 'seen live';
		act( () => FakeEventSource.last.dispatch( 'msg', pack( live ) ) );
		act( () => result.current.setPaused( true ) );
		payload.read_message = {
			source: 'sources:php',
			message: [ ...stepped ],
			cursor: { segment: 4242, offset: 120 },
			at_eof: false,
		};
		act( () => result.current.step() );
		await waitFor( () =>
			expect( Core.node( VIEW ).lines[ 0 ]?.content ).toBe(
				'stepped line 977\n'
			)
		);
		const cmd = wire.batches
			.flat()
			.find( ( m ) => 'read_message' === m[ VALUE ]?.name );
		expect( cmd[ TO ] ).toContain( 'raw-logs' );
		expect( cmd[ VALUE ].arguments ).toEqual( [
			'sources:php',
			'4242:100',
		] );
	}, 15000 );
} );

describe( 'useLogViewerGraph — end-to-end routing through the exospine', () => {
	test( 'a delivered log envelope routes composed sse-in → view (shaped inline)', async () => {
		installWire( { list_logs: oneLogReply() } );
		mountGraph();
		await act( async () => {} );
		// Drive a `connected` envelope so the heartbeat has a slot to poke.
		FakeEventSource.last.dispatch(
			'connected',
			pack( connectedEnvelope() )
		);
		// A string VALUE is TM_BYTESTREAM; a typeless frame drops at ingress.
		const env = newMessage();
		env[ TYPE ] = TM_BYTESTREAM;
		env[ KEY ] = 'p0';
		env[ FROM ] = 'firehose.p0';
		env[ VALUE ] = 'a real log line';
		FakeEventSource.last.dispatch( 'msg', pack( env ) );
		const view = Core.node( VIEW );
		expect( view.lines ).toHaveLength( 1 );
		expect( view.lines[ 0 ].content ).toBe( 'p0: a real log line' );
	} );
} );

describe( 'useLogViewerGraph — heartbeat slot bridge', () => {
	test( 'a `connected` envelope populates heartbeat.slot', async () => {
		installWire( { list_logs: oneLogReply() } );
		mountGraph();
		await act( async () => {} );
		FakeEventSource.last.dispatch(
			'connected',
			pack( connectedEnvelope( { slot: 5 } ) )
		);
		expect( Core.node( HEARTBEAT ).slot ).toBe( 5 );
	} );

	test( 'a `connected` envelope with no slot leaves heartbeat slot null', async () => {
		installWire( { list_logs: oneLogReply() } );
		mountGraph();
		await act( async () => {} );
		expectConsoleWarn(
			'ERROR: SseInNode: connected envelope missing or invalid SLOT'
		);
		FakeEventSource.last.dispatch(
			'connected',
			pack( connectedEnvelope( { slot: -1 } ) )
		);
		expect( Core.node( HEARTBEAT ).slot ).toBeNull();
	} );

	test( 'the Router TIMER drives heartbeat.fire (via notify_timer) so the slot keep-alive actually fires', async () => {
		// The fake transport answers no `success: true` body; the poke says so.
		expectConsoleWarn( '_heartbeat: ERROR: client heartbeat failed - ' );
		// The page link opens on a microtask; only the clock is faked.
		jest.useFakeTimers( { doNotFake: [ 'queueMicrotask' ] } );
		try {
			const wire = installWire( { list_logs: oneLogReply() } );
			mountGraph();
			// Arm the held Router's cadence on the fake clock it advances.
			Core.node( ROUTER ).setTimer( 1000 );
			await act( async () => {} ); // settle list_logs → EventSource opens
			act( () => {
				FakeEventSource.last.dispatch(
					'connected',
					pack( connectedEnvelope( { slot: 5 } ) )
				);
			} );
			wire.batches.length = 0; // ignore the initial list_logs batch
			// 1s Router TIMER x 5 = past the 5s base-Timer throttle. The
			// catalog poll rides the same ticks, so its reply publishes here.
			await act( async () => {
				jest.advanceTimersByTime( 5000 );
			} );
			expect( Core.node( HEARTBEAT ).lastFireTime ).toBeGreaterThan( 0 );
			const poke = wire.batches
				.flat()
				.find(
					( m ) => m && m[ VALUE ] && 'heartbeat' === m[ VALUE ].name
				);
			expect( poke ).toBeTruthy();
			expect( poke[ VALUE ].arguments ).toEqual( [ '5', LEASE_OWNER ] );
		} finally {
			jest.useRealTimers();
		}
	} );
} );

describe( 'useLogViewerGraph — teardown', () => {
	test( 'unmount tears down the page link + shared singletons + the backbone and closes the EventSource', async () => {
		installWire( { list_logs: oneLogReply() } );
		const { unmount } = mountGraph();
		await act( async () => {} );
		const es = FakeEventSource.last;
		unmount();
		expect( es.closed ).toBe( true );
		// The single-link owner tears down the shared _http/_heartbeat too.
		// Not the ROUTER: it is the page's heartbeat and is never removed.
		for ( const name of [ HTTP, HEARTBEAT, LINK, VIEW, INTERPRETER ] ) {
			expect( Core.node( name ) ).toBeNull();
		}
	} );
} );

describe( 'useLogViewerGraph — control callbacks', () => {
	test( 'selectLog re-subscribes the EventSource and selects in the view', async () => {
		installWire( { list_logs: oneLogReply() } );
		const { result } = mountGraph();
		await act( async () => {} );
		const before = FakeEventSource.last;
		act( () => result.current.selectLog( 'errors.p0' ) );
		await act( async () => {} );
		// Old EventSource closed, a new one opened with subscribe=errors.
		expect( before.closed ).toBe( true );
		expect( FakeEventSource.last ).not.toBe( before );
		expect( FakeEventSource.last.url ).toContain( 'subscribe=errors.p0' );
		// View reflects the selection.
		expect( Core.node( VIEW ).view.selected ).toBe( 'errors.p0' );
	} );

	test( 'setPaused toggles the view paused flag', async () => {
		installWire( { list_logs: oneLogReply() } );
		const { result } = mountGraph();
		await act( async () => {} );
		act( () => result.current.setPaused( true ) );
		expect( Core.node( VIEW ).view.paused ).toBe( true );
	} );

	test( 'clear() empties the ring through the view control, resetting the counter', async () => {
		installWire( { list_logs: oneLogReply() } );
		const { result } = mountGraph();
		await act( async () => {} );
		const env = newMessage();
		env[ TYPE ] = TM_BYTESTREAM;
		env[ KEY ] = 'p0';
		env[ FROM ] = 'firehose.p0';
		env[ VALUE ] = 'to be cleared';
		act( () => FakeEventSource.last.dispatch( 'msg', pack( env ) ) );
		const view = Core.node( VIEW );
		expect( view.lines ).toHaveLength( 1 );

		act( () => result.current.clear() );

		expect( view.lines ).toEqual( [] );
		// The whole reset, not just the rows a direct write would blank.
		expect( view.lineCounter ).toBe( 0 );
	} );

	test( 'seek re-subscribes the stream at the given positions seed', async () => {
		installWire( { list_logs: oneLogReply() } );
		const { result } = mountGraph();
		await act( async () => {} );
		const before = FakeEventSource.last;
		act( () =>
			result.current.seek( 'firehose.p0', {
				'firehose.p0': { segment: 5, offset: 0 },
			} )
		);
		await act( async () => {} );
		expect( before.closed ).toBe( true );
		const url = FakeEventSource.last.url;
		expect( url ).toContain( 'positions=' );
		const positions = JSON.parse(
			decodeURIComponent(
				url.split( 'positions=' )[ 1 ].split( '&' )[ 0 ]
			)
		);
		expect( positions ).toEqual( {
			'firehose.p0': { segment: 5, offset: 0 },
		} );
	} );

	test( 'a graphGeneration bump rebuilds the graph nodes fresh (backbone preserved)', async () => {
		// The overlay owns the backbone; this dashboard is a reused mount whose
		// spine.reinit is subscribed to graphGeneration. A bump (the real Reset
		// Graph trigger) rebuilds JUST its soft nodes, keeping the shared backbone.
		mountExospine();
		installWire( { list_logs: oneLogReply() } );
		mountGraph();
		await act( async () => {} );
		const firstView = Core.node( VIEW );
		const firstHttp = Core.node( HTTP );
		const backbone = Core.node( INTERPRETER );
		expect( firstView ).not.toBeNull();

		await act( async () => {
			Core.bumpGraphGeneration();
		} );

		// Soft nodes rebuild fresh; the backbone (with _http) survives.
		expect( Core.node( VIEW ) ).not.toBe( firstView );
		expect( Core.node( HTTP ) ).toBe( firstHttp );
		expect( Core.node( VIEW ).sink ).toBe( Core.node( INTERPRETER ) );
		expect( Core.node( INTERPRETER ) ).toBe( backbone );
	} );

	test( 'a graphGeneration bump re-renders the consumer so useNodeField re-subscribes to the fresh view', async () => {
		mountExospine();
		installWire( { list_logs: oneLogReply() } );
		const { result } = renderHook( () => {
			const graph = useLogViewerGraph();
			const view = useNodeField( VIEW, isLogViewerViewNode, 'view' );
			return { graph, view };
		} );
		await act( async () => {} );
		const firstView = Core.node( VIEW );

		await act( async () => {
			Core.bumpGraphGeneration();
		} );
		const freshView = Core.node( VIEW );
		expect( freshView ).not.toBe( firstView );

		// Fresh view publishes; the consumer must observe it (proving rebind).
		await act( async () => {
			freshView.setField( 'view', { selected: 'sentinel' } );
		} );
		expect( result.current.view ).toEqual( { selected: 'sentinel' } );
	} );

	test( 'Reset Graph re-establishes the catalog and re-opens the stream', async () => {
		// The rebuild mints a FRESH view with logs=[] / selected='', so without a
		// re-fetch the picker stays blank until a page reload.
		mountExospine();
		installWire( { list_logs: oneLogReply() } );
		mountGraph();
		await act( async () => {} );
		expect( Core.node( VIEW ).selected ).toBe( 'firehose.p0' );
		const before = FakeEventSource.instances.length;

		await act( async () => {
			Core.bumpGraphGeneration();
		} );

		const fresh = Core.node( VIEW );
		expect( fresh.logs ).toEqual( oneLogReply() );
		expect( fresh.selected ).toBe( 'firehose.p0' );
		expect( FakeEventSource.instances.length ).toBeGreaterThan( before );
		expect( FakeEventSource.last.url ).toContain( 'subscribe=firehose.p0' );
	} );
} );

describe( 'useLogViewerGraph — visibility-gated streaming', () => {
	// Other suites assume a visible tab; reset after each visibility test.
	afterEach( () => setVisibility( 'visible' ) );

	test( 'closes the EventSource when the tab is hidden', async () => {
		installWire( { list_logs: oneLogReply() } );
		mountGraph();
		await act( async () => {} );
		const open = FakeEventSource.last;
		expect( open.closed ).toBe( false );
		await setVisibility( 'hidden' );
		expect( open.closed ).toBe( true );
	} );

	test( 'reopens on the selected log when the tab becomes visible again', async () => {
		installWire( { list_logs: oneLogReply() } );
		mountGraph();
		await act( async () => {} );
		await setVisibility( 'hidden' );
		const before = FakeEventSource.instances.length;
		await setVisibility( 'visible' );
		expect( FakeEventSource.instances.length ).toBe( before + 1 );
		expect( FakeEventSource.last.url ).toContain( 'subscribe=firehose.p0' );
	} );

	test( 'resumes from the last streamed offset on refocus (reopen carries &positions=), not a blind tail', async () => {
		installWire( { list_logs: oneLogReply() } );
		mountGraph();
		await act( async () => {} );
		// Server stamps segment:offset in ID + partition dir in FROM.
		const env = newMessage();
		env[ TYPE ] = TM_BYTESTREAM;
		env[ KEY ] = 'p0';
		env[ FROM ] = 'firehose.p0';
		env[ ID ] = '3:14200:90';
		env[ VALUE ] = 'a real log line';
		act( () => FakeEventSource.last.dispatch( 'msg', pack( env ) ) );
		// Hide → close; refocus must reopen SEEKING the last offset, not tail.
		await setVisibility( 'hidden' );
		await setVisibility( 'visible' );
		const url = FakeEventSource.last.url;
		expect( url ).toContain( 'positions=' );
		const positions = JSON.parse(
			decodeURIComponent(
				url.split( 'positions=' )[ 1 ].split( '&' )[ 0 ]
			)
		);
		expect( positions ).toEqual( {
			'firehose.p0': { segment: 3, offset: 14200 + 90 },
		} );
	} );
} );

describe( 'useLogViewerGraph — pause disconnects / play resumes', () => {
	afterEach( () => setVisibility( 'visible' ) );

	test( 'setPaused(true) closes the EventSource (frees the server slot), not just the view flag', async () => {
		installWire( { list_logs: oneLogReply() } );
		const { result } = mountGraph();
		await act( async () => {} );
		const open = FakeEventSource.last;
		expect( open.closed ).toBe( false );
		act( () => result.current.setPaused( true ) );
		await act( async () => {} );
		expect( open.closed ).toBe( true );
		// The view flag is still published for the button + empty-state label.
		expect( Core.node( VIEW ).view.paused ).toBe( true );
	} );

	test( 'setPaused(false) resumes at the paused offset (reopen carries &positions=), not a blind tail', async () => {
		installWire( { list_logs: oneLogReply() } );
		const { result } = mountGraph();
		await act( async () => {} );
		// A streamed record stamps segment:offset in ID + partition dir in FROM.
		const env = newMessage();
		env[ TYPE ] = TM_BYTESTREAM;
		env[ KEY ] = 'p0';
		env[ FROM ] = 'firehose.p0';
		env[ ID ] = '7:2200:40';
		env[ VALUE ] = 'a real log line';
		act( () => FakeEventSource.last.dispatch( 'msg', pack( env ) ) );
		act( () => result.current.setPaused( true ) );
		await act( async () => {} );
		const before = FakeEventSource.instances.length;
		act( () => result.current.setPaused( false ) );
		await act( async () => {} );
		// A fresh EventSource opened, seeking the exact next record boundary.
		expect( FakeEventSource.instances.length ).toBe( before + 1 );
		const url = FakeEventSource.last.url;
		expect( url ).toContain( 'positions=' );
		const positions = JSON.parse(
			decodeURIComponent(
				url.split( 'positions=' )[ 1 ].split( '&' )[ 0 ]
			)
		);
		expect( positions ).toEqual( {
			'firehose.p0': { segment: 7, offset: 2200 + 40 },
		} );
	} );

	test( 'step while paused fetches ONE record over /command — the stream stays offline', async () => {
		// Server-stamped by the ephemeral Consumer: FROM + ID breadcrumb.
		const stepped = newMessage();
		stepped[ TYPE ] = TM_BYTESTREAM;
		stepped[ FROM ] = 'firehose.p0';
		stepped[ ID ] = '7:120:30';
		stepped[ VALUE ] = 'stepped one';
		const payload = {
			list_logs: oneLogReply(),
			read_message: {
				message: [ ...stepped ],
				cursor: { segment: 7, offset: 150 },
				at_eof: false,
			},
		};
		const wire = installWire( payload );
		const { result } = mountGraph();
		await act( async () => {} );
		// A live frame seeds the resume cursor, then pause closes the stream.
		const env = newMessage();
		env[ TYPE ] = TM_BYTESTREAM;
		env[ KEY ] = '';
		env[ FROM ] = 'firehose.p0';
		env[ ID ] = '7:100:20';
		env[ VALUE ] = 'seen live';
		act( () => FakeEventSource.last.dispatch( 'msg', pack( env ) ) );
		act( () => result.current.setPaused( true ) );

		const esCount = FakeEventSource.instances.length;
		act( () => result.current.step() );

		// The read rides the router tick, so the record is a wait away.
		const view = Core.node( VIEW );
		await waitFor(
			() => expect( view.lines[ 0 ]?.content ).toBe( 'stepped one' ),
			{ timeout: 6000 }
		);
		// No stream opened; the record rode the command channel.
		expect( FakeEventSource.instances.length ).toBe( esCount );
		const cmd = wire.batches
			.flat()
			.find( ( m ) => 'read_message' === m[ VALUE ]?.name );
		expect( cmd[ VALUE ].arguments ).toEqual( [ 'firehose.p0', '7:120' ] );
		// Stamped like a streamed frame: the FROM names the log it came from.
		expect( view.lines[ 0 ].from ).toBe( 'firehose.p0' );

		// The SECOND step asks for offset + length — the next record.
		payload.read_message = {
			message: [ ...stepped ],
			cursor: { segment: 7, offset: 160 },
			at_eof: false,
		};
		act( () => result.current.step() );
		await waitFor(
			() =>
				expect(
					wire.batches
						.flat()
						.filter( ( m ) => 'read_message' === m[ VALUE ]?.name )
				).toHaveLength( 2 ),
			{ timeout: 6000 }
		);
		const cmds = wire.batches
			.flat()
			.filter( ( m ) => 'read_message' === m[ VALUE ]?.name );
		expect( cmds[ 1 ][ VALUE ].arguments ).toEqual( [
			'firehose.p0',
			'7:150',
		] );
	}, 20000 );

	test( 'step while LIVE is a no-op (paused-only control)', async () => {
		installWire( { list_logs: oneLogReply() } );
		const { result } = mountGraph();
		await act( async () => {} );
		const before = FakeEventSource.instances.length;
		act( () => result.current.step() );
		expect( FakeEventSource.instances.length ).toBe( before );
	} );

	test( 'a user pause outranks a visibility refocus: pause → hide → refocus stays CLOSED (no auto-resume)', async () => {
		installWire( { list_logs: oneLogReply() } );
		const { result } = mountGraph();
		await act( async () => {} );
		const open = FakeEventSource.last;
		act( () => result.current.setPaused( true ) );
		await act( async () => {} );
		expect( open.closed ).toBe( true );
		const afterPause = FakeEventSource.instances.length;
		// Hiding then refocusing the tab must NOT reopen a user-paused stream.
		await setVisibility( 'hidden' );
		await setVisibility( 'visible' );
		expect( FakeEventSource.instances.length ).toBe( afterPause );
		expect( FakeEventSource.last.closed ).toBe( true );
	} );

	test( 'reinit while paused re-publishes paused:true and does NOT reopen the stream', async () => {
		mountExospine();
		installWire( { list_logs: oneLogReply() } );
		const { result } = mountGraph();
		await act( async () => {} );
		act( () => result.current.setPaused( true ) );
		const afterPause = FakeEventSource.instances.length;
		await act( async () => {
			Core.bumpGraphGeneration();
		} );
		// The rebuilt view defaults paused:false; the hook re-applies the pause.
		expect( Core.node( VIEW ).view.paused ).toBe( true );
		// And no fresh EventSource opened for the rebuilt-while-paused graph.
		expect( FakeEventSource.instances.length ).toBe( afterPause );
	} );

	const twoLogReply = () => [
		{ key: 'firehose.p0', label: 'firehose.p0' },
		{ key: 'errors.p0', label: 'errors.p0' },
	];

	test( 'selectLog while paused does NOT reopen the stream (stays closed, slot stays freed)', async () => {
		installWire( { list_logs: twoLogReply() } );
		const { result } = mountGraph();
		await act( async () => {} );
		act( () => result.current.setPaused( true ) );
		await act( async () => {} );
		const closed = FakeEventSource.last;
		const count = FakeEventSource.instances.length;
		act( () => result.current.selectLog( 'errors.p0' ) );
		await act( async () => {} );
		// The dropdown change must NOT revive the EventSource while paused.
		expect( FakeEventSource.instances.length ).toBe( count );
		expect( closed.closed ).toBe( true );
		// But the new selection is recorded for Play.
		expect( Core.node( VIEW ).view.selected ).toBe( 'errors.p0' );
	} );

	test( 'Play after a paused selectLog opens the NEW selection (tail, no stale offset)', async () => {
		installWire( { list_logs: twoLogReply() } );
		const { result } = mountGraph();
		await act( async () => {} );
		// Stream firehose.p0 so a stale resume offset exists for the OLD dir.
		const env = newMessage();
		env[ TYPE ] = TM_BYTESTREAM;
		env[ KEY ] = 'p0';
		env[ FROM ] = 'firehose.p0';
		env[ ID ] = '2:100:20';
		env[ VALUE ] = 'old line';
		act( () => FakeEventSource.last.dispatch( 'msg', pack( env ) ) );
		act( () => result.current.setPaused( true ) );
		act( () => result.current.selectLog( 'errors.p0' ) );
		await act( async () => {} );
		const before = FakeEventSource.instances.length;
		act( () => result.current.setPaused( false ) );
		await act( async () => {} );
		expect( FakeEventSource.instances.length ).toBe( before + 1 );
		const url = FakeEventSource.last.url;
		expect( url ).toContain( 'subscribe=errors.p0' );
		// A fresh selection tails — the OLD dir's resume offset must not leak in.
		expect(
			JSON.parse( decodeURIComponent( url.split( 'positions=' )[ 1 ] ) )
		).toEqual( { 'errors.p0': SEEK_END } );
	} );

	test( 'seek while paused does NOT reopen the stream', async () => {
		installWire( { list_logs: oneLogReply() } );
		const { result } = mountGraph();
		await act( async () => {} );
		act( () => result.current.setPaused( true ) );
		await act( async () => {} );
		const count = FakeEventSource.instances.length;
		act( () =>
			result.current.seek(
				'firehose.p0',
				{ 'firehose.p0': { segment: 5, offset: 0 } },
				{ segments: [ { id: 5, size: 200 } ] }
			)
		);
		await act( async () => {} );
		expect( FakeEventSource.instances.length ).toBe( count );
	} );

	test( 'Play after a paused seek replays that segment and the tracker flips at the boundary', async () => {
		installWire( { list_logs: oneLogReply() } );
		const { result } = mountGraph();
		await act( async () => {} );
		act( () => result.current.setPaused( true ) );
		act( () =>
			result.current.seek(
				'firehose.p0',
				{ 'firehose.p0': { segment: 5, offset: 0 } },
				{ segments: [ { id: 5, size: 200 } ] }
			)
		);
		// The seek control still drove the view into replay while paused.
		expect( Core.node( VIEW ).mode ).toBe( 'replay' );
		act( () => result.current.setPaused( false ) );
		await act( async () => {} );
		// The reopened stream replays the seeked segment, not a stale offset.
		const url = FakeEventSource.last.url;
		const positions = JSON.parse(
			decodeURIComponent(
				url.split( 'positions=' )[ 1 ].split( '&' )[ 0 ]
			)
		);
		expect( positions ).toEqual( {
			'firehose.p0': { segment: 5, offset: 0 },
		} );
		// A replayed record reaching the boundary flips Replay → Live.
		const caughtUp = newMessage();
		caughtUp[ TYPE ] = TM_BYTESTREAM;
		caughtUp[ KEY ] = 'p0';
		caughtUp[ FROM ] = 'firehose.p0';
		caughtUp[ ID ] = '5:300:50';
		caughtUp[ VALUE ] = 'caught up';
		act( () => FakeEventSource.last.dispatch( 'msg', pack( caughtUp ) ) );
		expect( Core.node( VIEW ).mode ).toBe( 'live' );
	} );
} );
