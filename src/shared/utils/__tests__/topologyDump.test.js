/* eslint-env jest */
/**
 * topologyDumpOf — the one parse of a `topologies dump` reply, which the
 * console's OPEN dialog and the station's Topology Manager both read.
 */

import { topologyDumpOf } from '../topologyDump';

/** One topology as `Topologies_CI_Node::cmd_dump()` lists it. */
const LISTING = {
	name: 'kaka-8008',
	source: 'stock',
	active: false,
	num_partitions: 3,
	frontmatter: { title: 'Kaka' },
	includes: [ 'topic-probe' ],
};

describe( 'topologyDumpOf', () => {
	it( 'reads the listings and the writable directory', () => {
		expect(
			topologyDumpOf( {
				topologies: [ LISTING ],
				user_dir: '/wp/uploads/kaka-8008',
			} )
		).toEqual( {
			topologies: [ LISTING ],
			userDir: '/wp/uploads/kaka-8008',
		} );
	} );

	it( 'reads an unconfigured directory as the empty string PHP sends', () => {
		expect( topologyDumpOf( { topologies: [], user_dir: '' } ) ).toEqual( {
			topologies: [],
			userDir: '',
		} );
	} );

	it.each( [
		[ 'a body that is not a struct', 'kaka-8008' ],
		[ 'a body without listings', { user_dir: '' } ],
		[ 'a body without a directory', { topologies: [ LISTING ] } ],
		[
			'a listing whose source is neither user nor stock',
			{ topologies: [ { ...LISTING, source: 'both' } ], user_dir: '' },
		],
		[
			'a listing whose partition count is text',
			{
				topologies: [ { ...LISTING, num_partitions: '3' } ],
				user_dir: '',
			},
		],
		[
			'a listing whose includes are not names',
			{ topologies: [ { ...LISTING, includes: 'a' } ], user_dir: '' },
		],
	] )( 'refuses %s', ( _what, body ) => {
		expect( topologyDumpOf( body ) ).toBeNull();
	} );
} );
