import { CommandInterpreterNode } from '../command-interpreter-node';
import { Node } from '../node';
import { SchemaReflection } from '../schema-reflection';
import { Core } from '../core';
import { RouterNode } from '../router-node';
import { TimerNode } from '../timer-node';
import { SseInNode } from '../sse-in-node';
import {
	TYPE,
	FROM,
	TO,
	ID,
	KEY,
	VALUE,
	LOCAL,
	TM_COMMAND,
	TM_RESPONSE,
	TM_ERROR,
	TM_PING,
	TM_EOF,
	TM_NOREPLY,
	TM_BYTESTREAM,
	newMessage,
} from '../message';

beforeEach( () => {
	Core.reset();
	RouterNode.profiles( null ); // profiling is static process state; clear per test
} );

// The one door (ADR-1): a typed line rides into the Shell in a TM_BYTESTREAM.
function typeLine( shell, line ) {
	const m = newMessage();
	m[ TYPE ] = TM_BYTESTREAM;
	m[ VALUE ] = line;
	shell.fill( m );
}

test( 'keystone: a quoted multi-word Shell arg survives as ONE token to the command handler', () => {
	// eslint-disable-next-line global-require
	const { ShellNode } = require( '../shell-node' );

	const interpreter = new CommandInterpreterNode();
	interpreter.name = '_command_interpreter';
	interpreter.sink = { fill: () => {} };
	let received = null;
	interpreter.commands( {
		verb: ( self, args ) => {
			received = args;
			return 'ok';
		},
	} );

	const shell = new ShellNode();
	shell.sink = interpreter;
	// Bare-command form: TO is the (empty) cwd, so this interpreter interprets it.
	// The quoted `a b` is ONE token; `--flag` a bare flag; `c` a positional.
	typeLine( shell, "verb 'a b' c --flag" );

	expect( received ).toEqual( [ 'a b', 'c', '--flag' ] );

	// The `cmd <path> <verb>` form slices tokens[2:] into the envelope array.
	const captured = [];
	const shell2 = new ShellNode();
	shell2.sink = { fill: ( m ) => captured.push( m ) };
	typeLine( shell2, "cmd x verb 'a b' c" );
	expect( captured[ 0 ][ VALUE ] ).toMatchObject( {
		name: 'verb',
		arguments: [ 'a b', 'c' ],
	} );
} );

test( 'non-TM_COMMAND message passes straight through to sink', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );

	const interpreter = new CommandInterpreterNode();
	interpreter.sink = sink;
	interpreter.commands( {} );

	const m = newMessage();
	m[ VALUE ] = 'pass';
	interpreter.fill( m );
	expect( got ).toHaveLength( 1 );
} );

test( 'TM_COMMAND with non-empty TO is forwarded to sink (in transit)', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );

	const interpreter = new CommandInterpreterNode();
	interpreter.sink = sink;
	interpreter.commands( {} );

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND;
	m[ TO ] = 'downstream';
	interpreter.fill( m );
	expect( got ).toHaveLength( 1 );
} );

test( 'TM_COMMAND with empty TO dispatches the named command', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );

	const interpreter = new CommandInterpreterNode();
	interpreter.name = 'test_interpreter';
	interpreter.sink = sink;
	interpreter.commands( {
		echo: ( self, args ) => `echoed: ${ args.join( ' ' ) }`,
	} );

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND;
	m[ FROM ] = 'caller';
	m[ ID ] = 'cmd-1';
	m[ KEY ] = 'gui:typed';
	// VALUE carries the command object directly — no inner JSON layer.
	m[ VALUE ] = {
		name: 'echo',
		arguments: [ 'hi' ],
	};
	m[ LOCAL ] = true; // in-process command — carries the provenance taint
	interpreter.fill( m );

	expect( got ).toHaveLength( 1 );
	expect( got[ 0 ][ TYPE ] & TM_RESPONSE ).toBeTruthy();
	expect( got[ 0 ][ TO ] ).toBe( 'caller' );
	expect( got[ 0 ][ ID ] ).toBe( 'cmd-1' );
	expect( got[ 0 ][ KEY ] ).toBe( 'gui:typed' );
	// Response VALUE is the { name, arguments, payload } object, not JSON.
	expect( got[ 0 ][ VALUE ] ).toMatchObject( {
		name: 'echo',
		arguments: [ 'hi' ],
		// Newline-terminated like every string reply — see below.
		payload: 'echoed: hi\n',
	} );
} );

test( 'move_node renames a node in the registry', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );
	const interpreter = new CommandInterpreterNode();
	interpreter.name = 'move_probe';
	interpreter.sink = sink;
	interpreter.makeNode( 'Echo', 'wombat-before' );

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND;
	m[ FROM ] = 'caller';
	m[ VALUE ] = {
		name: 'move_node',
		arguments: [ 'wombat-before', 'wombat-after' ],
	};
	m[ LOCAL ] = true;
	interpreter.fill( m );

	expect( Core.node( 'wombat-before' ) ).toBeNull();
	expect( Core.node( 'wombat-after' ) ).not.toBeNull();
} );

test( 'move_node without both names returns usage', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );
	const interpreter = new CommandInterpreterNode();
	interpreter.name = 'move_usage_probe';
	interpreter.sink = sink;

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND;
	m[ FROM ] = 'caller';
	m[ VALUE ] = { name: 'mv', arguments: [ 'only-one' ] };
	m[ LOCAL ] = true;
	interpreter.fill( m );

	expect( got[ 0 ][ VALUE ].payload ).toContain( 'usage: move_node' );
} );

// A bundle's class map is its own static, so a name only resolves in the bundle
// that registered it. Anything holding the class already — a hook building its
// own graph — hands it over and needs no registry at all.
describe( 'makeNode with a class', () => {
	it( 'constructs from a class, with no name registration anywhere', () => {
		const interpreter = new CommandInterpreterNode();
		interpreter.name = '_command_interpreter';
		class UnregisteredView extends Node {}
		const node = interpreter.makeNode( UnregisteredView, 'ad-hoc:view' );
		expect( node ).toBeInstanceOf( UnregisteredView );
		expect( Core.node( 'ad-hoc:view' ) ).toBe( node );
		expect( node.sink ).toBe( interpreter );
		expect(
			CommandInterpreterNode.resolveClass( 'UnregisteredView' )
		).toBeFalsy();
	} );
} );

// A node's :config binds a command's declared args before its handler runs, as
// PHP's dispatch() does (ADR-25), and is renamed with its patron.
describe( 'a wired :config', () => {
	class PerchSpyNode extends Node {
		static nodeSchema() {
			return {
				commands: [
					{
						name: 'perch',
						args: [
							{ name: 'bird', type: 'string', required: true },
							{ name: 'branch', type: 'string', required: false },
						],
						handler: ( config, args ) => {
							config.patron.heard = args;
							return 'ok';
						},
					},
					{
						name: 'preen',
						handler: ( config, args ) => {
							config.patron.heard = args;
							return 'ok';
						},
					},
				],
			};
		}
	}

	it( 'hands a handler its declared args bound by name', () => {
		const node = new CommandInterpreterNode().makeNode(
			PerchSpyNode,
			'osprey-perch-41'
		);

		node.interpreter.dispatch( 'perch', [ '--branch=oak-7', 'kite-3' ] );

		expect( node.heard ).toEqual( { bird: 'kite-3', branch: 'oak-7' } );
	} );

	it( 'binds a command message’s args before the handler runs', () => {
		const node = new CommandInterpreterNode().makeNode(
			PerchSpyNode,
			'osprey-perch-42'
		);
		const m = newMessage();
		m[ TYPE ] = TM_COMMAND | TM_NOREPLY;
		m[ LOCAL ] = true;
		m[ VALUE ] = { name: 'perch', arguments: [ 'heron-9' ] };

		node.interpreter.fill( m );

		expect( node.heard ).toEqual( { bird: 'heron-9', branch: null } );
	} );

	it( 'refuses a declared command’s tokens the binder refuses', () => {
		const node = new CommandInterpreterNode().makeNode(
			PerchSpyNode,
			'osprey-perch-43'
		);

		expect( () => node.interpreter.dispatch( 'perch', [] ) ).toThrow(
			'missing required argument: bird'
		);
	} );

	it( 'hands a command declaring no args its tokens', () => {
		const node = new CommandInterpreterNode().makeNode(
			PerchSpyNode,
			'osprey-perch-44'
		);

		node.interpreter.dispatch( 'preen', [ 'wing', 'tail' ] );

		expect( node.heard ).toEqual( [ 'wing', 'tail' ] );
	} );

	it( 'follows its patron’s rename, freeing the old name', () => {
		const interpreter = new CommandInterpreterNode();
		const node = interpreter.makeNode( PerchSpyNode, 'tern-perch-51' );

		node.name = 'tern-perch-52';

		expect( Core.node( 'tern-perch-52:config' ) ).toBe( node.interpreter );
		expect( Core.node( 'tern-perch-51:config' ) ).toBeNull();
		expect( interpreter.makeNode( PerchSpyNode, 'tern-perch-51' ) ).toBe(
			Core.node( 'tern-perch-51' )
		);
	} );

	it( 'refuses a rename whose :config name is taken, renaming nothing', () => {
		const interpreter = new CommandInterpreterNode();
		const node = interpreter.makeNode( PerchSpyNode, 'tern-perch-61' );
		interpreter.makeNode( Node, 'tern-perch-62:config' );

		expect( () => {
			node.name = 'tern-perch-62';
		} ).toThrow( 'node name collision: tern-perch-62:config' );
		expect( Core.node( 'tern-perch-61' ) ).toBe( node );
		expect( Core.node( 'tern-perch-61:config' ) ).toBe( node.interpreter );
	} );
} );

describe( 'a refusal replies TM_ERROR', () => {
	// A machine consumer must tell refusal from success without parsing English.
	it.each( [
		[
			'connect_node',
			[ 'zeppelin-ghost', 'quokka' ],
			'unknown node: zeppelin-ghost',
		],
		[ 'set_sink', [ 'zeppelin-ghost', 'quokka' ], 'unknown node' ],
		[
			'register',
			[],
			'usage: register <source name> <target name> <event>',
		],
		[ 'help', [ 'zeppelin-verb' ], 'no such topic: "zeppelin-verb"' ],
		[
			'make_node',
			[ 'Zeppelin_Ghost', 'quokka' ],
			'unknown class: Zeppelin_Ghost',
		],
	] )( '%s', ( verb, args, expected ) => {
		const got = [];
		const interpreter = new CommandInterpreterNode();
		interpreter.name = 'refusal_probe';
		interpreter.sink = { fill: ( m ) => got.push( [ ...m ] ) };

		const m = newMessage();
		m[ TYPE ] = TM_COMMAND;
		m[ FROM ] = 'caller';
		m[ VALUE ] = { name: verb, arguments: args };
		m[ LOCAL ] = true;
		interpreter.fill( m );

		expect( got[ 0 ][ TYPE ] ).toBe( TM_COMMAND | TM_ERROR );
		expect( got[ 0 ][ VALUE ].payload ).toBe( `${ expected }\n` );
	} );
} );

test( 'a string reply is newline-terminated, and not doubly so', () => {
	// A handler that forgets its terminator leaves the REPL printing the next
	// prompt on the same line. Normalized once, in _respond.
	const cases = [
		[ 'no terminator here', 'no terminator here\n' ],
		[ 'already there\n', 'already there\n' ],
	];
	cases.forEach( ( [ returned, expected ], i ) => {
		const sink = new Node();
		const got = [];
		sink.fill = ( m ) => got.push( [ ...m ] );
		const interpreter = new CommandInterpreterNode();
		interpreter.name = `terminator_probe_${ i }`;
		interpreter.sink = sink;
		interpreter.commands( { probe: () => returned } );

		const m = newMessage();
		m[ TYPE ] = TM_COMMAND;
		m[ FROM ] = 'caller';
		m[ VALUE ] = { name: 'probe', arguments: [] };
		m[ LOCAL ] = true;
		interpreter.fill( m );

		expect( got[ 0 ][ VALUE ].payload ).toBe( expected );
	} );
} );

test( 'command throwing returns TM_COMMAND|TM_ERROR with the message', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );

	const interpreter = new CommandInterpreterNode();
	interpreter.name = 'test_interpreter';
	interpreter.sink = sink;
	interpreter.commands( {
		bad: () => {
			throw new Error( 'boom' );
		},
	} );

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND;
	m[ FROM ] = 'caller';
	m[ ID ] = 'cmd-2';
	m[ VALUE ] = {
		name: 'bad',
		arguments: '',
	};
	m[ LOCAL ] = true;
	interpreter.fill( m );

	expect( got ).toHaveLength( 1 );
	expect( got[ 0 ][ TYPE ] & TM_ERROR ).toBeTruthy();
	// Newline-terminated, as PHP's interpret() sends it — the REPL prints the
	// payload verbatim, so a bare message runs into the next prompt.
	expect( got[ 0 ][ VALUE ].payload ).toBe( 'boom\n' );
} );

test( 'a command throwing a bare string replies with that string', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );

	const interpreter = new CommandInterpreterNode();
	interpreter.name = 'test_interpreter';
	interpreter.sink = sink;
	interpreter.commands( {
		bad: () => {
			// eslint-disable-next-line no-throw-literal -- the case under test
			throw 'kestrel refused 4417';
		},
	} );

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND;
	m[ FROM ] = 'caller';
	m[ VALUE ] = { name: 'bad', arguments: [] };
	m[ LOCAL ] = true;
	interpreter.fill( m );

	expect( got[ 0 ][ VALUE ].payload ).toBe( 'kestrel refused 4417\n' );
} );

/**
 * TM_ERROR is a reply, so the interpreter must PASS it, never run it.
 *
 * `_respond()` addresses a reply TO the request's FROM, so an errored command
 * that arrived with an empty FROM produces a TM_COMMAND|TM_ERROR with an empty
 * TO — which a command test blind to TM_ERROR would read as a fresh command and
 * interpret again, unbounded and synchronously. PHP's `Message::is_request_command()`
 * masks TM_ERROR beside TM_RESPONSE for exactly this, and so does the JS half.
 */
test( 'TM_COMMAND|TM_ERROR is forwarded, never interpreted', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );

	let ran = 0;
	const interpreter = new CommandInterpreterNode();
	interpreter.name = 'test_interpreter';
	interpreter.sink = sink;
	interpreter.commands( {
		boom: () => {
			ran++;
			throw new Error( 'boom' );
		},
	} );

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND | TM_ERROR;
	m[ FROM ] = '';
	m[ TO ] = '';
	m[ VALUE ] = { name: 'boom', arguments: '' };
	m[ LOCAL ] = true;
	interpreter.fill( m );

	expect( ran ).toBe( 0 );
	expect( got ).toHaveLength( 1 );
	expect( got[ 0 ][ TYPE ] ).toBe( TM_COMMAND | TM_ERROR );
} );

test( 'command without LOCAL provenance is refused (unauthorized), command not run', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );

	let ran = false;
	const interpreter = new CommandInterpreterNode();
	interpreter.name = 'test_interpreter';
	interpreter.sink = sink;
	interpreter.commands( {
		echo: () => {
			ran = true;
			return 'ok';
		},
	} );

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND;
	m[ FROM ] = 'caller';
	m[ VALUE ] = { name: 'echo', arguments: '' };
	// No LOCAL — an injected/off-process command.
	interpreter.fill( m );

	expect( ran ).toBe( false );
	expect( got ).toHaveLength( 1 );
	expect( got[ 0 ][ TYPE ] & TM_ERROR ).toBeTruthy();
	expect( got[ 0 ][ VALUE ].payload ).toContain( 'unauthorized' );
} );

test( 'instance authorize override allows a command without LOCAL', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );

	const interpreter = new CommandInterpreterNode();
	interpreter.name = 'test_interpreter';
	interpreter.sink = sink;
	interpreter.authorize = () => true;
	interpreter.commands( { echo: () => 'ok' } );

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND;
	m[ VALUE ] = { name: 'echo', arguments: '' };
	interpreter.fill( m );

	expect( got[ 0 ][ TYPE ] & TM_RESPONSE ).toBeTruthy();
	expect( got[ 0 ][ VALUE ].payload ).toBe( 'ok\n' );
} );

test( 'static defaultAuthorize can refuse even with LOCAL set', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );

	let ran = false;
	const interpreter = new CommandInterpreterNode();
	interpreter.name = 'test_interpreter';
	interpreter.sink = sink;
	interpreter.commands( {
		echo: () => {
			ran = true;
			return 'ok';
		},
	} );

	CommandInterpreterNode.defaultAuthorize = () => false;
	try {
		const m = newMessage();
		m[ TYPE ] = TM_COMMAND;
		m[ VALUE ] = { name: 'echo', arguments: '' };
		m[ LOCAL ] = true;
		interpreter.fill( m );
		expect( ran ).toBe( false );
		expect( got[ 0 ][ TYPE ] & TM_ERROR ).toBeTruthy();
	} finally {
		CommandInterpreterNode.defaultAuthorize = null;
	}
} );

test( 'TM_NOREPLY command suppresses the routed reply on success', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );

	let ran = false;
	const interpreter = new CommandInterpreterNode();
	interpreter.name = 'test_interpreter';
	interpreter.sink = sink;
	interpreter.commands( {
		echo: () => {
			ran = true;
			return 'echoed';
		},
	} );

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND | TM_NOREPLY;
	m[ FROM ] = '_output/123';
	m[ VALUE ] = { name: 'echo', arguments: 'hi' };
	m[ LOCAL ] = true;
	interpreter.fill( m );

	// The command still ran; the reply was suppressed (no console at boot).
	expect( ran ).toBe( true );
	expect( got ).toHaveLength( 0 );
} );

test( 'a structurally invalid command warns to stderr (classified, not silent)', () => {
	const warnSpy = jest
		.spyOn( console, 'warn' )
		.mockImplementation( () => {} );
	const interpreter = new CommandInterpreterNode();
	interpreter.name = 'test_interpreter';

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND;
	m[ VALUE ] = {}; // no `name` → invalid struct
	m[ LOCAL ] = true;
	interpreter.fill( m );

	expect( warnSpy ).toHaveBeenCalled();
	expect( warnSpy.mock.calls.at( -1 )[ 0 ] ).toContain( 'WARNING:' );
	expect( warnSpy.mock.calls.at( -1 )[ 0 ] ).toContain(
		'invalid command struct'
	);
	warnSpy.mockRestore();
} );

test( 'a TM_NOREPLY command that fails throws, since there is no reply to carry it', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );

	const interpreter = new CommandInterpreterNode();
	interpreter.name = 'test_interpreter';
	interpreter.sink = sink;
	interpreter.commands( {
		bad: () => {
			throw new Error( 'boom-7731' );
		},
	} );

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND | TM_NOREPLY;
	m[ FROM ] = '_output/123';
	m[ VALUE ] = { name: 'bad', arguments: '' };
	m[ LOCAL ] = true;

	expect( () => interpreter.fill( m ) ).toThrow( 'boom-7731' );
	expect( got ).toHaveLength( 0 );
} );

test( 'an unauthorized TM_NOREPLY command throws and runs nothing', () => {
	let ran = false;
	const interpreter = new CommandInterpreterNode();
	interpreter.name = 'test_interpreter';
	interpreter.sink = { fill: () => {} };
	interpreter.commands( {
		echo7732: () => {
			ran = true;
			return 'ok';
		},
	} );

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND | TM_NOREPLY;
	m[ VALUE ] = { name: 'echo7732', arguments: [] };

	expect( () => interpreter.fill( m ) ).toThrow( 'unauthorized: echo7732' );
	expect( ran ).toBe( false );
} );

test( 'a TM_NOREPLY command naming an unknown verb throws', () => {
	const interpreter = new CommandInterpreterNode();
	interpreter.name = 'test_interpreter';
	interpreter.sink = { fill: () => {} };

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND | TM_NOREPLY;
	m[ VALUE ] = { name: 'nosuch7733', arguments: [] };
	m[ LOCAL ] = true;

	expect( () => interpreter.fill( m ) ).toThrow( 'no such verb: nosuch7733' );
} );

test( 'empty command payload suppresses the routed response', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );

	const interpreter = new CommandInterpreterNode();
	interpreter.name = 'test_interpreter';
	interpreter.sink = sink;
	interpreter.commands( { quiet: () => '' } );

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND;
	m[ VALUE ] = { name: 'quiet', arguments: '' };
	m[ LOCAL ] = true;
	interpreter.fill( m );

	expect( got ).toHaveLength( 0 );
} );

test( "an empty name is a command struct, as PHP's isset() reads it", () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );
	const interpreter = new CommandInterpreterNode();
	interpreter.name = 'empty_name_interpreter';
	interpreter.sink = sink;
	interpreter.commands( {} );

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND;
	m[ FROM ] = 'asker';
	m[ VALUE ] = { name: '', arguments: [] };
	m[ LOCAL ] = true;
	interpreter.fill( m );

	expect( got ).toHaveLength( 1 );
	expect( got[ 0 ][ TYPE ] & TM_ERROR ).toBeTruthy();
	expect( got[ 0 ][ TO ] ).toBe( 'asker' );
} );

test.each( [
	[ 'an inherited property', 'constructor', 'no such verb: constructor\n' ],
	[ 'an array name', [ 'make_node' ], 'no such verb: \n' ],
	[ 'a true name', true, 'no such verb: 1\n' ],
] )(
	'looks up %s as PHP does, an own command by its string',
	( label, name, payload ) => {
		const sink = new Node();
		const got = [];
		sink.fill = ( m ) => got.push( [ ...m ] );
		const interpreter = new CommandInterpreterNode();
		interpreter.name = 'lookup_interpreter';
		interpreter.sink = sink;
		interpreter.commands( {} );

		const m = newMessage();
		m[ TYPE ] = TM_COMMAND;
		m[ FROM ] = 'asker';
		m[ VALUE ] = { name, arguments: [] };
		m[ LOCAL ] = true;
		interpreter.fill( m );

		expect( got ).toHaveLength( 1 );
		expect( got[ 0 ][ TYPE ] ).toBe( TM_COMMAND | TM_ERROR );
		expect( got[ 0 ][ VALUE ].payload ).toBe( payload );
	}
);

test( 'hands the command and the reply its arguments as PHP strings', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );
	const interpreter = new CommandInterpreterNode();
	interpreter.name = 'args_interpreter';
	interpreter.sink = sink;
	const seen = [];
	interpreter.commands( {
		takes: ( self, args ) => {
			seen.push( args );
			return 'ok';
		},
	} );

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND;
	m[ FROM ] = 'asker';
	m[ VALUE ] = { name: 'takes', arguments: [ 'Tee', 3, true ] };
	m[ LOCAL ] = true;
	interpreter.fill( m );

	expect( seen ).toEqual( [ [ 'Tee', '3', '1' ] ] );
	expect( got[ 0 ][ VALUE ].arguments ).toEqual( [ 'Tee', '3', '1' ] );
} );

test( 'a struct with a null name drops the message', () => {
	const warnSpy = jest
		.spyOn( console, 'warn' )
		.mockImplementation( () => {} );
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );
	const interpreter = new CommandInterpreterNode();
	interpreter.sink = sink;
	interpreter.commands( {} );

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND;
	m[ VALUE ] = { name: null, arguments: [] };
	m[ LOCAL ] = true;
	interpreter.fill( m );

	expect( got ).toHaveLength( 0 );
	warnSpy.mockRestore();
} );

test( 'malformed command struct (non-object VALUE) drops the message silently', () => {
	const warnSpy = jest
		.spyOn( console, 'warn' )
		.mockImplementation( () => {} );

	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );

	const interpreter = new CommandInterpreterNode();
	interpreter.sink = sink;
	interpreter.commands( {} );

	const m = newMessage();
	m[ TYPE ] = TM_COMMAND;
	// VALUE must be a { name, ... } object; a bare string is not a struct.
	m[ VALUE ] = 'not a command struct';
	interpreter.fill( m );
	expect( got ).toHaveLength( 0 );

	warnSpy.mockRestore();
} );

test( 'TM_PING with empty TO bounces back to FROM via sink', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );

	const interpreter = new CommandInterpreterNode();
	interpreter.sink = sink;
	interpreter.commands( {} );

	const m = newMessage();
	m[ TYPE ] = TM_PING;
	m[ FROM ] = 'caller';
	m[ VALUE ] = '1700000000.5'; // originating timestamp the caller diffs
	interpreter.fill( m );

	expect( got ).toHaveLength( 1 );
	expect( got[ 0 ][ TYPE ] ).toBe( TM_PING );
	expect( got[ 0 ][ TO ] ).toBe( 'caller' );
	// PHP CommandInterpreter::fill leaves FROM untouched on the bounce.
	expect( got[ 0 ][ FROM ] ).toBe( 'caller' );
	expect( got[ 0 ][ VALUE ] ).toBe( '1700000000.5' ); // payload preserved
} );

test( 'TM_EOF with empty TO bounces back to FROM via sink', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );

	const interpreter = new CommandInterpreterNode();
	interpreter.sink = sink;
	interpreter.commands( {} );

	const m = newMessage();
	m[ TYPE ] = TM_EOF;
	m[ FROM ] = 'producer';
	interpreter.fill( m );

	expect( got ).toHaveLength( 1 );
	expect( got[ 0 ][ TYPE ] ).toBe( TM_EOF );
	expect( got[ 0 ][ TO ] ).toBe( 'producer' );
} );

test( 'TM_PING with non-empty TO is forwarded as in-transit (no bounce)', () => {
	const sink = new Node();
	const got = [];
	sink.fill = ( m ) => got.push( [ ...m ] );

	const interpreter = new CommandInterpreterNode();
	interpreter.sink = sink;
	interpreter.commands( {} );

	const m = newMessage();
	m[ TYPE ] = TM_PING;
	m[ FROM ] = 'caller';
	m[ TO ] = 'somewhere/else'; // not addressed at us
	interpreter.fill( m );

	expect( got ).toHaveLength( 1 );
	expect( got[ 0 ][ TO ] ).toBe( 'somewhere/else' ); // TO unchanged
} );

// Base command table — 1:1 parity with PHP $C, dispatched + asserted directly.

import { TeeNode } from '../tee-node';
import { MetadataNode } from '../metadata-node';
import { RemoteIpcNode } from '../remote-ipc-node';
import { DumperNode } from '../dumper-node';

// Dispatch a base command by name and return its raw result. Args are the
// pre-split token array the interpreter hands commands; a string convenience is
// whitespace-tokenized here (commands never re-split).
const dispatch = ( interpreter, name, args = [], envelope = {} ) => {
	let argv = args;
	if ( ! Array.isArray( args ) ) {
		const trimmed = String( args ).trim();
		argv = '' === trimmed ? [] : trimmed.split( /\s+/ );
	}
	return interpreter.commands()[ name ]( interpreter, argv, envelope );
};

describe( 'base commands — defaults installed on every interpreter', () => {
	const makeInterpreter = () => {
		const interpreter = new CommandInterpreterNode();
		interpreter.name = '_command_interpreter';
		return interpreter;
	};

	it( 'a fresh interpreter ships the full PHP command set (canonical + aliases)', () => {
		const interpreter = makeInterpreter();
		const cmds = interpreter.commands();
		for ( const verb of [
			'make_node',
			'make',
			'pwd',
			'set_sink',
			'connect_node',
			'connect',
			'disconnect_node',
			'disconnect',
			'remove_node',
			'remove',
			'rm',
			'list_nodes',
			'ls',
			'log',
			'dmesg',
			'dump_node',
			'dump',
			'dump_metadata',
			'stats',
			'uptime',
			'trace',
			'help',
		] ) {
			expect( typeof cmds[ verb ] ).toBe( 'function' );
		}
	} );

	it( 'commands( table ) merges over the base commands, not replaces', () => {
		const interpreter = makeInterpreter();
		interpreter.commands( { custom: () => 'x' } );
		expect( typeof interpreter.commands().custom ).toBe( 'function' );
		expect( typeof interpreter.commands().ls ).toBe( 'function' );
	} );

	describe( 'pwd', () => {
		it( 'returns " <cwd> -> <from>" from args + envelope FROM', () => {
			const interpreter = makeInterpreter();
			const env = newMessage();
			env[ FROM ] = 'caller';
			expect( dispatch( interpreter, 'pwd', '/foo', env ) ).toBe(
				' /foo -> caller'
			);
		} );
		it( 'empty args yields the root cwd', () => {
			const interpreter = makeInterpreter();
			expect( dispatch( interpreter, 'pwd', '', newMessage() ) ).toBe(
				' / -> '
			);
		} );
	} );

	describe( 'set_sink', () => {
		it( 'points one node sink at another', () => {
			const interpreter = makeInterpreter();
			const a = new Node();
			a.name = 'a';
			const b = new Node();
			b.name = 'b';
			expect( dispatch( interpreter, 'set_sink', 'a b' ) ).toBe( 'ok' );
			expect( a.sink ).toBe( b );
		} );
		it( 'usage when an operand is missing throws', () => {
			const interpreter = makeInterpreter();
			expect( () => dispatch( interpreter, 'set_sink', 'a' ) ).toThrow(
				'usage: set_sink <node> <target>'
			);
		} );
		it( 'an unknown node throws', () => {
			const interpreter = makeInterpreter();
			new Node().name = 'a';
			expect( () =>
				dispatch( interpreter, 'set_sink', 'a nope' )
			).toThrow( 'unknown node' );
		} );
	} );

	describe( 'connect_node / disconnect_node', () => {
		it( 'connects a Tee target', () => {
			const interpreter = makeInterpreter();
			const tee = new TeeNode();
			tee.name = 't';
			expect( dispatch( interpreter, 'connect_node', 't dest' ) ).toBe(
				'ok'
			);
			expect( tee.target ).toContain( 'dest' );
		} );
		it( 'defaults the target to the envelope FROM', () => {
			const interpreter = makeInterpreter();
			const tee = new TeeNode();
			tee.name = 't';
			const env = newMessage();
			env[ FROM ] = 'session';
			expect( dispatch( interpreter, 'connect_node', 't', env ) ).toBe(
				'ok'
			);
			expect( tee.target ).toContain( 'session' );
		} );
		it( 'connect usage without a target or an envelope FROM', () => {
			const interpreter = makeInterpreter();
			const tee = new TeeNode();
			tee.name = 't';
			expect( () =>
				dispatch( interpreter, 'connect_node', 't' )
			).toThrow( 'usage: connect_node <node> [<target>]' );
		} );
		it( 'connects a non-Tee node by setting its string target (no crash)', () => {
			// Base connectNode sets a string target; Tee overrides to array.
			const interpreter = makeInterpreter();
			const n = new Node();
			n.name = 'plain';
			expect(
				dispatch( interpreter, 'connect_node', 'plain dest' )
			).toBe( 'ok' );
			expect( n.target ).toBe( 'dest' );
		} );
		it( 'connect usage with no node', () => {
			const interpreter = makeInterpreter();
			expect( () => dispatch( interpreter, 'connect_node', '' ) ).toThrow(
				'usage: connect_node <node> [<target>]'
			);
		} );
		it( 'connect throws on an unknown node', () => {
			const interpreter = makeInterpreter();
			expect( () =>
				dispatch( interpreter, 'connect_node', 'ghost x' )
			).toThrow( 'unknown node: ghost' );
		} );
		it( 'disconnect removes a Tee target', () => {
			const interpreter = makeInterpreter();
			const tee = new TeeNode();
			tee.name = 't';
			tee.connectNode( 'dest' );
			expect( dispatch( interpreter, 'disconnect_node', 't dest' ) ).toBe(
				'ok'
			);
			expect( tee.target ).not.toContain( 'dest' );
		} );
		it( 'disconnect defaults a Tee target to envelope FROM', () => {
			const interpreter = makeInterpreter();
			const tee = new TeeNode();
			tee.name = 't';
			tee.connectNode( 'session' );
			const env = newMessage();
			env[ FROM ] = 'session';
			expect( dispatch( interpreter, 'disconnect_node', 't', env ) ).toBe(
				'ok'
			);
			expect( tee.target ).toEqual( [] );
		} );
		it( 'disconnect usage when a Tee has no target and no envelope FROM', () => {
			const interpreter = makeInterpreter();
			const tee = new TeeNode();
			tee.name = 't';
			tee.connectNode( 'session' );
			expect( () =>
				dispatch( interpreter, 'disconnect_node', 't' )
			).toThrow( 'usage: disconnect_node <node> [<target>]' );
		} );
		it( 'disconnect calls the node disconnectNode lifecycle method', () => {
			const interpreter = makeInterpreter();
			const n = new Node();
			n.name = 'plain';
			n.target = 'dest';
			const spy = jest.spyOn( n, 'disconnectNode' );
			expect(
				dispatch( interpreter, 'disconnect_node', 'plain dest' )
			).toBe( 'ok' );
			expect( spy ).toHaveBeenCalledWith( 'dest' );
			expect( n.target ).toBe( '' );
		} );
	} );

	describe( 'register / unregister', () => {
		it( 'wires target as a node-name listener for the event on source', () => {
			const interpreter = makeInterpreter();
			const src = new Node();
			src.name = 'src';
			src.registrations = { EVT: {} };
			new Node().name = 'tgt';
			expect( dispatch( interpreter, 'register', 'src tgt EVT' ) ).toBe(
				'ok'
			);
			expect( src.registeredListeners() ).toEqual( { EVT: [ 'tgt' ] } );
		} );
		it( 'register throws on an unknown source', () => {
			const interpreter = makeInterpreter();
			expect( () =>
				dispatch( interpreter, 'register', 'ghost tgt EVT' )
			).toThrow( 'unknown node: ghost' );
		} );
		it( 'register throws on an unknown target', () => {
			const interpreter = makeInterpreter();
			const src = new Node();
			src.name = 'src';
			src.registrations = { EVT: {} };
			expect( () =>
				dispatch( interpreter, 'register', 'src ghost EVT' )
			).toThrow( 'unknown node: ghost' );
		} );
		it( 'register usage with no source', () => {
			const interpreter = makeInterpreter();
			expect( () => dispatch( interpreter, 'register', '' ) ).toThrow(
				'usage: register <source name> <target name> <event>'
			);
		} );
		it( 'register usage with no target', () => {
			const interpreter = makeInterpreter();
			new Node().name = 'src';
			expect( () => dispatch( interpreter, 'register', 'src' ) ).toThrow(
				'usage: register <source name> <target name> <event>'
			);
		} );
		it( 'register on an undeclared event surfaces as a thrown error', () => {
			const interpreter = makeInterpreter();
			new Node().name = 'src';
			new Node().name = 'tgt';
			expect( () =>
				dispatch( interpreter, 'register', 'src tgt NOPE' )
			).toThrow( 'no such event: NOPE' );
		} );
		it( 'unregister removes a previously-registered listener', () => {
			const interpreter = makeInterpreter();
			const src = new Node();
			src.name = 'src';
			src.registrations = { EVT: {} };
			new Node().name = 'tgt';
			dispatch( interpreter, 'register', 'src tgt EVT' );
			expect( dispatch( interpreter, 'unregister', 'src tgt EVT' ) ).toBe(
				'ok'
			);
			expect( src.registeredListeners() ).toEqual( {} );
		} );
		it( 'unregister throws on an unknown source', () => {
			const interpreter = makeInterpreter();
			expect( () =>
				dispatch( interpreter, 'unregister', 'ghost tgt EVT' )
			).toThrow( 'unknown node: ghost' );
		} );
		it( 'unregister usage with no target', () => {
			const interpreter = makeInterpreter();
			new Node().name = 'src';
			expect( () =>
				dispatch( interpreter, 'unregister', 'src' )
			).toThrow(
				'usage: unregister <source name> <target name> <event>'
			);
		} );
	} );

	describe( 'remove_node', () => {
		it( 'unregisters a named node from Core', () => {
			const interpreter = makeInterpreter();
			new Node().name = 'gone';
			expect( dispatch( interpreter, 'remove_node', 'gone' ) ).toBe(
				'removed gone'
			);
			expect( Core.node( 'gone' ) ).toBeNull();
		} );
		it( 'calls the node removeNode lifecycle method (full teardown, not bare unregister)', () => {
			const interpreter = makeInterpreter();
			const n = new Node();
			n.name = 'gone';
			n.sink = new Node();
			const spy = jest.spyOn( n, 'removeNode' );
			expect( dispatch( interpreter, 'remove_node', 'gone' ) ).toBe(
				'removed gone'
			);
			expect( spy ).toHaveBeenCalledTimes( 1 );
			expect( n.sink ).toBeNull();
			expect( Core.node( 'gone' ) ).toBeNull();
		} );
		it( 'removes the interpreter itself (no safety rails — breaking the graph is a lesson)', () => {
			const interpreter = makeInterpreter();
			expect(
				dispatch( interpreter, 'remove_node', '_command_interpreter' )
			).toBe( 'removed _command_interpreter' );
			expect( Core.node( '_command_interpreter' ) ).toBeNull();
		} );
		it( 'removes formerly-protected scaffolding (_router/_output)', () => {
			const interpreter = makeInterpreter();
			new Node().name = '_router';
			new Node().name = '_output';
			expect( dispatch( interpreter, 'remove_node', '_router' ) ).toBe(
				'removed _router'
			);
			expect( Core.node( '_router' ) ).toBeNull();
			expect( dispatch( interpreter, 'remove_node', '_output' ) ).toBe(
				'removed _output'
			);
			expect( Core.node( '_output' ) ).toBeNull();
		} );
		it( 'reports an unknown node', () => {
			const interpreter = makeInterpreter();
			expect( dispatch( interpreter, 'remove_node', 'nope' ) ).toBe(
				'can\'t find node "nope"'
			);
		} );
		it( '-a removes by anchored regex', () => {
			const interpreter = makeInterpreter();
			new Node().name = 'worker_a';
			new Node().name = 'worker_b';
			const out = dispatch( interpreter, 'remove_node', '-a worker_.*' );
			expect( out ).toContain( 'removed worker_a' );
			expect( out ).toContain( 'removed worker_b' );
			expect( Core.node( 'worker_a' ) ).toBeNull();
		} );
		it( '-a with no regex throws usage', () => {
			const interpreter = makeInterpreter();
			expect( () =>
				dispatch( interpreter, 'remove_node', '-a' )
			).toThrow( 'usage: remove_node -a <anchored regex glob>' );
		} );
		it( '-a reports no matches for valid regexes that match nothing', () => {
			const interpreter = makeInterpreter();
			expect(
				dispatch( interpreter, 'remove_node', '-a worker_.*' )
			).toBe( 'no matches' );
		} );
		it( 'usage on empty args throws', () => {
			const interpreter = makeInterpreter();
			expect( () => dispatch( interpreter, 'remove_node', '' ) ).toThrow(
				'usage: remove_node <node name>'
			);
		} );
	} );

	describe( 'list_nodes / ls', () => {
		it( 'default lists sibling node names (sink === this interpreter)', () => {
			const interpreter = makeInterpreter();
			const a = new Node();
			a.name = 'a';
			a.sink = interpreter;
			const b = new Node();
			b.name = 'b';
			b.sink = interpreter;
			const orphan = new Node();
			orphan.name = 'orphan';
			const out = dispatch( interpreter, 'ls', '' );
			expect( out.split( '\n' ).sort() ).toEqual( [ 'a', 'b' ] );
		} );
		it( '-a lists all nodes', () => {
			const interpreter = makeInterpreter();
			new Node().name = 'x';
			const out = dispatch( interpreter, 'ls', '-a' );
			expect( out ).toContain( 'x' );
			expect( out ).toContain( '_command_interpreter' );
		} );
		it( '-c adds a COUNT column header', () => {
			const interpreter = makeInterpreter();
			const a = new Node();
			a.name = 'a';
			a.sink = interpreter;
			const out = dispatch( interpreter, 'ls', '-c' );
			expect( out ).toContain( 'COUNT' );
			expect( out ).toContain( 'NAME' );
		} );
		it( '-lst shows sink and target columns for string and array targets', () => {
			const interpreter = makeInterpreter();
			const sink = new Node();
			sink.name = 'sink';
			const a = new Node();
			a.name = 'a';
			a.sink = sink;
			a.target = 'one';
			const b = new TeeNode();
			b.name = 'b';
			b.sink = sink;
			b.target = [ 'two', 'three' ];
			const out = dispatch( interpreter, 'ls', '-alst' );
			expect( out ).toContain( 'SINK' );
			expect( out ).toContain( 'TARGET' );
			expect( out ).toContain( '> sink' );
			expect( out ).toContain( '-> one' );
			expect( out ).toContain( '-> two, three' );
		} );
		it( '-a with a regex reports no matches per glob', () => {
			const interpreter = makeInterpreter();
			expect( dispatch( interpreter, 'ls', '-a nope$' ) ).toContain(
				'no matches'
			);
		} );
		it( 'reports an unknown explicit node', () => {
			const interpreter = makeInterpreter();
			expect( () => dispatch( interpreter, 'ls', 'nope' ) ).toThrow(
				'can\'t find node "nope"'
			);
		} );
	} );

	describe( 'reply_to', () => {
		it( 'runs the command locally and routes its reply to the path', () => {
			const interpreter = makeInterpreter();
			const sink = new Node();
			const got = [];
			sink.fill = ( m ) => got.push( [ ...m ] );
			interpreter.sink = sink;
			dispatch( interpreter, 'reply_to', 'some/target uptime' );
			expect( got ).toHaveLength( 1 );
			expect( got[ 0 ][ TO ] ).toBe( 'some/target' );
			expect( got[ 0 ][ VALUE ].name ).toBe( 'uptime' );
		} );
		it( 'throws usage without a command', () => {
			const interpreter = makeInterpreter();
			expect( () =>
				dispatch( interpreter, 'reply_to', 'some/target' )
			).toThrow( 'usage: reply_to <node path> <command>' );
		} );
		it( 'refuses to nest reply_to (no unbounded recursion)', () => {
			const interpreter = makeInterpreter();
			expect( () =>
				dispatch( interpreter, 'reply_to', 'a reply_to a uptime' )
			).toThrow( 'reply_to cannot invoke reply_to' );
		} );
	} );

	describe( 'log / dmesg', () => {
		it( 'log emits a prefixed, node-tagged line via the interpreter node stderr and returns empty', () => {
			const interpreter = makeInterpreter();
			const spy = jest
				.spyOn( console, 'warn' )
				.mockImplementation( () => {} );
			expect( dispatch( interpreter, 'log', 'hello' ) ).toBe( '' );
			expect( spy ).toHaveBeenCalled();
			expect( spy.mock.calls.at( -1 )[ 0 ] ).toMatch(
				/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \S+ browser: .*hello$/
			);
			spy.mockRestore();
		} );
		it( 'dmesg returns a string', () => {
			const interpreter = makeInterpreter();
			expect( typeof dispatch( interpreter, 'dmesg', '' ) ).toBe(
				'string'
			);
		} );
		it( 'dmesg returns the buffered, prefixed recentLog tail joined (line-separated)', () => {
			const interpreter = makeInterpreter();
			const spy = jest
				.spyOn( console, 'warn' )
				.mockImplementation( () => {} );
			Core.stderr( 'one' );
			Core.stderr( 'two' );
			expect( dispatch( interpreter, 'dmesg', '' ) ).toMatch(
				/\S+ browser: one\n.*\S+ browser: two\n$/s
			);
			spy.mockRestore();
		} );
	} );

	describe( 'dump_node / dump', () => {
		it( 'returns a class-header + pretty-JSON string', () => {
			const interpreter = makeInterpreter();
			const n = new Node();
			n.name = 'd';
			const out = dispatch( interpreter, 'dump_node', 'd' );
			expect( out.startsWith( 'Node ' ) ).toBe( true );
			const body = JSON.parse( out.slice( 'Node '.length ) );
			expect( body.name ).toBe( 'd' );
			expect( body.class ).toBeUndefined(); // header, not a body key
		} );
		it( 'still shows a private with no public accessor', () => {
			const interpreter = makeInterpreter();
			const n = new Node();
			n.name = 'priv';
			n._ring = [ 'a', 'b' ];

			expect( dispatch( interpreter, 'dump_node', 'priv' ) ).toContain(
				'_ring'
			);
		} );

		it( '_defaultSink is still gone', () => {
			const interpreter = makeInterpreter();
			dispatch( interpreter, 'make_node', 'Echo made' );

			const out = dispatch( interpreter, 'dump_node', 'made' );

			expect( out ).not.toContain( '_defaultSink' );
		} );

		it( 'includes the sink as the sink node name, and `dump <node> sink` works', () => {
			// PHP keeps `sink` as sink's name; requesting it must not error.
			const interpreter = makeInterpreter();
			const n = new Node();
			n.name = 'd';
			const downstream = new Node();
			downstream.name = 'downstream';
			n.sink = downstream;
			expect( dispatch( interpreter, 'dump_node', 'd' ) ).toContain(
				'"sink": "downstream"'
			);
			const filtered = dispatch( interpreter, 'dump_node', 'd sink' );
			expect( filtered ).toContain( '"sink": "downstream"' );
			expect( filtered ).not.toContain( "can't find key" );
		} );
		it( 'no node specified', () => {
			const interpreter = makeInterpreter();
			expect( dispatch( interpreter, 'dump_node', '' ) ).toBe(
				'no node specified'
			);
		} );
		it( 'unknown node', () => {
			const interpreter = makeInterpreter();
			expect( () =>
				dispatch( interpreter, 'dump_node', 'nope' )
			).toThrow( 'can\'t find node "nope"' );
		} );
		it( 'masks the command table; the authorize closure renders as any function', () => {
			const interpreter = makeInterpreter();
			interpreter.name = 'ci';
			interpreter.authorize = () => true;
			const out = dispatch( interpreter, 'dump_node', 'ci' );
			const body = JSON.parse( out.slice( out.indexOf( '{' ) ) );
			expect( body._commands ).toBe( '{...}' );
			expect( body ).not.toHaveProperty( 'commands' );
			expect( body.authorize ).toBe( '(closure)' );
		} );

		it( 'returns an omitted field whole when the key names it', () => {
			const interpreter = makeInterpreter();
			const output = new DumperNode();
			output._schedule = ( cb ) => cb();
			output.name = '_output';
			const line = newMessage();
			line[ TYPE ] = TM_BYTESTREAM;
			line[ VALUE ] = 'xray-7702';
			output.fill( line );

			const whole = dispatch( interpreter, 'dump_node', '_output' );
			const keyed = dispatch(
				interpreter,
				'dump_node',
				'_output transcript'
			);

			expect( whole ).not.toContain( 'xray-7702' );
			const body = JSON.parse( keyed.slice( keyed.indexOf( '{' ) ) );
			expect( body.transcript[ 0 ].text ).toBe( 'xray-7702' );
		} );

		it( 'key filter narrows the body, unknown key errors', () => {
			const interpreter = makeInterpreter();
			const n = new Node();
			n.name = 'd';
			const out = dispatch( interpreter, 'dump_node', 'd name' );
			const body = JSON.parse( out.slice( 'Node '.length ) );
			expect( Object.keys( body ) ).toEqual( [ 'name' ] );
			expect( () =>
				dispatch( interpreter, 'dump_node', 'd bogus' )
			).toThrow( 'can\'t find key "bogus"' );
		} );
	} );

	describe( 'dump_metadata', () => {
		it( 'returns the per-node object the canvas parseMetadata expects', () => {
			const interpreter = makeInterpreter();
			const n = new Node();
			n.name = 'm';
			n.sink = interpreter;
			const meta = dispatch( interpreter, 'dump_metadata', '' );
			expect( meta.m ).toEqual(
				expect.objectContaining( {
					class: 'Node',
					counter: 0,
					sink: '_command_interpreter',
					target: '',
					debug_state: 0,
					arguments: [],
				} )
			);
		} );
		it( 'skips patron-linked plumbing nodes', () => {
			const interpreter = makeInterpreter();
			const n = new Node();
			n.name = 'plumb';
			n.patron = interpreter;
			const meta = dispatch( interpreter, 'dump_metadata', '' );
			expect( meta.plumb ).toBeUndefined();
		} );
		it( '-o answers each node named and the sidecars it lists', () => {
			const interpreter = makeInterpreter();
			for ( const name of [
				'vat-2290',
				'vat-2290:lid',
				'vat-2290:tap',
			] ) {
				new Node().name = name;
			}
			Core.node( 'vat-2290:lid' ).patron = Core.node( 'vat-2290' );
			const meta = dispatch(
				interpreter,
				'dump_metadata',
				'-o vat-2290 ghost-8810'
			);
			expect( Object.keys( meta ) ).toEqual( [
				'vat-2290',
				'vat-2290:lid',
			] );
			expect( meta[ 'vat-2290:lid' ].owner ).toBe( 'vat-2290' );
		} );
		it( '-s answers the whole snapshot and a sidecar at any depth', () => {
			const interpreter = makeInterpreter();
			const names = [ 'vat-2290', 'vat-2290:lid', 'vat-2290:lid:hinge' ];
			names.forEach( ( name, depth ) => {
				const node = new Node();
				node.name = name;
				node.patron = Core.node( names[ depth - 1 ] ) ?? null;
			} );
			const meta = dispatch( interpreter, 'dump_metadata', '-s' );
			expect( Object.keys( meta ) ).toEqual( [
				'_command_interpreter',
				...names,
				'_header',
			] );
			expect( meta[ 'vat-2290:lid:hinge' ].owner ).toBe( 'vat-2290:lid' );
		} );
		it( 'names no node by a blank token', () => {
			const interpreter = makeInterpreter();
			const ask = ( ...args ) =>
				interpreter.dispatch( 'dump_metadata', args );
			new Node().name = 'vat-2290';
			expect( ask( '', '-s', '' ) ).toEqual( ask( '-s' ) );
			expect( ask( '' ) ).toEqual( ask() );
			expect( ask() ).toHaveProperty( [ 'vat-2290' ] );
		} );
		it.each( [ '-s vat-2290', 'vat-2290 -s', '-o -s vat-2290', '-s -o' ] )(
			'refuses anything beside -s: %s',
			( args ) => {
				const interpreter = makeInterpreter();
				new Node().name = 'vat-2290';
				expect( () =>
					dispatch( interpreter, 'dump_metadata', args )
				).toThrow( 'dump_metadata -s takes no node' );
			}
		);
	} );

	describe( 'stats', () => {
		it( 'tabulates sibling counters with the canonical header', () => {
			const interpreter = makeInterpreter();
			const a = new Node();
			a.name = 'a';
			a.sink = interpreter;
			const out = dispatch( interpreter, 'stats', '' );
			expect( out ).toContain( 'NAME' );
			expect( out ).toContain( 'COUNT' );
			expect( out ).toContain( 'LGST_MSG' );
			expect( out ).toContain( 'a' );
		} );
		it( '-a with an invalid regex yields just the header', () => {
			const interpreter = makeInterpreter();
			new Node().name = 'a';
			const out = dispatch( interpreter, 'stats', '-a [' );
			expect( out ).toContain( 'NAME' );
			expect( out ).not.toMatch( /\na\b/ );
		} );
	} );

	describe( 'uptime', () => {
		it( 'returns a clock + "up" string', () => {
			const interpreter = makeInterpreter();
			const out = dispatch( interpreter, 'uptime', '' );
			expect( out ).toMatch( /up/ );
		} );
		it( 'reports elapsed time since initTime that grows with the clock', () => {
			const interpreter = makeInterpreter();
			const nowSpy = jest.spyOn( Core, 'now' );

			// reset() captures initTime at 1000; advance the clock to 1090.
			nowSpy.mockReturnValue( 1000 );
			Core.reset();
			nowSpy.mockReturnValue( 1090 );

			expect( dispatch( interpreter, 'uptime', '' ) ).toMatch(
				/up 1m 30s/
			);

			// Advance further; elapsed must grow.
			nowSpy.mockReturnValue( 1000 + 3661 );
			expect( dispatch( interpreter, 'uptime', '' ) ).toMatch(
				/up 1h 01m/
			);

			nowSpy.mockRestore();
		} );
		it( 'formats day-scale uptime with a day count and clock remainder', () => {
			const interpreter = makeInterpreter();
			const nowSpy = jest.spyOn( Core, 'now' );
			nowSpy.mockReturnValue( 1000 );
			Core.reset();
			nowSpy.mockReturnValue( 1000 + 90061 );
			expect( dispatch( interpreter, 'uptime', '' ) ).toMatch(
				/up 1d 01:01:01/
			);
			nowSpy.mockRestore();
		} );
	} );

	// The verb is `trace`; the reply strings report the `debug_state`
	// node property, but `debug_state` is not a verb.
	describe( 'trace (formerly debug_state)', () => {
		it( 'the old `debug_state` verb name no longer resolves', () => {
			const interpreter = makeInterpreter();
			expect( () => interpreter.dispatch( 'debug_state' ) ).toThrow(
				'unknown command: debug_state'
			);
		} );
		it( 'without args it toggles this interpreter', () => {
			const interpreter = makeInterpreter();
			expect( dispatch( interpreter, 'trace', '' ) ).toBe(
				'_command_interpreter debug_state: 1'
			);
			expect( dispatch( interpreter, 'trace', '' ) ).toBe(
				'_command_interpreter debug_state: 0'
			);
		} );
		it( 'numeric arg sets this interpreter', () => {
			const interpreter = makeInterpreter();
			expect( dispatch( interpreter, 'trace', '3' ) ).toBe(
				'_command_interpreter debug_state: 3'
			);
		} );
		it( 'name + level sets that node', () => {
			const interpreter = makeInterpreter();
			const n = new Node();
			n.name = 'n';
			expect( dispatch( interpreter, 'trace', 'n 2' ) ).toBe(
				'n debug_state: 2'
			);
			expect( n.debugState ).toBe( 2 );
		} );
		it( 'name without level toggles that node', () => {
			const interpreter = makeInterpreter();
			const n = new Node();
			n.name = 'n';
			expect( dispatch( interpreter, 'trace', 'n' ) ).toBe(
				'n debug_state: 1'
			);
			expect( dispatch( interpreter, 'trace', 'n' ) ).toBe(
				'n debug_state: 0'
			);
		} );
		it( '* sets every node and returns a terse summary, not a per-node roster', () => {
			const interpreter = makeInterpreter();
			const n = new Node();
			n.name = 'n';
			// Level 2 (distinct from the toggle default 1) over 2 nodes.
			const out = dispatch( interpreter, 'trace', '* 2' );
			expect( out ).toBe( 'debug_state 2 on 2 nodes' );
			expect( out ).not.toContain( 'n debug_state' );
			expect( interpreter.debugState ).toBe( 2 );
			expect( n.debugState ).toBe( 2 );
		} );
		it( 'unknown node errors', () => {
			const interpreter = makeInterpreter();
			expect( () => dispatch( interpreter, 'trace', 'nope' ) ).toThrow(
				'unknown node: nope'
			);
		} );
	} );

	describe( 'help', () => {
		it( 'without a topic it lists the unified commands section', () => {
			const interpreter = makeInterpreter();
			const out = dispatch( interpreter, 'help', '' );
			expect( out ).toContain( '### COMMANDS ###' );
			expect( out ).toContain( 'make_node' );
		} );
		it( 'a topic returns that command help (alias resolves)', () => {
			const interpreter = makeInterpreter();
			expect( dispatch( interpreter, 'help', 'ls' ) ).toContain(
				'list_nodes'
			);
		} );
		it( 'request_struct help names its type and alias', () => {
			const interpreter = makeInterpreter();
			const out = dispatch( interpreter, 'help', 'request_struct_node' );
			expect( out ).toContain( 'request_struct <path> <json>' );
			expect( out ).toContain( 'alias: request_struct_node' );
			expect( out ).toContain( 'TM_REQUEST|TM_STRUCT' );
		} );
		it( 'a class topic renders its nodeSchema exactly like PHP help', () => {
			const interpreter = makeInterpreter();
			CommandInterpreterNode.includeNodes.SchemaProbe = class extends (
				Node
			) {
				static nodeSchema() {
					return {
						category: 'Diagnostics',
						description: 'Inspects non-default widgets.',
						accepts_fill: false,
						has_target: true,
						arguments: [
							{
								name: 'source_endpoint',
								type: 'string',
								required: true,
								description: 'Distinct source.',
							},
							{
								name: 'retry_budget',
								type: 'int',
								default: 37,
								description: 'Distinct retry budget.',
							},
							{
								name: 'labels',
								type: 'array',
								default: [ 'non-default' ],
								description: 'Labels.',
							},
						],
						commands: [
							{ name: 'probe', description: 'Inspect state.' },
						],
						requests: [
							{ name: 'snapshot', description: 'Read snapshot.' },
						],
						registrations: [ 'non_default_event', 'other_event' ],
					};
				}
			};
			try {
				expect( dispatch( interpreter, 'help', 'SchemaProbe' ) ).toBe(
					[
						'### SchemaProbe — Diagnostics ###',
						'Inspects non-default widgets.',
						'',
						'accepts_fill=false  has_target=true',
						'',
						'ARGUMENTS',
						'source_endpoint string required Distinct source.',
						'retry_budget    int    =37      Distinct retry budget.',
						'labels          array  =[]      Labels.',
						'',
						'COMMANDS',
						'probe Inspect state.',
						'',
						'REQUESTS',
						'snapshot Read snapshot.',
						'',
						'REGISTRATIONS: non_default_event, other_event',
					].join( '\n' )
				);
			} finally {
				delete CommandInterpreterNode.includeNodes.SchemaProbe;
			}
		} );
		it( 'renders the CommandInterpreter schema with PHP parity', () => {
			const interpreter = makeInterpreter();
			expect(
				dispatch( interpreter, 'help', 'CommandInterpreter' )
			).toBe(
				[
					'### CommandInterpreter — Hidden ###',
					'Command dispatch — placed implicitly as sibling of patron nodes; not draggable.',
					'',
					'accepts_fill=false  has_target=false',
					'',
				].join( '\n' )
			);
		} );
		it( 'does not expose inherited object properties as node classes', () => {
			const interpreter = makeInterpreter();
			for ( const topic of [ 'constructor', 'toString', '__proto__' ] ) {
				expect( () => dispatch( interpreter, 'help', topic ) ).toThrow(
					`no such topic: "${ topic }"`
				);
			}
		} );
		it( 'an unknown topic errors', () => {
			const interpreter = makeInterpreter();
			expect( () => dispatch( interpreter, 'help', 'zzz' ) ).toThrow(
				'no such topic: "zzz"'
			);
		} );
	} );

	describe( 'completion (KEY=completion bare-list mode)', () => {
		const completionEnv = () => {
			const env = newMessage();
			env[ KEY ] = 'completion';
			return env;
		};

		it( 'help with KEY=completion returns bare sorted verb names, no help text', () => {
			const interpreter = makeInterpreter();
			const out = dispatch( interpreter, 'help', '', completionEnv() );
			const lines = out.split( '\n' );
			// Bare verb names, one per line — sorted, no section headers.
			expect( lines ).toContain( 'list_nodes' );
			expect( lines ).toContain( 'make_node' );
			expect( lines ).toContain( 'help' );
			// Aliases are typeable too, so completion offers them.
			expect( lines ).toContain( 'ls' );
			expect( lines ).toContain( 'rm' );
			expect( lines ).toContain( 'make' );
			expect( out ).not.toContain( '###' );
			expect( out ).not.toContain( 'SERVER COMMANDS' );
			expect( out ).not.toContain( 'TM_PING' );
			// Sorted.
			expect( [ ...lines ].sort() ).toEqual( lines );
		} );

		it( 'help WITHOUT the completion key returns the full tabulated help, one section', () => {
			const interpreter = makeInterpreter();
			const out = dispatch( interpreter, 'help', '' );
			// One unified section, with no separate SHELL BUILTINS list.
			expect( out ).toContain( '### COMMANDS ###' );
			expect( out ).not.toContain( '### SHELL BUILTINS ###' );
			// Shell builtins appear in the single command table.
			expect( out ).toContain( 'send_struct' );
			expect( out ).toContain( 'debug_level' );
			expect( out ).toContain( 'request_struct' );
		} );

		it( 'ls with KEY=completion returns all bare node names (like -a), no columns', () => {
			const interpreter = makeInterpreter();
			const a = new Node();
			a.name = 'a';
			a.sink = interpreter;
			const b = new Node();
			b.name = 'b';
			b.sink = interpreter;
			const out = dispatch( interpreter, 'ls', '-c', completionEnv() );
			const lines = out.split( '\n' );
			expect( lines ).toContain( 'a' );
			expect( lines ).toContain( 'b' );
			expect( lines ).toContain( '_command_interpreter' );
			expect( out ).not.toContain( 'COUNT' );
			expect( out ).not.toContain( 'NAME' );
		} );

		it( 'ls -a with KEY=completion returns all bare node names', () => {
			const interpreter = makeInterpreter();
			new Node().name = 'x';
			const out = dispatch( interpreter, 'ls', '-a', completionEnv() );
			const lines = out.split( '\n' );
			expect( lines ).toContain( 'x' );
			expect( lines ).toContain( '_command_interpreter' );
			expect( out ).not.toContain( 'NAME' );
		} );

		it( 'ls WITHOUT the completion key is unchanged', () => {
			const interpreter = makeInterpreter();
			const a = new Node();
			a.name = 'a';
			a.sink = interpreter;
			const out = dispatch( interpreter, 'ls', '-c' );
			expect( out ).toContain( 'COUNT' );
			expect( out ).toContain( 'NAME' );
		} );
	} );

	describe( 'make_node (constructs in-browser, mirrors PHP)', () => {
		// Mirrors PHP make_node: split args, spread trailing tokens to ctor.
		it( 'constructs a registered type, names it, and sinks it into the interpreter', () => {
			const interpreter = makeInterpreter();
			expect( dispatch( interpreter, 'make_node', 'Tee mytee' ) ).toBe(
				'ok'
			);
			const node = Core.node( 'mytee' );
			expect( node ).toBeInstanceOf( TeeNode );
			expect( node.sink ).toBe( interpreter );
		} );

		it( 'resolves the base Node type', () => {
			const interpreter = makeInterpreter();
			dispatch( interpreter, 'make_node', 'Node n' );
			expect( Core.node( 'n' ) ).toBeInstanceOf( Node );
		} );

		it( 'requires both a type and a name (PHP needs ≥2 parts)', () => {
			const interpreter = makeInterpreter();
			expect( () => dispatch( interpreter, 'make_node', 'Tee' ) ).toThrow(
				/usage/i
			);
			expect( Core.node( 'Tee' ) ).toBeNull();
		} );

		it( 'feeds trailing tokens to the arguments setter as a token array (no implicit walk)', () => {
			// A node without SchemaReflection gets the raw tokens, no walk.
			const interpreter = makeInterpreter();
			CommandInterpreterNode.includeNodes.ArgSpy = class extends Node {
				constructor() {
					super();
					this.alpha_field = '';
				}
				static nodeSchema() {
					return {
						arguments: [ { name: 'alpha_field', type: 'string' } ],
						commands: [],
					};
				}
			};
			dispatch( interpreter, 'make_node', 'ArgSpy s alpha beta' );
			const node = Core.node( 's' );
			expect( node.arguments ).toEqual( [ 'alpha', 'beta' ] );
			expect( node.alpha_field ).toBe( '' );
			delete CommandInterpreterNode.includeNodes.ArgSpy;
		} );

		it( 'a node mixing in SchemaReflection gets its positional config walked', () => {
			const interpreter = makeInterpreter();
			CommandInterpreterNode.includeNodes.ArgWalk = class extends (
				SchemaReflection( Node )
			) {
				constructor() {
					super();
					this.alpha_field = '';
					this.beta_field = '';
				}
				static nodeSchema() {
					return {
						arguments: [
							{ name: 'alpha_field', type: 'string' },
							{ name: 'beta_field', type: 'string' },
						],
						commands: [],
					};
				}
			};
			dispatch( interpreter, 'make_node', 'ArgWalk w alpha beta' );
			const node = Core.node( 'w' );
			expect( node.arguments ).toEqual( [ 'alpha', 'beta' ] );
			expect( node.alpha_field ).toBe( 'alpha' );
			expect( node.beta_field ).toBe( 'beta' );
			delete CommandInterpreterNode.includeNodes.ArgWalk;
		} );

		it( 'throws "unknown class" for an unregistered type and builds nothing', () => {
			const interpreter = makeInterpreter();
			expect( () =>
				dispatch( interpreter, 'make_node', 'Nope x' )
			).toThrow( /unknown class/i );
			expect( Core.node( 'x' ) ).toBeNull();
		} );

		it( 'lets a name collision throw (no pre-check; interpret() wraps it)', () => {
			const interpreter = makeInterpreter();
			dispatch( interpreter, 'make_node', 'Tee dup' );
			expect( () =>
				dispatch( interpreter, 'make_node', 'Node dup' )
			).toThrow( /collision/i );
		} );
	} );

	describe( 'makeNode() (public programmatic graph construction)', () => {
		it( 'creates a registered class, names + sinks it, and returns the node', () => {
			const interp = makeInterpreter();
			const tee = interp.makeNode( 'Tee', 'mytee' );
			expect( Core.node( 'mytee' ) ).toBe( tee );
			expect( tee ).toBeInstanceOf( TeeNode );
			expect( tee.sink ).toBe( interp );
		} );

		it( 'throws unknown class for an unregistered type', () => {
			const interp = makeInterpreter();
			expect( () => interp.makeNode( 'Nope', 'x' ) ).toThrow(
				/unknown class/i
			);
			expect( Core.node( 'x' ) ).toBeNull();
		} );

		it( 'rejects inherited object properties as unregistered types', () => {
			const interp = makeInterpreter();
			for ( const type of [ 'constructor', 'toString', '__proto__' ] ) {
				expect( () =>
					interp.makeNode( type, `prototype-${ type }` )
				).toThrow( `unknown class: ${ type }` );
				expect( Core.node( `prototype-${ type }` ) ).toBeNull();
			}
		} );

		it( 'feeds trailing args through the arguments setter', () => {
			const interp = makeInterpreter();
			const node = interp.makeNode( 'Tee', 't', [ 'a', 'b' ] );
			expect( node.arguments ).toEqual( [ 'a', 'b' ] );
		} );

		it( 'inherits the interpreter debug state for newly-made nodes', () => {
			const interp = makeInterpreter();
			interp.debugState = 3;
			const node = interp.makeNode( 'Tee', 'debugtee' );
			expect( node.debugState ).toBe( 3 );
		} );

		it( '_cmdMakeNode delegates to makeNode (still names + sinks)', () => {
			const interp = makeInterpreter();
			expect( dispatch( interp, 'make_node', 'Tee delegated' ) ).toBe(
				'ok'
			);
			const node = Core.node( 'delegated' );
			expect( node ).toBeInstanceOf( TeeNode );
			expect( node.sink ).toBe( interp );
		} );
	} );

	describe( 'includeNodes substrate registry', () => {
		it( 'registers every substrate node class for make_node', () => {
			for ( const t of [
				'Dumper',
				'Completion',
				'Metadata',
				'Uptime',
				'SseIn',
				'HttpOut',
				'Heartbeat',
			] ) {
				expect(
					CommandInterpreterNode.includeNodes[ t ]
				).toBeDefined();
			}
		} );

		it( 'make_node builds a registered class and sinks it to the interpreter', () => {
			const interpreter = makeInterpreter();
			dispatch( interpreter, 'make_node', 'Metadata mymeta' );
			const node = Core.node( 'mymeta' );
			expect( node ).toBeInstanceOf( MetadataNode );
			expect( node.sink ).toBe( interpreter );
		} );

		it( 'make_node resolves RemoteIpc (the per-worker command channel)', () => {
			const interpreter = makeInterpreter();
			dispatch(
				interpreter,
				'make_node',
				'RemoteIpc violet-ipc-947 aggregator.p13'
			);
			const node = Core.node( 'violet-ipc-947' );
			expect( node ).toBeInstanceOf( RemoteIpcNode );
			expect( node.reader ).toBe( 'aggregator.p13' );
		} );

		// The map is ALSO what a hook hands `makeNode` (ADR-16), so returning it
		// means the registration and the export cannot drift apart.
		it( 'registerNodeClasses returns the map it registered', () => {
			class WombatNode extends Node {}
			const map = { Wombat4471: WombatNode };
			expect( CommandInterpreterNode.registerNodeClasses( map ) ).toBe(
				map
			);
		} );

		it( 'registerNodeClasses merges plugin classes into includeNodes', () => {
			class FooNode extends Node {}
			CommandInterpreterNode.registerNodeClasses( { Foo: FooNode } );
			try {
				expect( CommandInterpreterNode.includeNodes.Foo ).toBe(
					FooNode
				);
				// Existing substrate entries survive the merge.
				expect( CommandInterpreterNode.includeNodes.Tee ).toBe(
					TeeNode
				);
			} finally {
				delete CommandInterpreterNode.includeNodes.Foo;
			}
		} );
	} );

	describe( 'dump_config (mirrors PHP)', () => {
		it( 'emits a make_node line carrying the arguments', () => {
			const interpreter = makeInterpreter();
			dispatch( interpreter, 'make_node', 'Tee t a b' );
			expect( dispatch( interpreter, 'dump_config' ) ).toContain(
				'make_node Tee t a b'
			);
		} );

		it( 'omits nodes with a patron set (the patron recreates them)', () => {
			const interpreter = makeInterpreter();
			dispatch( interpreter, 'make_node', 'Tee owner' );
			dispatch( interpreter, 'make_node', 'Tee sidecar' );
			Core.node( 'sidecar' ).patron = Core.node( 'owner' );
			const out = dispatch( interpreter, 'dump_config' );
			expect( out ).toContain( 'make_node Tee owner' );
			expect( out ).not.toContain( 'sidecar' );
		} );

		it( 'emits set_sink only when the sink is not the interpreter', () => {
			const interpreter = makeInterpreter();
			dispatch( interpreter, 'make_node', 'Tee a' );
			dispatch( interpreter, 'make_node', 'Node b' );
			dispatch( interpreter, 'set_sink', 'a b' );
			const out = dispatch( interpreter, 'dump_config' );
			expect( out ).toContain( 'set_sink a b' );
			// `b` sinks into the interpreter by default → no set_sink line.
			expect( out ).not.toContain( 'set_sink b' );
		} );

		it( 'emits connect_node for a target', () => {
			const interpreter = makeInterpreter();
			dispatch( interpreter, 'make_node', 'Tee a' );
			dispatch( interpreter, 'connect_node', 'a dest' );
			expect( dispatch( interpreter, 'dump_config' ) ).toContain(
				'connect_node a dest'
			);
		} );

		it( 'skips only the backbone (_command_interpreter / _router)', () => {
			const interpreter = makeInterpreter();
			new Node().name = '_router';
			const out = dispatch( interpreter, 'dump_config' );
			expect( out ).not.toContain( '_command_interpreter' );
			expect( out ).not.toContain( '_router' );
		} );

		it( 'dumps _output (a real node, no longer skipped scaffolding)', () => {
			const interpreter = makeInterpreter();
			new Node().name = '_output';
			expect( dispatch( interpreter, 'dump_config' ) ).toContain(
				'_output'
			);
		} );

		it( 'filters node names by a regex glob argument (mirrors PHP)', () => {
			const interpreter = makeInterpreter();
			dispatch( interpreter, 'make_node', 'Tee alpha' );
			dispatch( interpreter, 'make_node', 'Tee beta' );
			const out = dispatch( interpreter, 'dump_config', 'alph' );
			expect( out ).toContain( 'make_node Tee alpha' );
			expect( out ).not.toContain( 'beta' );
		} );

		it( 'a malformed glob matches nothing (empty dump), not a throw', () => {
			const interpreter = makeInterpreter();
			dispatch( interpreter, 'make_node', 'Tee alpha' );
			// PHP: a bad pattern preg_matches false → matches nothing.
			expect( dispatch( interpreter, 'dump_config', '(' ) ).toBe( '' );
		} );
	} );

	describe( 'dispatch / table helpers', () => {
		it( 'dispatch throws for unknown command names', () => {
			const interpreter = makeInterpreter();
			expect( () => interpreter.dispatch( 'nope' ) ).toThrow(
				'unknown command: nope'
			);
		} );

		it( '_tabulate ignores cells beyond the declared column count', () => {
			expect(
				CommandInterpreterNode._tabulate(
					[ 'left' ],
					[ 'ONLY' ],
					[ [ 'value', 'extra' ] ]
				)
			).toBe( 'ONLY\nvalue\n' );
		} );

		it( 'dump_node renders a function-valued node field as (closure)', () => {
			const interpreter = makeInterpreter();
			const n = new Node();
			n.name = 'd';
			n.helper = () => 'yankee-5146';
			const out = dispatch( interpreter, 'dump_node', 'd' );
			expect( out ).toContain( '"helper": "(closure)"' );
			expect( out ).not.toContain( 'yankee-5146' );
		} );
	} );
} );

describe( 'list_timers / list_handles introspection commands', () => {
	test( 'list_timers lists active + inactive timers with an ACTIVE column', () => {
		const timer = new TimerNode();
		timer.name = 'tick0';
		timer.setTimer( 250 );
		const idle = new TimerNode(); // never armed -> inactive
		idle.name = 'idle0';

		const out = dispatch( new CommandInterpreterNode(), 'list_timers' );
		timer.stopTimer();

		expect( out ).toContain( 'ACTIVE' );
		expect( out ).toContain( 'FIRES' );
		expect( out ).toContain( 'tick0' );
		expect( out ).toContain( '250' );
		expect( out ).toContain( 'idle0' );
		expect( out ).toContain( 'no' );
	} );

	test( 'list_handles lists nodes holding an EventSource', () => {
		const sse = new SseInNode();
		sse.name = 'sse0';
		sse._es = { readyState: 1 }; // fake OPEN EventSource

		const out = dispatch( new CommandInterpreterNode(), 'list_handles' );

		expect( out ).toContain( 'sse0' );
		expect( out ).toContain( 'COUNT' );
	} );

	test( 'list_timers -s and list_handles -s return the text tables as keyed rows', () => {
		const timer = new TimerNode();
		timer.name = 'tick0';
		timer.setTimer( 250 ); // own-slot: distinct interval, active
		const sse = new SseInNode();
		sse.name = 'sse0';
		sse._es = { readyState: 1 }; // OPEN

		const ci = new CommandInterpreterNode();
		const timers = dispatch( ci, 'list_timers', [ '-s' ] );
		const handles = dispatch( ci, 'list_handles', [ '-s' ] );
		timer.stopTimer();

		const tick = timers.find( ( r ) => r.name === 'tick0' );
		expect( Object.keys( tick ) ).toEqual( [
			'id',
			'active',
			'interval_ms',
			'mode',
			'next_ms',
			'oneshot',
			'fires',
			'type',
			'name',
		] );
		expect( tick.active ).toBe( true );
		expect( tick.interval_ms ).toBe( 250 );
		expect( tick.mode ).toBe( 'event_framework' );
		expect( tick.next_ms ).toBeNull(); // browser has no event-framework next-fire clock
		expect( tick.oneshot ).toBe( false );
		expect( tick.type ).toBe( 'TimerNode' );

		expect( handles ).toHaveLength( 1 );
		expect( Object.keys( handles[ 0 ] ) ).toEqual( [
			'id',
			'count',
			'type',
			'name',
		] );
		expect( handles[ 0 ].name ).toBe( 'sse0' );
		expect( handles[ 0 ].id ).toBe( 'OPEN' ); // EventSource readyState label
	} );

	test( 'list_timers -s and the text table are the same rows', () => {
		const timer = new TimerNode();
		timer.name = 'tick0';
		timer.setTimer( 250 );

		const ci = new CommandInterpreterNode();
		const text = dispatch( ci, 'list_timers' );
		const rows = dispatch( ci, 'list_timers', [ '-s' ] );
		timer.stopTimer();

		// Every struct row's NAME appears in the rendered table, and the header
		// names the same facts — one source, two renderings.
		for ( const row of rows ) {
			expect( text ).toContain( row.name );
		}
		expect( text ).toContain( '250' );
	} );

	test( 'list_profiles -s is null-free when profiling is off', () => {
		const router = new RouterNode();
		router.name = '_router';
		router.stopTimer();
		RouterNode.profiles( null );
		const rows = dispatch( new CommandInterpreterNode(), 'list_profiles', [
			'-s',
		] );

		// No profiles: just the --total-- row, all zeroes — never null, so a
		// view renders an empty table rather than guarding every field.
		expect( rows ).toHaveLength( 1 );
		expect( rows[ 0 ].what ).toBe( '--total--' );
		expect( rows[ 0 ].count ).toBe( 0 );
	} );
} );
