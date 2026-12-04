/**
 * useTopologyManager hook tests — the REAL topology-manager graph driving the
 * hook's data contract, with only the `_http` I/O boundary faked.
 *
 * A recording transport double answers `topologies dump` (two topologies:
 * `a` active with a worker-status section, `b` inactive) and `dump_graph` (a
 * snapshot whose graph carries the active topology). We assert:
 *  (a) `topologies` has both rows, active `a` carrying a non-null `status` and
 *      inactive `b` a null `status`, each with the right `source` / `active`;
 *  (b) `await deactivate('a')` dispatched `topologies deactivate a`;
 *  (c) `await activate('b')` dispatched `topologies activate b`;
 *  (d) `restart` dispatches the worker `restart` command.
 *
 * The fake client records every posted command into `sent` so dispatch can be
 * asserted from the recorded sends (mirrors the worker-status integration
 * harness, plus a `sent` log).
 */

import { renderHook as renderBare, act, waitFor } from '@testing-library/react';
import { SourcesProvider } from '@newspack-nodes/shared/sources';
import { installFakeCommandWire } from '@newspack-nodes/shared/test-utils/fakeCommandWire';
import { TO, TYPE, VALUE, TM_ERROR, newMessage } from '../../runtime/message';
import { Core } from '../../runtime/core';
import { holdRouterCadence } from '@newspack-nodes/shared/test-utils/holdRouterCadence';
import {
	useConnected,
	useTopologyManager as useManager,
} from '../hooks/useTopologyManager';
import '../views';

/**
 * The board, its mutations and its freshness, as the Overview reads them.
 *
 * @param {Object} [opts] The manager's options.
 * @return {Object} The board with `connected`.
 */
function useTopologyManager( opts ) {
	const board = useManager( opts );
	return { ...board, connected: useConnected( board ) };
}

/**
 * Render a hook under the page's sources, as a composed page does.
 *
 * @param {Function} hook The hook.
 * @return {Object} What `renderHook` answers.
 */
const renderHook = ( hook ) => renderBare( hook, { wrapper: SourcesProvider } );

/**
 * A board source's node, by the prefix its live source names its nodes
 * under.
 *
 * @param {string} source The source, `topologies` or `worker-status`.
 * @param {string} part   The node's part, `fetch`, `tee`, `view` and so on.
 * @return {?Object} The node.
 */
function boardNode( source, part ) {
	const named = new RegExp( `^nodes:${ source }:\\d+:${ part }$` );
	const name = [ ...Core.nodes.keys() ].find( ( one ) => named.test( one ) );
	return name ? Core.node( name ) : null;
}

let mockPageVisible = true;
jest.mock( '../../shared/hooks/usePageVisibility', () => ( {
	__esModule: true,
	default: () => mockPageVisible,
} ) );

// The seam is the WIRE: the graph packs, POSTs and unpacks for real, so
// HttpOut, the router and the interpreter all run. `sent` records each command
// in order; a verb in `errorVerbs` answers TM_ERROR carrying its payload.
function installRecordingWire( payloadByVerb = {}, errorVerbs = new Set() ) {
	const sent = [];
	const wire = installFakeCommandWire( ( m ) => {
		const verb = m[ VALUE ]?.name;
		sent.push( {
			verb,
			args: m[ VALUE ]?.arguments ?? '',
			to: m[ TO ],
		} );
		const payload = payloadByVerb[ verb ] ?? payloadByVerb._default ?? null;
		if ( ! errorVerbs.has( verb ) ) {
			return payload;
		}
		// answerBatch ships an Error as its `.message`, so unwrap first.
		return new Error( payload?.message ?? payload ?? verb );
	} );
	return { wire, sent };
}

// A dump_graph snapshot whose graph carries the active topology `a`.
const DUMP_GRAPH = {
	workers: [
		{
			type: 'a',
			handler: 'a',
			partition: 0,
			started_at: 1000,
			state: 'live',
			inputs: [],
			outputs: [],
			inputs_status: [],
			outputs_status: [],
		},
	],
	logs: [
		{
			name: 'a-log',
			segment_size: 64 * 1024 * 1024,
			partitions: [
				{
					partition: 0,
					segments: [ { id: 0, size: 1024, mtime: 1000 } ],
					total_size: 1024,
				},
			],
		},
	],
	graph: {
		a: { nodes: [ { name: 'a', kind: 'logic' } ], edges: [] },
	},
};

// A topologies-dump reply: `a` active (in the dump_graph), `b` inactive.
const TOPOLOGIES_LIST = {
	topologies: [
		{
			name: 'a',
			source: 'stock',
			active: true,
			num_partitions: 1,
			includes: [],
		},
		{
			name: 'b',
			source: 'user',
			active: false,
			num_partitions: 2,
			includes: [],
		},
	],
	user_dir: '/tmp/topologies',
};

function buildClient() {
	return installRecordingWire( {
		dump_graph: DUMP_GRAPH,
		dump: TOPOLOGIES_LIST,
		activate: { name: 'b', active: true, spawned: 2 },
		deactivate: { name: 'a', active: false },
		restart: { restarted: true },
	} );
}

// Answers the FIRST poll, then wedges: later polls never reply at all.
function installWedgingWire() {
	const base = {
		dump_graph: DUMP_GRAPH,
		dump: TOPOLOGIES_LIST,
	};
	// batches already holds THIS POST, so >1 means a later tick.
	const wire = installFakeCommandWire( ( m ) =>
		wire.batches.length > 1 ? undefined : base[ m[ VALUE ]?.name ] ?? null
	);
	return wire;
}

beforeEach( () => {
	Core.reset();
	// A test asks for every dump counted here.
	holdRouterCadence();
	window.localStorage.clear();
	mockPageVisible = true;
} );

describe( 'useTopologyManager', () => {
	it( 'throttles the batched poll to the board cadence instead of every router tick', async () => {
		// refreshMs reaches useBatchedPoll as its intervalMs, not only the
		// freshness bump: omitted means "fire every router tick", which would
		// poll the server at 1Hz while the staleness calculation judged it
		// against a multi-second cadence.
		buildClient();
		renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );

		expect( boardNode( 'topologies', 'timer' ).interval_ms ).toBe( 5000 );
	} );

	it( 'surfaces every topology (active + inactive) with provenance + active flag', async () => {
		buildClient();
		const { result } = renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );

		const { topologies } = result.current;
		expect( topologies ).toHaveLength( 2 );

		const byName = Object.fromEntries(
			topologies.map( ( t ) => [ t.name, t ] )
		);
		expect( byName.a.active ).toBe( true );
		expect( byName.a.source ).toBe( 'stock' );
		expect( byName.b.active ).toBe( false );
		expect( byName.b.source ).toBe( 'user' );
	} );

	it( 'merges the live worker-status section onto the active topology only', async () => {
		buildClient();
		const { result } = renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );

		const byName = Object.fromEntries(
			result.current.topologies.map( ( t ) => [ t.name, t ] )
		);
		expect( byName.a.status ).not.toBeNull();
		expect( byName.b.status ).toBeNull();
	} );

	it( 'enriches the active section with the worker-status rate/segment/time slices', async () => {
		buildClient();
		const { result } = renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );

		const status = result.current.topologies.find(
			( t ) => 'a' === t.name
		).status;
		// The enriched WorkerStatus model, not a degraded reduction.
		expect( status ).toHaveProperty( 'byteRates' );
		expect( status ).toHaveProperty( 'writeRates' );
		expect( status ).toHaveProperty( 'prevSegments' );
		expect( status ).toHaveProperty( 'removingSegments' );
		expect( status ).toHaveProperty( 'segmentSize' );
		expect( status ).toHaveProperty( 'currentTime' );
	} );

	it( 'attaches the logs catalog (model.logs) to the active topology status', async () => {
		buildClient();
		const { result } = renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );

		const status = result.current.topologies.find(
			( t ) => 'a' === t.name
		).status;
		expect( status ).toHaveProperty( 'logs' );
		expect( Array.isArray( status.logs ) ).toBe( true );
		const log = status.logs.find( ( l ) => 'a-log' === l.name );
		expect( log ).toBeTruthy();
		expect( log.partitions[ 0 ].segments ).toHaveLength( 1 );
	} );

	it( 'reports the lines the dump_graph probe read skipped as unparseable', async () => {
		installRecordingWire( {
			dump_graph: { ...DUMP_GRAPH, unparseable_lines: 9 },
			dump: TOPOLOGIES_LIST,
		} );
		const { result } = renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );

		expect( result.current.unparseableLines ).toBe( 9 );
	} );

	it( 'reports what dump_graph answered it could not read beside the board', async () => {
		const unreadable = { 'marmot-2207': 'include orphaned-2208 failed' };
		const refused = {
			'firehose-2209.p{partition}': 'log producer firehose-2209 refused',
		};
		installRecordingWire( {
			dump_graph: {
				...DUMP_GRAPH,
				unreadable,
				refused_producers: refused,
			},
			dump: TOPOLOGIES_LIST,
		} );
		const { result } = renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );

		expect( result.current.unreadable ).toEqual( unreadable );
		expect( result.current.refusedProducers ).toEqual( refused );
	} );

	it( 'deactivate dispatches `topologies deactivate <name>`', async () => {
		const { sent } = buildClient();
		const { result } = renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );

		act( () => {
			result.current.deactivate( 'a' );
		} );

		await waitFor(
			() =>
				expect(
					sent.find( ( s ) => 'deactivate' === s.verb )
				).toBeTruthy(),
			{ timeout: 6000 }
		);
		expect( sent.find( ( s ) => 'deactivate' === s.verb ).args ).toEqual( [
			'a',
		] );
	}, 15000 );

	it( 'activate dispatches `topologies activate <name>`', async () => {
		const { sent } = buildClient();
		const { result } = renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );

		act( () => {
			result.current.activate( 'b' );
		} );

		await waitFor(
			() =>
				expect(
					sent.find( ( s ) => 'activate' === s.verb )
				).toBeTruthy(),
			{ timeout: 6000 }
		);
		expect( sent.find( ( s ) => 'activate' === s.verb ).args ).toEqual( [
			'b',
		] );
	}, 15000 );

	it( 'restart is exposed and dispatches the worker restart command', async () => {
		const { sent } = buildClient();
		const { result } = renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );

		expect( typeof result.current.restart ).toBe( 'function' );
		act( () => {
			result.current.restart( 'a' );
		} );

		await waitFor(
			() =>
				expect(
					sent.find( ( s ) => 'restart' === s.verb )
				).toBeTruthy(),
			{ timeout: 6000 }
		);
		expect( sent.find( ( s ) => 'restart' === s.verb ).args ).toEqual( [
			'a',
		] );
	}, 15000 );

	it( 'restart names one partition with the --partition option', async () => {
		// cmd_restart reads --partition off the OPTIONS; a bare token lands in
		// the positional TYPE filter instead, so the partition is ignored and
		// every partition of the topology restarts while the UI reports success.
		const { sent } = buildClient();
		const { result } = renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );

		act( () => {
			result.current.restart( 'a', 2 );
		} );

		await waitFor(
			() =>
				expect(
					sent.find( ( s ) => 'restart' === s.verb )
				).toBeTruthy(),
			{ timeout: 6000 }
		);
		expect( sent.find( ( s ) => 'restart' === s.verb ).args ).toEqual( [
			'a',
			'--partition=2',
		] );
	}, 15000 );

	// A refused mutation reaches the caller's handler with the topology name
	// it was about — the answer lands on the node that asked, a tick later,
	// so there is no promise to reject.
	it.each( [
		[ 'activate', 'b' ],
		[ 'deactivate', 'a' ],
		[ 'restart', 'a' ],
	] )(
		're-reads the board as soon as %s is answered, not on the next poll',
		async ( verb, name ) => {
			const { sent } = buildClient();
			const { result } = renderHook( () => useTopologyManager( {} ) );
			await waitFor( () =>
				expect(
					sent.filter( ( s ) => 'dump' === s.verb )
				).toHaveLength( 1 )
			);

			act( () => {
				result.current[ verb ]( name );
			} );

			// Well inside the 5 s poll: only the answer can have asked again.
			await waitFor(
				() =>
					expect(
						sent.filter( ( s ) => 'dump' === s.verb ).length
					).toBeGreaterThan( 1 ),
				{ timeout: 1500 }
			);
			expect( sent.findIndex( ( s ) => verb === s.verb ) ).toBeLessThan(
				sent.findLastIndex( ( s ) => 'dump' === s.verb )
			);
		},
		10000
	);

	it( 'reports a refused activate to onError, named', async () => {
		installRecordingWire(
			{
				dump_graph: DUMP_GRAPH,
				dump: TOPOLOGIES_LIST,
				activate: { message: 'topology not found' },
			},
			new Set( [ 'activate' ] )
		);
		const onError = jest.fn();
		const { result } = renderHook( () =>
			useTopologyManager( { onError } )
		);
		await act( async () => {} );

		act( () => {
			result.current.activate( 'x' );
		} );

		await waitFor( () => expect( onError ).toHaveBeenCalledTimes( 1 ), {
			timeout: 6000,
		} );
		expect( onError.mock.calls[ 0 ][ 0 ].name ).toBe( 'x' );
		expect( onError.mock.calls[ 0 ][ 0 ].message ).toContain(
			'topology not found'
		);
	}, 15000 );

	it( 'reports an activate reply carrying a warning to onWarning, named', async () => {
		installRecordingWire( {
			dump_graph: DUMP_GRAPH,
			dump: TOPOLOGIES_LIST,
			activate: {
				name: 'b',
				active: true,
				spawned: 2,
				warning:
					'these active topologies could not be checked for conflicts: broken-4410',
			},
		} );
		const onWarning = jest.fn();
		const { result } = renderHook( () =>
			useTopologyManager( { onWarning } )
		);
		await act( async () => {} );

		act( () => {
			result.current.activate( 'b' );
		} );

		await waitFor( () => expect( onWarning ).toHaveBeenCalledTimes( 1 ), {
			timeout: 6000,
		} );
		expect( onWarning.mock.calls[ 0 ][ 0 ] ).toEqual( {
			name: 'b',
			message:
				'these active topologies could not be checked for conflicts: broken-4410',
		} );
	}, 15000 );

	it( 'each poll fires both dump_graph and topologies dump', async () => {
		const { sent } = buildClient();
		renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );

		expect( sent.some( ( s ) => 'dump_graph' === s.verb ) ).toBe( true );
		expect( sent.some( ( s ) => 'dump' === s.verb ) ).toBe( true );
	} );

	it( 'is a genuine node graph: toolkit boundary + a Fetcher per source fanned from its own Tee', async () => {
		buildClient();
		renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );

		for ( const name of [
			'_http',
			'topologies:shell',
			'freshness:timer',
		] ) {
			expect( Core.node( name ) ).toBeTruthy();
		}
		// Both sources pass the fleet board's own Tap, never the console's.
		expect( boardNode( 'worker-status', 'fetch' ).target ).toBe(
			'topologies:shell/_http/workers'
		);
		expect( boardNode( 'topologies', 'fetch' ).target ).toBe(
			'topologies:shell/_http/topologies'
		);
		for ( const source of [ 'worker-status', 'topologies' ] ) {
			expect( boardNode( source, 'tee' ).target ).toEqual( [
				boardNode( source, 'fetch' ).name,
			] );
			expect( boardNode( source, 'timer' ) ).toBeTruthy();
		}
	} );

	it( 'puts WorkerStatusTransform on a graph edge: the gate fans to the transform, the transform targets the worker view', async () => {
		buildClient();
		renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );

		// Transform rides the receiver-Tee to view edge, NOT inside the view.
		const transform = boardNode( 'worker-status', 'transform' );
		expect( transform ).toBeTruthy();
		expect( transform.target ).toBe(
			boardNode( 'worker-status', 'view' ).name
		);
		// The worker-status gate fans an answer into the transform.
		expect( boardNode( 'worker-status', 'in:current' ).target ).toEqual( [
			transform.name,
		] );
	} );

	// @longform A Router bounces a poll aimed at a missing CI as a bare string
	// that echoes no arguments. The gate sends it to the view itself, around
	// the transform, so the board shows why instead of a model frozen silent.
	it( 'shows a NOT_AVAILABLE bounce for the standing poll on the worker view', async () => {
		installFakeCommandWire( ( m ) =>
			'dump' === m[ VALUE ]?.name ? TOPOLOGIES_LIST : undefined
		);
		renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );
		expect( boardNode( 'worker-status', 'fetch' ).outbox ).toHaveLength(
			1
		);

		const bounce = newMessage();
		bounce[ TYPE ] = TM_ERROR;
		bounce[ TO ] = boardNode( 'worker-status', 'in' ).name;
		bounce[ VALUE ] = 'NOT_AVAILABLE\n';
		await act( async () => {
			Core.node( '_command_interpreter' ).fill( bounce );
		} );

		expect( boardNode( 'worker-status', 'view' ).view.error ).toMatch(
			/NOT_AVAILABLE/
		);
	} );

	it( 'one poll tick batches both slice commands into ONE HttpOut POST', async () => {
		const { wire } = buildClient();
		renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );
		wire.batches.length = 0;

		// The mount's first load already fired; this poll is slower than the
		// tick, so it is due again only once its own cadence has elapsed.
		const realNow = Date.now;
		Date.now = () => realNow() + 6000;
		try {
			await act( async () => {
				Core.node( '_router' ).fireCb();
			} );
		} finally {
			Date.now = realNow;
		}

		expect( wire.batches.length ).toBe( 1 );
		const verbs = wire.batches[ 0 ].map( ( m ) => m[ VALUE ].name ).sort();
		expect( verbs ).toEqual( [ 'dump', 'dump_graph' ] );
	} );

	it( 'exposes connected state', async () => {
		buildClient();
		const { result } = renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );
		expect( result.current ).toHaveProperty( 'connected' );
	} );

	it( 'goes disconnected when the channel wedges past three poll intervals', async () => {
		// Fake timers drive the poll interval AND Date.now, aging the clock.
		jest.useFakeTimers();
		try {
			installWedgingWire();
			const { result, rerender } = renderHook( () =>
				useTopologyManager( {} )
			);
			await act( async () => {} );
			// First poll succeeded → connected.
			expect( result.current.connected ).toBe( true );

			// Under 3 × 5000ms of silence is still fresh…
			await act( async () => jest.advanceTimersByTime( 14000 ) );
			rerender();
			expect( result.current.connected ).toBe( true );

			// …past it, the wedged channel reads as disconnected.
			await act( async () => jest.advanceTimersByTime( 2000 ) );
			rerender();
			expect( result.current.connected ).toBe( false );
		} finally {
			jest.useRealTimers();
		}
	} );

	it( 'stays connected while a hidden tab ages the clock (polling is paused)', async () => {
		jest.useFakeTimers();
		try {
			installWedgingWire();
			const { result, rerender } = renderHook( () =>
				useTopologyManager( {} )
			);
			await act( async () => {} );

			// Hidden: the same silence that wedges a visible tab is expected.
			mockPageVisible = false;
			await act( async () => jest.advanceTimersByTime( 16000 ) );
			rerender();
			expect( result.current.connected ).toBe( true );
		} finally {
			jest.useRealTimers();
		}
	} );

	it( 'reports disconnected when a poll reply comes back TM_ERROR', async () => {
		installRecordingWire(
			{
				dump_graph: DUMP_GRAPH,
				dump: { message: 'topologies unavailable' },
			},
			new Set( [ 'dump' ] )
		);
		const { result } = renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );
		expect( result.current.connected ).toBe( false );
	} );

	it( 'does not flash disconnected before the very first poll lands', async () => {
		buildClient();
		const { result } = renderHook( () => useTopologyManager( {} ) );
		// Nothing has polled yet; the never-stamped clock is not "stale".
		expect( result.current.connected ).toBe( true );
		await act( async () => {} );
	} );

	it( 'stays connected while replies keep arriving (fresh polls)', async () => {
		buildClient();
		const { result } = renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );
		expect( result.current.connected ).toBe( true );
	} );
} );

// LEAN dump_graph payload: per-partition liveness + probe rows to workers.
function healthDump( {
	workers,
	heartbeatIntervalS = 10,
	currentTime,
	bytesRead = 0,
} ) {
	const dump = {
		// Liveness only — heartbeat_age + state per (type, partition).
		workers: workers.map( ( w ) => ( {
			type: w.type,
			partition: w.partition,
			state: w.state,
			started_at: w.started_at,
			heartbeat_age: w.heartbeat_age,
			heartbeat_at: 999,
			restart_pending: false,
		} ) ),
		// Probe STATE — `distance` reconstructs to `behind`.
		consumers: workers.map( ( w ) => ( {
			reader: `a.p${ w.partition }`,
			source: `a.p${ w.partition }`,
			partition: w.partition,
			cursor_segment: 0,
			cursor_offset: 0,
			end_segment: 0,
			end_size: 0,
			distance: w.behind,
			msgs: 0,
			bytes_read: bytesRead,
			elapsed_ms: 15_000,
		} ) ),
		logs: workers.map( ( w ) => ( {
			name: `a.p${ w.partition }`,
			partitions: [
				{ partition: w.partition, segments: [], total_size: 0 },
			],
			segment_size: 16 * 1024 * 1024,
		} ) ),
		graph: {
			a: {
				nodes: [
					{ name: 'a-in', kind: 'consumer', reads: 'a.p{partition}' },
					{ name: 'a-log', kind: 'log', writes: 'a.p{partition}' },
				],
				edges: [ [ 'a-in', 'a-log' ] ],
			},
		},
	};
	if ( heartbeatIntervalS !== undefined ) {
		dump.heartbeat_interval_s = heartbeatIntervalS;
	}
	if ( currentTime !== undefined ) {
		dump.timestamp = currentTime;
	}
	return dump;
}

const TOPOLOGY_A_LIST = {
	topologies: [
		{
			name: 'a',
			source: 'stock',
			active: true,
			num_partitions: 2,
			includes: [],
		},
	],
	user_dir: '/tmp/topologies',
};

// Single-poll client over the lean dump: read_rate has no delta yet, so 0.
function healthClient( opts ) {
	return installRecordingWire( {
		dump_graph: healthDump( opts ),
		dump: TOPOLOGY_A_LIST,
	} );
}

// A lean per-partition fixture: liveness (state/heartbeat_age) + probe behind.
function worker( partition, { heartbeatAge, behind, state = 'live' } ) {
	return {
		type: 'a',
		partition,
		state,
		started_at: 1000,
		heartbeat_age: heartbeatAge,
		behind,
	};
}

// Poll once with the lean dump; return topology `a`'s merged row.
async function pollHealth( opts ) {
	healthClient( opts );
	const { result } = renderHook( () => useTopologyManager( {} ) );
	await act( async () => {} );
	return result.current.topologies.find( ( t ) => 'a' === t.name );
}

/**
 * Poll once with every reader's newest probe record reading 150 bytes over its
 * 15-second window, the 10 B/s the health roll-up divides each backlog by.
 *
 * @param {Array} workers Lean per-partition fixtures.
 * @return {Object} Topology `a`'s merged row.
 */
function pollHealthAtTenBytesPerSecond( workers ) {
	return pollHealth( { workers, currentTime: 1000, bytesRead: 150 } );
}

describe( 'useTopologyManager — partition stall + rolled-up health', () => {
	it( 'stalls a partition when the server marks its heartbeat stale', async () => {
		const row = await pollHealth( {
			heartbeatIntervalS: 10,
			workers: [
				worker( 0, { heartbeatAge: 29, behind: 0 } ),
				worker( 1, {
					heartbeatAge: 900,
					behind: 0,
					state: 'stale',
				} ),
			],
		} );
		const byPart = Object.fromEntries(
			row.partitions.map( ( p ) => [ p.partition, p ] )
		);
		expect( byPart[ 0 ].stalled ).toBe( false );
		expect( byPart[ 1 ].stalled ).toBe( true );
		expect( row.health ).toBe( 'stalled' );
	} );

	it( 'defers to the server flag rather than re-deriving from heartbeat age', async () => {
		// The server judges each heartbeat against the topology's OWN declared
		// stale_timeout — 600s for the job pools. Re-deriving here as interval×3
		// called a live job-worker stalled at 31s, so the dashboard contradicted
		// `wp nodes status` reading the very same heartbeat.
		const row = await pollHealth( {
			heartbeatIntervalS: 10,
			workers: [ worker( 0, { heartbeatAge: 90, behind: 0 } ) ],
		} );
		expect( row.partitions[ 0 ].stalled ).toBe( false );
		expect( row.health ).toBe( 'ok' );
	} );

	it( 'rolls up to health=behind when a consumer is behind but the partitions did not stall', async () => {
		const row = await pollHealth( {
			heartbeatIntervalS: 10,
			workers: [
				worker( 0, { heartbeatAge: 5, behind: 0 } ),
				worker( 1, { heartbeatAge: 5, behind: 4096 } ),
			],
		} );
		expect( row.partitions.every( ( p ) => ! p.stalled ) ).toBe( true );
		expect( row.health ).toBe( 'behind' );
		// No read progress at all — the catch-up ETA never arrives.
		expect( row.etaSeconds ).toBe( Infinity );
	} );

	it( 'lets a heartbeat stall outrank a behind consumer', async () => {
		const row = await pollHealth( {
			heartbeatIntervalS: 10,
			workers: [
				worker( 0, {
					heartbeatAge: 900,
					behind: 4096,
					state: 'stale',
				} ),
			],
		} );
		expect( row.health ).toBe( 'stalled' );
	} );

	it( 'does NOT count a sub-minute catch-up ETA as behind', async () => {
		// 100 bytes behind at 10 B/s = a 10s ETA — caught up enough.
		const row = await pollHealthAtTenBytesPerSecond( [
			worker( 0, { heartbeatAge: 5, behind: 100 } ),
		] );
		expect( row.health ).toBe( 'ok' );
		expect( row.etaSeconds ).toBe( 10 );
	} );

	it( 'counts a >=1min ETA as behind and reports the WORST partition eta', async () => {
		const row = await pollHealthAtTenBytesPerSecond( [
			worker( 0, { heartbeatAge: 5, behind: 100 } ),
			worker( 1, { heartbeatAge: 5, behind: 6000 } ),
		] );
		expect( row.health ).toBe( 'behind' );
		expect( row.etaSeconds ).toBe( 600 );
	} );

	it( 'gives an inactive topology no partitions, health ok, and eta 0', async () => {
		buildClient();
		const { result } = renderHook( () => useTopologyManager( {} ) );
		await act( async () => {} );

		const row = result.current.topologies.find( ( t ) => 'b' === t.name );
		expect( row.status ).toBeNull();
		expect( row.partitions ).toEqual( [] );
		expect( row.health ).toBe( 'ok' );
		expect( row.etaSeconds ).toBe( 0 );
	} );

	it( 'rolls up to health=ok when nothing is stalled or behind', async () => {
		const row = await pollHealth( {
			heartbeatIntervalS: 10,
			workers: [
				worker( 0, { heartbeatAge: 5, behind: 0 } ),
				worker( 1, { heartbeatAge: 5, behind: 0 } ),
			],
		} );
		expect( row.health ).toBe( 'ok' );
		expect( row.etaSeconds ).toBe( 0 );
	} );

	it( 'does not flag a never-heartbeated worker (heartbeat_age null) as stalled', async () => {
		const row = await pollHealth( {
			heartbeatIntervalS: 10,
			workers: [ worker( 0, { heartbeatAge: null, behind: 0 } ) ],
		} );
		expect( row.partitions.every( ( p ) => ! p.stalled ) ).toBe( true );
		expect( row.health ).toBe( 'ok' );
	} );
} );
