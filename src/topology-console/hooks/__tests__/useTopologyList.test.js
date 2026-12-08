/**
 * useTopologyList / useTopology — the saved-topology list and an on-demand get,
 * both batched-poll slices.
 *
 * Each owns its own Fetcher and view node, and the reply routes back to
 * whichever minted it — which is why a list and a get can overlap without an
 * op-id between them.
 */

import { renderHook, act, waitFor } from '@testing-library/react';
import { Core, VALUE } from '@newspack-nodes/runtime';
import { installFakeCommandWire } from '@newspack-nodes/shared/test-utils/fakeCommandWire';
import { useTopologyList, useTopology } from '../useCatalogs';
import { steppedClock } from '@newspack-nodes/shared/test-utils/steppedClock';

// Counts each run of a guard over a field map naming `tsl`: a get's reply.
let mockReplyChecks = 0;
jest.mock( '../../../runtime/guards', () => {
	const actual = jest.requireActual( '../../../runtime/guards' );
	return {
		...actual,
		shaped: ( fields ) => {
			const guard = actual.shaped( fields );
			return 'tsl' in fields
				? ( value ) => {
						mockReplyChecks++;
						return guard( value );
				  }
				: guard;
		},
	};
} );

// Distinct from every default so a wrong-field read fails rather than coincides.
const LISTED = {
	topologies: [ listing( 'demo' ) ],
	user_dir: '/wp/uploads/topologies',
};

/**
 * @param {string} name The topology.
 * @return {Object} One row as `topologies dump` lists it.
 */
function listing( name ) {
	return {
		name,
		source: 'user',
		active: false,
		num_partitions: 5,
		includes: [],
	};
}
const FETCHED = { name: 'demo', source: 'user', tsl: 'make_node Echo e' };

// The list's own cadence: one of these moves it to its next poll.
const CATALOG_S = 30;
// Past the 5s an unanswered read waits before asking again.
const REASK_S = 6;

let replyFor;
let clock;

const verbs = () => replyFor.mock.calls.map( ( [ m ] ) => m[ VALUE ].name );

beforeEach( () => {
	Core.reset();
	clock = steppedClock();
	window.NewspackNodesData = { restUrl: '/wp-json/', nonce: 'NONCE' };
	replyFor = jest.fn( ( m ) =>
		'get' === m[ VALUE ].name ? FETCHED : LISTED
	);
	installFakeCommandWire( ( m ) => replyFor( m ) );
} );

describe( 'useTopologyList', () => {
	it( 'returns empty initial state when disabled', () => {
		const { result } = renderHook( () => useTopologyList() );
		expect( result.current.topologies ).toEqual( [] );
		expect( result.current.userDir ).toBe( '' );
		expect( result.current.loading ).toBe( false );
		expect( result.current.error ).toBeNull();
		expect( replyFor ).not.toHaveBeenCalled();
	} );

	it( 'fetches topologies.dump when enabled flips true', async () => {
		const { result, rerender } = renderHook(
			( { enabled } ) => useTopologyList( { enabled } ),
			{ initialProps: { enabled: false } }
		);
		rerender( { enabled: true } );

		await waitFor( () =>
			expect( result.current.topologies ).toEqual( LISTED.topologies )
		);
		expect( verbs() ).toEqual( [ 'dump' ] );
		expect( result.current.userDir ).toBe( '/wp/uploads/topologies' );
		expect( result.current.loading ).toBe( false );
		// Named for what it shows, never for the verb it sends.
		expect( Core.node( 'topologies:view' ) ).toBeTruthy();
		expect( Core.node( 'topologies:list:view' ) ).toBeNull();
		// Its group is the CI it sends to, whose Tap stands while it is mounted.
		expect( Core.node( 'topologies:fetch' ).target ).toBe(
			'topologies:shell/_http/topologies'
		);
		expect( Core.node( 'topologies:shell' ).counter ).toBe( 1 );
	} );

	// A save owes the catalog no `reload()`. The tick carries the new entry
	// on its own, so what the dialog shows converges without being told.
	it( 'picks up a new entry without being reloaded', async () => {
		const { result } = renderHook( () =>
			useTopologyList( { enabled: true } )
		);
		await waitFor( () =>
			expect( result.current.topologies ).toEqual( LISTED.topologies )
		);

		replyFor.mockImplementation( () => ( {
			topologies: [ listing( 'wombat-8823' ) ],
			user_dir: '/wp/uploads/topologies',
		} ) );
		await clock.tick( CATALOG_S );

		await waitFor( () =>
			expect( result.current.topologies ).toEqual( [
				listing( 'wombat-8823' ),
			] )
		);
	} );

	// And it hands out nothing to trigger it with: a `reload()` would forward
	// to nothing, which is one more thing for a caller to read.
	it( 'hands out no reload — the tick is the only refresh', async () => {
		const { result } = renderHook( () =>
			useTopologyList( { enabled: true } )
		);
		await waitFor( () =>
			expect( result.current.topologies ).toEqual( LISTED.topologies )
		);
		expect( result.current.reload ).toBeUndefined();
	} );

	it( 'captures command errors into state.error', async () => {
		replyFor.mockImplementation( () => new Error( 'boom-4471' ) );
		const { result } = renderHook( () =>
			useTopologyList( { enabled: true } )
		);
		await waitFor( () => expect( result.current.error ).not.toBeNull() );
		// A slice publishes the reply's text, not an Error object.
		expect( result.current.error ).toContain( 'boom-4471' );
		expect( result.current.loading ).toBe( false );
	} );

	// An empty body is not an empty catalog: the poll keeps whatever it has
	// rather than blanking the dialog for one bad tick.
	it( 'keeps the last good list when a reply arrives malformed', async () => {
		const { result } = renderHook( () =>
			useTopologyList( { enabled: true } )
		);
		await waitFor( () =>
			expect( result.current.topologies ).toEqual( LISTED.topologies )
		);

		replyFor.mockImplementation( () => null );
		await clock.tick( CATALOG_S );
		await waitFor( () => expect( replyFor ).toHaveBeenCalledTimes( 2 ) );

		expect( result.current.topologies ).toEqual( LISTED.topologies );
		expect( result.current.userDir ).toBe( '/wp/uploads/topologies' );
	} );
} );

describe( 'useTopology', () => {
	it( 'asks for the named topology and publishes the answer', async () => {
		const { result } = renderHook( () => useTopology( { scope: 'test' } ) );
		expect( replyFor ).not.toHaveBeenCalled();

		act( () => {
			result.current.open( 'demo' );
		} );

		await waitFor(
			() =>
				expect( result.current.topology ).toMatchObject( {
					name: 'demo',
					tsl: 'make_node Echo e',
				} ),
			{ timeout: 4000 }
		);
		expect( verbs() ).toEqual( [ 'get' ] );
		expect( replyFor.mock.calls[ 0 ][ 0 ][ VALUE ].arguments ).toEqual( [
			'demo',
		] );
		// Each reader's slice is its own subject, `<scope>-topology`.
		expect( Core.node( 'test-topology:result' ) ).toBeTruthy();
		expect( Core.node( 'topologies:get:test:result' ) ).toBeNull();
		// Its group is the CI it sends to, whose Tap stands while it is mounted.
		expect( Core.node( 'test-topology:fetch' ).target ).toBe(
			'topologies:shell/_http/topologies'
		);
		expect( Core.node( 'topologies:shell' ).counter ).toBe( 1 );
	} );

	it( 'reports no topology, and logs, for an answer that is not one', async () => {
		const logged = jest
			.spyOn( Core, 'printLessOften' )
			.mockImplementation( () => {} );
		replyFor.mockImplementation( () => ( {
			...FETCHED,
			includes: 'pukeko-base',
		} ) );
		const { result } = renderHook( () => useTopology( { scope: 'test' } ) );
		act( () => {
			result.current.open( 'demo' );
		} );
		await waitFor(
			() =>
				expect( logged ).toHaveBeenCalledWith(
					'ERROR: useTopology: get answered no topology'
				),
			{ timeout: 4000 }
		);
		expect( result.current.topology ).toBeNull();
		logged.mockRestore();
	} );

	it( 'validates an answer once, however often its reader renders', async () => {
		const tsl = 'make_node Echo weka-8005';
		replyFor.mockImplementation( () => ( { ...FETCHED, tsl } ) );
		const { result, rerender } = renderHook( () =>
			useTopology( { scope: 'test' } )
		);
		mockReplyChecks = 0;
		act( () => {
			result.current.open( 'demo' );
		} );
		await waitFor(
			() => expect( result.current.topology?.tsl ).toBe( tsl ),
			{ timeout: 4000 }
		);
		rerender();
		rerender();
		expect( mockReplyChecks ).toBe( 1 );
	} );

	it( 'asks for the groups as written when told not to derive their members', async () => {
		const { result } = renderHook( () =>
			useTopology( { scope: 'test', groupChildren: false } )
		);

		act( () => {
			result.current.open( 'demo' );
		} );

		await waitFor( () => expect( result.current.topology ).not.toBeNull(), {
			timeout: 4000,
		} );
		expect( replyFor.mock.calls[ 0 ][ 0 ][ VALUE ].arguments ).toEqual( [
			'demo',
			'--group_children=false',
		] );
	} );

	// An ask that never comes back must not leave the editor open on nothing
	// at all, so the hook asks again until an answer lands.
	it( 'keeps asking until the answer actually lands', async () => {
		replyFor.mockImplementationOnce( () => undefined );
		const { result } = renderHook( () => useTopology( { scope: 'test' } ) );
		act( () => {
			result.current.open( 'demo' );
		} );
		await waitFor( () => expect( replyFor ).toHaveBeenCalledTimes( 1 ) );
		await clock.tick( REASK_S );

		await waitFor( () =>
			expect( result.current.topology?.name ).toBe( 'demo' )
		);
		expect( replyFor ).toHaveBeenCalledTimes( 2 );
	} );

	// Once it lands, the slice stops — a topology the operator is editing must
	// not be re-fetched under them every second.
	it( 'stops asking once the answer is in hand', async () => {
		const { result } = renderHook( () => useTopology( { scope: 'test' } ) );
		act( () => {
			result.current.open( 'demo' );
		} );
		await waitFor( () => expect( result.current.topology ).not.toBeNull(), {
			timeout: 4000,
		} );

		const settledCalls = replyFor.mock.calls.length;
		await clock.tick( REASK_S );
		await clock.tick( REASK_S );
		expect( replyFor ).toHaveBeenCalledTimes( settledCalls );
	} );

	// The answer to the LAST open() is what a caller reads as its own; the
	// previous topology's body sitting in the view node is not that.
	it( 'reports no topology while a newly-opened one is outstanding', async () => {
		const { result } = renderHook( () => useTopology( { scope: 'test' } ) );
		act( () => {
			result.current.open( 'demo' );
		} );
		await waitFor( () => expect( result.current.topology ).not.toBeNull(), {
			timeout: 4000,
		} );

		replyFor.mockImplementation( () => undefined );
		await act( async () => {
			result.current.open( 'other' );
		} );
		expect( result.current.topology ).toBeNull();
	} );
} );
