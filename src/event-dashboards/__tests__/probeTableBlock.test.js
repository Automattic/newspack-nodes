/* eslint-env jest */
/**
 * The probe-table block's inspector offers the probe logs the block's
 * declared `source` schema enumerates, each by the words its table is
 * presented with, so the PHP declaration is the one list of tables.
 */

import { render, screen } from '@testing-library/react';
import CompositionView from '@newspack-nodes/shared/composition/CompositionView';
import { useSource } from '@newspack-nodes/shared/sources';
import probeTable from '../blocks/probe-table';

jest.mock( '@newspack-nodes/shared/sources', () => ( {
	...jest.requireActual( '@newspack-nodes/shared/sources' ),
	useSource: jest.fn(),
} ) );

const { View, Controls } = probeTable;

it( 'draws its empty state for a model of another shape', () => {
	useSource.mockReturnValue( {
		model: { handlers: 'egret-5506' },
		error: null,
	} );
	render(
		<View attributes={ { source: 'nodes/jobstats' } } editing={ false } />
	);
	expect( screen.getByText( 'No job activity yet.' ) ).toBeTruthy();
} );

it( 'refuses a source that names no probe table, in its own place', () => {
	const spy = jest.spyOn( console, 'error' ).mockImplementation( () => {} );
	render(
		<CompositionView
			blocks={ [
				{
					name: 'newspack-nodes/probe-table',
					attributes: { source: 'nodes/heron-7984' },
					inner: [],
				},
			] }
			views={ { 'newspack-nodes/probe-table': probeTable } }
			renderError={ ( error ) => <p>{ error.message }</p> }
		/>
	);
	spy.mockRestore();
	expect(
		screen.getByText( 'newspack-nodes/probe-table: attributes missing' )
	).toBeTruthy();
} );

it( 'refuses an enumerated probe it has no table for, naming it', () => {
	const spy = jest.spyOn( console, 'error' ).mockImplementation( () => {} );
	expect( () =>
		render(
			<Controls
				attributes={ { source: 'nodes/topicprobe' } }
				setAttributes={ () => {} }
				schema={ {
					source: { type: 'string', enum: [ 'nodes/topicprobe' ] },
				} }
			/>
		)
	).toThrow( 'probe-table: no table for nodes/topicprobe' );
	spy.mockRestore();
} );

it( 'offers each probe the declared schema enumerates, by its table’s words', () => {
	render(
		<Controls
			attributes={ { source: 'nodes/tablestats' } }
			setAttributes={ () => {} }
			schema={ {
				source: {
					type: 'string',
					enum: [ 'nodes/tablestats' ],
					default: 'nodes/tablestats',
				},
			} }
		/>
	);
	expect(
		screen
			.getAllByRole( 'option' )
			.map( ( option ) => [ option.value, option.textContent ] )
	).toEqual( [ [ 'nodes/tablestats', 'Tables' ] ] );
} );
