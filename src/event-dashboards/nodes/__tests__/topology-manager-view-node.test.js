/**
 * topology-manager:view tests — the Topology Manager list model React reads via
 * useNodeState('topology-manager:view','view'). Stores the `topologies dump`
 * reply. An awaited activate/deactivate is minted from its own node, so its
 * reply never lands here.
 */

import {
	VALUE,
	TYPE,
	TM_COMMAND,
	TM_RESPONSE,
	TM_ERROR,
	newMessage,
} from '../../../runtime/message';
import { Core } from '../../../runtime/core';
import { isTopologyListModel, views } from '../register';

beforeEach( () => Core.reset() );

/** One topology as `topologies dump` lists it. */
const LISTING = {
	name: 'heron-7988',
	source: 'user',
	active: true,
	num_partitions: 2,
	includes: [],
};

function makeView( name ) {
	const node = new views.TopologyManagerView();
	node.name = name;
	return node;
}

// A `topologies dump` reply as HttpOut delivers it: VALUE = { name, payload }.
function listReply( payload ) {
	const m = newMessage();
	m[ TYPE ] = TM_COMMAND | TM_RESPONSE;
	m[ VALUE ] = { name: 'dump', payload };
	return m;
}

test( 'publishes the pre-reply model, so a first render reads loading', () => {
	const v = makeView( 'topology-manager:view' );
	expect( v.view ).toEqual( {
		topologies: [],
		userDir: '',
		error: null,
		loading: true,
	} );
} );

test( 'stores the list reply payload as the published model', () => {
	const v = makeView( 'topology-manager:view' );
	v.fill( listReply( { topologies: [ LISTING ], user_dir: '/u' } ) );
	expect( v.view.topologies ).toEqual( [ LISTING ] );
	expect( v.view.userDir ).toBe( '/u' );
	expect( v.view.loading ).toBe( false );
} );

test( 'fill increments the node counter so the overlay shows throughput', () => {
	const v = makeView( 'topology-manager:view' );
	expect( v.counter ).toBe( 0 );
	v.fill( listReply( { topologies: [], user_dir: '' } ) );
	v.fill( listReply( { topologies: [], user_dir: '' } ) );
	expect( v.counter ).toBe( 2 );
} );

test( 'uncorrelated errors publish the global model error', () => {
	const v = makeView( 'topology-manager:view' );
	const m = listReply( { message: 'write conflict' } );
	m[ TYPE ] = TM_COMMAND | TM_RESPONSE | TM_ERROR;

	v.fill( m );

	expect( v.view.error ).toContain( 'write conflict' );
	expect( v.view.loading ).toBe( false );
} );

test( 'declares has_target:false (terminal receiver — no out-port)', () => {
	expect( views.TopologyManagerView.nodeSchema().has_target ).toBe( false );
} );

// The base keeps the prior slice when `_parse()` rejects a payload — the guard
// the collapse onto SliceViewNode introduced and nothing exercised.
test( 'an unparseable reply keeps the slice it already published', () => {
	const v = makeView( 'topology-manager:view' );
	v.fill( listReply( { topologies: [ LISTING ], user_dir: '/u' } ) );

	v.fill( listReply( 'not-an-object' ) );

	expect( v.view.topologies ).toEqual( [ LISTING ] );
	expect( v.view.userDir ).toBe( '/u' );
} );

test( 'a listing of another shape keeps the slice it already published', () => {
	const v = makeView( 'topology-manager:view' );
	v.fill( listReply( { topologies: [ LISTING ], user_dir: '/u' } ) );

	v.fill(
		listReply( {
			topologies: [ { ...LISTING, num_partitions: '2' } ],
			user_dir: '/u',
		} )
	);

	expect( v.view.topologies ).toEqual( [ LISTING ] );
} );

test( 'isTopologyListModel holds the model the view publishes, and no other', () => {
	const v = makeView( 'topology-manager:view' );
	expect( isTopologyListModel( v.view ) ).toBe( true );
	v.fill( listReply( { topologies: [ LISTING ], user_dir: '' } ) );
	expect( isTopologyListModel( v.view ) ).toBe( true );
	expect( isTopologyListModel( { ...v.view, userDir: 7989 } ) ).toBe( false );
	expect( isTopologyListModel( null ) ).toBe( false );
} );

test( 'isTopologyListModel leaves the listings to the parse that took them', () => {
	const v = makeView( 'topology-manager:view' );
	expect(
		isTopologyListModel( {
			...v.view,
			topologies: [ { name: 'skua-8007' } ],
		} )
	).toBe( true );
} );
