/**
 * Tests for a curved line's path: the Catmull-Rom segment between its ends,
 * through the neighbours that carry it on most straight, cut where it meets
 * its target.
 */

import { onward, splinePath } from '../spline';

const at = ( x, y ) => ( { x, y } );

/**
 * The numbers of a path's `d`, after its commands.
 *
 * @param {string} d The path.
 * @return {number[]} Its numbers.
 */
const numbers = ( d ) => d.match( /-?[\d.e-]+/g ).map( Number );

describe( 'onward', () => {
	it( 'picks the neighbour that carries a line on most straight through a point', () => {
		const from = at( 0, 0 );
		const through = at( 100, 0 );
		const ahead = at( 200, 10 );
		const aside = at( 150, 120 );

		expect( onward( from, through, [ aside, ahead ] ) ).toBe( ahead );
	} );

	it( 'answers the point itself when no neighbour leads on, so the line ends square', () => {
		const from = at( 0, 0 );
		const through = at( 100, 0 );

		expect( onward( from, through, [ at( 20, 30 ) ] ) ).toBe( through );
		expect( onward( from, through, [] ) ).toBe( through );
	} );
} );

describe( 'splinePath', () => {
	it( 'draws the Catmull-Rom segment through evenly spaced neighbours as a cubic', () => {
		const [ p0, p1, p2, p3 ] = [
			at( -60, 80 ),
			at( 0, 0 ),
			at( 100, 0 ),
			at( 160, 80 ),
		];
		const [ x1, y1, c1x, c1y, c2x, c2y, x2, y2 ] = numbers(
			splinePath( p0, p1, p2, p3, 0, 0 )
		);

		expect( [ x1, y1 ] ).toEqual( [ 0, 0 ] );
		expect( c1x ).toBeCloseTo( 0 + ( 100 - -60 ) / 6, 9 );
		expect( c1y ).toBeCloseTo( 0 + ( 0 - 80 ) / 6, 9 );
		expect( c2x ).toBeCloseTo( 100 - ( 160 - 0 ) / 6, 9 );
		expect( c2y ).toBeCloseTo( 0 - ( 80 - 0 ) / 6, 9 );
		expect( [ x2, y2 ] ).toEqual( [ 100, 0 ] );
	} );

	it( 'never loops past its end when a neighbour lies far beyond the other', () => {
		const [ , , c1x, , c2x ] = numbers(
			splinePath(
				at( -300, 0 ),
				at( 0, 0 ),
				at( 10, 0 ),
				at( 20, 0 ),
				0,
				0
			)
		);

		expect( c1x ).toBeGreaterThanOrEqual( 0 );
		expect( c1x ).toBeLessThanOrEqual( 10 );
		expect( c2x ).toBeGreaterThanOrEqual( 0 );
		expect( c2x ).toBeLessThanOrEqual( 10 );
	} );

	it( 'stops on the edge of its target’s rect where it arrives aslant', () => {
		const [ p0, p1, p2 ] = [ at( 0, -300 ), at( 0, 0 ), at( 230, 70 ) ];
		const [ , , , , , , x2, y2 ] = numbers(
			splinePath( p0, p1, p2, p2, 83, 7 )
		);

		expect(
			Math.max( Math.abs( x2 - 230 ) / 83, Math.abs( y2 - 70 ) / 7 )
		).toBeCloseTo( 1, 6 );
		expect( Math.abs( y2 - 70 ) ).toBeCloseTo( 7, 4 );
	} );

	it( 'runs to its target’s centre when the target has no extent', () => {
		const [ , , , , , , x2, y2 ] = numbers(
			splinePath(
				at( 0, -300 ),
				at( 0, 0 ),
				at( 230, 70 ),
				at( 230, 70 ),
				0,
				0
			)
		);

		expect( [ x2, y2 ] ).toEqual( [ 230, 70 ] );
	} );

	it( 'draws a line with no neighbours straight', () => {
		const [ p1, p2 ] = [ at( 0, 0 ), at( 90, 120 ) ];
		const [ , , c1x, c1y, c2x, c2y ] = numbers(
			splinePath( p1, p1, p2, p2, 0, 0 )
		);

		expect( c1y / c1x ).toBeCloseTo( 120 / 90, 9 );
		expect( c2y / c2x ).toBeCloseTo( 120 / 90, 9 );
	} );
} );
