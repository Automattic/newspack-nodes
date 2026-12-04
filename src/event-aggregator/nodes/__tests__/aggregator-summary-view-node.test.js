/**
 * aggregator summary:view tests — the HEADER slice. Owns ONLY the
 * connected/total counts + snapshot clock the dashboard header renders. Fed by
 * its own `summary` slice command (FROM=summary:view), it maps the struct
 * payload `{ connected, total, server_now }` into its slice and publishes via
 * setState('view', …) for the <AggregatorSummary> widget. No server cards, no
 * partition data — that's the servers slice's job.
 */

import {
	VALUE,
	TYPE,
	TM_COMMAND,
	TM_RESPONSE,
	TM_ERROR,
	newMessage,
	Core,
} from '@newspack-nodes/runtime';
import { isAggregatorSummary, views } from '../register';

beforeEach( () => Core.reset() );

function makeView() {
	const node = new views.AggregatorSummaryView();
	node.name = 'summary:view';
	return node;
}

// A reply Message as the slice command emits: VALUE.payload = the summary struct.
function reply( payload ) {
	const m = newMessage();
	m[ TYPE ] = TM_COMMAND | TM_RESPONSE;
	m[ VALUE ] = { name: 'summary', payload };
	return m;
}

function errorReply( errorString ) {
	const m = newMessage();
	m[ TYPE ] = TM_COMMAND | TM_RESPONSE | TM_ERROR;
	m[ VALUE ] = { name: 'summary', payload: errorString };
	return m;
}

describe( 'AggregatorSummaryViewNode', () => {
	test( 'starts loading with zero counts before the first reply', () => {
		const v = makeView();
		expect( v.view ).toMatchObject( {
			connected: 0,
			total: 0,
			serverNow: null,
			loading: true,
			error: null,
		} );
	} );

	test( 'parses a summary reply into connected/total/serverNow and clears loading', () => {
		const v = makeView();
		v.fill( reply( { connected: 1, total: 3, server_now: 1748960000 } ) );
		expect( v.view ).toMatchObject( {
			connected: 1,
			total: 3,
			serverNow: 1748960000,
			loading: false,
			error: null,
		} );
	} );

	test( 'carries each unreadable topology the summary names, and none when it names none', () => {
		const v = makeView();
		const unreadable = { 'marmot-8830': 'include orphaned-8831 failed' };
		v.fill( reply( { connected: 1, total: 1, unreadable } ) );
		expect( v.view.unreadable ).toEqual( unreadable );
		v.fill( reply( { connected: 1, total: 1, unreadable: [] } ) );
		expect( v.view.unreadable ).toEqual( [] );
	} );

	test( 'starts with no unreadable topology', () => {
		expect( makeView().view.unreadable ).toEqual( {} );
	} );

	test( 'a summary reply sets lastRefresh (a browser-clock ms number)', () => {
		const v = makeView();
		const before = Date.now();
		v.fill( reply( { connected: 0, total: 0, server_now: 1 } ) );
		const { lastRefresh } = v.view;
		expect( typeof lastRefresh ).toBe( 'number' );
		expect( lastRefresh ).toBeGreaterThanOrEqual( before );
	} );

	test( 'a TM_ERROR reply surfaces the error string and clears loading', () => {
		const v = makeView();
		v.fill( errorReply( 'aggregator down' ) );
		expect( v.view.error ).toBe( 'aggregator down' );
		expect( v.view.loading ).toBe( false );
	} );

	test( 'is a Hidden, terminal (no output port) node', () => {
		const schema = makeView().constructor.nodeSchema();
		expect( schema.has_target ).toBe( false );
		expect( schema.category ).toBe( 'Hidden' );
	} );
} );

// Same guard on the summary slice: a non-struct payload must not blank it.
test( 'a string payload keeps the slice it already published', () => {
	const v = makeView();
	v.fill( reply( { connected: 3, idle: 1, total: 4 } ) );

	const broken = newMessage();
	broken[ TYPE ] = TM_COMMAND | TM_RESPONSE;
	broken[ VALUE ] = {
		name: 'summary',
		payload: JSON.stringify( { connected: 8807, total: 8807 } ),
	};
	v.fill( broken );

	expect( v.view.connected ).toBe( 3 );
	expect( v.view.total ).toBe( 4 );
} );

test( 'a summary whose counts are not numbers keeps the slice on screen', () => {
	const v = makeView();
	v.fill( reply( { connected: 3, idle: 1, total: 4 } ) );
	v.fill( reply( { connected: '8812', idle: 0, total: 8812 } ) );

	expect( v.view.connected ).toBe( 3 );
	expect( v.view.total ).toBe( 4 );
} );

test( 'isAggregatorSummary holds the slice the view publishes, and no other', () => {
	const v = makeView();
	expect( isAggregatorSummary( v.view ) ).toBe( true );
	v.fill( reply( { connected: 3, total: 4, server_now: 8813 } ) );
	expect( isAggregatorSummary( v.view ) ).toBe( true );
	v.fill( errorReply( 'gull 8813' ) );
	expect( isAggregatorSummary( v.view ) ).toBe( true );
	expect( isAggregatorSummary( { ...v.view, idle: '1' } ) ).toBe( false );
	expect( isAggregatorSummary( null ) ).toBe( false );
} );
