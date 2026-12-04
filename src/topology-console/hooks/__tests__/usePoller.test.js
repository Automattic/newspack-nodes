/**
 * usePoller — one poller node mounted on the backbone for the life of a
 * view, asking its command of `_cwd` at the live cadence and handing back the
 * field it publishes, filtered to the subject it asks about now.
 */

import { act, renderHook } from '@testing-library/react';
import { useEffect } from '@wordpress/element';
import { usePoller } from '../usePoller';
import { Core } from '../../../runtime/core';
import { mountExospine } from '../../../runtime/exospine';
import { MetadataNode } from '../../../runtime/metadata-node';
import { isMetadataNode, isPollerNode } from '../../../runtime/node-kinds';
import {
	newMessage,
	FROM,
	TO,
	TYPE,
	VALUE,
	TM_COMMAND,
	TM_RESPONSE,
} from '../../../runtime/message';

/** What reached `_cwd`, the scope a worker would answer from. */
let sent;

beforeEach( () => {
	jest.useFakeTimers();
	Core.reset();
	sent = [];
	Core.registerNode( '_cwd', {
		name: '_cwd',
		fill: ( m ) => sent.push( m ),
	} );
} );

afterEach( () => {
	jest.useRealTimers();
} );

/**
 * A reply as the Router hands it to the poller: the subject the poll rode on
 * FROM left as the remaining TO.
 *
 * @param {string}  name    The poller.
 * @param {*}       payload The reply body.
 * @param {?string} subject The subject it names, or null.
 */
function answer( name, payload, subject = null ) {
	const m = newMessage();
	m[ TYPE ] = TM_COMMAND | TM_RESPONSE;
	m[ TO ] = null === subject ? '' : encodeURIComponent( subject );
	m[ VALUE ] = { payload };
	act( () => Core.node( name ).fill( m ) );
}

const flush = () => act( async () => {} );

describe( 'usePoller', () => {
	it( 'mounts the class it is handed, asking its command of _cwd at the live cadence', () => {
		renderHook( () =>
			usePoller( {
				name: 'kea:fetch',
				guard: isMetadataNode,
				nodeClass: MetadataNode,
				verb: 'dump_metadata',
				args: [ 'kea-3307' ],
				field: 'metadata',
			} )
		);
		const poller = Core.node( 'kea:fetch' );
		expect( poller ).toBeInstanceOf( MetadataNode );
		expect( poller.verb ).toBe( 'dump_metadata' );
		expect( poller.pollArgs ).toEqual( [ 'kea-3307' ] );
		expect( poller.target ).toBe( '_cwd' );
		expect( poller.interval_ms ).toBe( 2000 );
	} );

	it( 'sends its first poll once, inside the Router tick it asks for', async () => {
		renderHook( () =>
			usePoller( {
				name: 'kea:fetch',
				guard: isPollerNode,
				verb: 'list_timers',
				args: [ '-s' ],
				field: 'reply',
			} )
		);
		expect( sent ).toHaveLength( 0 );
		await flush();
		expect( sent ).toHaveLength( 1 );
		expect( sent[ 0 ][ VALUE ] ).toMatchObject( {
			name: 'list_timers',
			arguments: [ '-s' ],
		} );
	} );

	it( 'hands back the field it publishes, and drops the node on unmount', () => {
		const { result, unmount } = renderHook( () =>
			usePoller( {
				name: 'kea:fetch',
				guard: isPollerNode,
				verb: 'list_timers',
				field: 'reply',
			} )
		);
		answer( 'kea:fetch', [ { name: 'tick-5520' } ] );
		expect( result.current.value ).toEqual( [ { name: 'tick-5520' } ] );
		unmount();
		expect( Core.node( 'kea:fetch' ) ).toBeNull();
	} );

	it( 'rides its subject on FROM and shows only the answer about it', async () => {
		const { result, rerender } = renderHook(
			( { subject } ) =>
				usePoller( {
					name: 'kea:fetch',
					guard: isMetadataNode,
					nodeClass: MetadataNode,
					verb: 'dump_metadata',
					args: [ subject ],
					field: 'metadata',
					subject,
				} ),
			{ initialProps: { subject: 'kea-3307:lid' } }
		);
		await flush();
		expect( sent[ 0 ][ FROM ] ).toBe( 'kea:fetch/kea-3307%3Alid' );

		rerender( { subject: 'kea-3307:spout' } );
		expect( result.current.value ).toBeNull();
		answer(
			'kea:fetch',
			{ 'kea-3307:lid': { class: 'Table' } },
			'kea-3307:lid'
		);
		expect( result.current.value ).toBeNull();
		answer(
			'kea:fetch',
			{ 'kea-3307:spout': { class: 'Echo' } },
			'kea-3307:spout'
		);
		expect( result.current.value.nodes.map( ( n ) => n.id ) ).toEqual( [
			'kea-3307:spout',
		] );
	} );

	it( 'hands back the node the guard admitted, only while it asks about the subject', async () => {
		const { result, rerender } = renderHook(
			( { subject } ) =>
				usePoller( {
					name: 'kea:fetch',
					guard: isMetadataNode,
					nodeClass: MetadataNode,
					verb: 'dump_metadata',
					args: [ subject ],
					field: 'metadata',
					subject,
				} ),
			{ initialProps: { subject: 'kea-5528:lid' } }
		);
		await flush();
		const first = result.current.node;
		expect( first ).toBe( Core.node( 'kea:fetch' ) );
		expect( first ).toBeInstanceOf( MetadataNode );

		// A new subject mounts a fresh node, and only that one is handed back.
		rerender( { subject: 'kea-5528:spout' } );
		expect( result.current.node ).not.toBe( first );
		expect( result.current.node.subject ).toBe( 'kea-5528:spout' );
	} );

	it( 'hands back no node while disabled', () => {
		const { result } = renderHook( () =>
			usePoller( {
				name: 'kea:fetch',
				guard: isPollerNode,
				verb: 'list_timers',
				field: 'reply',
				enabled: false,
			} )
		);
		expect( result.current.node ).toBeNull();
	} );

	it( 'mounts nothing while disabled', () => {
		renderHook( () =>
			usePoller( {
				name: 'kea:fetch',
				guard: isPollerNode,
				verb: 'list_timers',
				field: 'reply',
				enabled: false,
			} )
		);
		expect( Core.node( 'kea:fetch' ) ).toBeNull();
	} );

	it( 'polls again now, inside one tick, when asked', async () => {
		const { result } = renderHook( () =>
			usePoller( {
				name: 'kea:fetch',
				guard: isPollerNode,
				verb: 'list_profiles',
				field: 'reply',
			} )
		);
		await flush();
		act( () => result.current.pollNow() );
		expect( sent ).toHaveLength( 1 );
		await flush();
		expect( sent ).toHaveLength( 2 );
	} );

	it( 'leaves a node that its name holds alone while disabled', () => {
		const { teardown } = mountExospine();
		const held = new MetadataNode();
		held.name = 'kea:fetch';
		renderHook( () =>
			usePoller( {
				name: 'kea:fetch',
				guard: isPollerNode,
				verb: 'list_timers',
				field: 'reply',
				enabled: false,
			} )
		);
		expect( held.mode ).toBe( 'inactive' );
		held.removeNode();
		teardown();
	} );

	it( 'keeps the cadence of an answer inside its first tick', () => {
		const rows = Object.fromEntries(
			Array.from( { length: 201 }, ( _, i ) => [
				`quill-${ i }`,
				{ class: 'Quill' },
			] )
		);
		// The answer comes once it is armed, before the render its build asks.
		renderHook( () => {
			usePoller( {
				name: 'kea:fetch',
				guard: isMetadataNode,
				nodeClass: MetadataNode,
				verb: 'dump_metadata',
				field: 'metadata',
			} );
			useEffect( () => Core.node( 'kea:fetch' ).publish( rows ), [] );
		} );
		expect( Core.node( 'kea:fetch' ).metadata.nodes ).toHaveLength( 201 );
		expect( Core.node( 'kea:fetch' ).interval_ms ).toBe( 5000 );
	} );
} );
