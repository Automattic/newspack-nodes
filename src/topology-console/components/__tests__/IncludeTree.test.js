/**
 * IncludeTree — the authoritative include structure for the file being
 * edited. Top level (this file's directly-declared includes) is removable;
 * deeper levels are read-only. Scopes to a selection's provenance branch.
 */

import { render, screen, fireEvent } from '@testing-library/react';
import IncludeTree, { isIncludeNode } from '../IncludeTree';

const tree = {
	performance: { 'request-builder': {}, 'flame-builder': {} },
	'job-router': { 'job-intake': {} },
};

describe( 'isIncludeNode', () => {
	it( 'knows a tree, nested or empty in either spelling', () => {
		expect( isIncludeNode( [] ) ).toBe( true );
		expect( isIncludeNode( {} ) ).toBe( true );
		expect(
			isIncludeNode( { 'moa-base': { 'moa-leaf': [] }, 'moa-two': {} } )
		).toBe( true );
	} );

	it.each( [
		[ 'a list holding names', [ 'moa-base' ] ],
		[ 'a leaf that is a string', { 'moa-base': 'moa-leaf' } ],
		[ 'a deep leaf that is a number', { 'moa-base': { 'moa-leaf': 3 } } ],
		[ 'null', null ],
	] )( 'refuses %s', ( _what, value ) => {
		expect( isIncludeNode( value ) ).toBe( false );
	} );
} );

describe( 'IncludeTree', () => {
	it( 'renders the full tree with an x on each top-level include when nothing is selected', () => {
		const onRemove = jest.fn();
		render(
			<IncludeTree
				tree={ tree }
				includes={ [ 'performance', 'job-router' ] }
				onAdd={ jest.fn() }
				onRemove={ onRemove }
			/>
		);
		expect( screen.getByText( 'request-builder' ) ).not.toBeNull();
		expect( screen.getByText( 'job-intake' ) ).not.toBeNull();
		fireEvent.click( screen.getByTestId( 'include-remove-performance' ) );
		expect( onRemove ).toHaveBeenCalledWith( 'performance' );
	} );

	it( 'selects an include by its name, at any depth', () => {
		const onSelect = jest.fn();
		render(
			<IncludeTree
				tree={ tree }
				includes={ [ 'performance', 'job-router' ] }
				onSelect={ onSelect }
			/>
		);
		fireEvent.click( screen.getByRole( 'button', { name: 'job-intake' } ) );
		expect( onSelect ).toHaveBeenCalledWith( 'job-intake' );
	} );

	it( 'offers no remove control on a grandchild include', () => {
		render(
			<IncludeTree
				tree={ tree }
				includes={ [ 'performance' ] }
				onAdd={ jest.fn() }
				onRemove={ jest.fn() }
			/>
		);
		expect(
			screen.queryByTestId( 'include-remove-request-builder' )
		).toBeNull();
	} );
} );
