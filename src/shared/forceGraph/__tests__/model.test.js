/**
 * Tests for the force graph's model: the bodies, links and spans a layout
 * moves, built once from the host's nodes, links and groups.
 */

import { buildModel, labelHalfW, LABEL_HALF_H } from '../model';

const node = ( id, extra = {} ) => ( { id, label: id, ...extra } );
const link = ( source, target, extra = {} ) => ( { source, target, ...extra } );
const group = ( id, parent = null ) => ( { id, parent } );

const ids = ( bodies ) => bodies.map( ( body ) => body.id );
const branch = ( model, id ) =>
	model.branches.find( ( one ) => id === one.group.id );

describe( 'labelHalfW', () => {
	it( 'is half the label rect, never narrower than 60', () => {
		// Twenty characters of the 12px mono advance, 7.2, and 16 of padding.
		expect( labelHalfW( 'x'.repeat( 20 ), 0 ) ).toBe( 80 );
		expect( labelHalfW( 'ab', 0 ) ).toBe( 30 );
		expect( LABEL_HALF_H ).toBe( 12 );
	} );

	it( 'holds a space and the room after the label', () => {
		// Fourteen, a space and ten characters of 7.2 pixels, and 16 of padding.
		expect( labelHalfW( 'x'.repeat( 14 ), 10 ) ).toBe( 98 );
		expect( labelHalfW( 'ab', 1 ) ).toBe( 30 );
	} );
} );

describe( 'buildModel scale', () => {
	const extent = ( extra ) => {
		const { halfW, halfH, radius } = buildModel( {
			nodes: [ node( 'x'.repeat( 20 ), extra ) ],
			links: [],
			groups: [],
		} ).leaves[ 0 ];
		return [ halfW, halfH, radius ];
	};

	it( 'a scaled label is measured at its scale, its least width too', () => {
		expect( extent( { scale: 0.5 } ) ).toEqual( [
			40,
			6,
			Math.hypot( 40, 6 ),
		] );
		expect( extent( {} ).slice( 0, 2 ) ).toEqual( [ 80, 12 ] );
		expect( extent( { label: 'ab', scale: 0.5 } )[ 0 ] ).toBe( 15 );
	} );

	it( 'a detail is laid out after the label, at its length', () => {
		expect( extent( { detail: '12,345/s' } ).slice( 0, 2 ) ).toEqual( [
			112.4, 12,
		] );
	} );

	it( 'a node with room is laid out at its room, whatever a detail within it', () => {
		const roomed = ( detail ) =>
			extent( { room: 14, detail } ).slice( 0, 2 );
		expect( roomed( '12,345,678/s' ) ).toEqual( [ 134, 12 ] );
		expect( roomed( '0/s' ) ).toEqual( [ 134, 12 ] );
		expect(
			extent( { room: 14, detail: '0/s', scale: 0.5 } ).slice( 0, 2 )
		).toEqual( [ 67, 6 ] );
	} );

	it( 'a detail longer than its room widens the rect to hold it', () => {
		// Twenty, a space and the detail's nine characters, not the room's four.
		expect(
			extent( { room: 4, detail: '1,234,567' } ).slice( 0, 2 )
		).toEqual( [ 116, 12 ] );
	} );
} );

describe( 'buildModel links and neighbors', () => {
	it( 'draws neither a dangling link nor a link from a node to itself', () => {
		const model = buildModel( {
			nodes: [ node( 'A' ), node( 'B' ) ],
			links: [ link( 'A', 'B' ), link( 'A', 'gone' ), link( 'A', 'A' ) ],
			groups: [],
		} );

		expect(
			model.links.map( ( l ) => [ l.source.id, l.target.id ] )
		).toEqual( [ [ 'A', 'B' ] ] );
		expect( ids( model.byId.get( 'A' ).neighbors ) ).toEqual( [ 'B' ] );
	} );

	it( 'a pair linked many times, either way, is one neighbor', () => {
		const model = buildModel( {
			nodes: [ node( 'A' ), node( 'B' ) ],
			links: [ link( 'A', 'B' ), link( 'A', 'B' ), link( 'B', 'A' ) ],
			groups: [],
		} );

		expect( model.links ).toHaveLength( 3 );
		expect( ids( model.byId.get( 'A' ).neighbors ) ).toEqual( [ 'B' ] );
	} );

	it( 'a loose link pulls nothing and leads to no neighbor', () => {
		const loose = link( 'A', 'B', { loose: true } );
		const model = buildModel( {
			nodes: [ node( 'A' ), node( 'B' ), node( 'C' ) ],
			links: [ loose, link( 'B', 'C', { loose: false } ) ],
			groups: [],
		} );
		const ends = ( list ) =>
			list.map( ( l ) => [ l.source.id, l.target.id ] );

		expect( model.links ).toHaveLength( 2 );
		expect( model.links[ 0 ].link ).toBe( loose );
		expect( ends( model.pulls ) ).toEqual( [ [ 'B', 'C' ] ] );
		expect( model.byId.get( 'A' ).neighbors ).toEqual( [] );
		expect( ids( model.byId.get( 'B' ).neighbors ) ).toEqual( [ 'C' ] );
	} );

	it( 'a pair a loose link and a real one join is still neighbors', () => {
		const model = buildModel( {
			nodes: [ node( 'A' ), node( 'B' ) ],
			links: [ link( 'B', 'A', { loose: true } ), link( 'A', 'B' ) ],
			groups: [],
		} );

		expect( ids( model.byId.get( 'A' ).neighbors ) ).toEqual( [ 'B' ] );
		expect( ids( model.byId.get( 'B' ).neighbors ) ).toEqual( [ 'A' ] );
	} );

	it( 'a link keeps the host link beside its two leaves', () => {
		const host = { source: 'A', target: 'B', weight: 7 };
		const model = buildModel( {
			nodes: [ node( 'A' ), node( 'B' ) ],
			links: [ host ],
			groups: [],
		} );

		expect( model.links[ 0 ].link ).toBe( host );
		expect( model.links[ 0 ].source ).toBe( model.byId.get( 'A' ) );
		expect( model.links[ 0 ].target ).toBe( model.byId.get( 'B' ) );
	} );
} );

describe( 'buildModel byId', () => {
	it( 'files the leaves alone, though a node may carry a hull’s id', () => {
		const model = buildModel( {
			nodes: [
				node( 'A', { group: 'g' } ),
				node( 'B', { group: 'h' } ),
				node( 'group:g' ),
			],
			links: [ link( 'A', 'group:g' ), link( 'A', 'group:h' ) ],
			groups: [ group( 'g' ), group( 'h' ) ],
		} );

		expect( [ ...model.byId.keys() ] ).toEqual( [ 'A', 'B', 'group:g' ] );
		expect( [ ...model.byId.values() ] ).toEqual( model.leaves );
		expect( model.links.map( ( { target } ) => target ) ).toEqual( [
			model.leaves[ 2 ],
		] );
	} );
} );

describe( 'buildModel groups', () => {
	it( 'a group with neither nodes nor two child groups draws no branch', () => {
		const model = buildModel( {
			nodes: [ node( 'n', { group: 'a/b/c' } ) ],
			links: [],
			groups: [
				group( 'a' ),
				group( 'a/b', 'a' ),
				group( 'a/b/c', 'a/b' ),
			],
		} );

		expect( model.branches ).toHaveLength( 1 );
		expect( model.branches[ 0 ].id ).toBe( 'group:a/b/c' );
		expect( model.branches[ 0 ].parent ).toBeNull();
	} );

	it( 'a group where two child groups meet is a branch', () => {
		const model = buildModel( {
			nodes: [
				node( 'p', { group: 'a/b' } ),
				node( 'q', { group: 'a/b' } ),
				node( 'r', { group: 'a/c' } ),
			],
			links: [],
			groups: [ group( 'a' ), group( 'a/b', 'a' ), group( 'a/c', 'a' ) ],
		} );

		expect( ids( model.branches ).sort() ).toEqual( [
			'group:a',
			'group:a/b',
			'group:a/c',
		] );
		const top = branch( model, 'a' );
		expect( top.population ).toBe( 3 );
		expect( top.depth ).toBe( 0 );
		expect( branch( model, 'a/b' ).parent ).toBe( top );
		expect( branch( model, 'a/b' ).depth ).toBe( 1 );
		expect( branch( model, 'a/b' ).ancestors ).toEqual(
			new Set( [ top ] )
		);
		expect( ids( top.leafNodes ).sort() ).toEqual( [ 'p', 'q', 'r' ] );
	} );

	it( 'a group with no node beneath it is no branch and no meeting child', () => {
		const model = buildModel( {
			nodes: [ node( 'n' ), node( 'm', { group: 'k/x' } ) ],
			links: [],
			groups: [
				group( 'e' ),
				group( 'e/1', 'e' ),
				group( 'e/2', 'e' ),
				group( 'k' ),
				group( 'k/x', 'k' ),
				group( 'k/y', 'k' ),
			],
		} );

		expect( ids( model.branches ) ).toEqual( [ 'group:k/x' ] );
		expect( model.branches[ 0 ].leafNodes ).toHaveLength( 1 );
	} );

	it( 'a node deep beneath a group counts that group child as populated', () => {
		const model = buildModel( {
			nodes: [
				node( 'p', { group: 'a/b/c' } ),
				node( 'q', { group: 'a/d' } ),
			],
			links: [],
			groups: [
				group( 'a' ),
				group( 'a/b', 'a' ),
				group( 'a/b/c', 'a/b' ),
				group( 'a/d', 'a' ),
			],
		} );

		expect( ids( model.branches ).sort() ).toEqual( [
			'group:a',
			'group:a/b/c',
			'group:a/d',
		] );
	} );

	it( 'branches come deepest first', () => {
		const model = buildModel( {
			nodes: [
				node( 'p', { group: 'a/b' } ),
				node( 'q', { group: 'a/c' } ),
				node( 'r', { group: 'z' } ),
			],
			links: [],
			groups: [
				group( 'a' ),
				group( 'a/b', 'a' ),
				group( 'a/c', 'a' ),
				group( 'z' ),
			],
		} );
		const depths = model.branches.map( ( b ) => b.depth );

		expect( depths ).toEqual( [ ...depths ].sort( ( a, b ) => b - a ) );
		expect( depths[ 0 ] ).toBe( 1 );
	} );

	it( 'a branch holds child branches and leaves as its children', () => {
		const model = buildModel( {
			nodes: [
				node( 'p', { group: 'a' } ),
				node( 'q', { group: 'a/b' } ),
			],
			links: [],
			groups: [ group( 'a' ), group( 'a/b', 'a' ) ],
		} );

		expect( ids( branch( model, 'a' ).children ) ).toEqual( [
			'group:a/b',
			'p',
		] );
	} );

	it( 'a node without a group is a top-level sibling', () => {
		const model = buildModel( {
			nodes: [ node( 'loose' ), node( 'p', { group: 'g' } ) ],
			links: [],
			groups: [ group( 'g' ) ],
		} );

		expect( model.byId.get( 'loose' ).parent ).toBeNull();
		expect( ids( model.siblings[ 0 ] ) ).toEqual( [ 'group:g', 'loose' ] );
		expect( ids( model.siblings[ 1 ] ) ).toEqual( [ 'p' ] );
	} );

	it( 'a node naming no known group fails loud', () => {
		expect( () =>
			buildModel( {
				nodes: [ node( 'p', { group: 'nope' } ) ],
				links: [],
				groups: [],
			} )
		).toThrow( 'nope' );
	} );

	it( 'a group parent cycle fails loud', () => {
		const build = ( groups, nodes ) =>
			buildModel( { nodes, links: [], groups } );

		expect( () =>
			build( [ group( 'a', 'a' ) ], [ node( 'n', { group: 'a' } ) ] )
		).toThrow( 'force graph: group parent cycle at "a"' );
		expect( () =>
			build( [ group( 'd' ), group( 'a', 'b' ), group( 'b', 'a' ) ], [] )
		).toThrow( 'force graph: group parent cycle at "a"' );
		expect( () =>
			build(
				[ group( 'c', 'a' ), group( 'a', 'b' ), group( 'b', 'a' ) ],
				[ node( 'n', { group: 'c' } ) ]
			)
		).toThrow( 'force graph: group parent cycle at "a"' );
	} );

	it( 'a group naming an unknown parent fails loud, branch or not', () => {
		expect( () =>
			buildModel( {
				nodes: [ node( 'n', { group: 'g' } ) ],
				links: [],
				groups: [ group( 'g', 'ghost' ) ],
			} )
		).toThrow( 'force graph: unknown parent group "ghost"' );
		expect( () =>
			buildModel( {
				nodes: [ node( 'n', { group: 'g' } ) ],
				links: [],
				groups: [ group( 'g' ), group( 'x', 'phantom' ) ],
			} )
		).toThrow( 'force graph: unknown parent group "phantom"' );
	} );

	it( 'a duplicate node id or group id fails loud', () => {
		expect( () =>
			buildModel( {
				nodes: [ node( 'A' ), node( 'A' ) ],
				links: [],
				groups: [],
			} )
		).toThrow( 'force graph: duplicate node "A"' );
		expect( () =>
			buildModel( {
				nodes: [],
				links: [],
				groups: [ group( 'g' ), group( 'g' ) ],
			} )
		).toThrow( 'force graph: duplicate group "g"' );
	} );

	it( 'only links within one parent pull', () => {
		const grouped = buildModel( {
			nodes: [
				node( 'p', { group: 'g' } ),
				node( 'q', { group: 'g' } ),
				node( 'r', { group: 'h' } ),
			],
			links: [ link( 'p', 'q' ), link( 'p', 'r' ) ],
			groups: [ group( 'g' ), group( 'h' ) ],
		} );
		expect( grouped.pulls ).toHaveLength( 1 );
		expect( grouped.pulls[ 0 ].target.id ).toBe( 'q' );

		const flat = buildModel( {
			nodes: [ node( 'A' ), node( 'B' ) ],
			links: [ link( 'A', 'B' ), link( 'B', 'A' ), link( 'A', 'A' ) ],
			groups: [],
		} );
		expect( flat.pulls ).toHaveLength( 2 );
	} );
} );

describe( 'buildModel bodies', () => {
	it( 'a node is its label rect', () => {
		const model = buildModel( {
			nodes: [ node( 'plain' ) ],
			links: [],
			groups: [],
		} );

		const plain = model.byId.get( 'plain' );
		expect( plain.halfW ).toBe( labelHalfW( 'plain', 0 ) );
		expect( plain.halfH ).toBe( LABEL_HALF_H );
		expect( plain.radius ).toBeCloseTo(
			Math.hypot( plain.halfW, plain.halfH )
		);
		expect( plain.population ).toBe( 1 );
	} );

	it( 'nodes are read by id, not by selector', () => {
		const model = buildModel( {
			nodes: [ node( 'a/b:c' ), node( 'it "is" it' ) ],
			links: [],
			groups: [],
		} );

		expect( model.byId.get( 'a/b:c' ).node.id ).toBe( 'a/b:c' );
		expect( model.byId.get( 'it "is" it' ).type ).toBe( 'leaf' );
	} );

	it( 'a group and a node may share a name', () => {
		const model = buildModel( {
			nodes: [ node( 'g', { group: 'g' } ) ],
			links: [],
			groups: [ group( 'g' ) ],
		} );

		expect( model.byId.get( 'g' ).type ).toBe( 'leaf' );
		expect( branch( model, 'g' ).type ).toBe( 'branch' );
		expect( branch( model, 'g' ).group.id ).toBe( 'g' );
	} );

	it( 'a body neighbors only what leaves it', () => {
		const model = buildModel( {
			nodes: [
				node( 'p', { group: 'g' } ),
				node( 'q', { group: 'g' } ),
				node( 'r' ),
			],
			links: [ link( 'p', 'q' ), link( 'q', 'r' ) ],
			groups: [ group( 'g' ) ],
		} );

		const hull = branch( model, 'g' );
		expect( ids( hull.neighbors ) ).toEqual( [ 'r' ] );
		expect( ids( model.byId.get( 'p' ).neighbors ) ).toEqual( [ 'q' ] );
		expect( ids( model.byId.get( 'r' ).neighbors ) ).toEqual( [ 'q' ] );
	} );

	it( 'an empty graph builds an empty model', () => {
		const model = buildModel( { nodes: [], links: [], groups: [] } );

		expect( model.leaves ).toEqual( [] );
		expect( model.branches ).toEqual( [] );
		expect( model.links ).toEqual( [] );
		expect( model.pulls ).toEqual( [] );
		expect( model.siblings ).toEqual( [ [] ] );
		expect( model.byId.size ).toBe( 0 );
	} );
} );
