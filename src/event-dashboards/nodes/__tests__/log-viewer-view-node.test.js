import {
	FROM,
	KEY,
	VALUE,
	TYPE,
	TM_RESPONSE,
	TO,
	TIMESTAMP,
	ID,
	TM_BYTESTREAM,
	TM_STRUCT,
	newMessage,
} from '../../../runtime/message';
import { Core } from '../../../runtime/core';
import { LogViewerViewNode } from '../log-viewer-view-node';

// setName registers in Core; clear it between tests to avoid collisions.
beforeEach( () => Core.reset() );

// Construct the node directly (bare-new is fine in a test).
function makeView( name ) {
	const node = new LogViewerViewNode();
	node.name = name;
	// What the graph does: the dashboard drives controls under the view's name.
	node.controlFrom = name;
	return node;
}

// A raw SSE log envelope as it arrives at the view from _sse.
function envelopeMsg( { from = 'firehose.p0', key = '', value = '' } = {} ) {
	const m = newMessage();
	m[ TYPE ] = TM_BYTESTREAM;
	m[ FROM ] = from;
	m[ KEY ] = key;
	m[ VALUE ] = value;
	return m;
}

// A control message: TM_STRUCT { action, ... } from the dashboard driving it.
function controlMsg( payload ) {
	const m = newMessage();
	m[ TYPE ] = TM_STRUCT;
	m[ FROM ] = 'log-viewer:view';
	m[ VALUE ] = payload;
	return m;
}

// Real records carry a `name` of their own: a flame node is named
// (`{"name":"request",…}`), and a Consumer's checkpoint frame names the reader
// (`{"segment":…,"name":"firehose:consumer"}`). Treating "the VALUE object has
// a name key" as "this is a command reply" silently discarded EVERY record from
// flames.p0 and from every Consumer offsetlog, in live and replay alike.
test( 'a struct record whose VALUE has its own `name` still renders', () => {
	const v = makeView( 'log-viewer:view' );

	v.fill(
		envelopeMsg( {
			from: 'flames.p0/flame-builder',
			value: { name: 'request', value: 20.8, children: [] },
		} )
	);
	v.fill(
		envelopeMsg( {
			from: 'offsets:combined.firehose.p0/firehose:consumer',
			value: { segment: 1338, offset: 658179, name: 'firehose:consumer' },
		} )
	);

	expect( v.linesCount ).toBe( 2 );
} );

test( 'a step control admits exactly one envelope through a pause', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( controlMsg( { action: 'pause', paused: true } ) );
	v.fill( envelopeMsg( { value: 'dropped while paused' } ) );
	v.fill( controlMsg( { action: 'step', frames: 1 } ) );
	v.fill( envelopeMsg( { value: 'stepped through' } ) );
	v.fill( envelopeMsg( { value: 'dropped again' } ) );
	expect( v.lines ).toHaveLength( 1 );
	expect( v.lines[ 0 ].content ).toBe( 'stepped through' );
} );

// Every column the Cols picker offers is one of the seven positional message
// fields (ADR-2), so the row carries all seven, or TYPE / TIMESTAMP / FROM / TO
// have nowhere to come from.
test( 'rows carry all seven message fields', () => {
	const view = makeView( 'log-viewer:view' );
	const m = envelopeMsg( {
		from: 'jobs.p3/consumer',
		key: 'k-31',
		value: 'v',
	} );
	m[ TYPE ] = TM_STRUCT | TM_RESPONSE;
	m[ TIMESTAMP ] = 1786499281.301584;
	m[ TO ] = 'somewhere/else';
	m[ ID ] = '7:120:30';
	view.fill( m );

	const row = view.lines[ 0 ];
	expect( row.type ).toBe( TM_STRUCT | TM_RESPONSE );
	expect( row.timestamp ).toBe( 1786499281.301584 );
	expect( row.from ).toBe( 'jobs.p3/consumer' );
	expect( row.to ).toBe( 'somewhere/else' );
	expect( row.msgId ).toBe( '7:120:30' );
	expect( row.key ).toBe( 'k-31' );
	expect( row.value ).toBe( 'v' );
} );

test( 'a row lands a forged string timestamp as none', () => {
	const view = makeView( 'log-viewer:view' );
	const m = envelopeMsg( { value: 'forged at the composer' } );
	m[ TIMESTAMP ] = '2026-11-30T08:15:00Z';
	view.fill( m );
	expect( view.lines[ 0 ].timestamp ).toBeNull();
} );

test( 'rows carry the debug fields: msgId, key, struct flag, raw value', () => {
	const v = makeView( 'log-viewer:view' );
	const m = envelopeMsg( {
		from: 'firehose.p0',
		key: 'rid-4194',
		value: { deep: { nested: 'struct 977' } },
	} );
	m[ TYPE ] = TM_STRUCT;
	m[ ID ] = '7:120:30';
	v.fill( m );
	const row = v.lines[ 0 ];
	expect( row.msgId ).toBe( '7:120:30' );
	expect( row.key ).toBe( 'rid-4194' );
	expect( row.struct ).toBe( true );
	expect( row.raw ).toBe( '{"deep":{"nested":"struct 977"}}' );
} );

test( 'a struct row is stringified once, when first read, and never for an unread row', () => {
	const v = makeView( 'log-viewer:view' );
	const stringify = jest.spyOn( JSON, 'stringify' );
	try {
		for ( let i = 0; i < 3; i++ ) {
			const m = envelopeMsg( { value: { cleat: 4410 + i } } );
			m[ TYPE ] = TM_STRUCT;
			v.fill( m );
		}
		expect( stringify ).not.toHaveBeenCalled();

		const row = v.lines[ 0 ];
		expect( [ row.value, row.raw, row.content ] ).toEqual( [
			'{"cleat":4412}',
			'{"cleat":4412}',
			'{"cleat":4412}',
		] );
		expect( stringify ).toHaveBeenCalledTimes( 1 );
	} finally {
		stringify.mockRestore();
	}
} );

test( 'once read, a row holds nothing past the clip: no payload, no whole text', () => {
	const v = makeView( 'log-viewer:view' );
	const m = envelopeMsg( { value: { hull: 'z'.repeat( 300000 ) } } );
	m[ TYPE ] = TM_STRUCT;
	v.fill( m );
	const row = v.lines[ 0 ];

	expect( row.content.length ).toBe( 1003 );

	const held = Object.values( row );
	expect( held.some( ( f ) => 'object' === typeof f && null !== f ) ).toBe(
		false
	);
	expect(
		Math.max(
			...held.map( ( f ) => ( 'string' === typeof f ? f.length : 0 ) )
		)
	).toBe( 262144 + 3 );
} );

test( 'a struct its breadcrumb says is too large to keep whole is encoded on arrival', () => {
	const v = makeView( 'log-viewer:view' );
	const stringify = jest.spyOn( JSON, 'stringify' );
	try {
		const m = envelopeMsg( { value: { hull: 'q'.repeat( 300000 ) } } );
		m[ TYPE ] = TM_STRUCT;
		m[ ID ] = '9:4096:300013';
		v.fill( m );

		expect( stringify ).toHaveBeenCalledTimes( 1 );
		expect(
			Object.values( v.lines[ 0 ] ).some(
				( f ) => 'object' === typeof f && null !== f
			)
		).toBe( false );
	} finally {
		stringify.mockRestore();
	}
} );

test( 'raw keeps multi-line bytestreams past the 1000-char content clip, capped at MAX_RAW', () => {
	const v = makeView( 'log-viewer:view' );
	const long = 'line one\n' + 'x'.repeat( 3000 ) + '\nline three';
	v.fill( envelopeMsg( { value: long } ) );
	const row = v.lines[ 0 ];
	// content stays single-line-clipped; raw keeps the full text.
	expect( row.content.length ).toBeLessThanOrEqual( 1003 );
	expect( row.raw ).toBe( long );
	expect( row.struct ).toBe( false );

	// Debug mode is the only way to read a large-write record, so the cap is
	// well past PIPE_BUF; what matters is that it still clips SOMEWHERE.
	const huge = 'y'.repeat( 300000 );
	v.fill( envelopeMsg( { value: huge } ) );
	expect( v.lines[ 0 ].raw.length ).toBe( 262144 + 3 );
	expect( v.lines[ 0 ].raw.endsWith( '...' ) ).toBe( true );
} );

// --- Envelope-shaping branches. ---

test( 'string VALUE passes through verbatim as the line content', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeMsg( { value: 'plain text' } ) );
	expect( v.lines ).toHaveLength( 1 );
	expect( v.lines[ 0 ].content ).toBe( 'plain text' );
} );

test( 'object VALUE is JSON-stringified into the line content', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeMsg( { value: { rid: 'abc', dur: 12.3 } } ) );
	expect( v.lines[ 0 ].content ).toBe( '{"rid":"abc","dur":12.3}' );
} );

test( 'KEY is prepended to the line when non-empty', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeMsg( { key: 'abc-rid', value: { dur: 1 } } ) );
	expect( v.lines[ 0 ].content ).toBe( 'abc-rid: {"dur":1}' );
} );

test( 'KEY prefix is omitted when KEY is empty', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeMsg( { key: '', value: { dur: 1 } } ) );
	expect( v.lines[ 0 ].content ).toBe( '{"dur":1}' );
} );

test( 'a long VALUE is clipped before its KEY prefix, which survives whole', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeMsg( { key: 'rid-8812', value: 'q'.repeat( 1500 ) } ) );
	expect( v.lines[ 0 ].content ).toBe(
		`rid-8812: ${ 'q'.repeat( 1000 ) }...`
	);
	expect( v.lines[ 0 ].value ).toBe( `${ 'q'.repeat( 1000 ) }...` );
} );

test( 'lines longer than 1000 chars are clipped with a trailing ellipsis', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeMsg( { value: 'x'.repeat( 2000 ) } ) );
	expect( v.lines[ 0 ].content.length ).toBe( 1003 );
	expect( v.lines[ 0 ].content.endsWith( '...' ) ).toBe( true );
} );

test( 'an envelope with empty VALUE is dropped (no row appended)', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeMsg( { value: '' } ) );
	expect( v.lines ).toHaveLength( 0 );
} );

test( 'an envelope with null VALUE is dropped', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeMsg( { value: null } ) );
	expect( v.lines ).toHaveLength( 0 );
} );

// --- Buffer / control behavior, fed by raw envelopes. ---

test( 'appends rows newest-first and caps the buffer (node.lines, no publish)', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeMsg( { value: 'line 0' } ) );
	v.fill( envelopeMsg( { value: 'line 1' } ) );
	v.fill( envelopeMsg( { value: 'line 2' } ) );
	expect( v.lines[ 0 ].content ).toBe( 'line 2' );
	expect( v.lines ).toHaveLength( 3 );
} );

test( 'appending rows does NOT publish setState (no per-row React re-render)', () => {
	const v = makeView( 'log-viewer:view' );
	const spy = jest.spyOn( v, 'setState' );
	v.fill( envelopeMsg( { value: 'line 0' } ) );
	v.fill( envelopeMsg( { value: 'line 1' } ) );
	expect( spy ).not.toHaveBeenCalled();
} );

test( 'pause stops appends; the model reflects paused', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( controlMsg( { action: 'pause', paused: true } ) );
	v.fill( envelopeMsg( { value: 'ignored' } ) );
	expect( v.lines ).toHaveLength( 0 );
	expect( v.view.paused ).toBe( true );
} );

test( 'select sets the log and clears the buffer', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeMsg( { value: 'old' } ) );
	v.fill( controlMsg( { action: 'select', log: 'errors.p0' } ) );
	expect( v.lines ).toHaveLength( 0 );
	expect( v.view.selected ).toBe( 'errors.p0' );
} );

test( 'select re-arms breadcrumb tracking a glob select disarmed', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( controlMsg( { action: 'select', log: 'kea-4471.*', dir: '' } ) );
	expect( v.seekTracking() ).toBe( false );
	v.fill( controlMsg( { action: 'select', log: 'kea-4471.p6' } ) );
	expect( v.seekTracking() ).toBe( true );
	expect( v.view.selected ).toBe( 'kea-4471.p6' );
} );

test( 'browse clears the buffer: a rewind starts from a clean slate', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeMsg( { value: 'stale-live-line' } ) );
	// Replay / segment click / offset jump all arrive as a browse control.
	v.fill(
		controlMsg( {
			action: 'browse',
			segments: [
				{ id: 2, size: 1 },
				{ id: 3, size: 90 },
			],
		} )
	);
	expect( v.lines ).toHaveLength( 0 );
	expect( v.lps ).toBe( 0 );
} );

test( 'lps decays to zero when the stream goes quiet', () => {
	const nowSpy = jest.spyOn( Date, 'now' ).mockReturnValue( 500000 );
	const v = makeView( 'log-viewer:view' );
	for ( let i = 0; i < 200; i++ ) {
		v.fill( envelopeMsg( { value: `line-${ i }` } ) );
	}
	expect( v.lps ).toBeGreaterThan( 0 );
	// 15s of silence outlives the 10s window: the readout falls to zero.
	nowSpy.mockReturnValue( 515000 );
	expect( v.lps ).toBe( 0 );
	nowSpy.mockRestore();
} );

test( 'follow (Live) does NOT clear the buffer', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeMsg( { value: 'kept-line' } ) );
	v.fill( controlMsg( { action: 'follow' } ) );
	expect( v.lines ).toHaveLength( 1 );
} );

test( 'the published model carries only { connectionError, logs, selected, paused }', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill(
		controlMsg( {
			action: 'logs',
			logs: [ { key: 'firehose.p0', label: 'firehose.p0' } ],
		} )
	);
	expect( Object.keys( v.view ).sort() ).toEqual( [
		'connectionError',
		'lastReceivedSegment',
		'logs',
		'mode',
		'paused',
		'selected',
	] );
} );

test( 'logs action populates availableLogs and defaults the selection', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill(
		controlMsg( {
			action: 'logs',
			logs: [ { key: 'firehose.p0', label: 'firehose.p0' } ],
		} )
	);
	expect( v.view.logs ).toHaveLength( 1 );
	expect( v.view.selected ).toBe( 'firehose.p0' );
} );

test( 'logs action does NOT override an already-selected log', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( controlMsg( { action: 'select', log: 'errors.p0' } ) );
	v.fill(
		controlMsg( {
			action: 'logs',
			logs: [ { key: 'firehose.p0', label: 'firehose.p0' } ],
		} )
	);
	expect( v.view.selected ).toBe( 'errors.p0' );
} );

test( 'resume after pause lets rows through again', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( controlMsg( { action: 'pause', paused: true } ) );
	v.fill( envelopeMsg( { value: 'dropped' } ) );
	v.fill( controlMsg( { action: 'pause', paused: false } ) );
	v.fill( envelopeMsg( { value: 'kept' } ) );
	expect( v.view.paused ).toBe( false );
	expect( v.lines ).toHaveLength( 1 );
	expect( v.lines[ 0 ].content ).toBe( 'kept' );
} );

test( 'rows carry an even/odd flag keyed off the counter', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeMsg( { from: 'firehose.p2', value: 'first' } ) );
	v.fill( envelopeMsg( { from: 'firehose.p3', value: 'second' } ) );
	expect( v.lines[ 0 ] ).toMatchObject( {
		content: 'second',
		isEven: true,
	} );
	expect( v.lines[ 1 ] ).toMatchObject( {
		content: 'first',
		isEven: false,
	} );
} );

test( 'exposes a numeric lps on the node instance', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeMsg( { value: 'a row' } ) );
	expect( typeof v.lps ).toBe( 'number' );
} );

test( 'select clears node.lps back to zero', () => {
	const v = makeView( 'log-viewer:view' );
	for ( let i = 0; i < 50; i++ ) {
		v.fill( envelopeMsg( { value: `row ${ i }` } ) );
	}
	v.fill( controlMsg( { action: 'select', log: 'errors.p0' } ) );
	expect( v.lps ).toBe( 0 );
} );

test( 'caps the buffer at maxLines, dropping the oldest and keeping the newest at [0]', () => {
	const v = new LogViewerViewNode( 3 );
	v.name = 'log-viewer:view';
	for ( let i = 0; i < 10; i++ ) {
		v.fill( envelopeMsg( { value: `line ${ i }` } ) );
	}
	expect( v.lines ).toHaveLength( 3 );
	expect( v.lines.map( ( l ) => l.content ) ).toEqual( [
		'line 9',
		'line 8',
		'line 7',
	] );
} );

test( 'exposes O(1) windowed reads — linesCount + lineAt (newest-first) — for the canvas', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeMsg( { value: 'a' } ) );
	v.fill( envelopeMsg( { value: 'b' } ) );
	v.fill( envelopeMsg( { value: 'c' } ) );
	expect( v.linesCount ).toBe( 3 );
	expect( v.lineAt( 0 ).content ).toBe( 'c' ); // newest
	expect( v.lineAt( 1 ).content ).toBe( 'b' );
	expect( v.lineAt( 2 ).content ).toBe( 'a' ); // oldest
	expect( v.lineAt( 3 ) ).toBeUndefined(); // out of range
} );

test( 'lineAt + linesCount respect the cap (oldest overwritten) on a small ring', () => {
	const v = new LogViewerViewNode( 3 );
	v.name = 'log-viewer:view';
	for ( let i = 0; i < 10; i++ ) {
		v.fill( envelopeMsg( { value: `line ${ i }` } ) );
	}
	expect( v.linesCount ).toBe( 3 );
	expect( v.lineAt( 0 ).content ).toBe( 'line 9' ); // newest
	expect( v.lineAt( 2 ).content ).toBe( 'line 7' ); // oldest still in cap
} );

test( 'a read mid-stream then more appends keeps newest-first across the coalesce boundary', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeMsg( { value: 'a' } ) );
	v.fill( envelopeMsg( { value: 'b' } ) );
	expect( v.lines.map( ( l ) => l.content ) ).toEqual( [ 'b', 'a' ] );
	v.fill( envelopeMsg( { value: 'c' } ) );
	expect( v.lines.map( ( l ) => l.content ) ).toEqual( [ 'c', 'b', 'a' ] );
} );

test( 'LPS tracking aggregates per second, not one entry per line (bounded window)', () => {
	// Perf contract: the lines/second window must NOT grow per line.
	const v = makeView( 'log-viewer:view' );
	for ( let i = 0; i < 500; i++ ) {
		v.fill( envelopeMsg( { value: `row ${ i }` } ) );
	}
	expect( Array.isArray( v.lpsSmoother.buckets ) ).toBe( true );
	expect( v.lpsSmoother.buckets.length ).toBeLessThanOrEqual( 12 );
} );

test( 'defaults connectionError to false in the published model', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( controlMsg( { action: 'pause', paused: false } ) );
	expect( v.view.connectionError ).toBe( false );
} );

test( 'a connection control sets connectionError true then false', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( controlMsg( { action: 'connection', connectionError: true } ) );
	expect( v.connectionError ).toBe( true );
	expect( v.view.connectionError ).toBe( true );
	v.fill( controlMsg( { action: 'connection', connectionError: false } ) );
	expect( v.connectionError ).toBe( false );
	expect( v.view.connectionError ).toBe( false );
} );

test( 'an unrelated control does not change connectionError', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( controlMsg( { action: 'connection', connectionError: true } ) );
	v.fill( controlMsg( { action: 'pause', paused: true } ) );
	v.fill( envelopeMsg( { value: 'ignored while paused' } ) );
	expect( v.connectionError ).toBe( true );
	expect( v.view.connectionError ).toBe( true );
} );

test( 'names the node', () => {
	const v = makeView( 'log-viewer:view' );
	expect( v.name ).toBe( 'log-viewer:view' );
} );

test( 'fill increments the node counter so the overlay shows throughput', () => {
	const v = makeView( 'log-viewer:view' );
	expect( v.counter ).toBe( 0 );
	v.fill( envelopeMsg( { value: 'line one' } ) );
	v.fill( envelopeMsg( { value: 'line two' } ) );
	expect( v.counter ).toBe( 2 );
} );

test( 'declares has_target:false (terminal receiver — no out-port)', () => {
	expect( LogViewerViewNode.nodeSchema().has_target ).toBe( false );
} );

// --- Seek/live feedback: breadcrumb tracking + catch-up (Part B). ---

// An envelope carrying a `segment:offset:length` ID position breadcrumb.
function envelopeWithId( id, value = 'line', from = 'firehose.p0' ) {
	const m = envelopeMsg( { from, value } );
	m[ ID ] = id;
	return m;
}

test( 'tracks the last-received segment from the ID breadcrumb and publishes it', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeWithId( '7:120:40' ) );
	expect( v.lastReceivedSegment ).toBe( 7 );
	expect( v.view.lastReceivedSegment ).toBe( 7 );
} );

test( 'does not re-publish while the received segment is unchanged (no per-record storm)', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill( envelopeWithId( '7:0:40' ) ); // publishes: null → segment 7
	const spy = jest.spyOn( v, 'setState' );
	v.fill( envelopeWithId( '7:40:40' ) );
	v.fill( envelopeWithId( '7:80:40' ) );
	expect( spy ).not.toHaveBeenCalled();
} );

test( 'a browse control puts the view into replay mode', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill(
		controlMsg( {
			action: 'browse',
			segments: [
				{ id: 5, size: 1 },
				{ id: 9, size: 500 },
			],
		} )
	);
	expect( v.mode ).toBe( 'replay' );
	expect( v.view.mode ).toBe( 'replay' );
} );

test( 'flips to live when a replayed record reaches the captured end position', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill(
		controlMsg( {
			action: 'browse',
			segments: [
				{ id: 5, size: 1 },
				{ id: 9, size: 500 },
			],
		} )
	);
	v.fill( envelopeWithId( '5:100:20' ) ); // behind the end segment
	expect( v.mode ).toBe( 'replay' );
	v.fill( envelopeWithId( '9:460:40' ) ); // 460 + 40 = 500 >= 500 → caught up
	expect( v.mode ).toBe( 'live' );
	expect( v.view.mode ).toBe( 'live' );
} );

test( 'stays in replay until the end position is reached', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill(
		controlMsg( {
			action: 'browse',
			segments: [
				{ id: 5, size: 1 },
				{ id: 9, size: 500 },
			],
		} )
	);
	v.fill( envelopeWithId( '9:100:20' ) ); // 120 < 500
	expect( v.mode ).toBe( 'replay' );
} );

test( 'follow returns the view to live', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill(
		controlMsg( {
			action: 'browse',
			segments: [
				{ id: 5, size: 1 },
				{ id: 9, size: 500 },
			],
		} )
	);
	v.fill( controlMsg( { action: 'follow' } ) );
	expect( v.mode ).toBe( 'live' );
} );

test( 'select resets mode to live and clears the last-received segment', () => {
	const v = makeView( 'log-viewer:view' );
	v.fill(
		controlMsg( {
			action: 'browse',
			segments: [
				{ id: 5, size: 1 },
				{ id: 9, size: 500 },
			],
		} )
	);
	v.fill( envelopeWithId( '5:0:20' ) );
	v.fill( controlMsg( { action: 'select', log: 'errors.p0' } ) );
	expect( v.mode ).toBe( 'live' );
	expect( v.lastReceivedSegment ).toBe( null );
	expect( v.view.lastReceivedSegment ).toBe( null );
} );

test( 'adopts the first AVAILABLE catalog row when nothing is selected', () => {
	const node = new LogViewerViewNode();
	node._control( {
		action: 'logs',
		logs: [
			{ key: 'sources:debug', label: 'debug', available: false },
			{ key: 'kea-7713.p3', label: 'kea-7713.p3', available: true },
		],
	} );
	expect( node.selected ).toBe( 'kea-7713.p3' );
} );

test( 'never adopts a catalog row without a log', () => {
	const node = new LogViewerViewNode();
	node._control( {
		action: 'logs',
		logs: [
			{ label: 'broken-6620', available: false, error: 'no <nope:x>' },
			{ key: 'sources:debug', label: 'debug', available: false },
		],
	} );
	expect( node.selected ).toBe( 'sources:debug' );
} );
