/**
 * Tests for the force graph's placement and forces: pure layout math over a
 * model, run here on small seeded fixtures.
 */

import { buildModel } from '../model';
import {
	CHARGE,
	forceChains,
	forceCharge,
	forceCohesion,
	forceDock,
	forceGroupCentre,
	forceParallel,
	forceSiblings,
	forceTerminals,
	placeNodes,
	steadied,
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

	// Two label rects, 60 by 24, `b` 10 pixels under `a`, with the flags given.
	const pair = ( one, two ) => {
		const model = build( [ node( 'a', one ), node( 'b', two ) ] );
		at( model, [
			[ 100, 100 ],
			[ 100, 110 ],
		] );
		forceSiblings( model )( 0.9 );
		return model.leaves.map( ( l ) => [ l.vx, l.vy ] ).flat();
	};

	it( 'parts two overlapping solid nodes as a hull, half each', () => {
		// Clearing `a`'s foot, 112, from `b`'s head, 98, by 30.
		expect( pair( { solid: true }, { solid: true } ) ).toEqual( [
			0, -22, 0, 22,
		] );
	} );

	it( 'leaves two overlapping nodes alone unless both are solid', () => {
		expect( pair( {}, {} ) ).toEqual( [ 0, 0, 0, 0 ] );
		expect( pair( { solid: true }, {} ) ).toEqual( [ 0, 0, 0, 0 ] );
		expect( pair( {}, { solid: true } ) ).toEqual( [ 0, 0, 0, 0 ] );
	} );

	it( 'moves a solid node the whole way off a pinned solid one', () => {
		expect(
			pair( { solid: true, center: true }, { solid: true } )
		).toEqual( [ 0, 0, 0, 44 ] );
	} );

	it( 'leaves a solid node alone beside a docked solid one, which its row holds nearer than the gap', () => {
		const model = build( [
			node( 'a', { solid: true } ),
			node( 'd', { solid: true, dock: true } ),
		] );
		at( model, [
			[ 300, 200 ],
			[ 0, 0 ],
		] );
		forceDock( model )();
		const [ a, d ] = model.leaves;
		[ d.x, d.y ] = [ d.fx, d.fy ];
		forceSiblings( model )( 0.9 );

		expect( [ a.vx, a.vy, d.vx, d.vy ] ).toEqual( [ 0, 0, 0, 0 ] );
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

describe( 'forceCharge', () => {
	const charged = () => {
		const model = build(
			[ node( 'a' ), node( 'b' ), node( 'c' ) ],
			[],
			[ { source: 'a', target: 'b' } ]
		);
		at( model, [
			[ 0, 0 ],
			[ 10, 0 ],
			[ -10, 0 ],
		] );
		const force = forceCharge( model );
		force.initialize( model.leaves, () => 0.5 );
		return { model, force };
	};

	it( 'charges only the leaves of one chain against each other', () => {
		const { model, force } = charged();
		force.strength( () => -100 );
		force( 1 );
		const [ a, b, c ] = model.leaves;
		expect( a.vx ).toBeLessThan( 0 );
		expect( a.vx ).toBeCloseTo( -b.vx );
		expect( [ c.vx, c.vy ] ).toEqual( [ 0, 0 ] );
	} );

	it( 'hands back the strength it was given', () => {
		const { force } = charged();
		const strength = () => -321;
		expect( force.strength( strength ) ).toBe( force );
		expect( force.strength() ).toBe( strength );
	} );
} );

describe( 'forceChains', () => {
	// Chains a-b and c in a row, c's rect `gap` right of b's, at rest.
	const parted = ( gap, extra = {} ) => {
		const model = build(
			[ node( 'a', extra ), node( 'b' ), node( 'c' ) ],
			[],
			[ { source: 'a', target: 'b' } ]
		);
		at( model, [
			[ -200, 0 ],
			[ 0, 0 ],
			[ 0, 0 ],
		] );
		const [ , b, c ] = model.leaves;
		c.x = b.halfW + c.halfW + gap;
		forceChains( model )();
		return model.leaves.flatMap( ( { vx, vy } ) => [ vx, vy ] );
	};

	it( 'parts two chains to 60 pixels between their rects, each the other’s share', () => {
		expect( parted( 30 ) ).toEqual( [ -10, 0, -10, 0, 20, 0 ] );
	} );

	it( 'parts two chains on the side one lies on, not the shallower edge', () => {
		const model = build( [ node( 'a' ), node( 'c' ) ] );
		at( model, [
			[ 0, 0 ],
			[ 40, 10 ],
		] );
		forceChains( model )();
		// Across, 40 of 120 reached beats 10 of 84: 80 more, half each.
		expect( model.leaves.flatMap( ( { vx, vy } ) => [ vx, vy ] ) ).toEqual(
			[ -40, 0, 40, 0 ]
		);
	} );

	it( 'leaves chains 60 pixels apart alone', () => {
		expect( parted( 60 ) ).toEqual( Array( 6 ).fill( 0 ) );
	} );

	it( 'moves only the free chain when the other holds a pinned leaf', () => {
		expect( parted( 30, { center: true } ) ).toEqual( [
			0, 0, 0, 0, 30, 0,
		] );
	} );

	// Chains a-b and c, each leaf in the group named, c's rect 30 right of b's.
	const grouped = ( ab, c ) => {
		const model = build(
			[
				node( 'a', { group: ab[ 0 ] } ),
				node( 'b', { group: ab[ 1 ] } ),
				node( 'c', { group: c } ),
			],
			[ group( 'kea' ), group( 'tui' ), group( 'ruru', 'kea' ) ],
			[ { source: 'a', target: 'b' } ]
		);
		at( model, [
			[ -200, 0 ],
			[ 0, 0 ],
			[ 0, 0 ],
		] );
		const [ , b, cLeaf ] = model.leaves;
		cLeaf.x = b.halfW + cLeaf.halfW + 30;
		forceChains( model )();
		return model.leaves.flatMap( ( { vx, vy } ) => [ vx, vy ] );
	};

	it( 'parts two chains in one group', () => {
		expect( grouped( [ 'kea', 'kea' ], 'kea' ) ).toEqual( [
			-10, 0, -10, 0, 20, 0,
		] );
	} );

	it( 'leaves two chains in different groups to their hulls', () => {
		expect( grouped( [ 'kea', 'kea' ], 'tui' ) ).toEqual(
			Array( 6 ).fill( 0 )
		);
	} );

	it( 'parts a chain across a group and its subgroup from one in the group', () => {
		expect( grouped( [ 'kea', 'ruru' ], 'kea' ) ).toEqual( [
			-10, 0, -10, 0, 20, 0,
		] );
	} );

	it( 'leaves a chain across two groups apart from one inside either', () => {
		expect( grouped( [ 'kea', 'tui' ], 'tui' ) ).toEqual(
			Array( 6 ).fill( 0 )
		);
	} );
} );

describe( 'forceTerminals', () => {
	// Owner o with lines to a and b, which also join each other, and a leaf
	// with one line to o for each spot past the third; at alpha 1.
	const turned = ( spots, extra = {}, lines = null ) => {
		const seats = spots.slice( 3 ).map( ( _, i ) => `t${ i }` );
		const model = build(
			[
				node( 'o' ),
				node( 'a' ),
				node( 'b' ),
				...seats.map( ( id ) => node( id, extra ) ),
			],
			[],
			lines ?? [
				{ source: 'o', target: 'a' },
				{ source: 'o', target: 'b' },
				{ source: 'a', target: 'b' },
				...seats.map( ( id ) => ( { source: id, target: 'o' } ) ),
			]
		);
		at( model, spots );
		forceTerminals( model )( 1 );
		return model.leaves.map( ( { vx, vy } ) => [ vx, vy ] );
	};
	const corner = [
		[ 0, 0 ],
		[ 100, 0 ],
		[ 0, 100 ],
	];
	// Each velocity to a millionth, -0 read as 0.
	const rounded = ( pairs ) =>
		pairs.flat().map( ( v ) => Math.round( v * 1e6 ) / 1e6 + 0 );

	it( 'turns a leaf with one line toward the middle of the widest opening between its owner’s other lines, at its own distance', () => {
		// Lines at 0° and 90° leave 270° open, whose middle is 225°.
		expect( rounded( turned( [ ...corner, [ 40, 40 ] ] ) ) ).toEqual(
			rounded( [
				[ 0, 0 ],
				[ 0, 0 ],
				[ 0, 0 ],
				[ -8, -8 ],
			] )
		);
	} );

	it( 'spreads an owner’s leaves evenly across the opening, in the order they stand', () => {
		// Thirds of 90°..360° fall at 180° and 270°, distance 50 each.
		expect(
			rounded(
				turned( [ ...corner, [ 0, -50 ], [ -50, 0 ] ] ).slice( 3 )
			)
		).toEqual(
			rounded( [
				[ 0, 0 ],
				[ 0, 0 ],
			] )
		);
		expect(
			rounded(
				turned( [ ...corner, [ -50, 0 ], [ 0, -50 ] ] ).slice( 3 )
			)
		).toEqual(
			rounded( [
				[ 0, 0 ],
				[ 0, 0 ],
			] )
		);
		// From 90°, t1 at 135° comes first, so it takes 180° and t0 270°.
		const reach = Math.hypot( 50, 50 );
		expect(
			rounded(
				turned( [ ...corner, [ 50, -50 ], [ -50, 50 ] ] ).slice( 3 )
			)
		).toEqual(
			rounded( [
				[ -5, ( 50 - reach ) / 10 ],
				[ ( 50 - reach ) / 10, -5 ],
			] )
		);
	} );

	it( 'leaves the leaves of an owner with no other line alone, and a pinned leaf', () => {
		const star = turned( [ ...corner, [ 40, 40 ] ], {}, [
			{ source: 'a', target: 'b' },
			{ source: 't0', target: 'o' },
		] );
		expect( star.flat() ).toEqual( Array( 8 ).fill( 0 ) );
		expect(
			turned( [ ...corner, [ 40, 40 ] ], { dock: true } ).flat()
		).toEqual( Array( 8 ).fill( 0 ) );
	} );

	it( 'ignores a loose line', () => {
		// Only the line to a, at 0°, counts, leaving the seat at 180°.
		const reach = Math.hypot( 40, 40 );
		expect(
			rounded(
				turned( [ ...corner, [ 40, 40 ] ], {}, [
					{ source: 'o', target: 'a' },
					{ source: 'o', target: 'b', loose: true },
					{ source: 'a', target: 'b' },
					{ source: 't0', target: 'o' },
				] ).slice( 3 )
			)
		).toEqual( rounded( [ [ ( -reach - 40 ) / 10, -4 ] ] ) );
	} );
} );

describe( 'steadied', () => {
	// Chain a-b-c, and d alone; the wrapped force kicks c up by 6.
	const kicked = ( extra = {} ) => {
		const model = build(
			[ node( 'a', extra ), node( 'b' ), node( 'c' ), node( 'd' ) ],
			[],
			[
				{ source: 'a', target: 'b' },
				{ source: 'b', target: 'c' },
			]
		);
		at( model, [
			[ -100, 0 ],
			[ 0, 0 ],
			[ 100, 0 ],
			[ 500, 500 ],
		] );
		const [ , , c, d ] = model.leaves;
		const raw = Object.assign(
			() => {
				c.vy += 6;
				d.vy += 5;
			},
			{ initialize: jest.fn() }
		);
		const force = steadied( model, raw );
		force( 1 );
		return { model, raw, force };
	};
	const velocities = ( model ) =>
		model.leaves.flatMap( ( { vx, vy } ) => [ vx, vy ] );

	it( 'gives a chain its leaves’ moves, less the turn they sum to', () => {
		// The turn about b, 600 over 20000, takes 3 from c and gives 3 to a;
		// the push stays, and d, alone, keeps its 5.
		expect( velocities( kicked().model ) ).toEqual( [
			0, 3, 0, 0, 0, 3, 0, 5,
		] );
	} );

	it( 'takes a chain held by one pin its turn about the pin', () => {
		// About a, the turn 1200 over 50000 takes 2.4 from b and 4.8 from c.
		expect(
			velocities( kicked( { center: true } ).model ).map(
				( v ) => Math.round( v * 1e6 ) / 1e6 + 0
			)
		).toEqual( [ 0, 0, 0, -2.4, 0, 1.2, 0, 5 ] );
	} );

	it( 'leaves a chain held by two pins its moves whole', () => {
		const model = build(
			[
				node( 'a', { center: true } ),
				node( 'b' ),
				node( 'c', { center: true } ),
			],
			[],
			[
				{ source: 'a', target: 'b' },
				{ source: 'b', target: 'c' },
			]
		);
		at( model, [
			[ -100, 0 ],
			[ 0, 0 ],
			[ 100, 0 ],
		] );
		const [ , b ] = model.leaves;
		steadied( model, () => {
			b.vy += 6;
		} )( 1 );
		expect( b.vy ).toBe( 6 );
	} );

	it( 'carries the force’s own methods', () => {
		const { raw, force } = kicked();
		expect( force.initialize ).toBe( raw.initialize );
	} );
} );

describe( 'forceDock', () => {
	/** The space a docked leaf keeps from the next and from the rest. */
	const GAP = 24;

	it( 'pins the docked leaves in a row under the rest, centred on them', () => {
		const model = build( [
			node( 'a' ),
			node( 'b' ),
			node( 'c', { dock: true } ),
			node( 'd', { dock: true } ),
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
			node( 'a' ),
			node( 'c', { dock: true } ),
			node( 'd', { dock: true } ),
			node( 'e', { dock: true } ),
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
			node( 'a' ),
			node( 'c', { dock: true } ),
			node( 'd', { dock: true } ),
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
				node( 'a' ),
				node( 'b', { dock: true, center: true } ),
				node( 'c', { dock: true, group: 'g' } ),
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
			node( 'c', { dock: true } ),
			node( 'd', { dock: true } ),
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
