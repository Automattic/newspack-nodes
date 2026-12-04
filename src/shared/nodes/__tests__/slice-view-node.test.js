/**
 * SliceViewNode tests — the shared thin-view-node base every dashboard
 * rebuild's slice views extend. These exercise the base contract through a
 * concrete subclass: parse a 200 reply into the slice, surface a TM_ERROR
 * (string OR { message } payload), keep the prior slice on transient garbage,
 * and start with the subclass's empty slice.
 */

import {
	VALUE,
	TYPE,
	TM_COMMAND,
	TM_RESPONSE,
	TM_ERROR,
	newMessage,
	Core,
	FROM,
} from '@newspack-nodes/runtime';
import { SliceViewNode, isSliceControl, sliceView } from '../slice-view-node';

describe( 'isSliceControl', () => {
	test( 'knows a control naming an action and an error', () => {
		expect( isSliceControl( { action: 'loading' } ) ).toBe( true );
		expect(
			isSliceControl( { action: 'error', error: 'egret refused' } )
		).toBe( true );
		expect( isSliceControl( { action: 'model', model: { n: 61 } } ) ).toBe(
			true
		);
	} );

	test( 'refuses a value whose fields are not a control', () => {
		expect( isSliceControl( null ) ).toBe( false );
		expect( isSliceControl( 'clear' ) ).toBe( false );
		expect( isSliceControl( { action: 61 } ) ).toBe( false );
		expect( isSliceControl( { action: 'error', error: 404 } ) ).toBe(
			false
		);
	} );
} );

beforeEach( () => Core.reset() );

// A concrete subclass owning a `sources` slice, mirroring the example's views.
class CountsView extends SliceViewNode {
	emptySlice() {
		return { sources: {} };
	}
}

// A subclass whose empty slice carries the usual `loading` spinner flag.
class LoadingCountsView extends SliceViewNode {
	emptySlice() {
		return { sources: {}, loading: true, error: null };
	}
	_parse( payload ) {
		const slice = super._parse( payload );
		return slice && { ...slice, loading: false, error: null };
	}
}

function makeView() {
	const node = new CountsView();
	node.name = 'counts:view';
	return node;
}

function reply( payload ) {
	const m = newMessage();
	m[ TYPE ] = TM_COMMAND | TM_RESPONSE;
	m[ VALUE ] = { name: 'counts', payload };
	return m;
}

describe( 'SliceViewNode', () => {
	test( 'starts with the subclass empty slice', () => {
		expect( makeView().view ).toEqual( { sources: {} } );
	} );

	test( 'parses a 200 reply into the slice and publishes it', () => {
		const v = makeView();
		v.fill( reply( { sources: { releases: 2 } } ) );
		expect( v.view ).toEqual( { sources: { releases: 2 } } );
	} );

	test( 'surfaces a TM_ERROR with a STRING payload as a slice error', () => {
		const v = makeView();
		const m = reply( 'counts read failed' );
		m[ TYPE ] = TM_COMMAND | TM_RESPONSE | TM_ERROR;
		v.fill( m );
		expect( v.view.error ).toMatch( /counts read failed/ );
	} );

	test( 'a TM_ERROR keeps the slice already on screen and stops loading', () => {
		const v = new LoadingCountsView();
		v.name = 'counts:view';
		v.fill( reply( { sources: { releases: 7 } } ) );
		const m = reply( 'counts read failed' );
		m[ TYPE ] = TM_COMMAND | TM_RESPONSE | TM_ERROR;

		v.fill( m );

		expect( v.view.sources ).toEqual( { releases: 7 } );
		expect( v.view.loading ).toBe( false );
	} );

	test( 'counts every message it absorbs, errors included', () => {
		const v = makeView();
		const m = reply( 'counts read failed' );
		m[ TYPE ] = TM_COMMAND | TM_RESPONSE | TM_ERROR;
		v.fill( m );
		v.fill( reply( { sources: { releases: 3 } } ) );
		expect( v.counter ).toBe( 2 );
	} );

	test( 'surfaces a TM_ERROR with an OBJECT { message } VALUE as a slice error', () => {
		const v = makeView();
		// A transport error arrives as a bare object VALUE; .payload has msg.
		const m = newMessage();
		m[ TYPE ] = TM_ERROR;
		m[ VALUE ] = { payload: { message: 'NOT_AVAILABLE' } };
		v.fill( m );
		expect( v.view.error ).toMatch( /NOT_AVAILABLE/ );
	} );

	test( 'declares `view` in the schema, so help and the palette list it', () => {
		expect( CountsView.nodeSchema().registrations ).toEqual( [ 'view' ] );
		expect( makeView().registrations.view ).toEqual( {} );
	} );

	test( 'the base emptySlice is an empty object', () => {
		// Exercised through base directly (no subclass emptySlice override).
		expect( new SliceViewNode().view ).toEqual( {} );
	} );

	test( 'a scalar payload keeps the prior slice', () => {
		const v = makeView();
		v.fill( reply( { sources: { a: 1 } } ) );
		v.fill( reply( 12345 ) );
		expect( v.view ).toEqual( { sources: { a: 1 } } );
	} );

	test( 'a JSON-string payload is not a slice: the base never decodes', () => {
		const v = makeView();
		v.fill( reply( { sources: { a: 1 } } ) );
		v.fill( reply( JSON.stringify( { sources: { a: 'decoded-9902' } } ) ) );
		expect( v.view ).toEqual( { sources: { a: 1 } } );
	} );

	test( 'a non-error unparseable string reply keeps the prior slice', () => {
		const v = makeView();
		v.fill( reply( { sources: { a: 1 } } ) );
		const garbage = newMessage();
		garbage[ TYPE ] = TM_COMMAND | TM_RESPONSE;
		garbage[ VALUE ] = 'not a json object';
		v.fill( garbage );
		expect( v.view ).toEqual( { sources: { a: 1 } } );
	} );
} );

// A view whose whole content is an empty-model literal and a guard-then-map
// parse is a declaration, not a class.
describe( 'sliceView', () => {
	const VaultCatalogView = sliceView( {
		empty: { vaults: null, loading: true, error: null },
		parse: ( payload ) =>
			payload && 'object' === typeof payload
				? {
						vaults: Object.values( payload ).map( ( v ) => ( {
							id: v.id,
						} ) ),
						loading: false,
						error: null,
				  }
				: null,
	} );

	test( 'publishes the declared empty model before any reply', () => {
		expect( new VaultCatalogView().view ).toEqual( {
			vaults: null,
			loading: true,
			error: null,
		} );
	} );

	test( 'hands each view its OWN empty model, not one shared object', () => {
		const first = new VaultCatalogView();
		first.view.vaults = [ { id: 'mutated-4471' } ];
		expect( new VaultCatalogView().view.vaults ).toBeNull();
	} );

	test( 'maps a reply through the declared parse', () => {
		const v = new VaultCatalogView();
		v.name = 'vaults:view';
		v.fill( reply( { a: { id: 'wombat-4471' } } ) );
		expect( v.view ).toEqual( {
			vaults: [ { id: 'wombat-4471' } ],
			loading: false,
			error: null,
		} );
	} );

	test( 'keeps the prior model when the declared parse returns null', () => {
		const v = new VaultCatalogView();
		v.name = 'vaults:view';
		v.fill( reply( { a: { id: 'wombat-4471' } } ) );
		v.fill( reply( 'not an object' ) );
		expect( v.view.vaults ).toEqual( [ { id: 'wombat-4471' } ] );
	} );

	test( 'carries a declared description into the node schema', () => {
		const Described = sliceView( {
			empty: {},
			parse: () => null,
			description: 'Worker Status render-model sink.',
		} );
		expect( Described.nodeSchema().description ).toBe(
			'Worker Status render-model sink.'
		);
		expect( Described.nodeSchema().registrations ).toEqual( [ 'view' ] );
	} );
} );

describe( 'SliceViewNode control seam', () => {
	// A view that DECLARES the status fields it wants driven.
	class DrivenView extends SliceViewNode {
		emptySlice() {
			return { sources: {}, loading: false, error: null };
		}
	}

	function controlled() {
		const node = new DrivenView();
		node.name = 'counts:view';
		node.controlFrom = 'counts:driver';
		return node;
	}

	function control( from, value ) {
		const m = newMessage();
		m[ TYPE ] = TM_COMMAND;
		m[ FROM ] = from;
		m[ VALUE ] = value;
		return m;
	}

	test( 'a loading control from the driver spins without losing the slice', () => {
		const v = controlled();
		v.fill( reply( { sources: { releases: 7331 } } ) );
		v.fill( control( 'counts:driver', { action: 'loading' } ) );

		expect( v.view ).toEqual( {
			sources: { releases: 7331 },
			loading: true,
			error: null,
		} );
	} );

	test( 'a clear control resets to the empty slice', () => {
		const v = controlled();
		v.fill( reply( { sources: { releases: 7331 } } ) );
		v.fill( control( 'counts:driver', { action: 'clear' } ) );

		expect( v.view ).toEqual( {
			sources: {},
			loading: false,
			error: null,
		} );
	} );

	test( 'an error control surfaces its message and keeps the data', () => {
		const v = controlled();
		v.fill( reply( { sources: { releases: 7331 } } ) );
		v.fill(
			control( 'counts:driver', {
				action: 'error',
				error: 'bad rid 4219',
			} )
		);

		expect( v.view ).toEqual( {
			sources: { releases: 7331 },
			loading: false,
			error: 'bad rid 4219',
		} );
	} );

	test( 'a control-shaped message from ANYONE ELSE is a reply, not a control', () => {
		// A control is recognised by WHO SENT IT, never by its payload shape.
		const v = controlled();
		v.fill( control( 'somebody:else', { action: 'clear' } ) );

		expect( v.view ).toEqual( {
			sources: {},
			loading: false,
			error: null,
		} );
	} );

	test( 'controls are ignored entirely without a declared driver', () => {
		const v = new DrivenView();
		v.name = 'counts:view';
		v.fill( reply( { sources: { releases: 7331 } } ) );
		v.fill( control( '', { action: 'clear' } ) );

		expect( v.view.sources ).toEqual( { releases: 7331 } );
	} );

	test( 'a parsed slice is loaded and clean unless it says otherwise', () => {
		// No declaration has to spell `loading: false, error: null` itself.
		const v = controlled();
		v.fill( control( 'counts:driver', { action: 'loading' } ) );
		v.fill( reply( { sources: { releases: 4219 } } ) );

		expect( v.view ).toEqual( {
			sources: { releases: 4219 },
			loading: false,
			error: null,
		} );
	} );

	test( 'a slice that sets loading itself wins over the default', () => {
		const Paged = sliceView( {
			empty: { rows: [], loading: false, error: null },
			parse: ( body ) => ( { rows: body.rows, loading: true } ),
		} );
		const v = new Paged();
		v.name = 'paged:view';
		v.fill( reply( { rows: [ 'a' ] } ) );

		expect( v.view ).toEqual( {
			rows: [ 'a' ],
			loading: true,
			error: null,
		} );
	} );
} );

describe( 'sliceView without a parse', () => {
	test( 'a declaration with no parse publishes the struct payload', () => {
		const Counts = sliceView( { empty: { sources: {} } } );
		const v = new Counts();
		v.name = 'counts:view';
		v.fill( reply( { sources: { releases: 8264 } } ) );

		expect( v.view ).toEqual( {
			sources: { releases: 8264 },
		} );
	} );

	test( 'a declaration with no parse keeps the prior slice on a string', () => {
		const Counts = sliceView( { empty: { sources: {} } } );
		const v = new Counts();
		v.name = 'counts:view';
		v.fill( reply( { sources: { releases: 8264 } } ) );
		v.fill(
			reply( JSON.stringify( { sources: { releases: 'x-6610' } } ) )
		);

		expect( v.view ).toEqual( { sources: { releases: 8264 } } );
	} );
} );

describe( 'SliceViewNode field bridge', () => {
	test( 'each publish assigns a new view and notifies `view`', () => {
		const v = makeView();
		const seen = [];
		v.register( 'view', 'probe-3917', () => seen.push( v.view ) );
		const before = v.view;
		v.fill( reply( { sources: { releases: 3917 } } ) );

		expect( v.view ).not.toBe( before );
		expect( seen ).toEqual( [ { sources: { releases: 3917 } } ] );
		expect( v.setStateCache.view ).toBeUndefined();
	} );

	test( 'dumpNode omits the view but keeps the bridge tables', () => {
		const v = makeView();
		v.fill( reply( { sources: { releases: 5521 } } ) );
		const dump = v.dumpNode();

		expect( dump ).not.toHaveProperty( 'view' );
		expect( dump ).toHaveProperty( 'registrations' );
		expect( dump ).toHaveProperty( 'setStateCache' );
	} );
} );
