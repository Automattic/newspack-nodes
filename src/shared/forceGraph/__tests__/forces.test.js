/**
 * Tests for the force graph's placement and forces: pure layout math over a
 * model, run here on small seeded fixtures.
 */

import { buildModel } from '../model';
import {
	CHARGE,
	forceCohesion,
	forceDock,
	forceGroupCentre,
	forceOffLines,
	forceParallel,
	forceSiblings,
	placeNodes,
	updateBoxes,
} from '../forces';

const node = ( id, extra = {} ) => ( { id, label: id, ...extra } );
const group = ( id, parent = null ) => ( { id, parent } );
const build = ( nodes, groups = [], links = [] ) =>
	buildModel( { nodes, links, groups } );

/**
 * Put leaves at [ x, y ] pairs, in node order, at rest.
 * @param {import('../model').Model} model Model to move.
 * @param {number[][]}               spots Positions.
 */
const at = ( model, spots ) =>
	model.leaves.forEach( ( leaf, i ) => {
		[ leaf.x, leaf.y ] = spots[ i ];
		leaf.vx = 0;
		leaf.vy = 0;
	} );

describe( 'CHARGE', () => {
	it( 'is the -1000 each class grapher leaf carries', () => {
		expect( CHARGE ).toBe( -1000 );
	} );
} );

describe( 'placeNodes', () => {
	const fixture = () =>
		build(
			[
				node( 'a', { group: 'g' } ),
				node( 'b', { group: 'g' } ),
				node( 'c', { group: 'h' } ),
				node( 'd' ),
			],
			[ group( 'g' ), group( 'h' ) ]
		);
	const size = { width: 1234, height: 777 };

	it( 'is deterministic', () => {
		const one = fixture();
		const two = fixture();
		placeNodes( one, size );
		placeNodes( two, size );

		expect( one.leaves.map( ( l ) => [ l.x, l.y ] ) ).toEqual(
			two.leaves.map( ( l ) => [ l.x, l.y ] )
		);
		expect( one.leaves[ 0 ].x ).not.toBe( one.leaves[ 3 ].x );
	} );

	it( 'rests every leaf and fits the branch boxes to them', () => {
		const model = fixture();
		model.leaves.forEach( ( leaf ) => {
			leaf.vx = 7;
			leaf.vy = -7;
		} );
		placeNodes( model, size );

		expect( model.leaves.every( ( l ) => 0 === l.vx && 0 === l.vy ) ).toBe(
			true
		);
		expect( model.leaves.every( ( l ) => Number.isFinite( l.x ) ) ).toBe(
			true
		);
		const [ g ] = model.branches;
		expect( g.boxMinX ).toBeLessThan( model.leaves[ 0 ].x );
		expect( Number.isFinite( g.radius ) ).toBe( true );
	} );
} );

describe( 'placement after forces', () => {
	it( 'places a reset model as a fresh one, however often it ticked', () => {
		const fixture = () =>
			build(
				[
					node( 'a', { group: 'g' } ),
					node( 'b', { group: 'g' } ),
					node( 'c', { group: 'h' } ),
					node( 'd' ),
				],
				[ group( 'g' ), group( 'h' ) ]
			);
		const size = { width: 1234, height: 777 };
		const ticked = fixture();
		placeNodes( ticked, size );
		const force = forceSiblings( ticked );
		for ( let i = 0; i < 50; i++ ) {
			updateBoxes( ticked );
			force();
			ticked.leaves.forEach( ( l ) => {
				l.x += l.vx * ( i % 7 );
				l.y -= l.vy;
			} );
		}
		placeNodes( ticked, size );
		const fresh = fixture();
		placeNodes( fresh, size );

		expect( ticked.leaves.map( ( l ) => [ l.x, l.y ] ) ).toEqual(
			fresh.leaves.map( ( l ) => [ l.x, l.y ] )
		);
	} );
} );

describe( 'updateBoxes', () => {
	it( 'boxes the leaves with the hull padding and weights the mass', () => {
		const model = build(
			[
				node( 'a', { group: 'g' } ),
				node( 'b', { group: 'g' } ),
				node( 'c', { group: 'g' } ),
			],
			[ group( 'g' ) ]
		);
		at( model, [
			[ 100, 200 ],
			[ 300, 260 ],
			[ 400, 300 ],
		] );
		updateBoxes( model );
		const [ g ] = model.branches;

		expect( [ g.boxMinX, g.boxMaxX, g.boxMinY, g.boxMaxY ] ).toEqual( [
			20, 480, 138, 362,
		] );
		expect( [ g.x, g.y ] ).toEqual( [ 250, 250 ] );
		expect( g.radius ).toBeCloseTo( Math.hypot( 230, 112 ) );
		expect( g.massX ).toBeCloseTo( 800 / 3 );
		expect( g.massY ).toBeCloseTo( 760 / 3 );
	} );

	it( 'boxes a sized node by its circle', () => {
		const model = build(
			[ node( 'a', { group: 'g', size: 60 } ) ],
			[ group( 'g' ) ]
		);
		at( model, [ [ 300, 200 ] ] );
		updateBoxes( model );
		const [ g ] = model.branches;

		expect( [ g.boxMinX, g.boxMaxX, g.boxMinY, g.boxMaxY ] ).toEqual( [
			190, 410, 90, 310,
		] );
	} );

	it( 'reads a nested branch through its own box, deepest first', () => {
		const model = build(
			[ node( 'a', { group: 'in' } ), node( 'b', { group: 'out' } ) ],
			[ group( 'out' ), group( 'in', 'out' ) ]
		);
		at( model, [
			[ 100, 100 ],
			[ 500, 100 ],
		] );
		updateBoxes( model );
		const [ inner, outer ] = model.branches;

		expect( inner.boxMinX ).toBe( 20 );
		expect( outer.boxMinX ).toBe( 20 );
		expect( outer.boxMaxX ).toBe( 580 );
		expect( outer.massX ).toBeCloseTo( 300 );
	} );

	it( 'weighs a nested branch at its own mass, so a mass is its leaves’ mean', () => {
		const model = build(
			[
				node( 'a', { group: 'in' } ),
				node( 'b', { group: 'in' } ),
				node( 'c', { group: 'in' } ),
				node( 'd', { group: 'out' } ),
			],
			[ group( 'out' ), group( 'in', 'out' ) ]
		);
		at( model, [
			[ 100, 100 ],
			[ 110, 130 ],
			[ 400, 220 ],
			[ 700, 40 ],
		] );
		updateBoxes( model );
		const [ , outer ] = model.branches;

		expect( outer.massX ).toBeCloseTo( 1310 / 4, 9 );
		expect( outer.massY ).toBeCloseTo( 490 / 4, 9 );
	} );
} );

describe( 'forceCohesion', () => {
	it( 'pulls a leaf toward its branch by alpha times 0.1', () => {
		const model = build(
			[ node( 'a', { group: 'g' } ), node( 'b', { group: 'g' } ) ],
			[ group( 'g' ) ]
		);
		at( model, [
			[ 900, 500 ],
			[ 1100, 500 ],
		] );
		updateBoxes( model );
		forceCohesion( model )( 0.4 );

		expect( model.leaves[ 0 ].vx ).toBeCloseTo( 4 );
		expect( model.leaves[ 1 ].vx ).toBeCloseTo( -4 );
		expect( model.leaves[ 0 ].vy ).toBeCloseTo( 0 );
	} );

	it( 'diminishes each higher ancestor by 0.9', () => {
		const model = build(
			[ node( 'a', { group: 'in1' } ), node( 'b', { group: 'in2' } ) ],
			[ group( 'out' ), group( 'in1', 'out' ), group( 'in2', 'out' ) ]
		);
		at( model, [
			[ 900, 500 ],
			[ 1300, 500 ],
		] );
		updateBoxes( model );
		forceCohesion( model )( 0.5 );

		expect( model.leaves[ 0 ].vx ).toBeCloseTo( 9 );
		expect( model.leaves[ 1 ].vx ).toBeCloseTo( -9 );
	} );

	it( 'pulls a branch’s leaves alike, however deep each sits, so it never moves its own mass', () => {
		const model = build(
			[
				node( 'a', { group: 'in' } ),
				node( 'b', { group: 'in' } ),
				node( 'c', { group: 'in' } ),
				node( 'd', { group: 'out' } ),
				node( 'e', { group: 'out' } ),
			],
			[ group( 'out' ), group( 'in', 'out' ) ]
		);
		at( model, [
			[ 100, 100 ],
			[ 140, 130 ],
			[ 120, 90 ],
			[ 600, 400 ],
			[ 650, 380 ],
		] );
		updateBoxes( model );
		forceCohesion( model )( 0.5 );
		const sum = ( axis ) =>
			model.leaves.reduce( ( total, leaf ) => total + leaf[ axis ], 0 );

		expect( sum( 'vx' ) ).toBeCloseTo( 0, 9 );
		expect( sum( 'vy' ) ).toBeCloseTo( 0, 9 );
	} );

	it( 'pulls a leaf outside every branch nowhere, however far out', () => {
		const model = build( [ node( 'a' ) ] );
		at( model, [ [ 1300, 200 ] ] );
		forceCohesion( model )( 0.5 );

		expect( [ model.leaves[ 0 ].vx, model.leaves[ 0 ].vy ] ).toEqual( [
			0, 0,
		] );
	} );
} );

describe( 'forceGroupCentre', () => {
	const line = ( source, target, extra = {} ) => ( {
		source,
		target,
		...extra,
	} );
	const pushed = ( nodes, links, spots, groups = [] ) => {
		const model = build( nodes, groups, links );
		at( model, spots );
		forceGroupCentre( model, { x: 500, y: 200 } )( 0.5 );
		return model.leaves.map( ( { vx, vy } ) => [ vx, vy ] );
	};

	it( 'pulls every node of a group alike, by the group’s mass centre', () => {
		expect(
			pushed(
				[ node( 'a' ), node( 'b' ) ],
				[ line( 'a', 'b' ) ],
				[
					[ 100, 200 ],
					[ 300, 200 ],
				]
			)
		).toEqual( [
			[ 15, 0 ],
			[ 15, 0 ],
		] );
	} );

	it( 'pulls each of two unjoined nodes by its own place', () => {
		expect(
			pushed(
				[ node( 'a' ), node( 'b' ) ],
				[ line( 'a', 'b', { loose: true } ) ],
				[
					[ 100, 200 ],
					[ 900, 200 ],
				]
			)
		).toEqual( [
			[ 20, 0 ],
			[ -20, 0 ],
		] );
	} );

	it( 'pulls each of two nodes a line joins across hulls by its own place, since the line does not pull', () => {
		expect(
			pushed(
				[ node( 'a', { group: 'g' } ), node( 'b', { group: 'h' } ) ],
				[ line( 'a', 'b' ) ],
				[
					[ 100, 200 ],
					[ 900, 200 ],
				],
				[ group( 'g' ), group( 'h' ) ]
			)
		).toEqual( [
			[ 20, 0 ],
			[ -20, 0 ],
		] );
	} );

	it( 'leaves alone a group holding a docked node, which its row pins', () => {
		expect(
			pushed(
				[ node( 'a', { dock: true } ), node( 'b' ) ],
				[ line( 'b', 'a' ) ],
				[
					[ 100, 200 ],
					[ 300, 200 ],
				]
			)
		).toEqual( [
			[ 0, 0 ],
			[ 0, 0 ],
		] );
	} );

	it( 'leaves alone a group holding a center node', () => {
		expect(
			pushed(
				[ node( 'hub', { center: true } ), node( 'b' ) ],
				[ line( 'b', 'hub' ) ],
				[
					[ 500, 200 ],
					[ 900, 600 ],
				]
			)
		).toEqual( [
			[ 0, 0 ],
			[ 0, 0 ],
		] );
	} );
} );

describe( 'forceSiblings', () => {
	// A hull of one node beside a lone node, the lone node `dx`, `dy` away.
	const beside = ( dx, dy, extra = {} ) => {
		const model = build(
			[ node( 'a', { group: 'g', ...extra } ), node( 'b' ) ],
			[ group( 'g' ) ]
		);
		at( model, [
			[ 100, 100 ],
			[ 100 + dx, 100 + dy ],
		] );
		updateBoxes( model );
		forceSiblings( model )( 0.9 );
		const [ a, b ] = model.leaves;
		return { a, b, g: model.branches[ 0 ] };
	};

	it( 'leaves two overlapping nodes alone, since neither is a hull', () => {
		const model = build( [ node( 'a' ), node( 'b' ) ] );
		at( model, [
			[ 100, 40 ],
			[ 101, 41 ],
		] );
		forceSiblings( model )( 0.9 );

		expect( model.leaves.map( ( l ) => [ l.vx, l.vy ] ).flat() ).toEqual( [
			0, 0, 0, 0,
		] );
	} );

	it( 'moves a hull the whole way off a pinned node, which takes no share', () => {
		const model = build(
			[ node( 'hub', { center: true } ), node( 'b', { group: 'g' } ) ],
			[ group( 'g' ) ]
		);
		at( model, [
			[ 100, 40 ],
			[ 101, 41 ],
		] );
		updateBoxes( model );
		forceSiblings( model )( 0.9 );
		const [ hub, b ] = model.leaves;
		const [ g ] = model.branches;
		const exit = Math.min(
			g.boxMaxX - hub.boxMinX + 30,
			hub.boxMaxX - g.boxMinX + 30,
			g.boxMaxY - hub.boxMinY + 30,
			hub.boxMaxY - g.boxMinY + 30
		);

		expect( [ hub.vx, hub.vy ] ).toEqual( [ 0, 0 ] );
		expect( Math.abs( b.vx ) + Math.abs( b.vy ) ).toBeCloseTo( exit, 9 );
	} );

	it( 'parts a hull from a node by the nearest exit, half each', () => {
		const { a, b, g } = beside( 100, 0 );
		const kick = ( g.boxMaxX - b.boxMinX + 30 ) / 2;

		expect( [ a.vx, b.vx ] ).toEqual( [ -kick, kick ] );
		expect( [ a.vy, b.vy ] ).toEqual( [ 0, 0 ] );
	} );

	it( 'parts along y when that exit is nearer', () => {
		const { a, b, g } = beside( 0, 80 );
		const kick = ( g.boxMaxY - b.boxMinY + 30 ) / 2;

		expect( [ a.vx, b.vx ] ).toEqual( [ 0, 0 ] );
		expect( [ a.vy, b.vy ] ).toEqual( [ -kick, kick ] );
	} );

	it( 'parts toward the left when that exit is nearest', () => {
		const { a, b, g } = beside( -100, 0 );
		const kick = ( b.boxMaxX - g.boxMinX + 30 ) / 2;

		expect( [ a.vx, b.vx ] ).toEqual( [ kick, -kick ] );
		expect( [ a.vy, b.vy ] ).toEqual( [ 0, 0 ] );
	} );

	it( 'stops pushing at the gap', () => {
		const { g, b } = beside( 0, 0 );
		const model = build(
			[ node( 'a', { group: 'g' } ), node( 'b' ) ],
			[ group( 'g' ) ]
		);
		at( model, [
			[ 100, 100 ],
			[ g.boxMaxX + 30 + b.halfW, 100 ],
		] );
		updateBoxes( model );
		forceSiblings( model )( 0 );

		expect( model.leaves.map( ( l ) => [ l.vx, l.vy ] ).flat() ).toEqual( [
			0, 0, 0, 0,
		] );
	} );

	it( 'pushes a sibling wholly inside another out', () => {
		const model = build(
			[
				node( 'a', { group: 'g' } ),
				node( 'b', { group: 'g' } ),
				node( 'c' ),
			],
			[ group( 'g' ) ]
		);
		at( model, [
			[ 100, 100 ],
			[ 400, 100 ],
			[ 250, 100 ],
		] );
		updateBoxes( model );
		forceSiblings( model )( 0 );
		const [ a, b, c ] = model.leaves;

		expect( 0 !== c.vx || 0 !== c.vy ).toBe( true );
		[ -104 / 3, -104 / 3, ( 104 * 2 ) / 3 ].forEach( ( vy, i ) =>
			expect( [ a, b, c ][ i ].vy ).toBeCloseTo( vy, 9 )
		);
	} );

	it( 'parts a hull of many from a node without moving their common centre', () => {
		const model = build(
			[
				...[ 'a', 'b', 'c', 'd', 'e' ].map( ( id ) =>
					node( id, { group: 'g' } )
				),
				node( 'f' ),
			],
			[ group( 'g' ) ]
		);
		at( model, [
			[ 100, 100 ],
			[ 130, 120 ],
			[ 160, 100 ],
			[ 130, 80 ],
			[ 145, 110 ],
			[ 190, 100 ],
		] );
		updateBoxes( model );
		forceSiblings( model )( 0 );
		const sum = ( axis ) =>
			model.leaves.reduce( ( total, leaf ) => total + leaf[ axis ], 0 );
		const [ f ] = model.leaves.slice( -1 );

		expect( Math.hypot( f.vx, f.vy ) ).toBeGreaterThan( 0 );
		expect( sum( 'vx' ) ).toBeCloseTo( 0, 9 );
		expect( sum( 'vy' ) ).toBeCloseTo( 0, 9 );
	} );

	it( 'never pushes a parent against its own child', () => {
		const model = build(
			[ node( 'a', { group: 'g' } ), node( 'b', { group: 'g' } ) ],
			[ group( 'g' ) ]
		);
		at( model, [
			[ 100, 100 ],
			[ 300, 100 ],
		] );
		updateBoxes( model );
		forceSiblings( model )( 0 );

		expect( model.leaves.map( ( l ) => [ l.vx, l.vy ] ).flat() ).toEqual( [
			0, 0, 0, 0,
		] );
	} );
} );

describe( 'forceParallel', () => {
	const line = ( source, target, extra = {} ) => ( {
		source,
		target,
		...extra,
	} );
	// Lines a1-a2 and b1-b2 at the spots given, pushed at alpha 1.
	const pushed = ( spots, extra = {}, links = null ) => {
		const model = build(
			[ node( 'a1', extra ), node( 'a2' ), node( 'b1' ), node( 'b2' ) ],
			[],
			links ?? [ line( 'a1', 'a2' ), line( 'b1', 'b2' ) ]
		);
		at( model, spots );
		forceParallel( model )( 1 );
		return model.leaves.map( ( { vx, vy } ) => [ vx, vy ] );
	};
	const flat = ( gap, from = 0 ) => [
		[ 0, 0 ],
		[ 100, 0 ],
		[ from, gap ],
		[ from + 100, gap ],
	];

	it( 'pushes two near parallel lines apart, half to each end, more the nearer', () => {
		expect( pushed( flat( 10 ) ) ).toEqual( [
			[ 0, -5 ],
			[ 0, -5 ],
			[ 0, 5 ],
			[ 0, 5 ],
		] );
	} );

	it( 'leaves lines 30 pixels apart or more alone', () => {
		expect( pushed( flat( 30 ) ).flat() ).toEqual( Array( 8 ).fill( 0 ) );
	} );

	it( 'leaves lines that do not run side by side alone', () => {
		expect( pushed( flat( 10, 150 ) ).flat() ).toEqual(
			Array( 8 ).fill( 0 )
		);
	} );

	it( 'leaves lines more than 20 degrees apart alone', () => {
		expect(
			pushed( [
				[ 0, 0 ],
				[ 100, 0 ],
				[ 0, 10 ],
				[ 100, 50 ],
			] ).flat()
		).toEqual( Array( 8 ).fill( 0 ) );
	} );

	it( 'leaves lines that share a node alone, and a loose line', () => {
		expect(
			pushed( flat( 10 ), {}, [
				line( 'a1', 'a2' ),
				line( 'a1', 'b2' ),
			] ).flat()
		).toEqual( Array( 8 ).fill( 0 ) );
		expect(
			pushed( flat( 10 ), {}, [
				line( 'a1', 'a2' ),
				line( 'b1', 'b2', { loose: true } ),
			] ).flat()
		).toEqual( Array( 8 ).fill( 0 ) );
	} );

	it( 'gives a pinned end’s share to the other end', () => {
		expect( pushed( flat( 10 ), { center: true } ) ).toEqual( [
			[ 0, 0 ],
			[ 0, -10 ],
			[ 0, 5 ],
			[ 0, 5 ],
		] );
	} );
} );

describe( 'forceOffLines', () => {
	const line = ( source, target, extra = {} ) => ( {
		source,
		target,
		...extra,
	} );
	// A line a-b along y 0 from x 0 to 100, and n, with two lines of its own
	// out to x and y far above, at the spot given.
	const pushed = ( spot, extra = {}, links = [ line( 'a', 'b' ) ] ) => {
		const model = build(
			[
				node( 'a', { size: 10 } ),
				node( 'b', { size: 10 } ),
				node( 'n', { size: 10, ...extra } ),
				node( 'x', { size: 10 } ),
				node( 'y', { size: 10 } ),
			],
			[],
			[ ...links, line( 'n', 'x' ), line( 'n', 'y' ) ]
		);
		at( model, [
			[ 0, 0 ],
			[ 100, 0 ],
			spot,
			[ -400, -900 ],
			[ 400, -900 ],
		] );
		forceOffLines( model )( 1 );
		return model.leaves.slice( 0, 3 ).map( ( { vx, vy } ) => [ vx, vy ] );
	};

	it( 'pushes a node within 15 pixels of a line off it, half to the node, half to the line’s ends by nearness', () => {
		expect( pushed( [ 25, -15 ] ) ).toEqual( [
			[ 0, ( 10 / 2 ) * 0.75 ],
			[ 0, ( 10 / 2 ) * 0.25 ],
			[ 0, -10 / 2 ],
		] );
	} );

	it( 'leaves a node 15 pixels clear alone', () => {
		expect( pushed( [ 50, -25 ] ).flat() ).toEqual( Array( 6 ).fill( 0 ) );
	} );

	it( 'leaves a node beyond the line’s end to the charge', () => {
		expect( pushed( [ 120, -5 ] ).flat() ).toEqual( Array( 6 ).fill( 0 ) );
	} );

	it( 'leaves a node with one line on it, and a loose line', () => {
		const model = build(
			[
				node( 'a', { size: 10 } ),
				node( 'b', { size: 10 } ),
				node( 'n', { size: 10 } ),
				node( 'x', { size: 10 } ),
			],
			[],
			[ line( 'a', 'b' ), line( 'n', 'x' ) ]
		);
		at( model, [
			[ 0, 0 ],
			[ 100, 0 ],
			[ 50, -15 ],
			[ 50, -900 ],
		] );
		forceOffLines( model )( 1 );
		expect( model.leaves.flatMap( ( { vx, vy } ) => [ vx, vy ] ) ).toEqual(
			Array( 8 ).fill( 0 )
		);
		expect(
			pushed( [ 50, -15 ], {}, [
				line( 'a', 'b', { loose: true } ),
			] ).flat()
		).toEqual( Array( 6 ).fill( 0 ) );
	} );

	it( 'gives a pinned node’s share to the line', () => {
		expect( pushed( [ 50, -15 ], { center: true } ) ).toEqual( [
			[ 0, 10 / 2 ],
			[ 0, 10 / 2 ],
			[ 0, 0 ],
		] );
	} );
} );

describe( 'forceDock', () => {
	/** The space a docked leaf keeps from the next and from the rest. */
	const GAP = 24;

	it( 'pins the docked leaves in a row under the rest, centred on them', () => {
		const model = build( [
			node( 'a', { size: 10 } ),
			node( 'b', { size: 10 } ),
			node( 'c', { size: 10, dock: true } ),
			node( 'd', { size: 10, dock: true } ),
		] );
		at( model, [
			[ -700, 0 ],
			[ 900, 300 ],
			[ 5, 5 ],
			[ 7, 7 ],
		] );
		forceDock( model )();
		const [ a, b, c, d ] = model.leaves;
		const step = 2 * c.halfW + GAP;
		const middle = ( a.x - a.halfW + b.x + b.halfW ) / 2;
		expect( c.fy ).toBe( b.y + b.halfH + GAP + c.halfH );
		expect( d.fy ).toBe( c.fy );
		expect( d.fx - c.fx ).toBe( step );
		expect( ( c.fx + d.fx ) / 2 ).toBe( middle );
		expect( [ a.fx, a.fy, b.fx, b.fy ] ).toEqual( [
			undefined,
			undefined,
			undefined,
			undefined,
		] );
	} );

	it( 'wraps a row wider than the rest into rows under one another', () => {
		const model = build( [
			node( 'a', { size: 10 } ),
			node( 'c', { size: 10, dock: true } ),
			node( 'd', { size: 10, dock: true } ),
			node( 'e', { size: 10, dock: true } ),
		] );
		at( model, [
			[ 40, 80 ],
			[ 0, 0 ],
			[ 0, 0 ],
			[ 0, 0 ],
		] );
		forceDock( model )();
		const [ a, c, d, e ] = model.leaves;
		const rise = 2 * c.halfH + GAP;
		expect( [ c.fx, d.fx, e.fx ] ).toEqual( [ a.x, a.x, a.x ] );
		expect( [ d.fy - c.fy, e.fy - d.fy ] ).toEqual( [ rise, rise ] );
		expect( c.fy ).toBe( a.y + a.halfH + GAP + c.halfH );
	} );

	it( 'spaces the row by the extents the leaves hold at each tick', () => {
		const model = build( [
			node( 'a', { size: 10 } ),
			node( 'c', { size: 10, dock: true } ),
			node( 'd', { size: 10, dock: true } ),
		] );
		at( model, [
			[ 0, 0 ],
			[ 0, 0 ],
			[ 0, 0 ],
		] );
		model.leaves[ 0 ].halfW = 900;
		const dock = forceDock( model );
		dock();
		const [ , c, d ] = model.leaves;
		c.halfW = 77;
		dock();
		expect( d.fx - c.fx ).toBe( 2 * 77 + GAP );
	} );

	it( 'docks no centred node and no node in a group', () => {
		const model = build(
			[
				node( 'a', { size: 10 } ),
				node( 'b', { size: 10, dock: true, center: true } ),
				node( 'c', { size: 10, dock: true, group: 'g' } ),
			],
			[ group( 'g' ) ]
		);
		at( model, [
			[ 0, 0 ],
			[ 3, 3 ],
			[ 9, 9 ],
		] );
		forceDock( model )();
		expect( model.leaves.map( ( { fx, fy } ) => [ fx, fy ] ) ).toEqual( [
			[ undefined, undefined ],
			[ undefined, undefined ],
			[ undefined, undefined ],
		] );
	} );

	it( 'rows them about the origin when nothing else stands', () => {
		const model = build( [
			node( 'c', { size: 10, dock: true } ),
			node( 'd', { size: 10, dock: true } ),
		] );
		forceDock( model )();
		const [ c, d ] = model.leaves;
		expect( [ c.fx + d.fx, c.fy, d.fy ] ).toEqual( [
			0,
			c.halfH,
			c.halfH,
		] );
	} );
} );
