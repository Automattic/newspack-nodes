/**
 * Tests for what a host builds its graph with: a circle's size by its share
 * of the most on the canvas, and the lighting a selection gives the graph.
 */

import { circleSize, lightGraph, nameTheMost } from '..';

describe( 'circleSize', () => {
	it( 'is 10, and 20 more by the square root of the value’s share', () => {
		expect( circleSize( 9, 16 ) ).toBe( 25 );
		expect( circleSize( 64, 64 ) ).toBe( 30 );
		expect( circleSize( 0, 81 ) ).toBe( 10 );
	} );

	it( 'is the least radius where nothing on the canvas has a value', () => {
		expect( circleSize( 0, 0 ) ).toBe( 10 );
	} );

	it( 'starts from a least radius its host names', () => {
		expect( circleSize( 9, 16, 24 ) ).toBe( 39 );
		expect( circleSize( 0, 0, 24 ) ).toBe( 24 );
	} );
} );

describe( 'lightGraph', () => {
	const graph = () => ( {
		nodes: [
			{ id: 'quay', label: 'Quay', className: 'is-teal' },
			{ id: 'mill', label: 'Mill' },
			{ id: 'weir', label: 'Weir', className: 'is-odd' },
			{ id: 'ford', label: 'Ford' },
		],
		links: [
			{ id: 'quay mill', source: 'quay', target: 'mill' },
			{
				id: 'weir quay',
				source: 'weir',
				target: 'quay',
				className: 'is-dotted',
			},
			{ id: 'mill ford', source: 'mill', target: 'ford' },
		],
	} );
	const classesOf = ( list ) =>
		Object.fromEntries(
			list.map( ( { id, className } ) => [ id, className ] )
		);

	it( 'leaves the graph as it is with nothing selected', () => {
		const held = graph();
		expect( lightGraph( held, null ) ).toBe( held );
	} );

	it( 'lights the node, its lines and what they reach, and dims the rest', () => {
		const lit = lightGraph( graph(), 'quay' );
		expect( classesOf( lit.nodes ) ).toEqual( {
			quay: 'is-teal is-lit',
			mill: 'is-lit',
			weir: 'is-odd is-lit',
			ford: 'is-dimmed',
		} );
		expect( classesOf( lit.links ) ).toEqual( {
			'quay mill': 'is-lit',
			'weir quay': 'is-dotted is-lit',
			'mill ford': 'is-dimmed',
		} );
		expect( Object.keys( lit ) ).toEqual( [ 'nodes', 'links' ] );
	} );

	it( 'lights a line from either of its ends, and keeps the rest', () => {
		const held = graph();
		const { nodes, links } = lightGraph( held, 'ford' );
		expect( classesOf( links ) ).toEqual( {
			'quay mill': 'is-dimmed',
			'weir quay': 'is-dotted is-dimmed',
			'mill ford': 'is-lit',
		} );
		expect( nodes[ 1 ] ).toEqual( {
			...held.nodes[ 1 ],
			className: 'is-lit',
		} );
		expect( links[ 2 ] ).toEqual( {
			...held.links[ 2 ],
			className: 'is-lit',
		} );
		expect( held.nodes[ 1 ].className ).toBeUndefined();
	} );
} );

describe( 'nameTheMost', () => {
	const value = { k1: 9, k2: 4, k3: 9, k4: 30 };
	const valueOf = ( { id } ) => value[ id ];
	const ranks = ( nodes ) =>
		nodes.map( ( { id, landmark, quiet } ) => [ id, landmark, quiet ] );

	it( 'names the twelve of the most value at every scale and quiets the rest', () => {
		const nodes = Array.from( { length: 14 }, ( _, place ) => ( {
			id: `n${ place }`,
			label: 'Kākā',
		} ) );
		const named = nameTheMost( nodes, ( { id } ) =>
			Number( id.slice( 1 ) )
		);
		expect( named.map( ( { label } ) => label ) ).toEqual(
			Array( 14 ).fill( 'Kākā' )
		);
		expect(
			named.filter( ( { quiet } ) => quiet ).map( ( { id } ) => id )
		).toEqual( [ 'n0', 'n1' ] );
		expect( named.every( ( n ) => n.landmark === ! n.quiet ) ).toBe( true );
	} );

	it( 'breaks a tie for the last place by id, whatever order the nodes come in', () => {
		const nodes = [
			{ id: 'k3' },
			...Array.from( { length: 11 }, ( _, place ) => ( {
				id: `big${ place }`,
			} ) ),
			{ id: 'k1' },
		];
		const worth = ( { id } ) => ( id.startsWith( 'big' ) ? 50 : 9 );
		const quiet = ( list ) =>
			nameTheMost( list, worth )
				.filter( ( n ) => n.quiet )
				.map( ( { id } ) => id );
		expect( quiet( nodes ) ).toEqual( [ 'k3' ] );
		expect( quiet( [ ...nodes ].reverse() ) ).toEqual( [ 'k3' ] );
	} );

	it( 'names no node without a value, and quiets it', () => {
		expect(
			ranks( nameTheMost( [ { id: 'k2' }, { id: 'k9' } ], valueOf ) )
		).toEqual( [
			[ 'k2', true, false ],
			[ 'k9', false, true ],
		] );
	} );
} );
