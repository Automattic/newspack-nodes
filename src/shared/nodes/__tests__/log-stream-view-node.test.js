/**
 * LogStreamViewNode tests — the shared view-node base every log-stream
 * dashboard's view node extends (Log Viewer here; ELN's Request Log
 * and Error Log downstream). Owns the O(1) ring, the paused belt + step
 * budget, the decaying lps readout, seek tracking, reply settling, and the
 * shared controls. Subclasses supply `shapeRow()` + extra controls.
 */

import { LogStreamViewNode, isStreamState } from '../log-stream-view-node';
import { browseControl } from '../seekTracker';
import {
	newMessage,
	TYPE,
	KEY,
	FROM,
	VALUE,
	ID,
	TM_STRUCT,
	TM_BYTESTREAM,
} from '../../../runtime/message';

// Whoever drives this view's controls; the view is told so at build time.
const CONTROLLER = 'test:controller';

// Minimal concrete subclass: VALUE string becomes the row content.
class TestViewNode extends LogStreamViewNode {
	shapeRow( message ) {
		const value = message[ VALUE ];
		if ( 'string' !== typeof value || '' === value ) {
			return null;
		}
		return {
			content: value,
			msgId: 'string' === typeof message[ ID ] ? message[ ID ] : '',
			key: 'string' === typeof message[ KEY ] ? message[ KEY ] : '',
		};
	}
}

const rowMsg = ( value, id = '' ) => {
	const m = newMessage();
	m[ TYPE ] = TM_BYTESTREAM;
	m[ VALUE ] = value;
	m[ ID ] = id;
	return m;
};

const controlMsg = ( value ) => {
	const m = newMessage();
	m[ TYPE ] = TM_STRUCT;
	m[ FROM ] = CONTROLLER;
	m[ VALUE ] = value;
	return m;
};

function makeView( maxLines ) {
	const v = new TestViewNode( maxLines );
	v.controlFrom = CONTROLLER;
	return v;
}

test( 'rows land in the ring newest-first with monotonic ids', () => {
	const v = makeView();
	v.fill( rowMsg( 'first' ) );
	v.fill( rowMsg( 'second' ) );
	expect( v.linesCount ).toBe( 2 );
	expect( v.lineAt( 0 ).content ).toBe( 'second' );
	expect( v.lineAt( 1 ).content ).toBe( 'first' );
	expect( v.lineAt( 0 ).id ).toBe( 2 );
} );

test( 'the ring caps at maxLines, overwriting the oldest', () => {
	const v = makeView( 3 );
	[ 'a', 'b', 'c', 'd' ].forEach( ( x ) => v.fill( rowMsg( x ) ) );
	expect( v.linesCount ).toBe( 3 );
	expect( v.lines.map( ( r ) => r.content ) ).toEqual( [ 'd', 'c', 'b' ] );
} );

test( 'shapeRow returning null drops the message', () => {
	const v = makeView();
	v.fill( rowMsg( '' ) );
	expect( v.linesCount ).toBe( 0 );
} );

test( 'pause stops appends; a step budget admits exactly N', () => {
	const v = makeView();
	v.fill( controlMsg( { action: 'pause', paused: true } ) );
	v.fill( rowMsg( 'dropped' ) );
	expect( v.linesCount ).toBe( 0 );
	v.fill( controlMsg( { action: 'step', frames: 2 } ) );
	v.fill( rowMsg( 'stepped-1' ) );
	v.fill( rowMsg( 'stepped-2' ) );
	v.fill( rowMsg( 'over-budget' ) );
	expect( v.lines.map( ( r ) => r.content ) ).toEqual( [
		'stepped-2',
		'stepped-1',
	] );
} );

test( 'browse clears the ring (rewinds start clean); follow keeps it', () => {
	const v = makeView();
	v.fill( rowMsg( 'stale' ) );
	v.fill(
		controlMsg( {
			action: 'browse',
			segments: [
				{ id: 3, size: 1 },
				{ id: 4, size: 70 },
			],
		} )
	);
	expect( v.linesCount ).toBe( 0 );
	v.fill( rowMsg( 'kept' ) );
	v.fill( controlMsg( { action: 'follow' } ) );
	expect( v.linesCount ).toBe( 1 );
} );

test( 'a browse control browseControl builds never throws from fill()', () => {
	const v = makeView();
	const footprints = [
		[ { id: 7, size: 0 } ],
		[ { id: 6 }, { id: 7, size: 512 } ],
		[ { id: 9, size: 33 }, { size: 4 }, { id: 2, size: 81 } ],
	];
	for ( const segments of footprints ) {
		const control = browseControl( { segments } );
		expect( () => v.fill( controlMsg( control ) ) ).not.toThrow();
	}
	expect( v.seek.endSegment ).toBe( 9 );
	expect( v.seek.endOffset ).toBe( 33 );
} );

test( 'clearing resets the ring, the id stamp AND the rate window', () => {
	const nowSpy = jest.spyOn( Date, 'now' ).mockReturnValue( 800000 );
	const v = makeView();
	for ( let i = 0; i < 7; i++ ) {
		v.fill( rowMsg( `before-${ i }` ) );
	}
	expect( v.lps ).toBeGreaterThan( 0 );

	v.lines = [];

	expect( v.linesCount ).toBe( 0 );
	expect( v.lps ).toBe( 0 );
	v.fill( rowMsg( 'after' ) );
	expect( v.lineAt( 0 ).id ).toBe( 1 );
	nowSpy.mockRestore();
} );

test( 'lps decays to zero when the stream goes quiet', () => {
	const nowSpy = jest.spyOn( Date, 'now' ).mockReturnValue( 700000 );
	const v = makeView();
	for ( let i = 0; i < 100; i++ ) {
		v.fill( rowMsg( `l-${ i }` ) );
	}
	expect( v.lps ).toBeGreaterThan( 0 );
	nowSpy.mockReturnValue( 715000 );
	expect( v.lps ).toBe( 0 );
	nowSpy.mockRestore();
} );

test( 'seek breadcrumbs publish mode + lastReceivedSegment', () => {
	const v = makeView();
	v.fill( rowMsg( 'x', '3:120:44' ) );
	expect( v.view.lastReceivedSegment ).toBe( 3 );
	expect( v.view.mode ).toBe( 'live' );
} );

test( 'the partition subclass shapes a bare VALUE column beside the key', () => {
	// Pinned here because the Key | Value columns render from row.value.
	// eslint-disable-next-line import/no-relative-packages
	const {
		LogViewerViewNode,
	} = require( '../../../event-dashboards/nodes/log-viewer-view-node' );
	const v = new LogViewerViewNode();
	v.setState = () => {};
	const m = newMessage();
	m[ TYPE ] = TM_BYTESTREAM;
	m[ KEY ] = 'jobstats';
	m[ VALUE ] = '{"n":4}';
	const row = v.shapeRow( m );
	expect( row.key ).toBe( 'jobstats' );
	expect( row.value ).toBe( '{"n":4}' );
	expect( row.content ).toBe( 'jobstats: {"n":4}' );
} );

// A control is recognised by its FROM; an `action` field means nothing.
test( 'a record from another origin is never applied as a control', () => {
	const v = makeView();

	const record = newMessage();
	record[ TYPE ] = TM_STRUCT;
	record[ FROM ] = 'firehose.p0';
	record[ VALUE ] = { action: 'pause', paused: true };
	v.fill( record );

	expect( v.paused ).toBe( false );
} );

// An empty control payload must not throw through fill().
test( 'a control with no payload is a no-op, not a crash', () => {
	const v = makeView();
	v.fill( rowMsg( 'kept' ) );
	v.fill( controlMsg( undefined ) );
	expect( v.linesCount ).toBe( 1 );
} );

describe( 'ingest filter', () => {
	const feed = ( node, ...values ) =>
		values.forEach( ( v ) => node.fill( rowMsg( v ) ) );

	it( 'admits only matching rows once a filter is set', () => {
		const v = new TestViewNode();
		v.controlFrom = CONTROLLER;
		v.fill( controlMsg( { action: 'filter', term: 'keep' } ) );

		feed( v, 'keep one', 'drop this', 'keep two', 'drop that' );

		expect( v.lines.map( ( r ) => r.content ) ).toEqual( [
			'keep two',
			'keep one',
		] );
	} );

	it( 'stripes admitted rows alternately, whatever was dropped between', () => {
		const v = new TestViewNode();
		v.controlFrom = CONTROLLER;
		v.fill( controlMsg( { action: 'filter', term: 'keep' } ) );

		// Two drops between the keeps: ingest parity over the FULL stream
		// would give both survivors the same shade.
		feed( v, 'keep a', 'x', 'y', 'keep b', 'z', 'q', 'keep c' );

		const stripes = v.lines.map( ( r ) => r.isEven ).reverse();
		expect( stripes ).toEqual( [ false, true, false ] );
	} );

	it( 'leaves rows already in the buffer alone — the past is the past', () => {
		const v = new TestViewNode();
		v.controlFrom = CONTROLLER;

		feed( v, 'old one', 'old two' );
		v.fill( controlMsg( { action: 'filter', term: 'keep' } ) );
		feed( v, 'keep new', 'drop new' );

		expect( v.lines.map( ( r ) => r.content ) ).toEqual( [
			'keep new',
			'old two',
			'old one',
		] );
	} );

	it( 'a row keeps its stripe as newer rows arrive above it', () => {
		const v = new TestViewNode();
		v.controlFrom = CONTROLLER;
		v.fill( controlMsg( { action: 'filter', term: 'keep' } ) );

		feed( v, 'keep a' );
		const before = v.lines.find( ( r ) => 'keep a' === r.content ).isEven;
		feed( v, 'noise', 'keep b', 'keep c' );
		const after = v.lines.find( ( r ) => 'keep a' === r.content ).isEven;

		expect( after ).toBe( before );
	} );

	it( 'clearing the filter admits everything again', () => {
		const v = new TestViewNode();
		v.controlFrom = CONTROLLER;
		v.fill( controlMsg( { action: 'filter', term: 'keep' } ) );
		feed( v, 'drop me' );
		v.fill( controlMsg( { action: 'filter', term: '' } ) );
		feed( v, 'anything' );

		expect( v.lines.map( ( r ) => r.content ) ).toEqual( [ 'anything' ] );
	} );
} );

// `select` is a base control: every subscription switch resets the same way, and
// arming breadcrumbs on the chosen dir is what the ELN log views each hand-rolled.
describe( 'select', () => {
	it( 'tracks breadcrumbs by default and after a dir-less select', () => {
		const v = makeView();
		expect( v.seekTracking() ).toBe( true );
		v.fill( controlMsg( { action: 'select' } ) );
		expect( v.seekTracking() ).toBe( true );
	} );

	it( 'arms tracking for one dir, clears the ring and resets the rail', () => {
		const v = makeView();
		v.fill( rowMsg( 'stale', '9:400:20' ) );
		expect( v.lastReceivedSegment ).toBe( 9 );
		v.fill( controlMsg( { action: 'select', dir: 'audit.p7' } ) );
		expect( v.seekTracking() ).toBe( true );
		expect( v.linesCount ).toBe( 0 );
		expect( v.lastReceivedSegment ).toBe( null );
		v.fill( rowMsg( 'fresh', '6:80:12' ) );
		expect( v.view.lastReceivedSegment ).toBe( 6 );
	} );

	it( 'disarms tracking for the multi-dir glob', () => {
		const v = makeView();
		v.fill( controlMsg( { action: 'select', dir: '' } ) );
		expect( v.seekTracking() ).toBe( false );
		v.fill( rowMsg( 'globbed', '5:16:8' ) );
		expect( v.lastReceivedSegment ).toBe( null );
	} );
} );

describe( 'field bridge', () => {
	test( 'a control assigns a new view and notifies `view`', () => {
		const v = makeView();
		const seen = [];
		v.register( 'view', 'probe-6203', () => seen.push( v.view ) );
		v.fill( controlMsg( { action: 'pause', paused: true } ) );
		const first = v.view;
		v.fill( controlMsg( { action: 'pause', paused: false } ) );

		expect( seen ).toHaveLength( 2 );
		expect( v.view ).not.toBe( first );
		expect( v.view.paused ).toBe( false );
		expect( v.setStateCache.view ).toBeUndefined();
	} );

	test( 'dumpNode omits the view and the ring, keeps the bridge', () => {
		const v = makeView();
		v.fill( rowMsg( 'row-6203' ) );
		v.fill( controlMsg( { action: 'pause', paused: true } ) );
		const dump = v.dumpNode();

		expect( dump ).not.toHaveProperty( 'view' );
		expect( dump ).not.toHaveProperty( '_ring' );
		expect( dump ).not.toHaveProperty( 'ring' );
		expect( dump ).toHaveProperty( 'registrations' );
		expect( dump ).toHaveProperty( 'setStateCache' );
	} );

	test( 'isStreamState holds the view a view node publishes, or none yet', () => {
		const v = makeView();
		v.fill( controlMsg( { action: 'pause', paused: true } ) );

		expect( isStreamState( v.view ) ).toBe( true );
		expect( isStreamState( null ) ).toBe( true );
		expect(
			isStreamState( { paused: 'yes', connectionError: false } )
		).toBe( false );
		expect( isStreamState( [ 6203 ] ) ).toBe( false );
	} );
} );

describe( 'resumeAt', () => {
	it( 'is the boundary after the last row shown, past filtered rows but not paused drops', () => {
		const v = makeView();
		v.fill( rowMsg( 'kea-1', '7:100:40' ) );
		v.fill( controlMsg( { action: 'filter', term: 'kea' } ) );
		v.fill( rowMsg( 'tui-2', '7:140:25' ) );
		v.fill( controlMsg( { action: 'pause', paused: true } ) );
		v.fill( rowMsg( 'kea-3', '7:165:30' ) );
		v.fill( rowMsg( 'kea-4', '7:195:30' ) );

		expect( v.resumeAt() ).toEqual( { segment: 7, offset: 165 } );
	} );

	it( 'holds while paused, so a filtered row cannot carry it past a dropped one', () => {
		const v = makeView();
		v.fill( rowMsg( 'kea-1', '7:100:40' ) );
		v.fill( controlMsg( { action: 'filter', term: 'kea' } ) );
		v.fill( controlMsg( { action: 'pause', paused: true } ) );
		v.fill( rowMsg( 'kea-2', '7:140:25' ) );
		v.fill( rowMsg( 'tui-3', '7:165:30' ) );

		expect( v.resumeAt() ).toEqual( { segment: 7, offset: 140 } );
	} );

	it( 'is null after a follow, so a pause there tails', () => {
		const v = makeView();
		v.fill( rowMsg( 'kea-9', '2:0:30' ) );
		v.fill( controlMsg( { action: 'follow' } ) );

		expect( v.resumeAt() ).toBeNull();
	} );

	it( 'advances with a stepped row', () => {
		const v = makeView();
		v.fill( controlMsg( { action: 'pause', paused: true } ) );
		v.fill( controlMsg( { action: 'step', frames: 1 } ) );
		v.fill( rowMsg( 'kea-5', '9:0:44' ) );

		expect( v.resumeAt() ).toEqual( { segment: 9, offset: 44 } );
	} );

	it( 'is null before any row, after a select or a browse, and over a glob', () => {
		const v = makeView();
		expect( v.resumeAt() ).toBeNull();
		v.fill( rowMsg( 'kea-6', '3:10:20' ) );
		v.fill( controlMsg( { action: 'select', dir: 'audit.p7' } ) );
		expect( v.resumeAt() ).toBeNull();
		v.fill( rowMsg( 'kea-7', '3:30:20' ) );
		v.fill(
			controlMsg(
				browseControl( { segments: [ { id: 3, size: 900 } ] } )
			)
		);
		expect( v.resumeAt() ).toBeNull();
		v.fill( controlMsg( { action: 'select', dir: '' } ) );
		v.fill( rowMsg( 'kea-8', '3:50:20' ) );
		expect( v.resumeAt() ).toBeNull();
	} );
} );
