import { renderHook, act } from '@testing-library/react';
import {
	useNodeState,
	useNodeField,
	useNodeEvent,
	useNodeFill,
	useGraphGeneration,
} from '../react';
import { Node, kindGuard } from '../node';
import { ReactBridge } from '../react-bridge';
import { Core } from '../core';
import { newMessage, VALUE } from '../message';

beforeEach( () => Core.reset() );

test( 'useNodeState returns the cached value', () => {
	const n = new Node();
	n.name = 'svc';
	n.registrations.data = {};
	n.setState( 'data', 42 );

	const { result } = renderHook( () => useNodeState( 'svc', 'data' ) );
	expect( result.current ).toBe( 42 );
} );

test( 'useNodeState updates when setState fires', () => {
	const n = new Node();
	n.name = 'svc';
	n.registrations.data = {};

	const { result } = renderHook( () => useNodeState( 'svc', 'data' ) );
	expect( result.current ).toBeUndefined();
	act( () => {
		n.setState( 'data', 'hello' );
	} );
	expect( result.current ).toBe( 'hello' );
} );

test( 'useNodeState auto-pre-declares the event on a node that did not declare it', () => {
	const n = new Node();
	n.name = 'svc';
	// Don't pre-declare the event; the hook must auto-declare.
	const { result } = renderHook( () => useNodeState( 'svc', 'autoevt' ) );
	expect( result.current ).toBeUndefined();
	act( () => {
		n.setState( 'autoevt', 'auto' );
	} );
	expect( result.current ).toBe( 'auto' );
} );

test( 'useNodeState re-subscribes when the node under the name is replaced', () => {
	// The hook must follow a node swap under a stable name.
	const first = new Node();
	first.name = 'session';
	first.registrations.data = {};
	first.setState( 'data', 'from-first' );

	const { result, rerender } = renderHook( () =>
		useNodeState( 'session', 'data' )
	);
	expect( result.current ).toBe( 'from-first' );

	act( () => {
		Core.unregisterNode( 'session' );
		const second = new Node();
		second.name = 'session';
		second.registrations.data = {};
		// Re-render so the hook's effect re-runs against the new instance.
		rerender();
		// A later setState on the new node must reach the hook.
		second.setState( 'data', 'from-second' );
	} );
	expect( result.current ).toBe( 'from-second' );
} );

test( 'useNodeState resets to undefined when the replacement node has no cached value', () => {
	const first = new Node();
	first.name = 'session';
	first.registrations.data = {};
	first.setState( 'data', 'stale' );

	const { result, rerender } = renderHook( () =>
		useNodeState( 'session', 'data' )
	);
	expect( result.current ).toBe( 'stale' );

	act( () => {
		Core.unregisterNode( 'session' );
		const second = new Node();
		second.name = 'session';
		second.registrations.data = {};
		rerender();
	} );
	// The fresh node has no cached value; don't show the old one.
	expect( result.current ).toBeUndefined();
} );

/**
 * Structured data lives in a node field, published through `ReactBridge`'s
 * `setField()`; the hook reads the field, so a late mount needs no cache.
 */
describe( 'useNodeField', () => {
	const FieldNode = ReactBridge( Node );
	const holdsView = kindGuard( 'view' );

	it( 'reads the field a node already holds', () => {
		const n = new FieldNode();
		n.name = 'victor-3317';
		n.view = { rows: [ 'whiskey' ] };

		const { result } = renderHook( () =>
			useNodeField( 'victor-3317', holdsView, 'view' )
		);
		expect( result.current ).toEqual( { rows: [ 'whiskey' ] } );
	} );

	it( 'rereads the field on each notify', () => {
		const n = new FieldNode();
		n.name = 'victor-3317';
		n.view = { rows: [] };

		const { result } = renderHook( () =>
			useNodeField( 'victor-3317', holdsView, 'view' )
		);
		act( () => {
			n.setField( 'view', { rows: [ 'xray' ] } );
		} );
		expect( result.current ).toEqual( { rows: [ 'xray' ] } );
	} );

	it( 'caches nothing: the state cache stays empty', () => {
		const n = new FieldNode();
		n.name = 'victor-3317';
		n.view = { rows: [] };
		renderHook( () => useNodeField( 'victor-3317', holdsView, 'view' ) );
		act( () => {
			n.setField( 'view', { rows: [ 'yankee' ] } );
		} );
		expect( n.setStateCache ).toEqual( {} );
	} );

	it( 'rereads when the node under the name is replaced', () => {
		const a = new FieldNode();
		a.name = 'victor-3317';
		a.view = { from: 'a' };
		const { result, rerender } = renderHook( () =>
			useNodeField( 'victor-3317', holdsView, 'view' )
		);
		act( () => {
			a.removeNode();
			const b = new FieldNode();
			b.name = 'victor-3317';
			b.view = { from: 'b' };
		} );
		rerender();
		expect( result.current ).toEqual( { from: 'b' } );
	} );

	it( 'is undefined while the name is not registered to any node', () => {
		const { result } = renderHook( () =>
			useNodeField( 'zulu-0000', holdsView, 'view' )
		);
		expect( result.current ).toBeUndefined();
	} );

	it( 'refuses a node of another kind under the name', () => {
		const n = new Node();
		n.name = 'victor-3317';
		jest.spyOn( console, 'error' ).mockImplementation( () => {} );

		expect( () =>
			renderHook( () => useNodeField( 'victor-3317', holdsView, 'view' ) )
		).toThrow( 'victor-3317 is not the kind of node its caller drives' );
		console.error.mockRestore();
	} );
} );

test( 'useNodeFill returns a fill function for the named node', () => {
	const n = new Node();
	n.name = 'svc';
	const got = [];
	n.fill = ( m ) => got.push( m[ VALUE ] );

	const { result } = renderHook( () => useNodeFill( 'svc' ) );
	const m = newMessage();
	m[ VALUE ] = 'sent';
	act( () => result.current( m ) );
	expect( got ).toEqual( [ 'sent' ] );
} );

test( 'useGraphGeneration returns the current generation and re-renders on bump', () => {
	const { result } = renderHook( () => useGraphGeneration() );
	expect( result.current ).toBe( 0 );
	act( () => Core.bumpGraphGeneration() );
	expect( result.current ).toBe( 1 );
	act( () => Core.bumpGraphGeneration() );
	expect( result.current ).toBe( 2 );
} );

// @longform Delivery PER NOTIFY, not per render: two notifications inside one
// React batch are one re-render carrying only the later, so anything that ACTS
// on each publication has to register rather than read rendered state.
describe( 'useNodeEvent', () => {
	it( 'runs its callback once per notify, not once per render', () => {
		const n = new Node();
		n.name = 'svc';
		n.registrations.data = {};

		const seen = [];
		renderHook( () =>
			useNodeEvent( 'svc', 'data', ( v ) => seen.push( v ) )
		);
		act( () => {
			n.setState( 'data', 'first' );
			n.setState( 'data', 'second' );
		} );
		expect( seen ).toEqual( [ 'first', 'second' ] );
	} );

	// @longform `removeNode()` WIPES `registrations`, so a torn-down node has
	// no declared events and `register()` throws on it. Switching station
	// tabs tears one graph down while the next mounts, and a subscriber that
	// still holds the old node would crash the incoming tab. `useNodeState`
	// re-seeds the event first; so does this.
	it( 'subscribes to a node whose registrations teardown wiped', () => {
		const n = new Node();
		n.name = 'svc';
		// The state `removeNode()` leaves: the allow-list is emptied, so
		// `register()` throws on every event the class declared.
		n.registrations = {};

		const seen = [];
		expect( () =>
			renderHook( () =>
				useNodeEvent( 'svc', 'data', ( v ) => seen.push( v ) )
			)
		).not.toThrow();
		act( () => n.setState( 'data', 'landed' ) );
		expect( seen ).toEqual( [ 'landed' ] );
	} );

	it( 'is a no-op for a node that does not exist', () => {
		const seen = [];
		expect( () =>
			renderHook( () =>
				useNodeEvent( 'nope', 'data', ( v ) => seen.push( v ) )
			)
		).not.toThrow();
		expect( seen ).toEqual( [] );
	} );
} );
