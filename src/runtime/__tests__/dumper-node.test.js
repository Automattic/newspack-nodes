/* global requestAnimationFrame */
/**
 * Dumper node tests — the `_output` node. `_router` delivers typed-command
 * replies as POSITIONAL Messages; the Dumper renders each into the transcript,
 * mirroring the substrate cli Dumper. Transcript-only (canvas metadata + uptime
 * are their own nodes). Covers the render cases, plus the dump_node
 * structured-render + no-[object Object] guards.
 */

import {
	DumperNode,
	TRANSCRIPT_MAX,
	formatMessageEnvelope,
} from '../dumper-node';
import { Node } from '../node';
import {
	newMessage,
	TYPE,
	TIMESTAMP,
	FROM,
	TO,
	ID,
	KEY,
	VALUE,
	TM_BATCH,
	TM_BYTESTREAM,
	TM_COMMAND,
	TM_EOF,
	TM_ERROR,
	TM_INFO,
	TM_PING,
	TM_RESPONSE,
	TM_STRUCT,
	TM_UNTYPED,
} from '../message';

// Build a positional Message with the given type/value (+ optional from).
function msg( type, value, from = 'worker' ) {
	const m = newMessage();
	m[ TYPE ] = type;
	m[ FROM ] = from;
	m[ VALUE ] = value;
	return m;
}

function makeDumper( debugLevel = 0 ) {
	const debugLevelRef = { current: debugLevel };
	const dumper = new DumperNode();
	dumper.debugLevelRef = debugLevelRef;
	// Synchronous publish scheduler so a single fill() flushes in-line — the
	// coalescing itself is proven in the flood suite with a manual scheduler.
	dumper._schedule = ( cb ) => cb();
	return { dumper, debugLevelRef };
}

// The rendered transcript for ONE filled message, at the given debug level.
function transcriptFor( message, debugLevel = 0 ) {
	const { dumper } = makeDumper( debugLevel );
	dumper.fill( message );
	return dumper.transcript ?? [];
}

// The single rendered entry, or null when the message rendered nothing.
function entryFor( message, debugLevel = 0 ) {
	const [ entry = null ] = transcriptFor( message, debugLevel );
	return entry;
}

describe( 'per-type render rules', () => {
	it( 'drops TM_EOF silently', () => {
		expect( transcriptFor( msg( TM_EOF, '' ) ) ).toEqual( [] );
	} );

	it( 'unwraps TM_COMMAND|TM_RESPONSE payload as recv', () => {
		const t = TM_COMMAND | TM_RESPONSE;
		expect(
			entryFor( msg( t, { name: 'ls', payload: 'ls result' } ) )
		).toEqual(
			expect.objectContaining( { kind: 'recv', text: 'ls result' } )
		);
	} );

	it( 'drops TM_COMMAND|TM_RESPONSE with empty payload', () => {
		const t = TM_COMMAND | TM_RESPONSE;
		expect( transcriptFor( msg( t, { payload: '' } ) ) ).toEqual( [] );
		expect( transcriptFor( msg( t, null ) ) ).toEqual( [] );
	} );

	it( 'unwraps TM_COMMAND|TM_ERROR as error', () => {
		const t = TM_COMMAND | TM_ERROR;
		expect(
			entryFor( msg( t, { name: 'x', payload: 'bad arg' } ) )
		).toEqual(
			expect.objectContaining( { kind: 'error', text: 'bad arg' } )
		);
	} );

	it( 'routes TM_ERROR to error kind with the raw value', () => {
		expect( entryFor( msg( TM_ERROR, 'something went wrong' ) ) ).toEqual(
			expect.objectContaining( {
				kind: 'error',
				text: 'something went wrong',
			} )
		);
	} );

	it( 'formats TM_PING as round trip time', () => {
		const past = Date.now() / 1000 - 0.05;
		const out = entryFor( msg( TM_PING, String( past ) ) );
		expect( out.kind ).toBe( 'info' );
		expect( out.text ).toMatch( /round trip time: .+ ms/ );
	} );

	it( 'stringifies TM_STRUCT object payloads as JSON', () => {
		const out = entryFor( msg( TM_STRUCT, { foo: 'bar' } ) );
		expect( out.kind ).toBe( 'recv' );
		expect( out.text ).toMatch( /"foo": "bar"/ );
	} );

	it( 'passes TM_STRUCT string payloads through', () => {
		expect( entryFor( msg( TM_STRUCT, 'already serialized' ) ) ).toEqual(
			expect.objectContaining( {
				kind: 'recv',
				text: 'already serialized',
			} )
		);
	} );

	it( 'renders TM_INFO and TM_BYTESTREAM as recv', () => {
		expect( entryFor( msg( TM_INFO, 'some info' ) ) ).toEqual(
			expect.objectContaining( { kind: 'recv', text: 'some info' } )
		);
		expect( entryFor( msg( TM_BYTESTREAM, 'hello world' ) ) ).toEqual(
			expect.objectContaining( { kind: 'recv', text: 'hello world' } )
		);
	} );

	it( "renders a partition's raw block, a bare TM_BATCH, as its raw text", () => {
		const block =
			'[1,1791917918.8,"sources/php","","","","kea-4471"]\n[1,1791917919.2,"sources/php","","","","ruru-';
		expect( entryFor( msg( TM_BATCH, block ) ) ).toEqual(
			expect.objectContaining( { kind: 'recv', text: block } )
		);
	} );

	it( 'renders a structured TM_COMMAND|TM_RESPONSE payload as JSON (not dropped)', () => {
		// Structured reply payload renders as JSON, not dropped.
		const t = TM_COMMAND | TM_RESPONSE;
		const out = entryFor(
			msg( t, { name: 'dump_node', payload: { sink: 'x', counter: 3 } } )
		);
		expect( out ).not.toBeNull();
		expect( out.text ).toMatch( /"counter": 3/ );
		expect( out.text ).not.toContain( '[object Object]' );
	} );

	it( 'renders a structured TM_INFO value as JSON, not [object Object]', () => {
		const out = entryFor( msg( TM_INFO, { a: 1 } ) );
		expect( out.text ).not.toContain( '[object Object]' );
		expect( out.text ).toMatch( /"a": 1/ );
	} );

	it( 'renders a nullish TM_INFO value as an empty recv entry', () => {
		expect( entryFor( msg( TM_INFO, null ) ) ).toEqual(
			expect.objectContaining( { kind: 'recv', text: '' } )
		);
	} );

	it( 'falls back to String() on a circular value instead of throwing', () => {
		const circular = {};
		circular.self = circular;
		expect( entryFor( msg( TM_STRUCT, circular ) ).text ).toBe(
			'[object Object]'
		);
	} );

	it( 'drops an unknown / zero type', () => {
		expect( transcriptFor( msg( 0, 'noflag' ) ) ).toEqual( [] );
	} );
} );

describe( 'debug headers (positional)', () => {
	it( 'level 1 pipe-joins combined type flags in the header', () => {
		const t = TM_COMMAND | TM_RESPONSE;
		expect(
			entryFor( msg( t, { name: 'ls', payload: 'out' } ), 1 ).text
		).toBe( 'TM_COMMAND | TM_RESPONSE from worker:' );
	} );

	it( 'level 1 renders an unknown type as a hex fallback', () => {
		expect( entryFor( msg( 0, 'noflag' ), 1 ).text ).toBe(
			'TM_UNKNOWN(0x0) from worker:'
		);
	} );

	// One labels table, shared with Node's drop audit: TM_UNTYPED is what
	// newMessage() stamps, so a copy that omits it mislabels the common case.
	it( 'level 1 labels a minted-but-never-typed message TM_UNTYPED', () => {
		expect( entryFor( msg( TM_UNTYPED, 'unstamped' ), 1 ).text ).toBe(
			'TM_UNTYPED from worker:'
		);
	} );

	it( 'level 2 renders the full envelope dump', () => {
		const m = newMessage();
		m[ TYPE ] = TM_INFO;
		m[ TIMESTAMP ] = 1700000000;
		m[ FROM ] = 'worker';
		m[ TO ] = 'x';
		m[ ID ] = '1:2';
		m[ KEY ] = 'k';
		m[ VALUE ] = 'payload';
		const out = entryFor( m, 2 ).text;
		expect( out ).toMatch( /^Message \{/ );
		expect( out ).toMatch( /type:\s+TM_INFO/ );
		expect( out ).toMatch( /from:\s+worker/ );
		expect( out ).toMatch( /to:\s+x/ );
		expect( out ).toMatch( /id:\s+1:2/ );
		expect( out ).toMatch( /key:\s+k/ );
		expect( out ).toMatch( /timestamp:\s+1700000000 \(2023-11-14/ );
		expect( out ).toMatch( /value:\s+payload/ );
	} );

	it( 'level 2 indents a multi-line value under the value column', () => {
		const out = entryFor( msg( TM_STRUCT, { a: 1 } ), 2 ).text;
		expect( out ).toMatch( /value: {5}\{\n {17}"a": 1\n {15}\}\n\}$/ );
	} );

	it( 'level 2 trims a value trailing newline so a single newline (no blank line) precedes the closing brace', () => {
		const m = newMessage();
		m[ TYPE ] = TM_BYTESTREAM;
		m[ VALUE ] = 'SEGMENT 1\n';
		const out = entryFor( m, 2 ).text;
		// The value sits directly above `}` — no whitespace-only wedge line.
		expect( out ).toMatch( /value:\s+SEGMENT 1\n}$/ );
		expect( out ).not.toMatch( /\n\s*\n}/ );
	} );
} );

describe( 'Dumper node — transcript', () => {
	it( 'renders a TM_BYTESTREAM into the transcript as recv', () => {
		const { dumper } = makeDumper();
		dumper.fill( msg( TM_BYTESTREAM, 'hello' ) );
		expect( dumper.transcript ).toEqual( [
			expect.objectContaining( { kind: 'recv', text: 'hello' } ),
		] );
	} );

	it( 'renders a dump_node structured reply as JSON, not [object Object]', () => {
		const { dumper } = makeDumper();
		const t = TM_COMMAND | TM_RESPONSE;
		dumper.fill(
			msg( t, { name: 'dump_node', payload: { sink: 'x', counter: 3 } } )
		);
		const entry = dumper.transcript[ 0 ];
		expect( entry.text ).toMatch( /"counter": 3/ );
		expect( entry.text ).not.toContain( '[object Object]' );
	} );

	it( 'drops TM_EOF silently', () => {
		const { dumper } = makeDumper();
		dumper.fill( msg( TM_EOF, '' ) );
		expect( dumper.transcript ?? [] ).toHaveLength( 0 );
	} );

	it( 'routes TM_ERROR to an error transcript entry', () => {
		const { dumper } = makeDumper();
		dumper.fill( msg( TM_ERROR, 'boom' ) );
		expect( dumper.transcript ).toEqual( [
			expect.objectContaining( { kind: 'error', text: 'boom' } ),
		] );
	} );

	it( 'strips trailing newlines from rendered transcript text', () => {
		const { dumper } = makeDumper();
		dumper.fill( msg( TM_BYTESTREAM, 'line\n\n' ) );
		expect( dumper.transcript[ 0 ].text ).toBe( 'line' );
	} );

	it( 'each transcript update emits a fresh array (so useNodeField re-renders)', () => {
		const { dumper } = makeDumper();
		dumper.fill( msg( TM_BYTESTREAM, 'a' ) );
		const first = dumper.transcript;
		dumper.fill( msg( TM_BYTESTREAM, 'b' ) );
		const second = dumper.transcript;
		expect( second ).not.toBe( first );
		expect( second.map( ( e ) => e.text ) ).toEqual( [ 'a', 'b' ] );
	} );

	it( 'caps the transcript at TRANSCRIPT_MAX entries', () => {
		const { dumper } = makeDumper();
		for ( let i = 0; i < TRANSCRIPT_MAX + 50; i++ ) {
			dumper.fill( msg( TM_BYTESTREAM, `msg-${ i }` ) );
		}
		const t = dumper.transcript;
		expect( t ).toHaveLength( TRANSCRIPT_MAX );
		expect( t[ 0 ].text ).toBe( 'msg-50' );
		expect( t[ TRANSCRIPT_MAX - 1 ].text ).toBe(
			`msg-${ TRANSCRIPT_MAX + 49 }`
		);
	} );

	it( 'announces `transcript` with no payload; the field holds the array', () => {
		const { dumper } = makeDumper();
		const heard = [];
		dumper.register( 'transcript', 'probe-9931', ( payload ) =>
			heard.push( [ payload, dumper.transcript ] )
		);
		dumper.fill( msg( TM_BYTESTREAM, 't-9931' ) );
		expect( heard ).toHaveLength( 1 );
		expect( heard[ 0 ][ 0 ] ).toBe( '' );
		expect( heard[ 0 ][ 1 ][ 0 ].text ).toBe( 't-9931' );
		expect( dumper.setStateCache.transcript ).toBeUndefined();
	} );

	it( 'dumpNode omits the transcript and its ring, keeps the bridge', () => {
		const { dumper } = makeDumper();
		dumper.fill( msg( TM_BYTESTREAM, 't-9931' ) );
		const dump = dumper.dumpNode();
		expect( dump ).not.toHaveProperty( 'transcript' );
		expect( dump ).not.toHaveProperty( '_ring' );
		expect( dump ).toHaveProperty( 'registrations' );
		expect( dump ).toHaveProperty( 'setStateCache' );
	} );

	it( 'works as a real sink target (router → dumper.fill)', () => {
		const { dumper } = makeDumper();
		const router = new Node();
		router.sink = dumper;
		router.fill( msg( TM_BYTESTREAM, 'via-sink' ) );
		expect( dumper.transcript[ 0 ].text ).toBe( 'via-sink' );
	} );
} );

describe( 'Dumper node — debug levels', () => {
	it( 'level 1 injects a header line before the curated render', () => {
		const { dumper } = makeDumper( 1 );
		dumper.fill( msg( TM_BYTESTREAM, 'hi' ) );
		const t = dumper.transcript;
		expect( t[ 0 ] ).toEqual(
			expect.objectContaining( {
				kind: 'info',
				text: 'TM_BYTESTREAM from worker:',
			} )
		);
		expect( t[ 1 ] ).toEqual(
			expect.objectContaining( { kind: 'recv', text: 'hi' } )
		);
	} );

	it( 'level 2 replaces the render with a full envelope dump', () => {
		const { dumper } = makeDumper( 2 );
		dumper.fill( msg( TM_BYTESTREAM, 'hi' ) );
		const t = dumper.transcript;
		expect( t ).toHaveLength( 1 );
		expect( t[ 0 ].kind ).toBe( 'info' );
		expect( t[ 0 ].text ).toMatch( /^Message \{/ );
	} );

	it( 'setDebugLevel() moves the ref AND publishes it as node state', () => {
		const ref = { current: 0 };
		const dumper = new DumperNode();
		dumper.debugLevelRef = ref;
		dumper.setDebugLevel( 2 );
		expect( ref.current ).toBe( 2 );
		expect( dumper.setStateCache.debug_level ).toBe( 2 );
	} );

	it( 'debug_ui starts off, and setDebugUi() publishes it as node state', () => {
		const dumper = new DumperNode();
		expect( dumper.debugUi ).toBe( false );
		dumper.setDebugUi( true );
		expect( dumper.debugUi ).toBe( true );
		expect( dumper.setStateCache.debug_ui ).toBe( 1 );
		dumper.setDebugUi( false );
		expect( dumper.setStateCache.debug_ui ).toBe( 0 );
	} );

	it( 'appendUi() appends only while debug_ui is on', () => {
		const dumper = new DumperNode();
		dumper.appendUi( { kind: 'sent', text: 'hidden-707' } );
		dumper.setDebugUi( true );
		dumper.appendUi( { kind: 'sent', text: 'shown-808' } );
		expect( dumper.transcript.map( ( e ) => e.text ) ).toEqual( [
			'shown-808',
		] );
	} );

	it( 'level 1 still surfaces a TM_EOF arrival as a header even though the curated render drops it', () => {
		const { dumper } = makeDumper( 1 );
		dumper.fill( msg( TM_EOF, '' ) );
		const t = dumper.transcript;
		expect( t ).toHaveLength( 1 );
		expect( t[ 0 ].text ).toBe( 'TM_EOF from worker:' );
	} );
} );

describe( 'Dumper node — append / clear', () => {
	it( 'append() adds a caller-supplied entry (REPL echo) to the same buffer', () => {
		const { dumper } = makeDumper();
		dumper.fill( msg( TM_BYTESTREAM, 'recv-line' ) );
		dumper.append( { kind: 'sent', text: 'ls' } );
		expect( dumper.transcript.map( ( e ) => e.kind ) ).toEqual( [
			'recv',
			'sent',
		] );
	} );

	it( 'append() entries each carry a unique key', () => {
		const { dumper } = makeDumper();
		dumper.append( { kind: 'sent', text: 'a' } );
		dumper.append( { kind: 'sent', text: 'b' } );
		const [ a, b ] = dumper.transcript;
		expect( a.key ).toBeTruthy();
		expect( b.key ).toBeTruthy();
		expect( a.key ).not.toBe( b.key );
	} );

	it( 'stamps every pushed entry with a ts (epoch seconds) for the timeline', () => {
		const nowMs = 1_777_123_456_000;
		const spy = jest.spyOn( Date, 'now' ).mockReturnValue( nowMs );
		try {
			const { dumper } = makeDumper();
			dumper.fill( msg( TM_BYTESTREAM, 'traced' ) );
			dumper.append( { kind: 'sent', text: 'ls' } );
			const [ recv, sent ] = dumper.transcript;
			expect( recv.ts ).toBe( nowMs / 1000 );
			expect( sent.ts ).toBe( nowMs / 1000 );
		} finally {
			spy.mockRestore();
		}
	} );

	it( 'appendText() turns a written chunk into one recv entry per line', () => {
		const { dumper } = makeDumper();
		dumper.appendText( 'alpha\nbravo\n' );
		expect( dumper.transcript ).toEqual( [
			expect.objectContaining( { kind: 'recv', text: 'alpha' } ),
			expect.objectContaining( { kind: 'recv', text: 'bravo' } ),
		] );
	} );

	it( 'appendText() keeps a chunk with no trailing newline', () => {
		const { dumper } = makeDumper();
		dumper.appendText( 'no-newline' );
		expect( dumper.transcript.map( ( e ) => e.text ) ).toEqual( [
			'no-newline',
		] );
	} );

	it( 'appendText() ignores an empty write', () => {
		const { dumper } = makeDumper();
		dumper.appendText( '' );
		expect( dumper.transcript ?? [] ).toEqual( [] );
	} );

	it( 'clear() empties the transcript and emits a fresh empty array', () => {
		const { dumper } = makeDumper();
		dumper.append( { kind: 'sent', text: 'a' } );
		dumper.clear();
		expect( dumper.transcript ).toEqual( [] );
	} );

	it( 'restore() seeds a persisted transcript, notifies, and appends build on it [87]', () => {
		const { dumper } = makeDumper();
		dumper.restore( [
			{ kind: 'sent', text: 'a' },
			{ kind: 'recv', text: 'b' },
		] );
		expect( dumper.transcript ).toHaveLength( 2 );
		expect( dumper.transcript[ 1 ].text ).toBe( 'b' );
		// A later append builds on the restored transcript, not a fresh one.
		dumper.append( { kind: 'sent', text: 'c' } );
		expect( dumper.transcript.map( ( e ) => e.text ) ).toEqual( [
			'a',
			'b',
			'c',
		] );
	} );

	it( 'restore() drops a stored entry that is not a transcript line', () => {
		const { dumper } = makeDumper();
		dumper.restore( [
			'kestrel',
			null,
			{ kind: 'recv' },
			{ kind: 'recv', text: 'osprey 4417', prompt: { bad: 1 } },
			{ kind: 'recv', text: 'tern 5120', ts: 'yesterday' },
			{
				kind: 'sent',
				text: 'heron 2291',
				ts: 1700000123,
				key: 'k-heron',
			},
		] );
		expect( dumper.transcript ).toEqual( [
			{
				kind: 'sent',
				text: 'heron 2291',
				ts: 1700000123,
				key: 'k-heron',
			},
		] );
	} );

	it( 'restore() stamps a stored line that carries no key', () => {
		const { dumper } = makeDumper();
		dumper.restore( [
			{ kind: 'recv', text: 'plover 3318', ts: 1700000456 },
		] );
		const [ entry ] = dumper.transcript;
		expect( entry.text ).toBe( 'plover 3318' );
		expect( entry.ts ).toBe( 1700000456 );
		expect( typeof entry.key ).toBe( 'string' );
		expect( entry.key ).not.toBe( '' );
	} );

	it( 'restore() caps a too-long persisted transcript to TRANSCRIPT_MAX [87]', () => {
		const { dumper } = makeDumper();
		const huge = Array.from(
			{ length: TRANSCRIPT_MAX + 25 },
			( _, i ) => ( {
				kind: 'recv',
				text: `n${ i }`,
			} )
		);
		dumper.restore( huge );
		expect( dumper.transcript ).toHaveLength( TRANSCRIPT_MAX );
		expect( dumper.transcript[ TRANSCRIPT_MAX - 1 ].text ).toBe(
			`n${ TRANSCRIPT_MAX + 24 }`
		);
	} );
} );

describe( 'Dumper — flood coalescing (connected-to-firehose crash fix)', () => {
	// A manual scheduler: capture the flush callback instead of running it, so
	// the test controls exactly when (if) a publish happens.
	function manualDumper() {
		const debugLevelRef = { current: 0 };
		const dumper = new DumperNode();
		dumper.debugLevelRef = debugLevelRef;
		let pending = null;
		dumper._schedule = ( cb ) => {
			pending = cb;
			return 1;
		};
		dumper._cancelSchedule = () => {
			pending = null;
		};
		return {
			dumper,
			flush: () => pending && pending(),
			pending: () => pending,
		};
	}

	it( 'coalesces 50k stream messages into ONE throttled publish, not one per message', () => {
		const { dumper, flush, pending } = manualDumper();
		let renders = 0;
		dumper.register( 'transcript', 'test/counter', () => {
			renders++;
			return true;
		} );
		renders = 0;
		for ( let i = 0; i < 50000; i++ ) {
			dumper.fill( msg( TM_BYTESTREAM, `line-${ i }` ) );
		}
		// No per-message React render / localStorage write: nothing published yet.
		expect( renders ).toBe( 0 );
		// Exactly one flush is queued regardless of message count.
		expect( pending() ).toBeInstanceOf( Function );
		flush();
		expect( renders ).toBe( 1 );
	} );

	it( 'keeps the transcript bounded under a 50k flood', () => {
		const { dumper, flush } = manualDumper();
		for ( let i = 0; i < 50000; i++ ) {
			dumper.fill( msg( TM_BYTESTREAM, `line-${ i }` ) );
		}
		flush();
		expect( dumper.transcript.length ).toBeLessThanOrEqual(
			TRANSCRIPT_MAX + 1
		);
	} );

	it( 'surfaces a rate-limited drop notice counting the flooded lines', () => {
		const { dumper, flush } = manualDumper();
		const total = 50000;
		for ( let i = 0; i < total; i++ ) {
			dumper.fill( msg( TM_BYTESTREAM, `line-${ i }` ) );
		}
		flush();
		const t = dumper.transcript;
		const notice = t[ t.length - 1 ];
		expect( notice.kind ).toBe( 'info' );
		expect( notice.text ).toMatch(
			new RegExp( String( total - TRANSCRIPT_MAX ) )
		);
	} );

	it( 'defers the publish to the animation-frame scheduler by default', async () => {
		const dumper = new DumperNode();
		let renders = 0;
		dumper.register( 'transcript', 'test/raf', () => {
			renders++;
			return true;
		} );
		dumper.fill( msg( TM_BYTESTREAM, 'frame' ) );
		// Deferred: not published synchronously in the fill() call.
		expect( renders ).toBe( 0 );
		await new Promise( ( resolve ) =>
			requestAnimationFrame( () => resolve() )
		);
		expect( renders ).toBe( 1 );
		expect( dumper.transcript[ 0 ].text ).toBe( 'frame' );
	} );

	it( 'cancels a pending publish on removeNode (no post-teardown flush)', () => {
		const { dumper, flush } = manualDumper();
		dumper.fill( msg( TM_BYTESTREAM, 'pending' ) );
		dumper.removeNode();
		// After teardown, running the captured callback must be a no-op.
		expect( () => flush() ).not.toThrow();
	} );
} );

describe( 'Dumper — no-arg ctor + public-property dep', () => {
	it( 'constructs with no args; debugLevelRef defaults to a safe ref', () => {
		const dumper = new DumperNode();
		expect( dumper.debugLevelRef ).toBeDefined();
		expect( dumper.debugLevelRef.current ).toBe( 0 );
	} );

	it( 'has an empty arguments schema (deps are programmatic, not config)', () => {
		const schema = DumperNode.nodeSchema();
		expect( schema.arguments ).toEqual( [] );
	} );

	it( 'declares has_target:false (the _output terminal never forwards)', () => {
		expect( DumperNode.nodeSchema().has_target ).toBe( false );
	} );

	it( 'accepts the debugLevelRef as a public property after construction', () => {
		const dumper = new DumperNode();
		dumper._schedule = ( cb ) => cb();
		const debugLevelRef = { current: 2 };
		dumper.debugLevelRef = debugLevelRef;
		// Level 2 replaces the curated render with the full envelope dump.
		dumper.fill( msg( TM_BYTESTREAM, 'hi' ) );
		const t = dumper.transcript;
		expect( t ).toHaveLength( 1 );
		expect( t[ 0 ].text ).toMatch( /^Message \{/ );
	} );

	it( 'still renders the transcript without a debugLevelRef', () => {
		const dumper = new DumperNode();
		dumper._schedule = ( cb ) => cb();
		dumper.fill( msg( TM_BYTESTREAM, 'hello' ) );
		expect( dumper.transcript[ 0 ] ).toEqual(
			expect.objectContaining( { kind: 'recv', text: 'hello' } )
		);
	} );
} );

describe( 'formatMessageEnvelope', () => {
	const envelopeAt = ( ts ) => {
		const m = newMessage();
		m[ TYPE ] = TM_INFO;
		m[ TIMESTAMP ] = ts;
		m[ VALUE ] = 'heads up';
		return formatMessageEnvelope( m );
	};

	it( 'dates a TIMESTAMP that names a real instant', () => {
		expect( envelopeAt( 1700000123 ) ).toContain(
			'timestamp: 1700000123 (2023-11-14 22:15:23 UTC)'
		);
	} );

	it.each( [ 1e13, 'abc' ] )(
		'renders the TIMESTAMP %s raw when it does not make a date',
		( ts ) => {
			expect( envelopeAt( ts ) ).toContain( `timestamp: ${ ts }\n` );
		}
	);
} );
