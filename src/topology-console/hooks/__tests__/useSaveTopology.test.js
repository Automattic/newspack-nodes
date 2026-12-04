/**
 * useSaveTopology — `topologies save` as a one-shot on the batched tick.
 *
 * What this pins is the whole point of the conversion: the write rides the
 * router tick rather than leaving with a button callback's task, it goes
 * exactly ONCE, and the reply is addressed back to the node that sent it — no
 * ID, no KEY, nothing to correlate.
 */

import { renderHook, act, waitFor } from '@testing-library/react';
import { Core, ID, KEY, VALUE } from '@newspack-nodes/runtime';
import { installFakeCommandWire } from '@newspack-nodes/shared/test-utils/fakeCommandWire';
import { isSaveAnswer, useSaveTopology } from '../useSaveTopology';

// Distinct from every default so a wrong-field read fails rather than coincides.
const SAVED = { name: 'demo', path: '/user/demo.tsl' };
const REASON = 'unknown node type "Bogus" at line 3';

let replyFor;

beforeEach( () => {
	Core.reset();
	window.NewspackNodesData = { restUrl: '/wp-json/', nonce: 'NONCE' };
	replyFor = jest.fn( () => SAVED );
	installFakeCommandWire( ( m ) => replyFor( m ) );
} );

describe( 'isSaveAnswer', () => {
	it( 'knows a save, with or without the fleets it restarted', () => {
		expect( isSaveAnswer( SAVED ) ).toBe( true );
		expect(
			isSaveAnswer( { ...SAVED, restarted_fleets: [ 'takahe-hub' ] } )
		).toBe( true );
	} );

	it.each( [
		[ 'no name', { path: '/user/demo.tsl' } ],
		[ 'a fleet that is not a name', { ...SAVED, restarted_fleets: [ 2 ] } ],
		[ 'a string', 'demo' ],
	] )( 'refuses %s', ( _what, value ) => {
		expect( isSaveAnswer( value ) ).toBe( false );
	} );
} );

it( 'sends save on the tick, once, with no ID and no KEY', async () => {
	const onDone = jest.fn();
	const { result } = renderHook( () => useSaveTopology( onDone ) );

	act( () => {
		result.current.save( { name: 'demo', tsl: 'make_node Echo e' } );
	} );

	await waitFor( () => expect( onDone ).toHaveBeenCalledTimes( 1 ), {
		timeout: 4000,
	} );
	expect( replyFor ).toHaveBeenCalledTimes( 1 );
	const sent = replyFor.mock.calls[ 0 ][ 0 ];
	expect( sent[ VALUE ].name ).toBe( 'save' );
	expect( sent[ VALUE ].arguments ).toEqual( [ 'demo', 'make_node Echo e' ] );
	expect( sent[ ID ] ).toBe( '' );
	expect( sent[ KEY ] ).toBe( '' );
	expect( onDone.mock.calls[ 0 ][ 0 ].result ).toEqual( SAVED );
	// Its group is the CI it sends to, whose Tap stands while it is mounted.
	expect( Core.node( 'topologies:save:fetch' ).target ).toBe(
		'topologies:shell/_http/topologies'
	);
	expect( Core.node( 'topologies:shell' ).counter ).toBe( 1 );
	expect( Core.node( '_shell' ).counter ).toBe( 0 );
} );

it( 'hands a command refusal to onDone rather than a result', async () => {
	replyFor.mockImplementation( () => new Error( REASON ) );
	const onDone = jest.fn();
	const { result } = renderHook( () => useSaveTopology( onDone ) );

	act( () => {
		result.current.save( { name: 'bad', tsl: '' } );
	} );

	await waitFor( () => expect( onDone ).toHaveBeenCalledTimes( 1 ), {
		timeout: 4000,
	} );
	expect( onDone.mock.calls[ 0 ][ 0 ].error ).toContain( REASON );
	expect( onDone.mock.calls[ 0 ][ 0 ].result ).toBeNull();
} );

it( 'returns a stable save callback across renders', () => {
	const { result, rerender } = renderHook( () => useSaveTopology() );
	const first = result.current.save;
	rerender();
	expect( result.current.save ).toBe( first );
} );

it( 'declares its save a write, sent on removal', async () => {
	renderHook( () => useSaveTopology() );
	await act( async () => {} );
	expect( Core.node( 'topologies:save:fetch' ).sends_on_removal ).toBe(
		true
	);
} );
