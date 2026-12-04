import { render, renderHook, act } from '@testing-library/react';
import { StrictMode } from '@wordpress/element';
import { Core } from '../../runtime/core';
import { mountExospine } from '../../runtime/exospine';
import names from '../../runtime/reserved-node-names.json';
import { ShellNode } from '../../runtime/shell-node';
import { CommandInterpreterNode } from '../../runtime/command-interpreter-node';
import {
	FORCE_POLLER,
	useForceRows,
} from '../../topology-console/hooks/useForceRows';
import { useDebugRepl } from '../useDebugRepl';

// Build a Shell like DebugOverlay does: empty cwd, sinks into the page CI.
function makeShell() {
	const shell = new ShellNode();
	shell.path = '';
	shell.sink = Core.node( names.COMMAND_INTERPRETER );
	return shell;
}

describe( 'useDebugRepl', () => {
	beforeEach( () => {
		Core.reset();
		window.localStorage.clear();
	} );

	it( 'restores the transcript, and neither debug_level nor debug_state', () => {
		window.localStorage.setItem(
			'newspack-nodes:console:debug-level',
			'2'
		);
		window.localStorage.setItem(
			'newspack-nodes:console:debug-state',
			'1'
		);
		window.localStorage.setItem(
			'newspack-nodes:console:transcript',
			JSON.stringify( [ { kind: 'recv', text: 'old line' } ] )
		);
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );

		// Recent transcript restored into the displayed mirror.
		expect( result.current.transcript.map( ( e ) => e.text ) ).toContain(
			'old line'
		);
		// Levels an older build stored start at 0 on a reload.
		expect( Core.node( names.COMMAND_INTERPRETER ).debugState ).toBe( 0 );
		expect( result.current.debugLevel ).toBe( 0 );
		teardown();
	} );

	/**
	 * `_output` exists only while the console is open, so `_http` aims at the
	 * black hole the rest of the time. Aiming at `_output` unconditionally
	 * stamps an unaddressed server reply for a node that is not registered, and
	 * the miss bounces NOT_AVAILABLE at a graph with nowhere to put it.
	 */
	it( 'aims _http at _output while open and back at _null on teardown', () => {
		const { teardown } = mountExospine();
		expect( Core.node( names.HTTP ).target ).toBe( names.NULL );

		const shell = makeShell();
		const { unmount } = renderHook( () => useDebugRepl( true, shell ) );
		expect( Core.node( names.HTTP ).target ).toBe( names.OUTPUT );

		unmount();
		expect( Core.node( names.HTTP ).target ).toBe( names.NULL );
		teardown();
	} );

	it( 'restores debug_ui from localStorage and persists each toggle', () => {
		window.localStorage.setItem( 'newspack-nodes:console:debug-ui', '1' );
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );

		expect( Core.node( names.OUTPUT ).debugUi ).toBe( true );
		act( () => result.current.sendLine( 'debug_ui' ) );
		expect(
			window.localStorage.getItem( 'newspack-nodes:console:debug-ui' )
		).toBe( '0' );
		teardown();
	} );

	it( 'exposes a reactive debugLevel that tracks debug_level dispatch (the Verbose toggle reads it)', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );

		// Seeds from localStorage (empty → 0).
		expect( result.current.debugLevel ).toBe( 0 );
		// An explicit set to 2 (the Verbose toggle's command) is observable.
		act( () => result.current.sendLine( 'debug_level 2' ) );
		expect( result.current.debugLevel ).toBe( 2 );
		act( () => result.current.sendLine( 'debug_level 0' ) );
		expect( result.current.debugLevel ).toBe( 0 );
		teardown();
	} );

	it( 'persists the transcript as it changes [87]', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );

		act( () => result.current.append( { kind: 'info', text: 'hello' } ) );
		const saved = JSON.parse(
			window.localStorage.getItem( 'newspack-nodes:console:transcript' )
		);
		expect( saved.map( ( e ) => e.text ) ).toContain( 'hello' );
		teardown();
	} );

	it( 'ready is false when inactive', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( false, shell ) );
		expect( result.current.ready ).toBe( false );
		teardown();
	} );

	it( 'ready becomes true once the mount effect registers the infra nodes', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );
		// After commit-phase effect mounts _output/_completion/_metadata/_cwd.
		expect( Core.node( names.OUTPUT ) ).not.toBeNull();
		expect( result.current.ready ).toBe( true );
		teardown();
	} );

	it( 'ready flips back to false when the panel goes inactive (infra torn down)', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result, rerender } = renderHook(
			( { active } ) => useDebugRepl( active, shell ),
			{ initialProps: { active: true } }
		);
		expect( result.current.ready ).toBe( true );
		rerender( { active: false } );
		expect( result.current.ready ).toBe( false );
		teardown();
	} );

	it( 'surfaces the Dumper node as the transcript source of truth', () => {
		// Characterisation: the read is useNodeField over the Dumper's own
		// `transcript` field, as the console reads it. This pins WHERE it
		// comes from.
		const shell = new ShellNode();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );

		const dumper = Core.node( names.OUTPUT );
		act( () => {
			dumper.restore( [ { text: 'quokka census 2026', kind: 'out' } ] );
		} );

		expect( result.current.transcript.map( ( e ) => e.text ) ).toEqual( [
			'quokka census 2026',
		] );
		// The React read is the node's field, so a fresh consumer mounting
		// later sees the same value with no replay.
		expect( result.current.transcript ).toBe( dumper.transcript );
	} );

	it( 'registers a transcript node on mount and unregisters on unmount', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { unmount } = renderHook( () => useDebugRepl( true, shell ) );
		expect( Core.node( names.OUTPUT ) ).not.toBeNull();
		unmount();
		expect( Core.node( names.OUTPUT ) ).toBeNull();
		teardown();
	} );

	it( 'sinks _stdout into the interpreter, as the station’s console does', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { unmount } = renderHook( () => useDebugRepl( true, shell ) );
		expect( Core.node( names.STDOUT ).sink ).toBe(
			Core.node( names.COMMAND_INTERPRETER )
		);
		unmount();
		teardown();
	} );

	it( 'does not register a transcript node when inactive', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		renderHook( () => useDebugRepl( false, shell ) );
		expect( Core.node( names.OUTPUT ) ).toBeNull();
		teardown();
	} );

	it( 'binds shell.sink to the _shell Tap at build time, before render — so dispatch never null-resolves', () => {
		// Build-before-render: the useState initializer binds shell.sink.
		const { teardown } = mountExospine();
		const shell = new ShellNode();
		shell.path = '';
		shell.sink = null; // unbound until the hook's build binds it
		const interpreter = Core.node( names.COMMAND_INTERPRETER );
		const fillSpy = jest.spyOn( interpreter, 'fill' );
		const { result } = renderHook( () => useDebugRepl( true, shell ) );
		// Bound during the build (render-phase), not in a post-render effect.
		expect( shell.sink ).toBeTruthy();
		act( () => result.current.sendLine( 'ls' ) );
		// The _shell Tap forwards to the interpreter, so its fill still runs.
		expect( fillSpy ).toHaveBeenCalled();
		teardown();
	} );

	it( 'survives StrictMode double-invoked initializer without a name collision', () => {
		// StrictMode double-invoke reuses infra, no name collision.
		const { teardown } = mountExospine();
		const shell = makeShell();
		expect( () => {
			renderHook( () => useDebugRepl( true, shell ), {
				wrapper: StrictMode,
			} );
		} ).not.toThrow();
		expect( Core.node( names.OUTPUT ) ).not.toBeNull();
		teardown();
	} );

	it( 'rebuilds its infra nodes on a graphGeneration bump (overlay half of Reset Graph)', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		renderHook( () => useDebugRepl( true, shell ) );
		const firstOutput = Core.node( names.OUTPUT );
		const firstMetadata = Core.node( names.METADATA );
		expect( firstOutput ).not.toBeNull();

		act( () => Core.bumpGraphGeneration() );

		// Fresh instances, same names — rebuilt off the same signal.
		expect( Core.node( names.OUTPUT ) ).not.toBeNull();
		expect( Core.node( names.OUTPUT ) ).not.toBe( firstOutput );
		expect( Core.node( names.METADATA ) ).not.toBe( firstMetadata );
		teardown();
	} );

	it( 'unmount unregisters _metadata TIMER from the router (TimerNode self-manages)', () => {
		const { teardown } = mountExospine();
		const router = Core.node( names.ROUTER );
		const shell = makeShell();
		const { unmount } = renderHook( () => useDebugRepl( true, shell ) );
		// _metadata hitchhikes the router TIMER by name (set_timer()).
		expect( names.METADATA in router.registrations.TIMER ).toBe( true );

		unmount();

		// removeNode → stop_timer → unregister: a leak polls _metadata.
		expect( names.METADATA in router.registrations.TIMER ).toBe( false );
		teardown();
	} );

	it( 'after a bump, _metadata is still registered on the SAME router', () => {
		const { teardown } = mountExospine( () => {} );
		const shell = makeShell();
		renderHook( () => useDebugRepl( true, shell ) );
		const firstRouter = Core.node( names.ROUTER );
		expect( names.METADATA in firstRouter.registrations.TIMER ).toBe(
			true
		);

		act( () => Core.bumpGraphGeneration() );

		// @longform
		// A rebuild keeps the Router, so `_metadata` stays registered on it
		// and there is nothing to re-register onto.
		expect( Core.node( names.ROUTER ) ).toBe( firstRouter );
		expect( names.METADATA in firstRouter.registrations.TIMER ).toBe(
			true
		);
		teardown();
	} );

	it( 'sendLine echoes a non-empty input into the transcript', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );
		act( () => result.current.sendLine( 'help' ) );
		const transcript = result.current.transcript;
		const sentEntry = transcript.find( ( e ) => e.kind === 'sent' );
		expect( sentEntry ).toBeTruthy();
		expect( sentEntry.text ).toBe( 'help' );
		teardown();
	} );

	it( 'sendLine on an empty input is silent (no transcript entry)', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );
		act( () => result.current.sendLine( '' ) );
		expect( result.current.transcript ).toEqual( [] );
		teardown();
	} );

	it( 'sendLine `clear` empties the transcript', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );
		act( () => result.current.sendLine( 'help' ) );
		expect( result.current.transcript.length ).toBeGreaterThan( 0 );
		act( () => result.current.sendLine( 'clear' ) );
		expect( result.current.transcript ).toEqual( [] );
		teardown();
	} );

	it( 'sendLine `print hello world` appends a recv entry with that text', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );
		act( () => result.current.sendLine( 'print hello world' ) );
		const recv = result.current.transcript.find(
			( e ) => e.kind === 'recv'
		);
		expect( recv ).toBeTruthy();
		expect( recv.text ).toBe( 'hello world' );
		teardown();
	} );

	it( 'sendLine dispatches a Message into the local interpreter', () => {
		const { interpreter, teardown } = mountExospine();
		const shell = makeShell();
		const spy = jest.spyOn( interpreter, 'fill' );
		const { result } = renderHook( () => useDebugRepl( true, shell ) );
		// `help` is a bare command; Shell.parse returns a TM_COMMAND Message.
		act( () => result.current.sendLine( 'help' ) );
		expect( spy ).toHaveBeenCalled();
		teardown();
	} );

	it( 'sendLine of a wire command surfaces a stderr warning naming the dropped command’s verb when there is NO command interpreter', () => {
		// No Tap/interpreter → shell.sink null; surface via Core.stderr.
		mountExospine();
		const shell = new ShellNode();
		shell.path = '';
		shell.sink = null;
		const stderrSpy = jest.spyOn( Core, 'stderr' ).mockImplementation();
		// Remove both bind targets (keep _router for the metadata timer).
		Core.nodes.delete( names.CONSOLE_TAP );
		Core.nodes.delete( names.COMMAND_INTERPRETER );
		const { result } = renderHook( () => useDebugRepl( true, shell ) );
		act( () => result.current.sendLine( 'ls' ) );
		expect( stderrSpy ).toHaveBeenCalledTimes( 1 );
		expect( stderrSpy.mock.calls[ 0 ][ 0 ] ).toMatch(
			/no command interpreter/i
		);
		expect( stderrSpy.mock.calls[ 0 ][ 0 ] ).toMatch( /\bls\b/ );
		stderrSpy.mockRestore();
	} );

	it( 'invalid `debug_level` arg prints the usage instead of moving the dial', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );
		// Shell rejects out-of-range and prints the usage through `_stdout`.
		act( () => result.current.sendLine( 'debug_level 9' ) );
		const usage = result.current.transcript.find( ( e ) =>
			/^usage: debug_level/.test( e.text )
		);
		expect( usage ).toBeTruthy();
		teardown();
	} );

	it( 'sendLine `debug_level 2` sets the level and reports it', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );
		act( () => result.current.sendLine( 'debug_level 2' ) );
		const info = result.current.transcript.at( -1 );
		expect( info.kind ).toBe( 'recv' );
		expect( info.text ).toBe( 'debug_level: 2' );
		teardown();
	} );

	it( 'bare `debug_level` toggles 0 ↔ 1', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );
		act( () => result.current.sendLine( 'debug_level' ) );
		expect( result.current.transcript.at( -1 ).text ).toBe(
			'debug_level: 1'
		);
		act( () => result.current.sendLine( 'debug_level' ) );
		expect( result.current.transcript.at( -1 ).text ).toBe(
			'debug_level: 0'
		);
		teardown();
	} );

	it( 'sendLine `status` appends each status line as recv entries', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		shell.statusLines = [ 'connected', 'last seen 5s ago' ];
		const { result } = renderHook( () => useDebugRepl( true, shell ) );
		act( () => result.current.sendLine( 'status' ) );
		const recvs = result.current.transcript.filter(
			( e ) => e.kind === 'recv'
		);
		const texts = recvs.map( ( r ) => r.text );
		expect( texts ).toContain( 'connected' );
		expect( texts ).toContain( 'last seen 5s ago' );
		teardown();
	} );

	it( 'sendLine `show_parse` reports the current setting', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );
		act( () => result.current.sendLine( 'show_parse' ) );
		const info = result.current.transcript.at( -1 );
		expect( info.kind ).toBe( 'recv' );
		expect( info.text ).toMatch( /show_parse: (on|off)/ );
		teardown();
	} );

	it( 'setPath() programmatically sends a `cd` line and updates the cwd', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );
		expect( result.current.cwd ).toBe( '' );
		act( () => result.current.setPath( '_http' ) );
		expect( result.current.cwd ).toBe( '_http' );
		// _cwd indirection node's target should follow.
		expect( Core.node( names.CWD ).target ).toBe( '_http' );
		teardown();
	} );

	it( 'sendLine of multiple semicolon-separated statements dispatches each', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );
		act( () => result.current.sendLine( 'print one; print two' ) );
		const recvs = result.current.transcript
			.filter( ( e ) => e.kind === 'recv' )
			.map( ( e ) => e.text );
		expect( recvs ).toContain( 'one' );
		expect( recvs ).toContain( 'two' );
		teardown();
	} );

	it( 'when active flips to false, the hook tears down _output and the transcript empties', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result, rerender } = renderHook(
			( { active } ) => useDebugRepl( active, shell ),
			{ initialProps: { active: true } }
		);
		act( () => result.current.sendLine( 'help' ) );
		expect( result.current.transcript.length ).toBeGreaterThan( 0 );
		rerender( { active: false } );
		expect( Core.node( names.OUTPUT ) ).toBeNull();
		expect( result.current.transcript ).toEqual( [] );
		teardown();
	} );

	it( 'stores neither the trace level nor debug_level', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );

		// 3 and 2: levels no default or toggle would land on by accident.
		act( () => result.current.sendLine( 'trace * 3' ) );
		expect( Core.node( names.COMMAND_INTERPRETER ).debugState ).toBe( 3 );
		expect(
			window.localStorage.getItem( 'newspack-nodes:console:debug-state' )
		).toBeNull();
		// A traced `_output` would log the next line as DEBUG.
		act( () => result.current.sendLine( 'trace * 0' ) );
		act( () => result.current.sendLine( 'debug_level 2' ) );

		expect( result.current.debugLevel ).toBe( 2 );
		expect(
			window.localStorage.getItem( 'newspack-nodes:console:debug-level' )
		).toBeNull();
		teardown();
	} );

	/**
	 * The echoed command carries the prompt it was typed AT, so a transcript
	 * reads back as the session did. A hard-coded `/` would echo `/>` no
	 * matter where the shell was; the overlay passes its cwd, as the topology
	 * console, sharing this transcript shape, does.
	 */
	it( 'echoes each line with the prompt it was typed at, not a fixed root', () => {
		const { teardown } = mountExospine();
		const shell = makeShell();
		const { result } = renderHook( () => useDebugRepl( true, shell ) );

		act( () => result.current.sendLine( 'pwd' ) );
		shell.path = '_http';
		act( () => result.current.sendLine( 'pwd' ) );

		const sent = result.current.transcript.filter(
			( e ) => 'sent' === e.kind
		);
		expect( sent.map( ( e ) => e.prompt ) ).toEqual( [ '/', '/_http' ] );
		teardown();
	} );

	/**
	 * The name map is per bundle (ADR-16), so the overlay builds its nodes from
	 * the classes it holds and never from names another bundle may not map.
	 */
	it( 'builds its nodes in a bundle whose name map lacks them', () => {
		const map = CommandInterpreterNode.includeNodes;
		const held = { ...map };
		delete map.Completion;
		delete map.Metadata;
		delete map.Node;
		try {
			const { teardown } = mountExospine();
			const shell = makeShell();
			shell.path = 'gamma-7';
			renderHook( () => useDebugRepl( true, shell ) );
			expect( Core.node( names.COMPLETION ) ).not.toBeNull();
			expect( Core.node( names.CWD ).target ).toBe( 'gamma-7' );
			teardown();
		} finally {
			Object.assign( map, held );
		}
	} );
} );

// A canvas's own poller mounts beneath the overlay, so its effects run first.
describe( 'useDebugRepl — a poller beneath it', () => {
	const Canvas = () => {
		useForceRows( true, 'overlay|local' );
		return null;
	};
	const Overlay = ( { shell, shown } ) => {
		useDebugRepl( true, shell );
		return shown ? <Canvas /> : null;
	};

	it.each( [
		[ 'plainly', ( ui ) => ui ],
		[ 'in StrictMode', ( ui ) => <StrictMode>{ ui }</StrictMode> ],
	] )( 'survives a Reset Graph, mounted %s', async ( _, wrap ) => {
		Core.reset();
		// A page offers Reset Graph only while its backbone's owner rebuilds.
		const { teardown } = mountExospine( () => {} );
		const shell = makeShell();
		shell.path = names.OUTPUT;
		const { rerender } = render( wrap( <Overlay shell={ shell } /> ) );
		rerender( wrap( <Overlay shell={ shell } shown /> ) );
		// The tick a mount asks for runs before anything else happens.
		await act( async () => {} );
		const before = Core.node( names.CWD );
		await act( async () => {
			[ ...Core.nodes.values() ].forEach( ( n ) => n.removeNode() );
			Core.bumpGraphGeneration();
		} );
		const cwd = Core.node( names.CWD );
		expect( cwd ).not.toBe( before );
		expect( cwd.target ).toBe( names.OUTPUT );
		// It asked once `_cwd` stood; a miss would warn, and fail the test.
		expect( Core.node( FORCE_POLLER ).counter ).toBe( 1 );
		teardown();
	} );
} );
