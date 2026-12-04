/**
 * useStreamGraph tests — the whole life of a streaming dashboard's graph: the
 * two nodes it declares, `<prefix>:stream` and `<prefix>:view`, the riding of
 * the page's `_stream`, the pause/visibility gate that decides when the
 * stream is open, the recorded target every reopen goes through, and the paused
 * single-step read composed on top of it.
 *
 * The seam is the page link's EventSource, so the graph builds for real and
 * what was asked of the stream is read off the fake it opened. The link opens
 * once per tick, so a test flushes the microtask before it reads the fake.
 */

import { renderHook, act, waitFor } from '@testing-library/react';
import {
	Core,
	Node,
	VALUE,
	TM_STRUCT,
	RemoteLinkNode,
	SseInNode,
	mountExospine,
} from '@newspack-nodes/runtime';
import { installFakeCommandWire } from '@newspack-nodes/shared/test-utils/fakeCommandWire';
import { useStreamGraph, useSteppedRead } from '../useStreamGraph';

let mockPageVisible = true;
jest.mock( '@newspack-nodes/shared/hooks/usePageVisibility', () => ( {
	__esModule: true,
	default: () => mockPageVisible,
} ) );

class FakeEventSource {
	constructor( url ) {
		this.url = url;
		this.listeners = {};
		this.closed = false;
		FakeEventSource.instances.push( this );
	}
	addEventListener( name, cb ) {
		( this.listeners[ name ] ||= [] ).push( cb );
	}
	close() {
		this.closed = true;
	}
}

// A view of the shape the hook mounts: it declares the origin it trusts.
class ProbeViewNode extends Node {
	constructor() {
		super();
		this.controlFrom = '';
		this.maxLines = 0;
		this.taken = [];
	}
	fill( message ) {
		this.taken.push( message );
	}
}

const PREFIX = 'zed';
const LINK = '_stream';
const TEE = 'zed:stream';
const VIEW = 'zed:view';
const SUBSCRIBE = 'quux.p7';

let replyFor;

beforeEach( () => {
	mockPageVisible = true;
	Core.reset();
	FakeEventSource.instances = [];
	global.EventSource = FakeEventSource;
	window.NewspackNodesData = { restUrl: '/wp-json/', nonce: 'NONCE' };
	replyFor = jest.fn( () => null );
	installFakeCommandWire( ( m ) => replyFor( m ) );
} );

function mount( overrides = {} ) {
	return renderHook( () =>
		useStreamGraph( {
			prefix: PREFIX,
			subscribe: SUBSCRIBE,
			viewClass: ProbeViewNode,
			...overrides,
		} )
	);
}

/** The URL of the most recently opened stream. */
const opened = () =>
	FakeEventSource.instances[ FakeEventSource.instances.length - 1 ]?.url ??
	'';

/** Let the page link open what this tick asked of it. */
const flush = () => act( async () => {} );

/**
 * Watch how the graph rides the page link. The SseIn re-states its own tracked
 * offset either way, so only the link's calls say which decision was taken.
 *
 * @return {Object} The link, with `attachView`, `parkView`, `detachView`
 *   and `forget` spied.
 */
function spyOnStream() {
	const link = Core.node( LINK );
	jest.spyOn( link, 'attachView' );
	jest.spyOn( link, 'parkView' );
	jest.spyOn( link, 'detachView' );
	jest.spyOn( link, 'forget' );
	return link;
}

/**
 * The source the link declares for one subscription, aimed at its Tee.
 *
 * @param {string} sub The subscription.
 * @return {{stamp:string,target:string}} Its record on the link.
 */
const sourceOf = ( sub ) => ( { stamp: sub, target: `${ LINK }:${ sub }` } );

/**
 * This graph's view on one subscription, as the link parks it.
 *
 * @param {string} sub The subscription.
 * @return {{stamp:string,target:string}} Its record on the link.
 */
const viewOf = ( sub ) => ( { stamp: sub, target: TEE } );

/**
 * The views on one stamp's Tee.
 *
 * @param {string} sub The subscription.
 * @return {string[]} The Tee's targets.
 */
const viewsOn = ( sub ) => Core.node( `${ LINK }:${ sub }` ).target;

/**
 * The seeks the spied `attachView` carried, in call order.
 *
 * @param {Object} link The page link, its `attachView` spied.
 * @return {Array} Each call's positions argument.
 */
const seeksAdded = ( link ) =>
	link.attachView.mock.calls.map( ( [ , , positions ] ) => positions );

describe( 'the declared graph', () => {
	test( 'builds stream → view and rides the page link with its subscription', async () => {
		mount();
		await flush();
		expect( Core.node( 'zed:link' ) ).toBeNull();
		expect( Core.node( TEE ).target ).toEqual( [ VIEW ] );
		expect( Core.node( VIEW ) ).toBeInstanceOf( ProbeViewNode );
		expect( Core.node( VIEW ).controlFrom ).toBe( VIEW );
		expect( Core.node( LINK ).sources ).toEqual( [
			sourceOf( SUBSCRIBE ),
		] );
		expect( viewsOn( SUBSCRIBE ) ).toEqual( [ TEE ] );
		expect( opened() ).toContain( `subscribe=${ SUBSCRIBE }` );
	} );

	test( 'hands back the group it was given on its handle', () => {
		const { result } = mount( { group: 'heron-5512' } );
		expect( result.current.group ).toBe( 'heron-5512' );
	} );

	test( 'a link carries no endpoint override', () => {
		mount( {} );
		expect( 'endpoint' in Core.node( LINK ) ).toBe( false );
	} );

	test( 'maxEntries caps the view ring', () => {
		mount( { maxEntries: 137 } );
		expect( Core.node( VIEW ).maxLines ).toBe( 137 );
	} );

	test( 'the view keeps its own cap unless one is declared', () => {
		mount();
		expect( Core.node( VIEW ).maxLines ).toBe( 0 );
	} );

	test( 'the page link publishes the stream’s skipped lines by stamp', async () => {
		mount();
		await flush();
		const frame = JSON.stringify( [
			64,
			0,
			'_stream',
			'',
			'',
			'unparseable_lines',
			`COUNT 9 COUNTS ${ SUBSCRIBE }=6,other.p2=3`,
		] );
		act( () =>
			FakeEventSource.instances
				.at( -1 )
				.listeners.unparseable_lines.forEach( ( cb ) =>
					cb( { data: frame } )
				)
		);
		expect( Core.node( LINK ).unparseableByStamp ).toEqual( {
			[ SUBSCRIBE ]: 6,
			'other.p2': 3,
		} );
	} );

	test( 'opens the stream at mount', async () => {
		mount();
		await flush();
		expect( opened() ).toContain( SUBSCRIBE );
	} );

	test( 'an OMITTED subscription reads the same as an absent one', async () => {
		const { result } = renderHook( () =>
			useStreamGraph( { prefix: PREFIX, viewClass: ProbeViewNode } )
		);
		await flush();
		expect( FakeEventSource.instances ).toHaveLength( 0 );
		act( () => result.current.resubscribe( [ 'other.p3' ], null ) );
		await flush();
		expect( opened() ).toContain( 'other.p3' );
	} );

	test( 'without a declared subscription it opens nothing until one is named', async () => {
		const { result } = mount( { subscribe: null } );
		await flush();
		expect( FakeEventSource.instances ).toHaveLength( 0 );
		act( () => result.current.resubscribe( [ 'other.p3' ], null ) );
		await flush();
		expect( opened() ).toContain( 'other.p3' );
	} );

	// A rebuild is Reset Graph: the soft nodes go and come back, and the stream
	// must come back with them — including after a selection has been delivered.
	test( 'a rebuild reopens the stream it had delivered a target to', async () => {
		const { result } = mount( { subscribe: null } );
		act( () => result.current.resubscribe( [ 'a.p1' ], null ) );
		await flush();
		expect( FakeEventSource.instances ).toHaveLength( 1 );
		act( () => Core.bumpGraphGeneration() );
		await flush();
		expect( FakeEventSource.instances ).toHaveLength( 2 );
		expect( opened() ).toContain( 'a.p1' );
	} );

	const seededAt = () =>
		JSON.parse(
			new URL( opened(), 'https://x.test' ).searchParams.get(
				'positions'
			)
		);

	test( 'a Reset Graph rebuild states the declared seed again', async () => {
		mount( { openAt: { [ SUBSCRIBE ]: { segment: 4, offset: 77 } } } );
		await flush();
		act( () => Core.bumpGraphGeneration() );
		await flush();
		expect( FakeEventSource.instances ).toHaveLength( 2 );
		expect( seededAt() ).toEqual( {
			[ SUBSCRIBE ]: { segment: 4, offset: 77 },
		} );
	} );

	test( 'a reinit under another owner states the declared seed again', async () => {
		const owner = mountExospine( () => {} );
		mount( { openAt: { [ SUBSCRIBE ]: { segment: 9, offset: 31 } } } );
		await flush();
		act( () => Core.bumpGraphGeneration() );
		await flush();
		expect( Core.node( TEE ) ).toBeTruthy();
		expect( seededAt() ).toEqual( {
			[ SUBSCRIBE ]: { segment: 9, offset: 31 },
		} );
		owner.teardown();
	} );

	test( 'an openAt of null tails, as the link reads null', async () => {
		const attachView = jest.spyOn( RemoteLinkNode.prototype, 'attachView' );
		try {
			mount( { openAt: null } );
			await flush();
			expect( attachView ).toHaveBeenCalledWith( SUBSCRIBE, TEE, null );
		} finally {
			attachView.mockRestore();
		}
	} );

	test( 'teardown removes and forgets the graph’s sources and leaves the page link standing', async () => {
		const owner = mountExospine( () => {} );
		const { unmount } = mount();
		await flush();
		const link = spyOnStream();
		const stream = FakeEventSource.instances.at( -1 );
		act( () => unmount() );
		await flush();
		expect( link.detachView ).toHaveBeenCalledWith( SUBSCRIBE, TEE );
		expect( link.forget ).toHaveBeenCalledWith( [ SUBSCRIBE ] );
		expect( Core.node( LINK ) ).toBe( link );
		expect( link.sources ).toEqual( [] );
		expect( stream.closed ).toBe( true );
		owner.teardown();
	} );

	test( 'a tab mounted after `rm _stream` unmounts whole, its Tee and view gone', async () => {
		const owner = mountExospine( () => {} );
		Core.node( LINK ).removeNode();
		const { unmount } = mount( { prefix: 'kestrel-4417' } );
		await flush();
		expect( Core.node( 'kestrel-4417:view' ) ).not.toBeNull();
		act( () => unmount() );
		expect( Core.node( 'kestrel-4417:stream' ) ).toBeNull();
		expect( Core.node( 'kestrel-4417:view' ) ).toBeNull();
		owner.teardown();
	} );
} );

describe( 'the gate', () => {
	test( 'a hidden page parks the graph’s sources, closing its stream', async () => {
		const { rerender } = mount();
		await flush();
		const link = spyOnStream();
		const es = FakeEventSource.instances[ 0 ];
		mockPageVisible = false;
		act( () => rerender() );
		await flush();
		expect( link.parkView ).toHaveBeenCalledWith( SUBSCRIBE, TEE );
		expect( link.parked ).toEqual( [ viewOf( SUBSCRIBE ) ] );
		expect( link.sources ).toEqual( [ sourceOf( SUBSCRIBE ) ] );
		expect( link.forget ).not.toHaveBeenCalled();
		expect( es.closed ).toBe( true );
	} );

	test( 'pause closes the stream and publishes the control', async () => {
		const { result } = mount();
		await flush();
		const es = FakeEventSource.instances[ 0 ];
		act( () => result.current.setPaused( true ) );
		await flush();
		expect( es.closed ).toBe( true );
		expect( Core.node( VIEW ).taken.pop()[ VALUE ] ).toEqual( {
			action: 'pause',
			paused: true,
		} );
	} );

	test( 'Play re-adds the sources without restating the seek it already read past', async () => {
		const { result } = mount( { subscribe: null } );
		act( () => result.current.resubscribe( [ 'a.p1' ], null ) );
		await flush();
		const link = spyOnStream();
		act( () => result.current.setPaused( true ) );
		act( () => result.current.setPaused( false ) );
		// A pause parks; Play states no seek, so it resumes where it read to.
		expect( link.parkView ).toHaveBeenCalledWith( 'a.p1', TEE );
		expect( link.forget ).not.toHaveBeenCalledWith( [ 'a.p1' ] );
		expect( link.attachView ).toHaveBeenLastCalledWith(
			'a.p1',
			TEE,
			undefined
		);
	} );

	test( 'a selection made while paused only records; Play applies it', async () => {
		const { result } = mount( { subscribe: null } );
		act( () => result.current.resubscribe( [ 'a.p1' ], null ) );
		act( () => result.current.setPaused( true ) );
		act( () => result.current.resubscribe( [ 'b.p2' ], null ) );
		await flush();
		expect( FakeEventSource.instances ).toHaveLength( 0 );
		act( () => result.current.setPaused( false ) );
		await flush();
		expect( opened() ).toContain( 'subscribe=b.p2' );
	} );

	test( 'an explicit seek is single-use: a later pause/play resumes live', async () => {
		const { result } = mount( { subscribe: null } );
		await flush();
		act( () => result.current.setPaused( true ) );
		act( () =>
			result.current.resubscribe( [ 'a.p1' ], { 'a.p1': 'start' } )
		);
		const link = spyOnStream();
		act( () => result.current.setPaused( false ) );
		expect( link.attachView ).toHaveBeenLastCalledWith( 'a.p1', TEE, {
			'a.p1': 'start',
		} );
		// The seek is spent; the next Play resumes the tail it reached.
		act( () => result.current.setPaused( true ) );
		act( () => result.current.setPaused( false ) );
		expect( seeksAdded( link ) ).toEqual( [
			{ 'a.p1': 'start' },
			undefined,
		] );
	} );

	test( 'a seek in the same tick as pause records instead of delivering', async () => {
		const { result } = mount( { subscribe: null } );
		act( () => {
			result.current.setPaused( true );
			result.current.resubscribe( [ 'a.p1' ], { 'a.p1': 'start' } );
		} );
		await flush();
		expect( FakeEventSource.instances ).toHaveLength( 0 );
	} );

	// Follow and a fresh pick both tail: null is the seek that names the end.
	test( 'resubscribe while active re-points the stream at once', async () => {
		const { result } = mount( { subscribe: null } );
		await flush();
		const link = spyOnStream();
		act( () => result.current.resubscribe( [ 'a.p1' ], null ) );
		expect( link.attachView ).toHaveBeenCalledWith( 'a.p1', TEE, null );
	} );

	// @longform The symmetric hole: play flips the gate refs synchronously, so
	// a same-tick seek delivers immediately and is marked consumed — the
	// isActive effect must NOT then re-deliver the consumed target at the live
	// resume position, silently overwriting the seek it just applied.
	test( 'play + a same-tick seek delivers once, at the seek', async () => {
		const { result } = mount( { subscribe: null } );
		act( () => result.current.setPaused( true ) );
		await flush();
		act( () => {
			result.current.setPaused( false );
			result.current.resubscribe( [ 'a.p1' ], {
				'a.p1': { segment: 2, offset: 0 },
			} );
		} );
		await flush();
		expect( FakeEventSource.instances ).toHaveLength( 1 );
		expect(
			JSON.parse(
				new URL( opened(), 'https://x.test' ).searchParams.get(
					'positions'
				)
			)
		).toEqual( { 'a.p1': { segment: 2, offset: 0 } } );
	} );

	test( 'clearOnOpen empties the view before every open', () => {
		const { result } = mount( { clearOnOpen: true } );
		const clears = () =>
			Core.node( VIEW ).taken.filter(
				( m ) => 'clear' === m[ VALUE ]?.action
			).length;
		expect( clears() ).toBe( 1 );
		act( () => result.current.setPaused( true ) );
		act( () => result.current.setPaused( false ) );
		// Rows that predate the gap are stale, on a reconnect as on a connect.
		expect( clears() ).toBe( 2 );
	} );

	test( 'without clearOnOpen it leaves the view alone', () => {
		mount();
		expect( Core.node( VIEW ).taken ).toEqual( [] );
	} );

	test( 'a seek moves the stream AND states the mode it moved into', () => {
		const { result } = mount( { subscribe: null } );
		const link = spyOnStream();
		act( () =>
			result.current.seek(
				'a.p1',
				{ 'a.p1': 'start' },
				{ segments: [ { id: 6, size: 4096 } ] }
			)
		);
		expect( link.attachView ).toHaveBeenCalledWith( 'a.p1', TEE, {
			'a.p1': 'start',
		} );
		// The boundary the replay catches up to rides the control.
		expect( Core.node( VIEW ).taken.pop()[ VALUE ] ).toMatchObject( {
			action: 'browse',
			segments: [ { id: 6, size: 4096 } ],
		} );
	} );

	test( 'a seek with no positions states the live tail', () => {
		const { result } = mount( { subscribe: null } );
		act( () => result.current.seek( 'a.p1', null ) );
		expect( Core.node( VIEW ).taken.pop()[ VALUE ] ).toEqual( {
			action: 'follow',
		} );
	} );

	test( "a filter term becomes the view's ingest gate", () => {
		const { result } = mount();
		act( () => result.current.setFilter( 'timeout' ) );
		expect( Core.node( VIEW ).taken.pop()[ VALUE ] ).toEqual( {
			action: 'filter',
			term: 'timeout',
		} );
	} );

	test( "clear runs the view's ONE reset", () => {
		const { result } = mount();
		act( () => result.current.clear() );
		expect( Core.node( VIEW ).taken.pop()[ VALUE ] ).toEqual( {
			action: 'clear',
		} );
	} );

	test( 'a re-pointed graph adds its new sources, then drops and forgets the old', async () => {
		const { result } = mount( { subscribe: null } );
		act( () => result.current.resubscribe( [ 'a.p1' ], null ) );
		await flush();
		const link = spyOnStream();
		act( () => result.current.resubscribe( [ 'b.p2' ], null ) );
		expect( link.attachView ).toHaveBeenCalledWith( 'b.p2', TEE, null );
		expect( link.detachView ).toHaveBeenLastCalledWith( 'a.p1', TEE );
		expect( link.forget ).toHaveBeenLastCalledWith( [ 'a.p1' ] );
		expect( link.sources ).toEqual( [ sourceOf( 'b.p2' ) ] );
	} );

	test( 'two tail seeks in one tick leave the second stated', async () => {
		const { result } = mount( { subscribe: null } );
		act( () => result.current.resubscribe( [ 'a.p1' ], null ) );
		await flush();
		const reseek = jest.spyOn( SseInNode.prototype, 'reseek' );
		act( () => {
			result.current.resubscribe( [ 'b.p2' ], null );
			result.current.resubscribe( [ 'c.p3' ], null );
		} );
		await flush();
		expect( reseek ).toHaveBeenCalledWith(
			expect.arrayContaining( [ 'c.p3' ] ),
			null
		);
		expect( opened() ).toContain( 'subscribe=c.p3' );
		reseek.mockRestore();
	} );

	test( 'a pick made while paused forgets what the graph rode once Play applies it', async () => {
		const { result } = mount( { subscribe: null } );
		act( () => result.current.resubscribe( [ 'a.p1' ], null ) );
		await flush();
		act( () => result.current.setPaused( true ) );
		act( () => result.current.resubscribe( [ 'b.p2' ], null ) );
		const link = spyOnStream();
		act( () => result.current.setPaused( false ) );
		expect( link.forget ).toHaveBeenCalledWith( [ 'a.p1' ] );
		expect( link.sources ).toEqual( [ sourceOf( 'b.p2' ) ] );
	} );

	test( 'a glob re-pointed onto one of its dirs opens that dir at the seek', async () => {
		const { result } = mount( { subscribe: 'errors.*' } );
		await flush();
		act( () =>
			result.current.seek(
				'errors.p3',
				{ 'errors.p3': { segment: 2, offset: 64 } },
				{ segments: [ { id: 2, size: 512 } ] }
			)
		);
		await flush();
		const url = new URL( opened(), 'https://x.test' );
		expect( url.searchParams.get( 'subscribe' ) ).toBe( 'errors.p3' );
		expect( JSON.parse( url.searchParams.get( 'positions' ) ) ).toEqual( {
			'errors.p3': { segment: 2, offset: 64 },
		} );
		expect( Core.node( LINK ).sources ).toEqual( [
			sourceOf( 'errors.p3' ),
		] );
	} );

	test( 'a glob narrowed onto one dir forgets the places and counts of its others', async () => {
		const { result } = mount( { subscribe: 'errors.*' } );
		await flush();
		const es = FakeEventSource.instances.at( -1 );
		const record = ( from, id ) =>
			JSON.stringify( [ TM_STRUCT, 0, from, '', id, '', { from } ] );
		act( () => {
			es.listeners.msg.forEach( ( cb ) =>
				cb( { data: record( 'errors.p3/x', '4:100:20' ) } )
			);
			es.listeners.msg.forEach( ( cb ) =>
				cb( { data: record( 'errors.p5/x', '9:300:30' ) } )
			);
			es.listeners.unparseable_lines.forEach( ( cb ) =>
				cb( {
					data: JSON.stringify( [
						64,
						0,
						'_stream',
						'',
						'',
						'unparseable_lines',
						'COUNT 11 COUNTS errors.p3=4,errors.p5=7',
					] ),
				} )
			);
		} );
		act( () => result.current.resubscribe( [ 'errors.p3' ], null ) );
		await flush();
		const link = Core.node( LINK );
		// The tail drops errors.p3's place; forget drops errors.p5's.
		expect( link.sseIn.places() ).toEqual( [] );
		expect( link.unparseableByStamp ).toEqual( { 'errors.p3': 4 } );
		expect( link.sources ).toEqual( [ sourceOf( 'errors.p3' ) ] );
	} );

	test( 'a redundant re-render while streaming does NOT reopen', async () => {
		const { rerender } = mount();
		await flush();
		expect( FakeEventSource.instances ).toHaveLength( 1 );
		act( () => rerender() );
		await flush();
		expect( FakeEventSource.instances ).toHaveLength( 1 );
	} );
} );

describe( 'one connection per page', () => {
	const declare = ( prefix, subscribe ) => ( {
		prefix,
		subscribe,
		viewClass: ProbeViewNode,
		openAt: { [ subscribe ]: 0 },
	} );
	const mountOne = ( prefix, subscribe ) =>
		renderHook( () => useStreamGraph( declare( prefix, subscribe ) ) );
	const mountTwo = ( wrapper ) =>
		renderHook(
			() => ( {
				jobs: useStreamGraph( declare( 'jobs', 'jobstats.p0' ) ),
				backlog: useStreamGraph(
					declare( 'backlog', 'topicprobe.p0' )
				),
			} ),
			{ wrapper }
		);
	const subscribed = () =>
		new URL( opened(), 'https://x.test' ).searchParams.get( 'subscribe' );

	test( 'two graphs on one page open ONE stream carrying both', async () => {
		mountTwo();
		await flush();
		expect( FakeEventSource.instances ).toHaveLength( 1 );
		expect( subscribed() ).toBe( 'jobstats.p0,topicprobe.p0' );
	} );

	test( 'three mounts in one tick open one connection', async () => {
		mountOne( 'jobs', 'jobstats.p0' );
		mountOne( 'backlog', 'topicprobe.p0' );
		mountOne( 'tables', 'tablestats.p0' );
		await flush();
		expect( FakeEventSource.instances ).toHaveLength( 1 );
		expect( subscribed() ).toBe(
			'jobstats.p0,tablestats.p0,topicprobe.p0'
		);
	} );

	test( 'unmounting one graph reopens with the other alone', async () => {
		mountOne( 'jobs', 'jobstats.p0' );
		const backlog = mountOne( 'backlog', 'topicprobe.p0' );
		await flush();
		act( () => backlog.unmount() );
		await flush();
		expect( FakeEventSource.instances ).toHaveLength( 2 );
		expect( FakeEventSource.instances[ 0 ].closed ).toBe( true );
		expect( subscribed() ).toBe( 'jobstats.p0' );
	} );

	// The first graph to mount owns the backbone; its leaving must not take
	// the page's stream from the graph that stays.
	test( 'the backbone owner unmounting reopens with the other alone', async () => {
		const jobs = mountOne( 'jobs', 'jobstats.p0' );
		mountOne( 'backlog', 'topicprobe.p0' );
		await flush();
		const before = FakeEventSource.instances.length;
		act( () => jobs.unmount() );
		await flush();
		expect( FakeEventSource.instances.length - before ).toBe( 1 );
		expect( subscribed() ).toBe( 'topicprobe.p0' );
		const record = [
			TM_STRUCT,
			0,
			'topicprobe.p0/probe',
			'',
			'7:40:12',
			'',
			{ seen: 'owner-gone-5521' },
		];
		act( () =>
			FakeEventSource.instances
				.at( -1 )
				.listeners.msg.forEach( ( cb ) =>
					cb( { data: JSON.stringify( record ) } )
				)
		);
		expect(
			Core.node( 'backlog:view' ).taken.map( ( m ) => m[ VALUE ] )
		).toContainEqual( { seen: 'owner-gone-5521' } );
	} );

	test( 'a pause and an unmount in one commit reopen once', async () => {
		const jobs = mountOne( 'jobs', 'jobstats.p0' );
		mountOne( 'backlog', 'topicprobe.p0' );
		const tables = mountOne( 'tables', 'tablestats.p0' );
		await flush();
		const before = FakeEventSource.instances.length;
		act( () => {
			jobs.result.current.setPaused( true );
			tables.unmount();
		} );
		await flush();
		expect( FakeEventSource.instances.length - before ).toBe( 1 );
		expect( subscribed() ).toBe( 'topicprobe.p0' );
		// The paused graph's stamp keeps its source, aimed at an empty Tee.
		expect( Core.node( LINK ).sources ).toEqual( [
			sourceOf( 'jobstats.p0' ),
			sourceOf( 'topicprobe.p0' ),
		] );
		expect( viewsOn( 'jobstats.p0' ) ).toEqual( [] );
		expect( viewsOn( 'topicprobe.p0' ) ).toEqual( [ 'backlog:stream' ] );
		expect( Core.node( '_stream:tablestats.p0' ) ).toBeNull();
	} );

	// Follow states no seed, so a second follower joins the stream the first
	// opened instead of asking to move it.
	test( 'two following graphs on one stamp both ride it', async () => {
		const follow = ( prefix ) =>
			renderHook( () =>
				useStreamGraph( {
					prefix,
					subscribe: 'jobstats.p0',
					viewClass: ProbeViewNode,
				} )
			);
		follow( 'jobs' );
		follow( 'ledger' );
		await flush();
		expect( FakeEventSource.instances ).toHaveLength( 1 );
		expect( Core.node( LINK ).sources ).toEqual( [
			sourceOf( 'jobstats.p0' ),
		] );
		expect( viewsOn( 'jobstats.p0' ) ).toEqual( [
			'jobs:stream',
			'ledger:stream',
		] );
	} );

	describe( 'a seek the link refuses', () => {
		const follow = ( prefix ) =>
			renderHook( () =>
				useStreamGraph( {
					prefix,
					subscribe: 'jobstats.p0',
					viewClass: ProbeViewNode,
				} )
			);
		const asked = { 'jobstats.p0': { segment: 2, offset: 40 } };
		const refuse = ( graph ) =>
			expect( () =>
				act( () =>
					graph.result.current.resubscribe( [ 'jobstats.p0' ], asked )
				)
			).toThrow( 'ledger:stream cannot seek jobstats.p0' );

		test( 'leaves the target that is riding in targetRef', async () => {
			follow( 'jobs' );
			const ledger = follow( 'ledger' );
			await flush();
			refuse( ledger );
			expect( ledger.result.current.targetRef.current ).toEqual( {
				subscribe: [ 'jobstats.p0' ],
			} );
		} );

		test( 'is not replayed by a pause and a play', async () => {
			follow( 'jobs' );
			const ledger = follow( 'ledger' );
			await flush();
			refuse( ledger );
			expect( () => {
				act( () => ledger.result.current.setPaused( true ) );
				act( () => ledger.result.current.setPaused( false ) );
			} ).not.toThrow();
			await flush();
			expect( viewsOn( 'jobstats.p0' ) ).toContain( 'ledger:stream' );
		} );

		const refuseSecond = ( result ) =>
			expect( () =>
				act( () =>
					result.current.resubscribe(
						[ 'jobstats.p0', 'heron.p2' ],
						null
					)
				)
			).toThrow(
				`${ TEE } cannot seek heron.p2, which other-8810:stream is streaming`
			);

		test( 'refused on its second stamp, leaves views, parked and their order as they were', async () => {
			const { result } = mount( { subscribe: 'jobstats.p0' } );
			await flush();
			const link = Core.node( LINK );
			link.attachView( 'alpha.p1', 'other-3307:stream' );
			link.attachView( 'heron.p2', 'other-8810:stream' );
			link.parkView( 'jobstats.p0', TEE );
			link.attachView( 'omega.p9', 'other-5521:stream', {
				'omega.p9': { segment: 3, offset: 11 },
			} );
			const sources = [ ...link.sources ];
			const views = () =>
				[ ...link.tees ].map( ( [ stamp, tee ] ) => [
					stamp,
					[ ...tee.target ],
				] );
			const before = views();
			const parked = [ ...link.parked ];
			const seeks = [ ...link._seeks ];

			refuseSecond( result );
			expect( link.sources ).toEqual( sources );
			expect( views() ).toEqual( before );
			expect( link.parked ).toEqual( parked );
			expect( link.parked ).toEqual( [ viewOf( 'jobstats.p0' ) ] );
			expect( [ ...link._seeks ] ).toEqual( seeks );
		} );

		test( 'refused on its second stamp, keeps the seek an earlier ride this tick left', async () => {
			const { result } = mount( { subscribe: 'jobstats.p0' } );
			await flush();
			const link = Core.node( LINK );
			link.attachView( 'heron.p2', 'other-8810:stream' );
			const earlier = { 'jobstats.p0': { segment: 12, offset: 905 } };
			act( () =>
				result.current.resubscribe( [ 'jobstats.p0' ], earlier )
			);

			refuseSecond( result );
			expect( link._seeks.get( TEE ) ).toEqual( {
				subscribe: [ 'jobstats.p0' ],
				positions: earlier,
			} );
			await flush();
			const url = new URL( opened(), 'https://x.test' );
			expect( JSON.parse( url.searchParams.get( 'positions' ) ) ).toEqual(
				expect.objectContaining( earlier )
			);
		} );
	} );

	const deliver = ( record ) =>
		act( () =>
			FakeEventSource.instances
				.at( -1 )
				.listeners.msg.forEach( ( cb ) =>
					cb( { data: JSON.stringify( record ) } )
				)
		);

	test( 'pausing one of two views on a stamp drops only its edge; the other keeps streaming', async () => {
		const follow = ( prefix ) =>
			renderHook( () =>
				useStreamGraph( {
					prefix,
					subscribe: 'jobstats.p0',
					viewClass: ProbeViewNode,
				} )
			);
		const jobs = follow( 'jobs' );
		follow( 'ledger' );
		await flush();
		act( () => jobs.result.current.setPaused( true ) );
		await flush();
		deliver( [
			TM_STRUCT,
			0,
			'jobstats.p0/probe',
			'',
			'4:10:20',
			'',
			{ seen: 'ledger-only-7731' },
		] );
		expect( FakeEventSource.instances ).toHaveLength( 1 );
		expect( Core.node( '_stream:jobstats.p0' ).target ).toEqual( [
			'ledger:stream',
		] );
		const seen = ( view ) =>
			Core.node( view ).taken.map( ( m ) => m[ VALUE ] );
		expect( seen( 'ledger:view' ) ).toContainEqual( {
			seen: 'ledger-only-7731',
		} );
		expect( seen( 'jobs:view' ) ).not.toContainEqual( {
			seen: 'ledger-only-7731',
		} );
	} );

	test( 'StrictMode double-mount delivers each record once', async () => {
		const { StrictMode, createElement } = require( '@wordpress/element' );
		mountTwo( ( { children } ) =>
			createElement( StrictMode, null, children )
		);
		await flush();
		deliver( [
			TM_STRUCT,
			0,
			'jobstats.p0/probe',
			'',
			'5:0:9',
			'',
			{ seen: 'strict-once-6604' },
		] );
		expect(
			Core.node( 'jobs:view' ).taken.filter(
				( m ) => 'strict-once-6604' === m[ VALUE ]?.seen
			)
		).toHaveLength( 1 );
	} );

	test( 'a Reset Graph retracts the old link’s Tees, so the fresh link delivers', async () => {
		mountTwo();
		await flush();
		const probe = ( id, seen ) => [
			TM_STRUCT,
			0,
			'topicprobe.p0/probe',
			'',
			id,
			'',
			{ seen },
		];
		deliver( probe( '6:0:9', 'old-link-4417' ) );
		act( () => Core.bumpGraphGeneration() );
		await flush();
		expect( () =>
			deliver( probe( '6:9:9', 'new-link-4418' ) )
		).not.toThrow();
		expect(
			Core.node( 'backlog:view' ).taken.map( ( m ) => m[ VALUE ] )
		).toContainEqual( { seen: 'new-link-4418' } );
	} );

	describe( 'a paused view keeps its claim on a shared stamp', () => {
		const follow = ( prefix ) =>
			renderHook( () =>
				useStreamGraph( {
					prefix,
					subscribe: 'jobstats.p0',
					viewClass: ProbeViewNode,
				} )
			);

		test( 'another view’s seek on it is refused, naming the paused one', async () => {
			const jobs = follow( 'jobs' );
			const ledger = follow( 'ledger' );
			await flush();
			act( () => jobs.result.current.setPaused( true ) );
			await flush();
			expect( () =>
				act( () =>
					ledger.result.current.resubscribe( [ 'jobstats.p0' ], {
						'jobstats.p0': { segment: 7, offset: 12 },
					} )
				)
			).toThrow(
				'ledger:stream cannot seek jobstats.p0, which jobs:stream'
			);
		} );

		test( 'the other view unmounting keeps its place, so Play resumes there', async () => {
			const jobs = follow( 'jobs' );
			const ledger = follow( 'ledger' );
			await flush();
			deliver( [
				TM_STRUCT,
				0,
				'jobstats.p0/probe',
				'',
				'8:300:44',
				'',
				{ seen: 'before-pause-2290' },
			] );
			act( () => jobs.result.current.setPaused( true ) );
			act( () => ledger.unmount() );
			await flush();
			act( () => jobs.result.current.setPaused( false ) );
			await flush();
			expect(
				JSON.parse(
					new URL( opened(), 'https://x.test' ).searchParams.get(
						'positions'
					)
				)
			).toEqual( { 'jobstats.p0': { segment: 8, offset: 344 } } );
		} );
	} );

	// StrictMode unmounts the owner and its neighbour once before remounting
	// both; the remounted owner must still run the full rebuild.
	test( 'StrictMode keeps the remounted owner the one that rebuilds', async () => {
		const { StrictMode, createElement } = require( '@wordpress/element' );
		mountTwo( ( { children } ) =>
			createElement( StrictMode, null, children )
		);
		await flush();
		expect( Core.rebuildable ).toBe( true );
		const before = Core.node( '_command_interpreter' );
		act( () => Core.bumpGraphGeneration() );
		await flush();
		expect( Core.node( '_command_interpreter' ) ).not.toBe( before );
		expect( Core.node( LINK ).sources ).toEqual(
			expect.arrayContaining( [
				sourceOf( 'jobstats.p0' ),
				sourceOf( 'topicprobe.p0' ),
			] )
		);
		expect( Core.node( LINK ).sources ).toHaveLength( 2 );
		expect( viewsOn( 'jobstats.p0' ) ).toEqual( [ 'jobs:stream' ] );
		expect( viewsOn( 'topicprobe.p0' ) ).toEqual( [ 'backlog:stream' ] );
		expect(
			FakeEventSource.instances.filter( ( es ) => ! es.closed )
		).toHaveLength( 1 );
	} );

	test( 'StrictMode double-mount adds each source once and opens one stream', async () => {
		const { StrictMode, createElement } = require( '@wordpress/element' );
		mountTwo( ( { children } ) =>
			createElement( StrictMode, null, children )
		);
		await flush();
		expect( FakeEventSource.instances ).toHaveLength( 1 );
		expect( Core.node( LINK ).sources ).toEqual(
			expect.arrayContaining( [
				sourceOf( 'jobstats.p0' ),
				sourceOf( 'topicprobe.p0' ),
			] )
		);
		expect( Core.node( LINK ).sources ).toHaveLength( 2 );
		expect( viewsOn( 'jobstats.p0' ) ).toEqual( [ 'jobs:stream' ] );
		expect( viewsOn( 'topicprobe.p0' ) ).toEqual( [ 'backlog:stream' ] );
	} );
} );

describe( 'useSteppedRead', () => {
	const STEP_READ = {
		ci: 'raw-logs',
		command: 'read_message',
	};

	// Every read_message the fake wire was asked for, as its argument list.
	const stepArgs = () =>
		replyFor.mock.calls
			.map( ( [ m ] ) => m[ VALUE ] )
			.filter( ( v ) => 'read_message' === v?.name )
			.map( ( v ) => v.arguments );

	function mountStepped() {
		return renderHook( () => {
			const graph = useStreamGraph( {
				prefix: PREFIX,
				group: 'kestrel',
				subscribe: null,
				viewClass: ProbeViewNode,
			} );
			return { graph, step: useSteppedRead( { graph, ...STEP_READ } ) };
		} );
	}

	test( 'names its nodes from the graph it steps', () => {
		mountStepped();
		expect( Core.node( `${ PREFIX }-step:result` ) ).toBeTruthy();
		expect( Core.node( `${ PREFIX }:read:result` ) ).toBeNull();
	} );

	test( 'steps from the seek recorded in the same tick as the pause', async () => {
		const { result } = mountStepped();
		act( () => {
			result.current.graph.setPaused( true );
			result.current.graph.resubscribe( [ 'a.p1' ], {
				'a.p1': { segment: 4, offset: 96 },
			} );
		} );
		act( () => result.current.step() );
		await waitFor( () =>
			expect( stepArgs() ).toEqual( [ [ 'a.p1', '4:96' ] ] )
		);
		// The read belongs to the dashboard's group, not the console's.
		expect( Core.node( 'kestrel:shell' ).counter ).toBe( 1 );
	} );

	test( 'a pause steps from the row the view last showed, not where the link read to', async () => {
		const { result } = mountStepped();
		act( () => result.current.graph.resubscribe( [ 'a.p1' ], null ) );
		Core.node( VIEW ).resumeAt = () => ( { segment: 6, offset: 412 } );
		act( () => result.current.graph.setPaused( true ) );
		act( () => result.current.step() );
		await waitFor( () =>
			expect( stepArgs() ).toEqual( [ [ 'a.p1', '6:412' ] ] )
		);
		expect( result.current.graph.targetRef.current.positions ).toEqual( {
			'a.p1': { segment: 6, offset: 412 },
		} );
	} );

	test( 'steps from the magic start token a Replay seeks', async () => {
		const { result } = mountStepped();
		act( () => {
			result.current.graph.setPaused( true );
			result.current.graph.resubscribe( [ 'a.p1' ], { 'a.p1': 'start' } );
		} );
		act( () => result.current.step() );
		await waitFor( () =>
			expect( stepArgs() ).toEqual( [ [ 'a.p1', 'start' ] ] )
		);
	} );

	test( 'an unpaused stream never steps', async () => {
		const { result } = mountStepped();
		act( () => result.current.graph.resubscribe( [ 'a.p1' ], null ) );
		act( () => result.current.step() );
		await act( async () => {} );
		expect( stepArgs() ).toEqual( [] );
	} );

	test( 'the stepped record is admitted and the target advances', async () => {
		replyFor = jest.fn( ( m ) =>
			'read_message' === m[ VALUE ]?.name
				? {
						message: [ 1, 'x', '', '', 'k', '', 'row' ],
						cursor: { segment: 4, offset: 200 },
				  }
				: null
		);
		installFakeCommandWire( ( m ) => replyFor( m ) );
		const { result } = mountStepped();
		act( () => {
			result.current.graph.setPaused( true );
			result.current.graph.resubscribe( [ 'a.p1' ], {
				'a.p1': { segment: 4, offset: 96 },
			} );
		} );
		act( () => result.current.step() );
		await waitFor( () =>
			expect( result.current.graph.targetRef.current.positions ).toEqual(
				{
					'a.p1': { segment: 4, offset: 200 },
				}
			)
		);
		const taken = Core.node( VIEW ).taken;
		expect( taken[ taken.length - 2 ][ VALUE ] ).toEqual( {
			action: 'step',
			frames: 1,
		} );
		expect( taken[ taken.length - 1 ][ VALUE ] ).toBe( 'row' );
	} );

	test( 'a line consumed without a record advances the target past it', async () => {
		replyFor = jest.fn( ( m ) =>
			'read_message' === m[ VALUE ]?.name
				? {
						source: 'a.p1',
						message: null,
						cursor: { segment: 4, offset: 173 },
						at_eof: false,
				  }
				: null
		);
		installFakeCommandWire( ( m ) => replyFor( m ) );
		const { result } = mountStepped();
		act( () => {
			result.current.graph.setPaused( true );
			result.current.graph.resubscribe( [ 'a.p1' ], {
				'a.p1': { segment: 4, offset: 96 },
			} );
		} );
		const before = Core.node( VIEW ).taken.length;
		act( () => result.current.step() );
		await waitFor( () =>
			expect( result.current.graph.targetRef.current.positions ).toEqual(
				{ 'a.p1': { segment: 4, offset: 173 } }
			)
		);
		expect( Core.node( VIEW ).taken ).toHaveLength( before );
	} );

	test( 'a read naming no numeric cursor is logged and moves nothing', async () => {
		const logged = jest
			.spyOn( Core, 'printLessOften' )
			.mockImplementation( () => {} );
		replyFor = jest.fn( ( m ) =>
			'read_message' === m[ VALUE ]?.name
				? {
						source: 'a.p1',
						message: null,
						cursor: { segment: 'plover', offset: 173 },
						at_eof: false,
				  }
				: null
		);
		installFakeCommandWire( ( m ) => replyFor( m ) );
		const { result } = mountStepped();
		act( () => {
			result.current.graph.setPaused( true );
			result.current.graph.resubscribe( [ 'a.p1' ], {
				'a.p1': { segment: 4, offset: 96 },
			} );
		} );
		act( () => result.current.step() );
		await waitFor( () =>
			expect( logged ).toHaveBeenCalledWith(
				'ERROR: useSteppedRead: read_message answered no read'
			)
		);
		expect( result.current.graph.targetRef.current.positions ).toEqual( {
			'a.p1': { segment: 4, offset: 96 },
		} );
		logged.mockRestore();
	} );

	test( 'a position without a record adds no row and keeps the target', async () => {
		replyFor = jest.fn( ( m ) =>
			'read_message' === m[ VALUE ]?.name
				? {
						source: 'a.p1',
						message: null,
						cursor: { segment: 4, offset: 96 },
						at_eof: true,
				  }
				: null
		);
		installFakeCommandWire( ( m ) => replyFor( m ) );
		const { result } = mountStepped();
		act( () => {
			result.current.graph.setPaused( true );
			result.current.graph.resubscribe( [ 'a.p1' ], {
				'a.p1': { segment: 4, offset: 96 },
			} );
		} );
		const before = Core.node( VIEW ).taken.length;
		const target = result.current.graph.targetRef.current;
		act( () => result.current.step() );
		await waitFor( () => expect( stepArgs() ).toHaveLength( 1 ) );
		await act( async () => {} );
		expect( Core.node( VIEW ).taken ).toHaveLength( before );
		expect( result.current.graph.targetRef.current ).toBe( target );
	} );
} );
