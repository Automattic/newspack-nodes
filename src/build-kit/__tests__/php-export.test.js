/**
 * phpExport: every JavaScript value a build table can hold, as PHP source.
 */

let phpExport;

beforeAll( async () => {
	( { phpExport } = await import( '../php-export.mjs' ) );
} );

test.each( [
	[ null, 'NULL' ],
	[ undefined, 'NULL' ],
	[ () => 7, 'NULL' ],
	[ true, 'true' ],
	[ false, 'false' ],
	[ 4127, '4127' ],
	[ "o'hare\\gate", "'o\\'hare\\\\gate'" ],
] )( 'exports the scalar %p as %s', ( value, php ) => {
	expect( phpExport( value ) ).toBe( php );
} );

test( 'exports a list as a long-form array, one tab deeper per level', () => {
	expect( phpExport( [ 'kea', [ 31 ] ] ) ).toBe(
		"array(\n\t\t'kea',\n\t\tarray(\n\t\t\t31\n\t\t)\n\t)"
	);
} );

test( 'exports a map with quoted keys, and an empty one as an empty array', () => {
	expect( phpExport( { "ru'ru": {} }, '' ) ).toBe(
		"array(\n\t'ru\\'ru' => array(\n\t\t\n\t)\n)"
	);
} );
