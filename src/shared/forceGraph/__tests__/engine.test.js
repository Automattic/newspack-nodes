/**
 * Tests for the force graph's engine: when a layout runs, paints and rests, run
 * on real d3 with fake timers and a clock that makes each frame one tick.
 *
 * d3-timer binds the frame scheduler as it loads, so the fake timers come
 * first and the modules are required after them. The d3 module is the real
 * one, wrapped to show the simulation and the timer.
 */

let mockSimulation;
let mockTimer;

jest.mock( 'd3', () => {
	const actual = jest.requireActual( 'd3' );
	const { watchTimer } = require( './watchTimer' );
	return {
		...actual,
		forceSimulation: ( ...args ) =>
			( mockSimulation = actual.forceSimulation( ...args ) ),
		timer: ( ...args ) =>
			( mockTimer = watchTimer( actual.timer( ...args ) ) ),
	};
} );

jest.useFakeTimers();

const { extent, polygonContains } = require( 'd3' );
const { createEngine } = require( '../engine' );
const { CHARGE } = require( '../forces' );
const { hullPoints } = require( '../hulls' );

const node = ( id, extra = {} ) => ( { id, label: id, ...extra } );
const group = ( id, parent = null ) => ( { id, parent } );
const link = ( source, target, extra = {} ) => ( { source, target, ...extra } );
const pad = ( i ) => String( i ).padStart( 2, '0' );
const times = ( count, make ) =>
	Array.from( { length: count }, ( _, i ) => make( i ) );

const SIZE = { width: 1313, height: 777 };

/** Milliseconds of ticks in a frame that is not painted. */
const SLICE_MS = 12;

/** Ticks from alpha 0.5 to a stop. */
const LAYOUT_TICKS = 826;

/** Ticks no layout here needs, so a run that reaches it never stops. */
const TOO_MANY = 4000;

/** Frames between rate polls: two seconds. */
const POLL_FRAMES = 125;

/** The class graph's fixture: four nested groups and links across them. */
const classGraph = () => ( {
	nodes: [
		...times( 30, ( i ) =>
			node( `Base_${ pad( i ) }`, { group: 'alpha' } )
		),
		...times( 14, ( i ) =>
			node( `An_Administration_Page_With_A_Long_Name_${ pad( i ) }`, {
				group: 'alpha/admin',
			} )
		),
		...times( 24, ( i ) =>
			node( `Report_${ pad( i ) }`, { group: 'beta/reports' } )
		),
		...times( 40, ( i ) =>
			node( `Job_${ pad( i ) }`, { group: 'beta/jobs' } )
		),
		node( 'RuntimeException' ),
	],
	links: [
		...times( 29, ( i ) => link( `Base_${ pad( i + 1 ) }`, 'Base_00' ) ),
		...times( 14, ( i ) =>
			link(
				`An_Administration_Page_With_A_Long_Name_${ pad( i ) }`,
				'Base_01'
			)
		),
		...times( 24, ( i ) =>
			link( `Report_${ pad( i ) }`, `Base_${ pad( ( i * 7 ) % 30 ) }` )
		),
		...times( 8, ( i ) => link( `Job_${ pad( i ) }`, 'Base_00' ) ),
		...times( 6, ( i ) =>
			link( `Job_${ pad( i + 8 ) }`, 'RuntimeException' )
		),
	],
	groups: [
		group( 'alpha' ),
		group( 'alpha/admin', 'alpha' ),
		group( 'beta' ),
		group( 'beta/reports', 'beta' ),
		group( 'beta/jobs', 'beta' ),
	],
} );

const ungrouped = ( { nodes, links } ) => ( {
	nodes: nodes.map( ( { group: _group, ...rest } ) => rest ),
	links,
	groups: [],
} );

/** Two linked groups of six, one within the other. */
const twoGroups = () => ( {
	nodes: times( 12, ( i ) =>
		node( `n${ pad( i ) }`, { group: i < 6 ? 'g' : 'g/sub' } )
	),
	links: times( 12, ( i ) =>
		link( `n${ pad( i ) }`, `n${ pad( ( i * 5 + 1 ) % 12 ) }` )
	),
	groups: [ group( 'g' ), group( 'g/sub', 'g' ) ],
} );

/** A path of three, and a fourth node by itself. */
const small = () => ( {
	nodes: [ node( 'a' ), node( 'b' ), node( 'c' ), node( 'd' ) ],
	links: [ link( 'a', 'b' ), link( 'b', 'c' ) ],
	groups: [],
} );

const without = ( { nodes, links, groups }, id ) => ( {
	nodes: nodes.filter( ( one ) => id !== one.id ),
	links: links.filter(
		( { source, target } ) => id !== source && id !== target
	),
	groups,
} );

const withNode = ( { nodes, links, groups }, one, ...more ) => ( {
	nodes: [ ...nodes, one ],
	links: [ ...links, ...more ],
	groups,
} );

// What `performance.now` answers, which d3 reads: it never goes back.
let clock = 1000;

/**
 * Make each read of the clock move it on. By a slice, the default, a frame is
 * one tick.
 *
 * @param {number} step Milliseconds.
 */
const stepClock = ( step = SLICE_MS ) => {
	jest.spyOn( performance, 'now' ).mockImplementation(
		() => ( clock += step )
	);
};

/** Each engine's timer. */
const timers = new Map();
const make = ( { live = false, ...options } = {} ) => {
	const engine = createEngine( { ...SIZE, onTick: () => {}, ...options } );
	engine.setLive( live );
	timers.set( engine, mockTimer );
	return engine;
};

// Whether an engine has frames to come.
const isRunning = ( engine ) => timers.get( engine ).runs;

const frames = ( count ) => {
	for ( let i = 0; i < count; i++ ) {
		jest.advanceTimersToNextFrame();
	}
};

/**
 * Run the frames of a stretch of time, which they alone take.
 *
 * @param {number} ms      Milliseconds.
 * @param {number} [frame] Milliseconds from one frame to the next.
 */
const pass = ( ms, frame = 20 ) => {
	stepClock( 0 );
	for ( const end = clock + ms; clock < end;  ) {
		clock += frame;
		frames( 1 );
	}
};

/**
 * Run frames until the layout is still.
 *
 * @param {Object} engine The engine.
 * @return {number} Frames run.
 */
const settle = ( engine ) => {
	let count = 0;
	while ( isRunning( engine ) && count < TOO_MANY ) {
		frames( 1 );
		count++;
	}
	return count;
};

const settled = ( graph = small(), options = {}, key = 'k7' ) => {
	const engine = make( options );
	engine.setGraph( graph, key );
	settle( engine );
	return engine;
};

// Where a full layout of a graph starts, on a canvas of this size.
const placed = ( graph, size = SIZE ) => {
	const engine = make( size );
	engine.setPaused( true );
	engine.setGraph( graph, 'k7' );
	return spots( engine );
};

// A graph whose full layout has just begun.
const begun = ( graph = small(), options = {} ) => {
	const engine = make( options );
	engine.setGraph( graph, 'k7' );
	return engine;
};

const leaf = ( engine, id ) => engine.model().byId.get( id );
const spots = ( engine ) =>
	engine.model().leaves.map( ( { id, x, y } ) => [ id, x, y ] );
// The nodes a group holds, at any depth, and where each stands.
const spotsOf = ( engine, id ) =>
	engine
		.model()
		.branches.find( ( branch ) => id === branch.group.id )
		.leafNodes.map( ( one ) => ( { ...one } ) );
const ratesOf = ( engine, rate ) =>
	new Map( engine.model().leaves.map( ( { id }, i ) => [ id, rate( i ) ] ) );
const poll = ( engine, rate = ( i ) => ( i * 13 ) % 137 ) =>
	engine.setRates( ratesOf( engine, rate ) );

const pairs = ( list, test ) =>
	list.flatMap( ( a, i ) =>
		list
			.slice( i + 1 )
			.filter( ( b ) => test( a, b ) )
			.map( ( b ) => `${ a.id } ${ b.id }` )
	);

const overlappingLabels = ( { leaves } ) =>
	pairs(
		leaves,
		( a, b ) =>
			Math.abs( a.x - b.x ) < a.halfW + b.halfW &&
			Math.abs( a.y - b.y ) < a.halfH + b.halfH
	);

// Convex polygons overlap unless an edge of either parts them.
const collide = ( a, b ) =>
	[ a, b ].every( ( polygon ) =>
		polygon.every( ( p, i ) => {
			const q = polygon[ ( i + 1 ) % polygon.length ];
			const along = ( v ) =>
				v[ 0 ] * ( q[ 1 ] - p[ 1 ] ) + v[ 1 ] * ( p[ 0 ] - q[ 0 ] );
			const [ a0, a1 ] = extent( a, along );
			const [ b0, b1 ] = extent( b, along );
			return a1 > b0 && b1 > a0;
		} )
	);

const overlappingHulls = ( { branches } ) =>
	pairs(
		branches,
		( a, b ) =>
			! a.ancestors.has( b ) &&
			! b.ancestors.has( a ) &&
			collide( hullPoints( a.leafNodes ), hullPoints( b.leafNodes ) )
	);

const labelsOutsideHulls = ( { leaves } ) =>
	leaves.filter( ( { parent, x, y, halfW, halfH } ) => {
		const hull = parent && hullPoints( parent.leafNodes );
		return (
			hull &&
			! [
				[ -1, -1 ],
				[ 1, -1 ],
				[ 1, 1 ],
				[ -1, 1 ],
			].every( ( [ dx, dy ] ) =>
				polygonContains( hull, [ x + dx * halfW, y + dy * halfH ] )
			)
		);
	} );

// Hulls part and hold their labels; labels may meet, as in the visualizer.
const expectClear = ( model ) => {
	expect( overlappingHulls( model ) ).toEqual( [] );
	expect( labelsOutsideHulls( model ) ).toEqual( [] );
};

const expectFinite = ( engine ) =>
	engine.model().leaves.forEach( ( { x, y } ) => {
		expect( Number.isFinite( x ) ).toBe( true );
		expect( Number.isFinite( y ) ).toBe( true );
	} );

beforeEach( () => {
	stepClock();
} );

afterEach( () => {
	timers.forEach( ( _timer, engine ) => engine.destroy() );
	timers.clear();
	jest.restoreAllMocks();
} );

describe( 'the forces', () => {
	it( 'hold three sidecars on one patron steady, each pulled hard', () => {
		const sides = [ 'source', 'offsetlog', 'deadletter' ];
		const engine = make();
		engine.setGraph(
			{
				nodes: [
					node( 'hub', { center: true } ),
					...[ 'a', 'b', 'c' ].map( ( id ) => node( id ) ),
					...[ 'a', 'b', 'c' ].flatMap( ( id ) =>
						sides.map( ( side ) =>
							node( `${ id }:${ side }`, { scale: 0.8 } )
						)
					),
				],
				links: [
					link( 'a', 'b' ),
					link( 'b', 'c' ),
					...[ 'a', 'b', 'c' ].flatMap( ( id ) =>
						sides.map( ( side ) =>
							link( `${ id }:${ side }`, id, {
								gap: 30,
								tight: true,
							} )
						)
					),
				],
				groups: [],
			},
			'k'
		);
		let widest = 0;
		for ( let f = 0; f < 900; f++ ) {
			frames( 1 );
			for ( const one of engine.model().leaves ) {
				widest = Math.max( widest, Math.hypot( one.vx, one.vy ) );
			}
		}
		const gaps = engine
			.model()
			.links.filter( ( { link: l } ) => l.tight )
			.map(
				( { source, target } ) =>
					Math.hypot( source.x - target.x, source.y - target.y ) -
					source.halfW -
					target.halfW
			);

		expect( widest ).toBeLessThan( 200 );
		expect( Math.max( ...gaps ) ).toBeLessThan( 36 );
	} );

	it( 'are a pull of 0.1 on each group toward the centre, a charge of -1000 on every leaf, and a pull of 1 to 30 pixels between rects on each line within one directory and of 0.1 on each line across, loose ones aside', () => {
		const engine = settled( {
			nodes: [
				node( 'a', { group: 'g' } ),
				node( 'b', { group: 'g' } ),
				node( 'c' ),
			],
			links: [
				link( 'a', 'b' ),
				link( 'b', 'c' ),
				link( 'a', 'c', { loose: true } ),
			],
			groups: [ group( 'g' ) ],
		} );
		expect( mockSimulation.force( 'center' ) ).toBeUndefined();
		[ 'x', 'y' ].forEach( ( name ) =>
			expect( mockSimulation.force( name ) ).toBeUndefined()
		);
		expect( mockSimulation.force( 'centre' ) ).toBeDefined();
		expect( mockSimulation.force( 'parallel' ) ).toBeDefined();
		expect( mockSimulation.force( 'terminals' ) ).toBeDefined();
		expect( mockSimulation.force( 'offLines' ) ).toBeUndefined();
		engine
			.model()
			.leaves.forEach( ( one ) =>
				expect(
					mockSimulation.force( 'charge' ).strength()( one )
				).toBe( -1000 )
			);
		const pull = mockSimulation.force( 'link' );
		expect(
			pull.links().map( ( one ) => [ one.source.id, one.target.id ] )
		).toEqual( [ [ 'a', 'b' ] ] );
		const [ first ] = pull.links();
		expect( pull.distance()( first ) ).toBe(
			30 + first.source.halfW + first.target.halfW
		);
		expect( pull.strength()( first ) ).toBe( 1 );
		const reach = mockSimulation.force( 'reach' );
		expect(
			reach.links().map( ( one ) => [ one.source.id, one.target.id ] )
		).toEqual( [ [ 'b', 'c' ] ] );
		const [ across ] = reach.links();
		expect( reach.distance()( across ) ).toBe(
			30 + across.source.halfW + across.target.halfW
		);
		expect( reach.strength()( across ) ).toBe( 0.1 );
	} );

	it( 'gives a free chain no turn through its lines', () => {
		const engine = make();
		engine.setPaused( true );
		// b holds two lines and a, c one each, so d3 moves each end unevenly.
		engine.setGraph(
			{
				nodes: [ node( 'a' ), node( 'b' ), node( 'c' ) ],
				links: [ link( 'a', 'b' ), link( 'b', 'c' ) ],
				groups: [],
			},
			'k7'
		);
		const { leaves } = engine.model();
		[
			[ -400, 30 ],
			[ 0, 0 ],
			[ 500, -60 ],
		].forEach( ( [ x, y ], i ) =>
			Object.assign( leaves[ i ], { x, y, vx: 0, vy: 0 } )
		);
		for ( const name of [ 'link', 'tether', 'reach', 'terminals' ] ) {
			mockSimulation.force( name )( 1 );
		}
		const [ mx, my ] = [ 'x', 'y' ].map(
			( key ) => leaves.reduce( ( sum, one ) => sum + one[ key ], 0 ) / 3
		);
		const turn = leaves.reduce(
			( sum, { x, y, vx, vy } ) =>
				sum + ( x - mx ) * vy - ( y - my ) * vx,
			0
		);
		expect( Math.abs( turn ) ).toBeLessThan( 1e-9 );
		expect( leaves[ 0 ].vx ).toBeGreaterThan( 0 );
	} );

	it.each( [ false, true ] )(
		'hold a part apart from the rest beside the largest, live %s',
		( live ) => {
			const hub = times( 24, ( i ) => node( `h${ pad( i ) }` ) );
			const engine = settled(
				{
					nodes: [ ...hub, node( 'ruru' ), node( 'kea' ) ],
					links: [
						...hub
							.slice( 1 )
							.map( ( one ) => link( 'h00', one.id ) ),
						link( 'ruru', 'kea' ),
					],
					groups: [],
				},
				{ live }
			);
			const from = ( { x, y } ) =>
				Math.hypot( x - SIZE.width / 2, y - SIZE.height / 2 );
			const spread = hub
				.map( ( one ) => from( leaf( engine, one.id ) ) )
				.sort( ( a, b ) => a - b );
			const reach = spread[ spread.length - 1 ];
			[ 'ruru', 'kea' ].forEach( ( id ) => {
				const gap = from( leaf( engine, id ) );
				expect( gap ).toBeLessThan( reach * 3 );
				expect( gap ).toBeGreaterThan( spread[ spread.length >> 1 ] );
			} );
		}
	);
} );

describe( 'a full layout', () => {
	it( 'runs on the first graph with nodes, and stops', () => {
		const engine = make();
		expect( isRunning( engine ) ).toBe( false );
		engine.setGraph( { nodes: [], links: [], groups: [] }, 'k7' );
		expect( isRunning( engine ) ).toBe( false );

		engine.setGraph( small(), 'k7' );
		expect( isRunning( engine ) ).toBe( true );
		expect( engine.runsUnpainted() ).toBe( false );
		expect( mockSimulation.alpha() ).toBe( 0.5 );
		expect( settle( engine ) ).toBe( LAYOUT_TICKS );

		const still = spots( engine );
		frames( 50 );
		expect( spots( engine ) ).toEqual( still );
	} );

	it( 'runs again on a changed key', () => {
		const engine = settled();

		engine.setGraph( small(), 'k8' );
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alpha() ).toBe( 0.5 );
		expect( settle( engine ) ).toBe( LAYOUT_TICKS );
	} );

	it( 'runs again on reset, and ends where the first one did', () => {
		const engine = settled( twoGroups() );
		const first = spots( engine );
		engine.drag( 'n07', 5000, 4000 );
		engine.drop();
		settle( engine );
		expect( spots( engine ) ).not.toEqual( first );

		engine.reset();
		expect( isRunning( engine ) ).toBe( true );
		expect( settle( engine ) ).toBe( LAYOUT_TICKS );
		expect( spots( engine ) ).toEqual( first );
	} );

	it( 'is where a graph that changed key while empty starts', () => {
		const engine = settled();
		engine.setGraph( { nodes: [], links: [], groups: [] }, 'k8' );
		expect( isRunning( engine ) ).toBe( false );

		engine.setGraph( small(), 'k8' );
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alpha() ).toBe( 0.5 );
		expect( spots( engine ) ).toEqual( placed( small() ) );
	} );

	it( 'is where a graph that emptied starts again, under one key', () => {
		const engine = settled();
		engine.drag( 'a', 2222, 1777 );
		engine.drop();
		settle( engine );
		engine.setGraph( { nodes: [], links: [], groups: [] }, 'k7' );

		engine.setGraph( small(), 'k7' );
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alpha() ).toBe( 0.5 );
		expect( spots( engine ) ).toEqual( placed( small() ) );
	} );

	it( 'registers the boxes ahead of the forces that read them', () => {
		const engine = make();
		engine.setSize( { width: 1414, height: 888 } );
		engine.setGraph( small(), 'k7' );
		const order = [];
		const names = [
			'link',
			'boxes',
			'cohesion',
			'centre',
			'siblings',
			'charge',
			'dock',
		];
		names.forEach( ( name ) => {
			const force = mockSimulation.force( name );
			mockSimulation.force( name, ( alpha ) => {
				order.push( name );
				force( alpha );
			} );
		} );
		frames( 1 );
		expect( order ).toEqual( names );
	} );

	it( 'pulls a line to the gap it names between its ends’ edges, else 30, and a loose line not at all', () => {
		settled( {
			nodes: [ 'a', 'b', 'c', 'd' ].map( ( id ) => node( id ) ),
			links: [
				link( 'a', 'b' ),
				link( 'b', 'c', { gap: 35, tight: true } ),
				link( 'c', 'd', { gap: 45, loose: true } ),
			],
			groups: [],
		} );
		const gap = ( name ) => {
			const force = mockSimulation.force( name );
			return force
				.links()
				.map(
					( one ) =>
						force.distance()( one ) -
						one.source.halfW -
						one.target.halfW
				);
		};

		expect( gap( 'link' ) ).toEqual( [ 30 ] );
		expect( gap( 'tether' ) ).toEqual( [ 35 ] );
		expect( mockSimulation.force( 'slack' ) ).toBeUndefined();
	} );

	it( 'pulls a line at a busy end out to the ring that seats every line of that end', () => {
		settled( {
			nodes: [
				node( 'hub' ),
				...times( 23, ( i ) => node( `l${ pad( i ) }` ) ),
			],
			links: times( 23, ( i ) => link( 'hub', `l${ pad( i ) }` ) ),
			groups: [],
		} );
		const pull = mockSimulation.force( 'link' );
		const [ first ] = pull.links();
		expect( pull.distance()( first ) ).toBeCloseTo(
			( 23 * ( 24 + 15 ) ) / ( 2 * Math.PI ),
			6
		);
	} );

	it( 'keeps a line to the gap it names, however busy its end', () => {
		settled( {
			nodes: [
				node( 'hub' ),
				...times( 23, ( i ) => node( `l${ pad( i ) }` ) ),
			],
			links: times( 23, ( i ) =>
				link( 'hub', `l${ pad( i ) }`, { gap: 35 } )
			),
			groups: [],
		} );
		const pull = mockSimulation.force( 'link' );
		const [ first ] = pull.links();
		expect( pull.distance()( first ) ).toBe(
			35 + first.source.halfW + first.target.halfW
		);
	} );

	it( 'pulls a line to 30 pixels between its ends’ edges, live or not', () => {
		const engine = settled();
		const [ first ] = engine.model().pulls;
		const edges = 30 + first.source.halfW + first.target.halfW;
		expect( mockSimulation.force( 'link' ).distance()( first ) ).toBe(
			edges
		);
		engine.setLive( true );
		expect( mockSimulation.force( 'link' ).distance()( first ) ).toBe(
			edges
		);
	} );

	it( 'ends with a pulled pair the link distance apart or more', () => {
		const engine = settled();
		const { pulls } = engine.model();
		const [ { source, target } ] = pulls;
		const distance = 30 + source.halfW + target.halfW;
		expect( mockSimulation.force( 'link' ).distance()( pulls[ 0 ] ) ).toBe(
			distance
		);
		expect( mockSimulation.force( 'link' ).strength()( pulls[ 0 ] ) ).toBe(
			1
		);
		expect(
			Math.hypot( source.x - target.x, source.y - target.y )
		).toBeGreaterThan( distance - 10 );
	} );

	it( 'pulls a link as hard as it asks', () => {
		const engine = settled( {
			...small(),
			links: [
				link( 'a', 'b', { strength: 0.23 } ),
				link( 'b', 'c', { strength: undefined } ),
			],
		} );
		expect(
			engine
				.model()
				.pulls.map( mockSimulation.force( 'link' ).strength() )
		).toEqual( [ 0.23, 1 ] );
	} );

	it( 'pulls an unnamed line at 1.5 over the root of the lines its less joined end holds, at most 1', () => {
		const engine = settled( {
			nodes: [ node( 'h' ), node( 'a' ), node( 'b' ), node( 'c' ) ],
			links: [
				link( 'h', 'a' ),
				link( 'h', 'b' ),
				link( 'h', 'c' ),
				link( 'a', 'b', { tight: true } ),
				link( 'c', 'a', { strength: 0.23 } ),
			],
			groups: [],
		} );
		const pulled = ( force ) =>
			mockSimulation
				.force( force )
				.links()
				.map( ( one ) => [
					`${ one.source.id }${ one.target.id }`,
					mockSimulation.force( force ).strength()( one ),
				] );
		expect( pulled( 'link' ) ).toEqual( [
			[ 'ha', 1.5 / Math.sqrt( 3 ) ],
			[ 'hb', 1 ],
			[ 'hc', 1 ],
			[ 'ca', 0.23 ],
		] );
		expect( pulled( 'tether' ) ).toEqual( [ [ 'ab', 1 ] ] );
		expect( engine.model().pulls ).toHaveLength( 5 );
	} );

	it( 'ends with a pair of its own distance that far apart', () => {
		const engine = settled( {
			...small(),
			links: [
				link( 'a', 'b', { distance: 131 } ),
				link( 'b', 'c', { distance: undefined } ),
			],
		} );
		const apart = ( one, two ) =>
			Math.hypot(
				leaf( engine, one ).x - leaf( engine, two ).x,
				leaf( engine, one ).y - leaf( engine, two ).y
			);
		const edges =
			30 + leaf( engine, 'b' ).halfW + leaf( engine, 'c' ).halfW;
		expect(
			engine
				.model()
				.pulls.map( mockSimulation.force( 'link' ).distance() )
		).toEqual( [ 131, edges ] );
		expect( Math.abs( apart( 'a', 'b' ) - 131 ) ).toBeLessThan( 30 );
		expect( apart( 'b', 'c' ) ).toBeGreaterThan( edges - 10 );
	} );

	it( 'takes the canvas it is given', () => {
		const near = settled( small() );
		const far = make();
		far.setSize( { width: 9313, height: 8777 } );
		far.setGraph( small(), 'k7' );
		settle( far );
		expect( leaf( far, 'a' ).x - leaf( near, 'a' ).x ).toBeGreaterThan(
			3000
		);
	} );

	it( 'is drawn toward the centre of a canvas resized under it', () => {
		const engine = settled();
		const before = leaf( engine, 'd' ).x;
		engine.setSize( { width: 9313, height: 777 } );
		expect( isRunning( engine ) ).toBe( false );
		engine.drag( 'd', before + 1, leaf( engine, 'd' ).y );
		engine.drop();
		settle( engine );
		expect( leaf( engine, 'd' ).x - before ).toBeGreaterThan( 300 );
	} );
} );

describe( 'a full layout in motion', () => {
	it( 'runs one tick a painted frame, however fast its ticks', () => {
		stepClock( 0 );
		const engine = make();
		engine.setGraph( small(), 'k7' );
		const { tick } = mockSimulation;
		jest.spyOn( mockSimulation, 'tick' ).mockImplementation( () => {
			clock += 5;
			return tick();
		} );
		const perFrame = times( 3, () => {
			const before = engine.ticks();
			frames( 1 );
			return engine.ticks() - before;
		} );
		expect( perFrame ).toEqual( [ 1, 1, 1 ] );
	} );

	it( 'never tells the host it runs unpainted', () => {
		const onUnpainted = jest.fn();
		const engine = make( { onUnpainted } );
		engine.setGraph( small(), 'k7' );
		frames( 9 );
		engine.reset();
		settle( engine );
		expect( onUnpainted ).not.toHaveBeenCalled();
	} );

	it( 'keeps its charge through a poll, and takes its energy at once', () => {
		const engine = make( { live: true } );
		engine.setGraph( small(), 'k7' );
		frames( 41 );
		times( 4, () => poll( engine, () => 73 ) );
		const strength = mockSimulation.force( 'charge' ).strength();
		expect( strength( leaf( engine, 'c' ) ) ).toBe( CHARGE );
		expect( mockSimulation.alphaTarget() ).toBeCloseTo( 0.35 );
		expect( mockSimulation.velocityDecay() ).toBeCloseTo( 0.65 );
		poll( engine );
		expect( mockSimulation.alphaTarget() ).toBeCloseTo( 0.3 );
	} );

	it( 'freezes a layout its tenth steady poll lets go, as d3_visualizer.html does, so a drop moves the rest only as a whole', () => {
		const engine = make( { live: true } );
		engine.setGraph( small(), 'k7' );
		// The first poll begins the count; ten steady ones follow.
		times( 11, () => poll( engine ) );
		expect( mockSimulation.velocityDecay() ).toBe( 1 );
		settle( engine );
		// Where each of the rest stands from b: the shape forceCenter keeps.
		const shape = () => {
			const b = leaf( engine, 'b' );
			return [ 'c', 'd' ].map( ( id ) => [
				leaf( engine, id ).x - b.x,
				leaf( engine, id ).y - b.y,
			] );
		};
		const still = shape();
		engine.drag( 'a', 37, 41 );
		engine.drop();
		settle( engine );
		shape().forEach( ( [ x, y ], i ) => {
			expect( x ).toBeCloseTo( still[ i ][ 0 ], 6 );
			expect( y ).toBeCloseTo( still[ i ][ 1 ], 6 );
		} );
	} );

	it( 'stops ticking a layout it freezes, and a drop on it ticks nothing', () => {
		const engine = make( { live: true } );
		engine.setGraph( small(), 'k7' );
		times( 11, () => poll( engine ) );
		frames( 1 );
		expect( isRunning( engine ) ).toBe( false );
		const ticks = engine.ticks();
		engine.drag( 'a', 37, 41 );
		engine.drop();
		frames( 30 );
		expect( isRunning( engine ) ).toBe( false );
		expect( engine.ticks() ).toBe( ticks );
		expect( [ leaf( engine, 'a' ).x, leaf( engine, 'a' ).y ] ).toEqual( [
			37, 41,
		] );
	} );

	it.each( [
		[ 'a reset', ( engine ) => engine.reset() ],
		[ 'a new key', ( engine ) => engine.setGraph( small(), 'k8' ) ],
	] )(
		'begun by %s under a drag waits for the drop, then runs in view',
		( _name, act ) => {
			const onTick = jest.fn();
			const engine = settled( small(), { onTick, live: true } );
			engine.drag( 'a', 71, 72 );
			onTick.mockClear();
			act( engine );
			times( 3, () => poll( engine ) );
			engine.drag( 'a', 2222, 1777 );
			engine.drag( 'b', 2333, 1888 );
			const held = spots( engine );
			expect( held[ 0 ] ).toEqual( [ 'a', 2222, 1777 ] );
			frames( 10 );
			expect( spots( engine ) ).toEqual( held );

			expect( onTick ).not.toHaveBeenCalled();

			engine.drop();
			expect( engine.runsUnpainted() ).toBe( false );
			expect( mockSimulation.alpha() ).toBe( 0.5 );
			expect( mockSimulation.alphaTarget() ).toBeCloseTo( 0.4 );
			frames( 5 );
			expect( onTick ).toHaveBeenCalledTimes( 5 );
			expect( spots( engine ) ).not.toEqual( held );
		}
	);

	it( 'begun under a drag waits for area too', () => {
		const engine = settled();
		engine.drag( 'a', 71, 72 );
		engine.setSize( { width: 0, height: 777 } );
		engine.reset();
		engine.drop();
		expect( isRunning( engine ) ).toBe( false );
		const size = { width: 1515, height: 999 };
		engine.setSize( size );
		expect( isRunning( engine ) ).toBe( true );
		expect( spots( engine ) ).toEqual( placed( small(), size ) );
	} );

	it( 'lets a poll make nothing jump on a painted frame', () => {
		const at = () =>
			new Map(
				engine
					.model()
					.leaves.map( ( { id, x, y } ) => [ id, [ x, y ] ] )
			);
		let last = null;
		let farthest = 0;
		const engine = make( {
			live: true,
			onTick: () => {
				const now = at();
				for ( const [ id, [ x, y ] ] of last ?? [] ) {
					const [ nowX, nowY ] = now.get( id );
					farthest = Math.max(
						farthest,
						Math.hypot( nowX - x, nowY - y )
					);
				}
				last = now;
			},
		} );
		engine.setGraph( classGraph(), 'k7' );
		settle( engine );
		last = null;
		farthest = 0;
		for ( let i = 0; i < 12; i++ ) {
			poll( engine );
			frames( POLL_FRAMES );
		}
		expect( farthest ).toBeGreaterThan( 0 );
		expect( farthest ).toBeLessThan( 30 );
	} );
} );

describe( 'on the class graph fixture', () => {
	it( 'the layout ends clear', () => {
		const engine = settled( classGraph() );
		expect( isRunning( engine ) ).toBe( false );
		expectClear( engine.model() );
	} );

	it( 'lays out a graph without groups', () => {
		const engine = settled( ungrouped( classGraph() ) );
		expect( isRunning( engine ) ).toBe( false );
		expect( engine.model().branches ).toEqual( [] );
	} );
} );

describe( 'a data-only graph', () => {
	it( 'moves nothing and hands the model its new data', () => {
		const engine = settled( {
			nodes: [
				node( 'a', { group: 'g' } ),
				node( 'b', { group: 'g' } ),
				node( 'c' ),
			],
			links: [ link( 'a', 'b' ), link( 'a', 'b' ), link( 'b', 'c' ) ],
			groups: [ group( 'g' ) ],
		} );
		const before = spots( engine );
		const model = engine.model();

		const groups = [ { ...group( 'g' ), label: 'Gee' } ];
		engine.setGraph(
			{
				nodes: [
					node( 'c' ),
					node( 'b', { group: 'g', className: 'lit' } ),
					node( 'a', { group: 'g' } ),
				],
				links: [ link( 'a', 'b' ), link( 'b', 'c' ), link( 'a', 'b' ) ],
				groups,
			},
			'k7'
		);
		expect( isRunning( engine ) ).toBe( false );
		frames( 20 );
		expect( spots( engine ) ).toEqual( before );
		expect( engine.model() ).toBe( model );
		expect( leaf( engine, 'b' ).node.className ).toBe( 'lit' );
		expect( model.branches[ 0 ].group ).toBe( groups[ 0 ] );
	} );

	it( 'leaves a running layout to run', () => {
		const engine = make();
		engine.setGraph( small(), 'k7' );
		frames( 37 );
		const alpha = mockSimulation.alpha();
		engine.setGraph( small(), 'k7' );
		expect( mockSimulation.alpha() ).toBe( alpha );
		expect( settle( engine ) ).toBe( LAYOUT_TICKS - 37 );
	} );
} );

describe( 'a resized node', () => {
	const grown = ( graph, id, extra ) => ( {
		...graph,
		nodes: graph.nodes.map( ( one ) =>
			id === one.id ? { ...one, ...extra } : one
		),
	} );

	it( 'moves nothing while it is clear', () => {
		const engine = settled( small(), { live: true } );
		times( 11, () => poll( engine ) );
		settle( engine );
		const before = spots( engine );
		const model = engine.model();
		engine.setGraph(
			grown( small(), 'd', { label: 'x'.repeat( 11 ) } ),
			'k7'
		);
		expect( engine.model() ).toBe( model );
		expect( leaf( engine, 'd' ).halfW ).toBe( 47.6 );
		expect( isRunning( engine ) ).toBe( false );
		poll( engine );
		expect( isRunning( engine ) ).toBe( false );
		expect( spots( engine ) ).toEqual( before );
	} );

	it( 'thaws a frozen layout to make room, keeping the energy kept warm', () => {
		const engine = settled( small(), { live: true } );
		times( 11, () => poll( engine ) );
		expect( mockSimulation.velocityDecay() ).toBe( 1 );
		engine.setKeepWarm( true );
		engine.setGraph( grown( small(), 'b', { scale: 14 } ), 'k7' );
		expect( mockSimulation.velocityDecay() ).toBe( 0.5 );
	} );

	it( 'keeps the energy a poll holds when it makes room while warm', () => {
		const engine = settled( small(), { live: true } );
		engine.setKeepWarm( true );
		poll( engine );
		const held = mockSimulation.alphaTarget();
		expect( held ).toBeGreaterThan( 0 );
		engine.setGraph( grown( small(), 'b', { scale: 14 } ), 'k7' );
		expect( mockSimulation.alphaTarget() ).toBe( held );
	} );

	it( 'reheats when it overlaps, ends clear and keeps the steps', () => {
		const engine = settled( small(), { live: true } );
		times( 11, () => poll( engine ) );
		settle( engine );
		engine.setGraph( grown( small(), 'b', { scale: 14 } ), 'k7' );
		expect( overlappingLabels( engine.model() ) ).not.toEqual( [] );
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alpha() ).toBe( 0.1 );
		poll( engine );
		expect( mockSimulation.alphaTarget() ).toBe( 0 );
		settle( engine );
		expectClear( engine.model() );
	} );

	it( 'reheats when its hull overlaps another', () => {
		const graph = {
			nodes: [ node( 'a', { group: 'g' } ), node( 'b', { group: 'h' } ) ],
			links: [ link( 'a', 'b' ) ],
			groups: [ group( 'g' ), group( 'h' ) ],
		};
		const engine = settled( graph );
		engine.setGraph( grown( graph, 'a', { scale: 21 } ), 'k7' );
		expect( isRunning( engine ) ).toBe( true );
		settle( engine );
		expectClear( engine.model() );
	} );

	it( 'leaves an opening layout its course when it overlaps', () => {
		const engine = make();
		engine.setGraph( small(), 'k7' );
		frames( 41 );
		const alpha = mockSimulation.alpha();
		engine.setGraph( grown( small(), 'b', { scale: 14 } ), 'k7' );
		expect( leaf( engine, 'b' ).halfW ).toBe( 420 );
		expect( overlappingLabels( engine.model() ) ).not.toEqual( [] );
		expect( mockSimulation.alpha() ).toBe( alpha );
		expect( settle( engine ) ).toBe( LAYOUT_TICKS - 41 );
	} );

	it( 'reheats beside a removal when it overlaps', () => {
		const engine = settled();
		const graph = without( small(), 'd' );
		engine.setGraph( grown( graph, 'b', { scale: 14 } ), 'k7' );
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alpha() ).toBe( 0.1 );
	} );
} );

describe( 'a changed graph', () => {
	it( 'keeps its survivors and starts a new node beside its neighbor', () => {
		const engine = settled();
		const before = spots( engine );

		engine.setGraph(
			withNode( small(), node( 'e' ), link( 'e', 'c' ) ),
			'k7'
		);
		expect( spots( engine ).slice( 0, 4 ) ).toEqual( before );
		const [ e, c ] = [ leaf( engine, 'e' ), leaf( engine, 'c' ) ];
		expect( Math.abs( e.y - c.y ) ).toBeLessThan( e.halfH + c.halfH );
		expect( Math.abs( e.x - c.x ) ).toBeCloseTo( e.halfW + c.halfW, 6 );

		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alpha() ).toBe( 0.1 );
	} );

	it( 'moves nothing when a node leaves and comes back', () => {
		const engine = settled();
		const before = spots( engine );

		engine.setGraph( without( small(), 'b' ), 'k7' );
		expect( isRunning( engine ) ).toBe( false );
		frames( 5 );
		engine.setGraph( without( small(), 'd' ), 'k7' );
		expect( isRunning( engine ) ).toBe( false );
		frames( 5 );
		engine.setGraph( small(), 'k7' );
		expect( isRunning( engine ) ).toBe( false );
		frames( 20 );
		expect( spots( engine ) ).toEqual( before );
	} );

	it( 'moves nothing when any node of nested hulls leaves and returns', () => {
		const engine = settled( twoGroups() );
		const before = spots( engine );
		for ( const { id } of twoGroups().nodes ) {
			engine.setGraph( without( twoGroups(), id ), 'k7' );
			engine.setGraph( twoGroups(), 'k7' );
			expect( isRunning( engine ) ).toBe( false );
		}
		expect( spots( engine ) ).toEqual( before );
	} );

	it( 'reheats nothing for a removal, even as its survivors overlap', () => {
		const engine = settled();
		engine.drag( 'a', leaf( engine, 'c' ).x + 7, leaf( engine, 'c' ).y );
		engine.setGraph( without( small(), 'd' ), 'k7' );
		expect( mockSimulation.alpha() ).toBeLessThan( 0.1 );
	} );

	it( 'reheats for a return that lands on a sibling, and ends clear', () => {
		const engine = settled();
		const { x, y } = leaf( engine, 'b' );
		engine.setGraph( without( small(), 'b' ), 'k7' );
		engine.drag( 'd', x + 59, y - 23 );
		engine.setGraph( small(), 'k7' );
		expect( [ leaf( engine, 'b' ).x, leaf( engine, 'b' ).y ] ).toEqual( [
			x,
			y,
		] );
		expect( mockSimulation.alpha() ).toBe( 0.1 );

		engine.drop();
		settle( engine );
		expectClear( engine.model() );
	} );

	it( 'reheats for a return that stretches its hull over a sibling', () => {
		const graph = {
			nodes: [
				...times( 3, ( i ) => node( `g${ i }`, { group: 'g' } ) ),
				...times( 3, ( i ) => node( `h${ i }`, { group: 'h' } ) ),
			],
			links: [],
			groups: [ group( 'g' ), group( 'h' ) ],
		};
		const engine = settled( graph );
		const [ was, h ] = [ leaf( engine, 'g1' ), leaf( engine, 'h1' ) ];
		engine.setGraph( without( graph, 'g1' ), 'k7' );
		// The rest of `g` goes to the far side of `h`.
		for ( const { id, x, y } of spotsOf( engine, 'g' ) ) {
			engine.drag( id, x + 2 * ( h.x - was.x ), y + 2 * ( h.y - was.y ) );
		}
		engine.setGraph( graph, 'k7' );
		expect( mockSimulation.alpha() ).toBe( 0.1 );
		expect( overlappingHulls( engine.model() ) ).not.toEqual( [] );
		engine.drop();
		settle( engine );
		expectClear( engine.model() );
	} );

	it( 'reheats for a new node that comes with a returning one', () => {
		const engine = settled();
		const b = { ...leaf( engine, 'b' ) };
		engine.setGraph( without( small(), 'b' ), 'k7' );
		engine.setGraph( withNode( small(), node( 'e' ) ), 'k7' );
		expect( leaf( engine, 'b' ).x ).toBe( b.x );
		expect( mockSimulation.alpha() ).toBe( 0.1 );
		expect( isRunning( engine ) ).toBe( true );
	} );

	it( 'reheats for a link that changes as a node leaves', () => {
		const engine = settled();
		const graph = without( small(), 'd' );
		engine.setGraph(
			{ ...graph, links: [ ...graph.links, link( 'a', 'c' ) ] },
			'k7'
		);
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alpha() ).toBe( 0.1 );
	} );

	it( 'forgets a node that left before a reset', () => {
		const engine = settled();
		engine.setGraph( without( small(), 'b' ), 'k7' );
		engine.reset();
		settle( engine );
		engine.setGraph( small(), 'k7' );
		expect( isRunning( engine ) ).toBe( true );
	} );

	it( 'forgets a node that left under another key', () => {
		const engine = settled();
		engine.setGraph( without( small(), 'b' ), 'k7' );
		engine.setGraph( without( small(), 'b' ), 'k8' );
		settle( engine );
		engine.setGraph( small(), 'k8' );
		expect( isRunning( engine ) ).toBe( true );
	} );

	it.each( [
		[
			'an added link',
			( graph ) => ( {
				...graph,
				links: [ ...graph.links, link( 'a', 'd' ) ],
			} ),
		],
		[
			'a parallel link',
			( graph ) => ( {
				...graph,
				links: [ ...graph.links, link( 'a', 'b' ) ],
			} ),
		],
		[
			'a removed link',
			( graph ) => ( { ...graph, links: graph.links.slice( 1 ) } ),
		],
		[
			'a changed distance',
			( graph ) => ( {
				...graph,
				links: [
					link( 'a', 'b', { distance: 91 } ),
					...graph.links.slice( 1 ),
				],
			} ),
		],
		[
			'a node that joins a group',
			( graph ) => ( {
				...graph,
				nodes: graph.nodes.map( ( one ) =>
					'a' === one.id ? { ...one, group: 'g' } : one
				),
				groups: [ group( 'g' ) ],
			} ),
		],
	] )( 'reheats for %s', ( _name, change ) => {
		const engine = settled();
		const before = spots( engine );
		engine.setGraph( change( small() ), 'k7' );
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alpha() ).toBe( 0.1 );
		expect( spots( engine ) ).toEqual( before );
	} );

	it.each( [
		[ 'alone', [] ],
		[ 'beside a removal', [ node( 'd' ) ] ],
	] )(
		'reheats for a regrouped group %s, and ends clear',
		( _name, gone ) => {
			const graph = ( parent, extra = [] ) => ( {
				nodes: [
					node( 'a', { group: 'g' } ),
					node( 'b', { group: 'h' } ),
					node( 'c', { group: 'i' } ),
					...extra,
				],
				links: [],
				groups: [ group( 'g' ), group( 'h', parent ), group( 'i' ) ],
			} );
			const engine = settled( graph( 'g', gone ) );
			engine.setGraph( graph( 'i' ), 'k7' );
			expect( isRunning( engine ) ).toBe( true );
			settle( engine );
			expectClear( engine.model() );
		}
	);

	it( 'draws a pair together when their distance shrinks', () => {
		const [ ab, bc ] = small().links;
		const engine = settled( {
			...small(),
			links: [ { ...ab, distance: 400 }, bc ],
		} );
		const apart = () =>
			Math.hypot(
				leaf( engine, 'a' ).x - leaf( engine, 'b' ).x,
				leaf( engine, 'a' ).y - leaf( engine, 'b' ).y
			);
		const before = apart();
		engine.setGraph(
			{
				...small(),
				links: [ link( 'a', 'b', { distance: 91 } ), bc ],
			},
			'k7'
		);
		settle( engine );
		expect( apart() ).toBeLessThan( before - 100 );
		expectClear( engine.model() );
	} );

	it( 'moves nothing when a removal dissolves a hull', () => {
		const nodes = [
			node( 'a', { group: 'w/a' } ),
			node( 'b', { group: 'w/b' } ),
		];
		const groups = [
			group( 'w' ),
			group( 'w/a', 'w' ),
			group( 'w/b', 'w' ),
		];
		const engine = settled( { nodes, links: [], groups } );
		const before = spots( engine );
		engine.setGraph( { nodes: nodes.slice( 1 ), links: [], groups }, 'k7' );
		expect( isRunning( engine ) ).toBe( false );
		engine.setGraph( { nodes, links: [], groups }, 'k7' );
		expect( isRunning( engine ) ).toBe( false );
		expect( spots( engine ) ).toEqual( before );
	} );

	it( 'keeps an opening layout running through a clear flap', () => {
		const engine = make();
		engine.setGraph( small(), 'k7' );
		frames( 23 );
		const alpha = mockSimulation.alpha();
		engine.setGraph( without( small(), 'd' ), 'k7' );
		engine.setGraph( small(), 'k7' );
		expect( mockSimulation.alpha() ).toBe( alpha );
		expect( settle( engine ) ).toBe( LAYOUT_TICKS - 23 );
	} );

	it( 'never cools an opening layout when it reheats', () => {
		const engine = make();
		engine.setGraph( small(), 'k7' );
		frames( 23 );
		const alpha = mockSimulation.alpha();
		expect( alpha ).toBeGreaterThan( 0.4 );
		engine.setGraph( withNode( small(), node( 'e' ) ), 'k7' );
		expect( mockSimulation.alpha() ).toBe( alpha );
		expect( isRunning( engine ) ).toBe( true );
	} );

	it( 'brings a node back at rest, and its neighbors at their speed', () => {
		const engine = make();
		engine.setGraph( classGraph(), 'k7' );
		frames( 9 );
		const [ gone, kept ] = [ 'Base_04', 'Base_05' ].map( ( id ) => ( {
			...leaf( engine, id ),
		} ) );
		expect( gone.vx * kept.vx ).not.toBe( 0 );
		engine.setGraph( without( classGraph(), 'Base_04' ), 'k7' );
		engine.setGraph( classGraph(), 'k7' );
		const back = leaf( engine, 'Base_04' );
		expect( [ back.x, back.vx, back.vy ] ).toEqual( [ gone.x, 0, 0 ] );
		const { vx, vy } = leaf( engine, 'Base_05' );
		expect( [ vx, vy ] ).toEqual( [ kept.vx, kept.vy ] );
	} );

	it( 'is still at once when it empties', () => {
		const engine = make();
		engine.setGraph( small(), 'k7' );
		frames( 11 );
		engine.setGraph( { nodes: [], links: [], groups: [] }, 'k7' );
		expect( isRunning( engine ) ).toBe( false );
	} );
} );

describe( 'a docked node', () => {
	const docked = ( dock = true ) =>
		withNode( small(), node( 'lone', { dock } ) );

	it( 'carries no charge, and repels nothing', () => {
		const engine = settled( docked() );
		const strength = mockSimulation.force( 'charge' ).strength();
		expect( strength( leaf( engine, 'lone' ) ) ).toBe( 0 );
	} );

	it( 'stays in its row when dragged', () => {
		const engine = settled( docked() );
		const row = [ leaf( engine, 'lone' ).x, leaf( engine, 'lone' ).y ];
		engine.drag( 'lone', 2222, 1777 );
		engine.drop();
		settle( engine );
		expect( [
			leaf( engine, 'lone' ).x,
			leaf( engine, 'lone' ).y,
		] ).toEqual( row );
	} );

	it( 'is free once its host no longer docks it', () => {
		const engine = settled( docked() );
		engine.setGraph( docked( false ), 'k7' );
		expect( [
			leaf( engine, 'lone' ).fx,
			leaf( engine, 'lone' ).fy,
		] ).toEqual( [ undefined, undefined ] );
	} );

	it( 'settles under every other node', () => {
		const engine = settled(
			withNode( small(), node( 'lone', { dock: true } ) )
		);
		const lone = leaf( engine, 'lone' );
		const lowest = Math.max(
			...engine
				.model()
				.leaves.filter( ( one ) => one !== lone )
				.map( ( { y, halfH } ) => y + halfH )
		);
		expect( lone.y - lone.halfH ).toBeGreaterThan( lowest );
	} );
} );

describe( 'a center node', () => {
	const MIDDLE = [ 656.5, 388.5 ];
	const centered = ( graph ) =>
		withNode( graph, node( 'hub', { center: true } ) );
	const at = ( engine, id = 'hub' ) => {
		const { x, y } = leaf( engine, id );
		return [ x, y ];
	};

	it( 'is at the middle from the first on, and the rest part around it', () => {
		const engine = make();
		engine.setGraph( centered( twoGroups() ), 'k7' );
		expect( at( engine ) ).toEqual( MIDDLE );
		while ( isRunning( engine ) ) {
			frames( 1 );
			expect( at( engine ) ).toEqual( MIDDLE );
		}
		expect( engine.ticks() ).toBe( LAYOUT_TICKS );
		expectClear( engine.model() );
	} );

	it( 'is there in a live graph kept warm', () => {
		const engine = make( { live: true } );
		engine.setKeepWarm( true );
		engine.setGraph( centered( twoGroups() ), 'k7' );
		for ( let i = 0; i < 8; i++ ) {
			poll( engine );
			frames( POLL_FRAMES );
		}
		expect( mockSimulation.alpha() ).toBeGreaterThan( 0.2 );
		expect( at( engine ) ).toEqual( MIDDLE );
	} );

	it( 'is pinned there, and a node joined to nothing does not drift off while kept warm', () => {
		const engine = make( { live: true } );
		engine.setKeepWarm( true );
		engine.setGraph(
			withNode(
				small(),
				node( 'hub', { center: true } ),
				link( 'hub', 'a' ),
				link( 'hub', 'b' ),
				link( 'hub', 'c' )
			),
			'k7'
		);
		const gap = () =>
			Math.hypot(
				...at( engine, 'd' ).map( ( v, i ) => v - MIDDLE[ i ] )
			);
		const gaps = [];
		for ( let i = 0; i < 80; i++ ) {
			poll( engine );
			frames( POLL_FRAMES );
			expect( at( engine ) ).toEqual( MIDDLE );
			expect( [
				leaf( engine, 'hub' ).fx,
				leaf( engine, 'hub' ).fy,
			] ).toEqual( MIDDLE );
			gaps.push( gap() );
		}
		const mean = ( from ) =>
			gaps.slice( from, from + 20 ).reduce( ( a, b ) => a + b ) / 20;
		expect( Math.abs( mean( 60 ) - mean( 40 ) ) ).toBeLessThan( 1 );
	} );

	it( 'thaws a frozen layout for a node added beside it', () => {
		const engine = settled( small(), { live: true } );
		times( 11, () => poll( engine ) );
		expect( mockSimulation.velocityDecay() ).toBe( 1 );
		engine.setGraph(
			withNode( small(), node( 'e' ), link( 'e', 'a' ) ),
			'k7'
		);
		expect( mockSimulation.velocityDecay() ).toBe( 0.5 );
	} );

	it( 'goes back to the middle after a drag drops on a frozen layout', () => {
		const engine = make( { live: true } );
		engine.setGraph( centered( small() ), 'k7' );
		times( 11, () => poll( engine ) );
		settle( engine );
		expect( mockSimulation.velocityDecay() ).toBe( 1 );
		engine.drag( 'hub', 2222, 1777 );
		engine.drop();
		frames( 2 );
		expect( at( engine ) ).toEqual( MIDDLE );
	} );

	it( 'is there under reduced motion', () => {
		const engine = settled( centered( small() ), { reducedMotion: true } );
		expect( at( engine ) ).toEqual( MIDDLE );
		expectClear( engine.model() );
	} );

	it( 'joins a settled graph there, and the rest make room', () => {
		const engine = settled();
		const before = spots( engine );

		engine.setGraph( centered( small() ), 'k7' );
		expect( at( engine ) ).toEqual( MIDDLE );
		expect( mockSimulation.alpha() ).toBe( 0.1 );
		settle( engine );
		expect( at( engine ) ).toEqual( MIDDLE );
		expect( spots( engine ).slice( 0, 4 ) ).not.toEqual( before );
		expectClear( engine.model() );
	} );

	it( 'moves nothing when it leaves and comes back', () => {
		const engine = settled( centered( small() ) );
		const before = spots( engine );
		engine.setGraph( small(), 'k7' );
		engine.setGraph( centered( small() ), 'k7' );
		expect( isRunning( engine ) ).toBe( false );
		expect( spots( engine ) ).toEqual( before );
	} );

	it( 'comes back to the middle of a canvas resized meanwhile', () => {
		const engine = settled( centered( small() ) );
		engine.setGraph( small(), 'k7' );
		engine.setSize( { width: 1515, height: 999 } );
		engine.setGraph( centered( small() ), 'k7' );
		expect( at( engine ) ).toEqual( [ 757.5, 499.5 ] );
	} );

	it( 'follows a resize of a settled layout, and the rest make room', () => {
		const engine = settled( centered( twoGroups() ) );
		engine.setSize( { width: 901, height: 555 } );
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alpha() ).toBe( 0.1 );
		frames( 1 );
		expect( at( engine ) ).toEqual( [ 450.5, 277.5 ] );
		settle( engine );
		expect( at( engine ) ).toEqual( [ 450.5, 277.5 ] );
		expectClear( engine.model() );

		const before = spots( engine );
		engine.setGraph( without( centered( twoGroups() ), 'n11' ), 'k7' );
		expect( at( engine ) ).toEqual( [ 450.5, 277.5 ] );
		expect( isRunning( engine ) ).toBe( false );
		engine.setGraph( centered( twoGroups() ), 'k7' );
		expect( spots( engine ) ).toEqual( before );
	} );

	it.each( [
		[ 'width', { width: 901, height: 777 }, [ 450.5, 388.5 ] ],
		[ 'height', { width: 1313, height: 555 }, [ 656.5, 277.5 ] ],
	] )( 'follows a change of %s alone', ( _name, size, middle ) => {
		const engine = settled( centered( small() ) );
		engine.setSize( size );
		expect( isRunning( engine ) ).toBe( true );
		frames( 1 );
		expect( at( engine ) ).toEqual( middle );
	} );

	it( 'is left still by the size the canvas has', () => {
		const engine = settled( centered( small() ) );
		engine.setSize( { width: 0, height: 777 } );
		engine.setSize( { ...SIZE } );
		expect( isRunning( engine ) ).toBe( false );
	} );

	it( 'follows a resize as the graph lays out, which goes on', () => {
		const engine = make();
		engine.setGraph( centered( small() ), 'k7' );
		frames( 7 );
		const alpha = mockSimulation.alpha();
		engine.setSize( { width: 1515, height: 999 } );
		expect( mockSimulation.alpha() ).toBe( alpha );
		frames( 1 );
		expect( at( engine ) ).toEqual( [ 757.5, 499.5 ] );
		expect( settle( engine ) ).toBe( LAYOUT_TICKS - 8 );
	} );

	it( 'waits for a canvas with area', () => {
		const engine = make( { width: 0, height: 0 } );
		engine.setGraph( centered( small() ), 'k7' );
		engine.setSize( { width: 1515, height: 999 } );
		expect( at( engine ) ).toEqual( [ 757.5, 499.5 ] );
		settle( engine );
		expect( at( engine ) ).toEqual( [ 757.5, 499.5 ] );
	} );

	it( 'follows a drag, and goes back as it ends', () => {
		const engine = settled( centered( small() ) );
		engine.drag( 'hub', 2222, 1777 );
		frames( 3 );
		expect( at( engine ) ).toEqual( [ 2222, 1777 ] );
		engine.drop();
		frames( 1 );
		expect( at( engine ) ).toEqual( MIDDLE );
		settle( engine );
		expectClear( engine.model() );
	} );

	it.each( [
		[
			'a new node',
			( engine ) =>
				engine.setGraph(
					withNode( centered( small() ), node( 'e' ) ),
					'k7'
				),
			MIDDLE,
		],
		[
			'a removal',
			( engine ) =>
				engine.setGraph( without( centered( small() ), 'd' ), 'k7' ),
			MIDDLE,
		],
		[
			'a resize',
			( engine ) => engine.setSize( { width: 1515, height: 999 } ),
			[ 757.5, 499.5 ],
		],
	] )( 'stays in hand through %s', ( _name, act, middle ) => {
		const engine = settled( centered( small() ) );
		engine.drag( 'hub', 2222, 1777 );
		act( engine );
		expect( at( engine ) ).toEqual( [ 2222, 1777 ] );
		engine.drag( 'hub', 2233, 1788 );
		expect( at( engine ) ).toEqual( [ 2233, 1788 ] );
		engine.drop();
		frames( 1 );
		expect( at( engine ) ).toEqual( middle );
	} );

	it( 'is placed with the rest by a reset under a drag', () => {
		const engine = settled( centered( small() ) );
		engine.drag( 'hub', 2222, 1777 );
		engine.reset();
		const [ x, y ] = at( engine );
		expect( x ).not.toBe( MIDDLE[ 0 ] );
		expect( y ).not.toBe( MIDDLE[ 1 ] );
		engine.drop();
		frames( 1 );
		expect( at( engine ) ).toEqual( MIDDLE );
	} );

	it( 'is let go once the host centers it no longer', () => {
		const engine = settled( centered( small() ) );
		engine.setGraph( withNode( small(), node( 'hub' ) ), 'k7' );
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alpha() ).toBe( 0.1 );
		engine.drag( 'hub', 2222, 1777 );
		engine.drop();
		frames( 1 );
		// The layout recentres as a whole; the middle no longer holds it.
		expect( at( engine )[ 0 ] ).toBeGreaterThan( MIDDLE[ 0 ] + 1000 );

		settle( engine );
		engine.setGraph( centered( small() ), 'k7' );
		expect( at( engine ) ).toEqual( MIDDLE );
		expect( isRunning( engine ) ).toBe( true );
	} );
} );

describe( 'a drag', () => {
	it( 'holds the layout until the drop, which reheats it', () => {
		const onTick = jest.fn();
		const engine = make( { onTick } );
		engine.setGraph( small(), 'k7' );
		frames( 31 );
		onTick.mockClear();

		engine.drag( 'a', 2222, 1777 );
		const held = spots( engine );
		expect( held[ 0 ] ).toEqual( [ 'a', 2222, 1777 ] );
		frames( 10 );
		expect( spots( engine ) ).toEqual( held );
		expect( onTick ).not.toHaveBeenCalled();

		engine.drop();
		expect( mockSimulation.alpha() ).toBe( 0.5 );
		frames( 10 );
		expect( spots( engine ) ).not.toEqual( held );
		expect( onTick ).toHaveBeenCalledTimes( 10 );
		settle( engine );
		expect( isRunning( engine ) ).toBe( false );
	} );

	it( 'pins nothing afterwards', () => {
		const engine = settled();
		engine.drag( 'a', 4222, 3777 );
		engine.drop();
		expect( isRunning( engine ) ).toBe( true );
		settle( engine );
		expect( leaf( engine, 'a' ).x ).toBeLessThan( 4000 );
	} );

	it( 'of many nodes moves each, and no others', () => {
		const engine = make();
		engine.setGraph( classGraph(), 'k7' );
		frames( 7 );
		const expected = new Map(
			spots( engine ).map( ( [ id, x, y ] ) => [ id, [ x, y ] ] )
		);
		for ( const { id, x, y } of spotsOf( engine, 'beta' ) ) {
			engine.drag( id, x + 41, y - 29 );
			expected.set( id, [ x + 41, y - 29 ] );
		}
		expect(
			new Map(
				spots( engine ).map( ( [ id, x, y ] ) => [ id, [ x, y ] ] )
			)
		).toEqual( expected );
		engine.drop();
		expect( mockSimulation.alpha() ).toBe( 0.5 );
		settle( engine );
		expectClear( engine.model() );
	} );

	it( 'of what the graph does not hold does nothing', () => {
		const engine = settled( twoGroups() );
		const before = spots( engine );
		engine.drag( 'gone', 5, 6 );
		engine.drag( 'group:g', 5, 6 );
		engine.drop();
		expect( isRunning( engine ) ).toBe( false );
		expect( spots( engine ) ).toEqual( before );
	} );

	it( 'is not a drop by itself', () => {
		const engine = settled();
		engine.drop();
		expect( isRunning( engine ) ).toBe( false );
	} );

	it( 'is not let go by a poll', () => {
		const engine = settled( small(), { live: true } );
		engine.drag( 'a', 2222, 1777 );
		const held = spots( engine );
		poll( engine );
		frames( 10 );
		expect( spots( engine ) ).toEqual( held );
	} );
} );

describe( 'rates', () => {
	const charges = ( engine ) => {
		const strength = mockSimulation.force( 'charge' ).strength();
		return engine.model().leaves.map( ( one ) => strength( one ) );
	};

	it( 'charge every leaf -1000, live or not, as the class grapher does, a rate moving none', () => {
		const engine = settled( small(), { live: true } );
		poll( engine, ( i ) => 10 ** i - 1 );
		expect( charges( engine ) ).toEqual( [
			CHARGE,
			CHARGE,
			CHARGE,
			CHARGE,
		] );

		const fixed = settled();
		poll( fixed );
		expect( isRunning( fixed ) ).toBe( false );
		expect( charges( fixed ) ).toEqual( [
			CHARGE,
			CHARGE,
			CHARGE,
			CHARGE,
		] );
	} );

	it( 'charge a leaf as its node asks, live or not', () => {
		const [ a, ...rest ] = small().nodes;
		const own = { ...small(), nodes: [ { ...a, charge: -4100 }, ...rest ] };
		expect( charges( settled( own ) ) ).toEqual( [
			-4100,
			CHARGE,
			CHARGE,
			CHARGE,
		] );

		const live = settled( own, { live: true } );
		poll( live, ( i ) => 10 ** i - 1 );
		expect( charges( live ) ).toEqual( [ -4100, CHARGE, CHARGE, CHARGE ] );
	} );

	it( 'raise the energy of a layout about to stop', () => {
		const engine = begun( small(), { live: true } );
		frames( LAYOUT_TICKS - 1 );
		expect( isRunning( engine ) ).toBe( true );
		const cooled = mockSimulation.alpha();
		expect( cooled ).toBeLessThan( 0.003 );

		poll( engine );
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alphaTarget() ).toBe( 0.5 );
		expect( mockSimulation.velocityDecay() ).toBe( 0.5 );
		frames( 150 );
		expect( mockSimulation.alpha() ).toBeGreaterThan( 0.3 );
		expect( mockSimulation.alpha() ).toBeLessThan( 0.5 );
	} );

	it( 'step down, let go on the tenth steady poll and then only paint', () => {
		const engine = begun( small(), { live: true } );
		poll( engine );
		const steps = times( 10, () => {
			frames( 3 );
			engine.setGraph( small(), 'k7' );
			poll( engine );
			return [
				mockSimulation.alphaTarget(),
				mockSimulation.velocityDecay(),
			].map( ( value ) => Number( value.toFixed( 4 ) ) );
		} );
		expect( steps ).toEqual( [
			[ 0.45, 0.55 ],
			[ 0.4, 0.6 ],
			[ 0.35, 0.65 ],
			[ 0.3, 0.7 ],
			[ 0.25, 0.75 ],
			[ 0.2, 0.8 ],
			[ 0.15, 0.85 ],
			[ 0.1, 0.9 ],
			[ 0.1, 0.95 ],
			[ 0, 1 ],
		] );
		expect( isRunning( engine ) ).toBe( true );
		poll( engine );
		expect( mockSimulation.alphaTarget() ).toBe( 0 );
		settle( engine );

		const still = spots( engine );
		poll( engine, () => 61 );
		expect( charges( engine )[ 2 ] ).toBe( CHARGE );
		expect( isRunning( engine ) ).toBe( false );
		frames( 30 );
		expect( spots( engine ) ).toEqual( still );
	} );

	it( 'end the class graph clear', () => {
		const engine = make( { live: true } );
		engine.setGraph( classGraph(), 'k7' );
		for ( let i = 0; i <= 10; i++ ) {
			frames( POLL_FRAMES );
			poll( engine );
		}
		settle( engine );
		expect( isRunning( engine ) ).toBe( false );
		expectClear( engine.model() );
	} );

	it( 'hold their steps while kept warm', () => {
		const engine = make( { live: true } );
		engine.setGraph( small(), 'k7' );
		poll( engine );
		poll( engine );
		engine.setKeepWarm( true );
		for ( let i = 0; i < 20; i++ ) {
			frames( POLL_FRAMES );
			poll( engine );
		}
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alphaTarget() ).toBeCloseTo( 0.45 );
		expect( mockSimulation.velocityDecay() ).toBeCloseTo( 0.55 );

		engine.setKeepWarm( false );
		poll( engine );
		expect( mockSimulation.alphaTarget() ).toBeCloseTo( 0.4 );
	} );

	it( 'start the ten again for a changed set', () => {
		const engine = make( { live: true } );
		engine.setGraph( small(), 'k7' );
		for ( let i = 0; i <= 10; i++ ) {
			poll( engine );
		}
		settle( engine );

		engine.setGraph( without( small(), 'd' ), 'k7' );
		poll( engine );
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alphaTarget() ).toBe( 0.5 );
		expect( mockSimulation.velocityDecay() ).toBe( 0.5 );
		poll( engine );
		expect( mockSimulation.alphaTarget() ).toBeCloseTo( 0.45 );
	} );

	it( 'leave a live layout live through a changed set', () => {
		const engine = make( { live: true } );
		engine.setGraph( small(), 'k7' );
		poll( engine );
		engine.setGraph( withNode( small(), node( 'e' ) ), 'k7' );
		expect( mockSimulation.alphaTarget() ).toBe( 0.5 );
	} );

	it( 'are dropped by a full layout until the next poll', () => {
		const engine = begun( small(), { live: true } );
		poll( engine );
		poll( engine );
		expect( mockSimulation.alphaTarget() ).toBeCloseTo( 0.45 );
		engine.reset();
		expect( mockSimulation.alphaTarget() ).toBe( 0 );
		expect( mockSimulation.velocityDecay() ).toBe( 0.5 );
		frames( 41 );
		expect( mockSimulation.alphaTarget() ).toBe( 0 );
		expect( mockSimulation.velocityDecay() ).toBe( 0.5 );
	} );

	it.each( [
		[ 'a reset', ( engine ) => engine.reset() ],
		[ 'a new key', ( engine ) => engine.setGraph( small(), 'k8' ) ],
	] )( 'start the ten again for %s', ( _name, act ) => {
		const engine = make( { live: true } );
		engine.setGraph( small(), 'k7' );
		times( 5, () => poll( engine ) );
		act( engine );
		poll( engine );
		expect( mockSimulation.alphaTarget() ).toBe( 0.5 );
		times( 10, () => poll( engine ) );
		expect( mockSimulation.alphaTarget() ).toBe( 0 );
	} );

	it( 'start again for keep warm once the layout was let go', () => {
		const engine = make( { live: true } );
		engine.setGraph( small(), 'k7' );
		times( 11, () => poll( engine ) );
		settle( engine );
		engine.setKeepWarm( false );
		poll( engine );
		expect( isRunning( engine ) ).toBe( false );

		engine.setKeepWarm( true );
		expect( isRunning( engine ) ).toBe( false );
		const still = spots( engine );
		times( 3, () => poll( engine ) );
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alphaTarget() ).toBe( 0.5 );
		expect( mockSimulation.velocityDecay() ).toBe( 0.5 );
		frames( 40 );
		expect( spots( engine ) ).not.toEqual( still );

		engine.setKeepWarm( false );
		poll( engine );
		expect( mockSimulation.alphaTarget() ).toBeCloseTo( 0.45 );
		times( 9, () => poll( engine ) );
		expect( mockSimulation.alphaTarget() ).toBe( 0 );
	} );

	it( 'hold the energy for ten seconds, and then let it lapse', () => {
		const engine = begun( small(), { live: true } );
		poll( engine );
		poll( engine );
		pass( 4000 );
		poll( engine );
		pass( 9960 );
		expect( mockSimulation.alphaTarget() ).toBeCloseTo( 0.4 );
		expect( mockSimulation.velocityDecay() ).toBeCloseTo( 0.6 );
		pass( 60 );
		expect( mockSimulation.alphaTarget() ).toBe( 0 );
		expect( mockSimulation.velocityDecay() ).toBe( 0.5 );
		expect( isRunning( engine ) ).toBe( true );
		settle( engine );
		expect( isRunning( engine ) ).toBe( false );
		expectClear( engine.model() );

		poll( engine );
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alphaTarget() ).toBeCloseTo( 0.35 );
		times( 6, () => poll( engine ) );
		expect( mockSimulation.alphaTarget() ).toBeCloseTo( 0.1 );
		poll( engine );
		expect( mockSimulation.alphaTarget() ).toBe( 0 );
	} );

	it.each( [ 8, 20, 50 ] )(
		'hold it for twice the gap of the last two, at a frame in %d ms',
		( frame ) => {
			const engine = begun( small(), { live: true } );
			poll( engine );
			pass( 3000, frame );
			poll( engine );
			pass( 7000, frame );
			poll( engine );
			pass( 13900, frame );
			expect( mockSimulation.alphaTarget() ).toBeCloseTo( 0.4 );
			pass( 200, frame );
			expect( mockSimulation.alphaTarget() ).toBe( 0 );
		}
	);

	it( 'keep a warm layout from cooling between slow polls', () => {
		const engine = begun( small(), { live: true } );
		engine.setKeepWarm( true );
		poll( engine );
		pass( 8000 );
		poll( engine );
		times( 3, () => {
			pass( 15900 );
			expect( mockSimulation.alphaTarget() ).toBe( 0.5 );
			poll( engine );
		} );
	} );

	it( 'are counted in the gap though the layout was let go', () => {
		const engine = begun( small(), { live: true } );
		times( 11, () => poll( engine ) );
		settle( engine );
		pass( 60000, 1000 );
		poll( engine );
		expect( isRunning( engine ) ).toBe( false );
		pass( 2000 );
		engine.setGraph( without( small(), 'd' ), 'k7' );
		poll( engine );
		expect( mockSimulation.alphaTarget() ).toBe( 0.5 );
		pass( 10060 );
		expect( mockSimulation.alphaTarget() ).toBe( 0 );
	} );

	it( 'begin their gaps anew when the graph is live again', () => {
		const engine = begun( small(), { live: true } );
		poll( engine );
		engine.setLive( false );
		pass( 60000, 1000 );
		engine.setLive( true );
		poll( engine );
		expect( mockSimulation.alphaTarget() ).toBeCloseTo( 0.45 );
		pass( 10060 );
		expect( mockSimulation.alphaTarget() ).toBe( 0 );
	} );

	it( 'are not held longer by a drag, a resize or a class', () => {
		const engine = begun( small(), { live: true } );
		poll( engine );
		pass( 6000 );
		engine.drag( 'a', 71, 72 );
		engine.drop();
		engine.setSize( { width: 1414, height: 888 } );
		engine.setGraph( withNode( small(), node( 'e' ) ), 'k7' );
		pass( 3900 );
		expect( mockSimulation.alphaTarget() ).toBe( 0.5 );
		pass( 200 );
		expect( mockSimulation.alphaTarget() ).toBe( 0 );
	} );

	it( 'lapse once, and not at all in a layout they do not drive', () => {
		const engine = begun( small(), { live: true } );
		poll( engine );
		const alphaTarget = jest.spyOn( mockSimulation, 'alphaTarget' );
		pass( 24000 );
		expect( isRunning( engine ) ).toBe( true );
		expect( alphaTarget.mock.calls ).toEqual( [ [ 0 ] ] );

		const undriven = make();
		undriven.setGraph( { ...small(), links: [] }, 'k7' );
		const asked = jest.spyOn( mockSimulation, 'alphaTarget' );
		pass( 16000 );
		expect( isRunning( undriven ) ).toBe( true );
		expect( asked ).not.toHaveBeenCalled();
	} );

	it( 'lapse while kept warm too', () => {
		const engine = make( { live: true } );
		engine.setGraph( small(), 'k7' );
		times( 4, () => poll( engine ) );
		engine.setKeepWarm( true );
		poll( engine );
		settle( engine );
		expect( isRunning( engine ) ).toBe( false );
		poll( engine );
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alphaTarget() ).toBeCloseTo( 0.35 );
	} );

	it( 'do not stir an empty graph', () => {
		const engine = make( { live: true } );
		engine.setGraph( { nodes: [], links: [], groups: [] }, 'k7' );
		poll( engine );
		expect( isRunning( engine ) ).toBe( false );
	} );
} );

describe.each( [
	[ 'paused', 'setPaused', false ],
	[ 'hidden', 'setHidden', false ],
	[ 'held by a gesture', 'setHeld', true ],
] )( 'while %s', ( _name, method, isUnpainted ) => {
	it( 'a poll moves nothing and leaves the charge as it was', () => {
		const engine = settled( small(), { live: true } );
		const before = spots( engine );
		engine[ method ]( true );
		for ( let i = 0; i < 13; i++ ) {
			poll( engine, () => 88 );
			frames( 5 );
		}
		expect( spots( engine ) ).toEqual( before );
		const charge = mockSimulation.force( 'charge' ).strength();
		expect( charge( leaf( engine, 'a' ) ) ).toBe( CHARGE );

		engine[ method ]( false );
		expect( isRunning( engine ) ).toBe( false );
		frames( 20 );
		expect( spots( engine ) ).toEqual( before );

		poll( engine );
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alphaTarget() ).toBe( 0.5 );
	} );

	it( 'the time is not counted in what a poll holds, or in a gap', () => {
		const engine = begun( small(), { live: true } );
		poll( engine );
		pass( 3000 );
		engine[ method ]( true );
		pass( 30000, 1000 );
		engine[ method ]( true );
		pass( 30000, 1000 );
		engine[ method ]( false );
		pass( 6900 );
		expect( mockSimulation.alphaTarget() ).toBe( 0.5 );
		engine[ method ]( true );
		pass( 60000, 1000 );
		engine[ method ]( false );
		poll( engine );
		pass( 19700 );
		expect( mockSimulation.alphaTarget() ).toBeCloseTo( 0.45 );
		pass( 200 );
		expect( mockSimulation.alphaTarget() ).toBe( 0 );
	} );

	it( 'an unfinished layout under reduced motion waits, and goes on when it ends', () => {
		const onTick = jest.fn();
		const engine = make( { onTick, reducedMotion: true } );
		engine.setGraph( small(), 'k7' );
		frames( 17 );
		expect( engine.runsUnpainted() ).toBe( true );
		engine[ method ]( true );
		const before = spots( engine );
		frames( 20 );
		expect( spots( engine ) ).toEqual( before );
		expect( isRunning( engine ) ).toBe( false );
		expect( engine.runsUnpainted() ).toBe( isUnpainted );

		engine[ method ]( false );
		expect( isRunning( engine ) ).toBe( true );
		expect( engine.runsUnpainted() ).toBe( true );
		settle( engine );
		expect( isRunning( engine ) ).toBe( false );
		expect( engine.runsUnpainted() ).toBe( false );
		expect( onTick ).toHaveBeenCalledTimes( 1 );
		expect( engine.ticks() ).toBe( LAYOUT_TICKS );
	} );

	it( 'a graph, a reset and a drop wait too', () => {
		const onTick = jest.fn();
		const engine = make( { onTick } );
		engine[ method ]( true );
		engine.setGraph( small(), 'k7' );
		engine.reset();
		engine.drag( 'a', 71, 72 );
		engine.drop();
		frames( 10 );
		expect( onTick ).not.toHaveBeenCalled();
		expect( isRunning( engine ) ).toBe( false );
		engine[ method ]( false );
		expect( isRunning( engine ) ).toBe( true );
	} );
} );

describe.each( [
	[ 0, 0 ],
	[ 0, 777 ],
	[ 1313, 0 ],
] )( 'a canvas of %d by %d', ( width, height ) => {
	it( 'leaves the full layout pending until it has area', () => {
		const start = placed( twoGroups() );
		const onTick = jest.fn();
		const engine = make( { width, height, onTick, live: true } );
		engine.setGraph( small(), 'k7' );
		engine.setGraph( twoGroups(), 'k7' );
		times( 4, () => poll( engine ) );
		engine.drag( 'n03', 41, 43 );
		engine.drop();
		frames( 10 );
		expect( isRunning( engine ) ).toBe( false );
		expect( onTick ).not.toHaveBeenCalled();
		expectFinite( engine );

		engine.setSize( SIZE );
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alpha() ).toBe( 0.5 );
		expect( spots( engine ) ).toEqual( start );
		frames( 1 );
		poll( engine );
		expect( mockSimulation.alphaTarget() ).toBe( 0.5 );
		settle( engine );
		expectFinite( engine );
		expectClear( engine.model() );
	} );

	it( 'leaves a reset pending, and a layout under way alone', () => {
		const engine = make();
		engine.setGraph( small(), 'k7' );
		frames( 9 );
		engine.setSize( { width, height } );
		settle( engine );
		const before = spots( engine );
		expect( before ).toEqual( spots( settled() ) );

		engine.reset();
		frames( 10 );
		expect( isRunning( engine ) ).toBe( false );
		expect( spots( engine ) ).toEqual( before );
		engine.setSize( { width: 1414, height: 888 } );
		expect( isRunning( engine ) ).toBe( true );
		expect( settle( engine ) ).toBe( LAYOUT_TICKS );
		engine.setSize( { width: 1515, height: 999 } );
		expect( isRunning( engine ) ).toBe( false );
	} );
} );

describe( 'a change of live', () => {
	const charges = ( engine ) => {
		const strength = mockSimulation.force( 'charge' ).strength();
		return engine.model().leaves.map( ( one ) => strength( one ) );
	};

	it( 'reheats, laying nothing out, its charge as it was', () => {
		const engine = settled();
		const before = spots( engine );

		engine.setLive( true );
		expect( charges( engine ) ).toEqual( Array( 4 ).fill( CHARGE ) );
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alpha() ).toBe( 0.1 );
		expect( spots( engine ) ).toEqual( before );
		frames( 1 );
		expect( spots( engine ) ).not.toEqual( before );
		settle( engine );

		engine.setLive( false );
		expect( charges( engine ) ).toEqual( Array( 4 ).fill( CHARGE ) );
		expect( isRunning( engine ) ).toBe( true );
		expect( mockSimulation.alpha() ).toBe( 0.1 );
	} );

	it.each( [ true, false ] )(
		'leaves an opening layout to run: %s',
		( live ) => {
			const engine = make( { live: ! live } );
			engine.setGraph( small(), 'k7' );
			frames( 100 );
			const alpha = mockSimulation.alpha();
			engine.setLive( live );
			expect( mockSimulation.alpha() ).toBe( alpha );
			expect( settle( engine ) ).toBe( LAYOUT_TICKS - 100 );
		}
	);

	it( 'ends the energy and friction its polls held', () => {
		const engine = settled( small(), { live: true } );
		engine.setKeepWarm( true );
		poll( engine );
		engine.setKeepWarm( false );
		poll( engine );
		poll( engine );
		expect( mockSimulation.alphaTarget() ).toBeCloseTo( 0.4 );
		expect( mockSimulation.velocityDecay() ).toBeCloseTo( 0.6 );

		engine.setLive( false );
		expect( mockSimulation.alphaTarget() ).toBe( 0 );
		expect( mockSimulation.velocityDecay() ).toBe( 0.5 );
		poll( engine );
		expect( mockSimulation.alphaTarget() ).toBe( 0 );
		expect( settle( engine ) ).toBeLessThan( TOO_MANY );
	} );

	it.each( [ true, false ] )( 'is not one to the same: %s', ( live ) => {
		const engine = settled( small(), { live } );
		engine.setLive( live );
		expect( isRunning( engine ) ).toBe( false );
	} );

	it( 'leaves an opening layout waiting for area still', () => {
		const engine = make( { width: 0, height: 0 } );
		engine.setGraph( small(), 'k7' );
		engine.setLive( true );
		expect( isRunning( engine ) ).toBe( false );
		engine.setSize( { width: 1515, height: 999 } );
		expect( isRunning( engine ) ).toBe( true );
		expect( charges( engine )[ 1 ] ).toBe( CHARGE );
	} );
} );

describe( 'reduced motion', () => {
	it( 'runs unpainted from the graph on, and paints its last tick', () => {
		const paints = [];
		const engine = make( {
			reducedMotion: true,
			onTick: () =>
				paints.push( [ engine.ticks(), engine.runsUnpainted() ] ),
		} );
		expect( engine.runsUnpainted() ).toBe( false );
		engine.setGraph( small(), 'k7' );
		expect( engine.runsUnpainted() ).toBe( true );
		settle( engine );
		expect( paints ).toEqual( [ [ LAYOUT_TICKS, false ] ] );
	} );

	it( 'tells the host as it begins and as it ends, in time for its frame', () => {
		const told = [];
		const engine = make( {
			reducedMotion: true,
			onUnpainted: ( unpainted ) => told.push( unpainted ),
			onTick: () => told.push( 'tick' ),
		} );
		engine.setGraph( small(), 'k7' );
		expect( told ).toEqual( [ true ] );
		frames( 9 );
		engine.reset();
		engine.setHeld( true );
		engine.setHeld( false );
		expect( told ).toEqual( [ true ] );
		settle( engine );
		frames( 3 );
		expect( told ).toEqual( [ true, false, 'tick' ] );
	} );

	it.each( [
		[ 'a pause', ( engine ) => engine.setPaused( true ) ],
		[ 'a hidden canvas', ( engine ) => engine.setHidden( true ) ],
		[
			'an emptied graph',
			( engine ) =>
				engine.setGraph( { nodes: [], links: [], groups: [] }, 'k7' ),
		],
	] )( 'tells the host it has ended at %s', ( _name, act ) => {
		const onUnpainted = jest.fn();
		const engine = make( { onUnpainted, reducedMotion: true } );
		engine.setGraph( small(), 'k7' );
		frames( 9 );
		act( engine );
		expect( onUnpainted.mock.calls ).toEqual( [ [ true ], [ false ] ] );
	} );

	it( 'lays out in slices and paints once, at the end', () => {
		stepClock( 5 );
		const onTick = jest.fn( () =>
			expect( isRunning( engine ) ).toBe( false )
		);
		const engine = make( { onTick, reducedMotion: true } );
		engine.setGraph( small(), 'k7' );
		const ticks = jest.spyOn( mockSimulation, 'tick' );
		frames( 1 );
		expect( ticks.mock.calls.length ).toBeGreaterThan( 0 );
		expect( ticks.mock.calls.length ).toBeLessThan( 6 );
		expect( onTick ).not.toHaveBeenCalled();

		const slices = settle( engine );
		expect( slices ).toBeGreaterThan( 100 );
		expect( slices ).toBeLessThan( LAYOUT_TICKS );
		frames( 30 );
		expect( onTick ).toHaveBeenCalledTimes( 1 );
		expect( ticks ).toHaveBeenCalledTimes( LAYOUT_TICKS );
	} );

	it( 'takes a slice of twelve milliseconds', () => {
		stepClock( 0 );
		const engine = make( { reducedMotion: true } );
		engine.setGraph( small(), 'k7' );
		const { tick } = mockSimulation;
		const ticks = jest
			.spyOn( mockSimulation, 'tick' )
			.mockImplementation( () => {
				clock += 5;
				return tick();
			} );
		frames( 1 );
		expect( ticks ).toHaveBeenCalledTimes( 3 );
	} );

	it( 'ends where a painted layout ends', () => {
		const painted = settled( twoGroups() );
		const unpainted = settled( twoGroups(), { reducedMotion: true } );
		expect( spots( unpainted ) ).toEqual( spots( painted ) );
	} );

	it( 'paints once more for a reheat', () => {
		const onTick = jest.fn();
		const engine = settled( small(), { onTick, reducedMotion: true } );
		engine.drag( 'a', 2222, 1777 );
		engine.drop();
		settle( engine );
		expect( onTick ).toHaveBeenCalledTimes( 2 );
	} );

	it( 'never moves for a rate', () => {
		const onTick = jest.fn();
		const engine = settled( small(), {
			onTick,
			live: true,
			reducedMotion: true,
		} );
		const before = spots( engine );
		poll( engine );
		expect( isRunning( engine ) ).toBe( false );
		frames( 30 );
		expect( spots( engine ) ).toEqual( before );
		expect( onTick ).toHaveBeenCalledTimes( 1 );
	} );
} );

describe( 'a graph with little in it', () => {
	const bare = ( count ) => ( {
		nodes: times( count, ( i ) => node( `n${ i }` ) ),
		links: [],
		groups: [],
	} );

	it.each( [
		[ 'nothing', bare( 0 ) ],
		[ 'one node', bare( 1 ) ],
		[
			'one node linked to itself',
			{
				...bare( 1 ),
				links: [ link( 'n0', 'n0' ) ],
			},
		],
		[ 'nodes without links', bare( 17 ) ],
	] )( 'ends still with finite positions: %s', ( _name, graph ) => {
		const engine = settled( graph );
		expect( isRunning( engine ) ).toBe( false );
		expectFinite( engine );
	} );

	it( 'answers an empty model before the first graph', () => {
		const engine = make();
		expect( engine.model().leaves ).toEqual( [] );
		engine.reset();
		expect( isRunning( engine ) ).toBe( false );
	} );
} );

describe( 'a drag, while it lasts', () => {
	it( 'holds a layout that will run when it ends', () => {
		const engine = make();
		engine.setGraph( small(), 'k7' );
		frames( 5 );
		engine.drag( 'a', 71, 72 );
		frames( 3 );
		expect( engine.ticks() ).toBe( 5 );
		expect( isRunning( engine ) ).toBe( false );
		engine.drop();
		expect( isRunning( engine ) ).toBe( true );
	} );

	it( 'leaves a still layout still until it ends', () => {
		const engine = settled();
		engine.drag( 'a', 71, 72 );
		expect( isRunning( engine ) ).toBe( false );
		engine.drop();
		expect( isRunning( engine ) ).toBe( true );
	} );
} );

describe( 'ticks', () => {
	it( 'counts every tick the layout runs, painted or not', () => {
		const engine = make();
		expect( engine.ticks() ).toBe( 0 );
		engine.setGraph( small(), 'k7' );
		frames( 13 );
		expect( engine.ticks() ).toBe( 13 );
		const unpainted = settled( small(), { reducedMotion: true } );
		expect( unpainted.ticks() ).toBe( LAYOUT_TICKS );
	} );
} );

describe( 'onTick', () => {
	it( 'is not called once the graph is emptied', () => {
		const onTick = jest.fn();
		const engine = make( { onTick } );
		engine.setGraph( small(), 'k7' );
		frames( 3 );
		engine.setGraph( { nodes: [], links: [], groups: [] }, 'k7' );
		expect( isRunning( engine ) ).toBe( false );
		frames( 3 );
		expect( onTick ).toHaveBeenCalledTimes( 3 );
	} );

	it( 'fires once a frame, the last one still', () => {
		const ran = [];
		const engine = make( {
			onTick: () => ran.push( isRunning( engine ) ),
		} );
		engine.setGraph( small(), 'k7' );
		settle( engine );
		frames( 20 );
		expect( ran ).toHaveLength( LAYOUT_TICKS );
		expect( ran[ LAYOUT_TICKS - 2 ] ).toBe( true );
		expect( ran[ LAYOUT_TICKS - 1 ] ).toBe( false );
	} );
} );

describe( 'destroy', () => {
	it( 'stops the timer', () => {
		const onTick = jest.fn();
		const engine = make( { onTick } );
		engine.setGraph( small(), 'k7' );
		frames( 8 );
		expect( isRunning( engine ) ).toBe( true );
		engine.destroy();
		expect( isRunning( engine ) ).toBe( false );
		const before = spots( engine );
		frames( 8 );
		expect( onTick ).toHaveBeenCalledTimes( 8 );
		expect( spots( engine ) ).toEqual( before );
		expect( jest.getTimerCount() ).toBe( 0 );
	} );

	it( 'leaves nothing a later call can start', () => {
		const onTick = jest.fn();
		const engine = make( { onTick, live: true } );
		engine.setGraph( small(), 'k7' );
		engine.destroy();
		engine.setGraph( small(), 'k8' );
		poll( engine );
		engine.setLive( false );
		engine.reset();
		engine.setPaused( false );
		engine.setHeld( false );
		frames( 8 );
		expect( onTick ).not.toHaveBeenCalled();
	} );
} );
