/**
 * useTopologyManager's three fleet commands are writes: each declares that a
 * send still queued when the Overview unmounts, or the page is left, goes.
 */

import { renderHook, act } from '@testing-library/react';
import { Core } from '@newspack-nodes/runtime';
import { installFakeCommandWire } from '@newspack-nodes/shared/test-utils/fakeCommandWire';
import { SourcesProvider } from '@newspack-nodes/shared/sources';
import {
	boardOf,
	isTopologyBoard,
	useTopologyManager,
} from '../useTopologyManager';
import '../../views';

beforeEach( () => {
	Core.reset();
	window.NewspackNodesData = { restUrl: '/wp-json/', nonce: 'NONCE' };
	installFakeCommandWire( () => undefined );
} );

it( 'declares restart, activate and deactivate sent on removal', async () => {
	renderHook( () => useTopologyManager(), { wrapper: SourcesProvider } );
	await act( async () => {} );
	expect(
		[
			'workers:restart',
			'topologies:activate',
			'topologies:deactivate',
		].map( ( scope ) => Core.node( `${ scope }:fetch` ).sends_on_removal )
	).toEqual( [ true, true, true ] );
} );

it( 'isTopologyBoard holds a board boardOf joins, and no other value', () => {
	const board = boardOf( null, {
		topologies: [
			{
				name: 'egret-7991',
				source: 'user',
				active: true,
				num_partitions: 1,
				includes: [],
			},
		],
		userDir: '',
		error: null,
		loading: false,
	} );
	expect( isTopologyBoard( board ) ).toBe( true );
	expect( isTopologyBoard( { ...board, topologies: 'egret-7991' } ) ).toBe(
		false
	);
	expect( isTopologyBoard( { ...board, workerModel: {} } ) ).toBe( false );
	expect( isTopologyBoard( null ) ).toBe( false );
} );
