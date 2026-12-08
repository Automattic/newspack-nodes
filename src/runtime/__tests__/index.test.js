import * as runtime from '../index';
import { attemptEach, messageOf, raise } from '../failures';

test( 'public surface exports everything used by dashboards', () => {
	expect( runtime.Node ).toBeDefined();
	expect( runtime.RouterNode ).toBeDefined();
	expect( runtime.TeeNode ).toBeDefined();
	expect( runtime.HookNode ).toBeDefined();
	expect( runtime.CallbackNode ).toBeDefined();
	expect( runtime.TimerNode ).toBeDefined();
	expect( runtime.CommandInterpreterNode ).toBeDefined();
	expect( runtime.FetcherNode ).toBeDefined();
	expect( runtime.SseInNode ).toBeDefined();
	expect( runtime.commandTransport ).toBeDefined();
	expect( runtime.defaultTransport ).toBeDefined();
	expect( runtime.Core ).toBeDefined();
	expect( runtime.useNodeState ).toBeDefined();
	expect( runtime.useNodeFill ).toBeDefined();
	expect( runtime.TYPE ).toBe( 0 );
	expect( runtime.TM_COMMAND ).toBe( 8 );
	expect( runtime.newMessage ).toBeDefined();
} );

test( 'leaves the guard kit to its own specifier, so it has one spelling', () => {
	expect( runtime ).not.toHaveProperty( 'isRecord' );
	expect( runtime ).not.toHaveProperty( 'shaped' );
	expect( runtime ).not.toHaveProperty( 'misshapen' );
} );

test( 'public surface exports the one attempt-all loop, its raise and its message reader', () => {
	expect( runtime.attemptEach ).toBe( attemptEach );
	expect( runtime.raise ).toBe( raise );
	expect( runtime.messageOf ).toBe( messageOf );
} );
