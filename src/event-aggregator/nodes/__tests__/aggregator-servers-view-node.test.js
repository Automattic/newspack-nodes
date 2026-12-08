/**
 * aggregator servers:view tests — the SERVER-CARDS slice. Owns ONLY the
 * per-server partition snapshot the server cards render. Fed by its own
 * `list_servers` slice command (FROM=servers:view), it maps the struct
 * payload (a sequential array of server snapshots) into `{ servers }` and
 * publishes via setState('view', …) for the <AggregatorServers> widget. No
 * counts, no snapshot clock — that's the summary slice's job.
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
import { isAggregatorServers, views } from '../register';

beforeEach( () => Core.reset() );

function makeView() {
	const node = new views.AggregatorServersView();
	node.name = 'servers:view';
	return node;
}

// A reply Message as the slice command emits: VALUE.payload = the server array.
function reply( serversArray ) {
	const m = newMessage();
	m[ TYPE ] = TM_COMMAND | TM_RESPONSE;
	m[ VALUE ] = { name: 'list_servers', payload: serversArray };
	return m;
}

function errorReply( errorString ) {
	const m = newMessage();
	m[ TYPE ] = TM_COMMAND | TM_RESPONSE | TM_ERROR;
	m[ VALUE ] = { name: 'list_servers', payload: errorString };
	return m;
}

const SAMPLE = [
	{
		id: 'server1',
		url: 'https://a.example.test',
		vault_id: 'server1-vault',
		partitions: [ { connected: true } ],
	},
	{
		id: 'server2',
		url: 'https://b.example.test',
		vault_id: 'server2-vault',
		partitions: [],
	},
];

describe( 'AggregatorServersViewNode', () => {
	test( 'starts loading with null servers before the first reply', () => {
		const v = makeView();
		expect( v.view ).toMatchObject( {
			servers: null,
			loading: true,
			error: null,
		} );
	} );

	test( 'parses a list_servers reply into the servers array and clears loading', () => {
		const v = makeView();
		v.fill( reply( SAMPLE ) );
		const model = v.view;
		expect( Array.isArray( model.servers ) ).toBe( true );
		expect( model.servers.map( ( s ) => s.id ) ).toEqual( [
			'server1',
			'server2',
		] );
		expect( model.loading ).toBe( false );
		expect( model.error ).toBeNull();
	} );

	test( 'an empty payload yields an empty servers array', () => {
		const v = makeView();
		v.fill( reply( [] ) );
		expect( v.view.servers ).toEqual( [] );
	} );

	test( 'a TM_ERROR reply surfaces the error and clears loading, KEEPING prior servers', () => {
		const v = makeView();
		v.fill( reply( SAMPLE ) );
		v.fill( errorReply( 'aggregator down' ) );
		const model = v.view;
		expect( model.error ).toBe( 'aggregator down' );
		expect( model.loading ).toBe( false );
		// Prior servers kept on transient error.
		expect( model.servers ).toHaveLength( 2 );
	} );

	test( 'is a Hidden, terminal (no output port) node', () => {
		const schema = makeView().constructor.nodeSchema();
		expect( schema.has_target ).toBe( false );
		expect( schema.category ).toBe( 'Hidden' );
	} );
} );

// A payload that is not an array parses to null, so the prior slice stands.
test( 'a string payload keeps the slice it already published', () => {
	const v = makeView();
	const a = { id: 'a', url: 'https://a', vault_id: 'a-vault' };
	v.fill( reply( [ a ] ) );

	const broken = newMessage();
	broken[ TYPE ] = TM_COMMAND | TM_RESPONSE;
	broken[ VALUE ] = {
		name: 'list_servers',
		payload: JSON.stringify( [ { id: 'shrike-5530' } ] ),
	};
	v.fill( broken );

	expect( v.view.servers ).toEqual( [ a ] );
	expect( v.view.loading ).toBe( false );
} );

test( 'a reply holding a row that is not a server keeps the slice on screen', () => {
	const v = makeView();
	const tern = { id: 'tern-8815', url: 'https://tern', vault_id: 'v-8815' };
	v.fill( reply( [ tern ] ) );
	v.fill( reply( [ tern, { id: 8816 } ] ) );
	expect( v.view.servers ).toEqual( [ tern ] );

	v.fill(
		reply( [
			{
				...tern,
				partitions: [ { connected: 'yes' } ],
			},
		] )
	);
	expect( v.view.servers ).toEqual( [ tern ] );
} );

test( 'reads partitions as the list PHP sends, numbered by place, and refuses a map', () => {
	const v = makeView();
	const kea = {
		id: 'kea-7971',
		url: 'https://kea',
		vault_id: 'v-7971',
		partitions: [ { connected: true }, [], { last_response: 1790007971 } ],
	};
	v.fill( reply( [ kea ] ) );
	expect( v.view.servers ).toEqual( [ kea ] );

	v.fill(
		reply( [ { ...kea, partitions: { 0: { connected: true }, 2: {} } } ] )
	);
	expect( v.view.servers ).toEqual( [ kea ] );
} );

test( 'isAggregatorServers holds the slice the view publishes, and no other', () => {
	const v = makeView();
	expect( isAggregatorServers( v.view ) ).toBe( true );
	v.fill(
		reply( [
			{
				id: 'tern-8814',
				url: 'https://tern',
				vault_id: 'v-8814',
				partitions: [ {}, { connected: true, last_rtt: 12 } ],
				readers: [
					{
						stamp: 's',
						partition: 0,
						cursor: '1:2',
						distance: null,
					},
				],
			},
		] )
	);
	expect( v.view.servers ).toHaveLength( 1 );
	expect( isAggregatorServers( v.view ) ).toBe( true );
	expect( isAggregatorServers( { ...v.view, servers: 'tern-8814' } ) ).toBe(
		false
	);
	expect( isAggregatorServers( null ) ).toBe( false );
} );

test( 'isAggregatorServers leaves the rows to the parse that took them', () => {
	const v = makeView();
	expect(
		isAggregatorServers( { ...v.view, servers: [ { id: 'skua-8006' } ] } )
	).toBe( true );
} );
