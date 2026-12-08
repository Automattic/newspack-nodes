/**
 * A bundle's source module: one declaration, made fresh each time the module
 * is evaluated, as a second bundle inlining it evaluates it again.
 */

import { registerSource } from '../../registry';
import { anyValue } from '../../../../runtime/guards';

/** What this copy declares. */
export const TUI = {
	kind: 'command',
	model: anyValue,
	group: 'alpine-7820',
	ci: 'tern-7820',
	command: 'sing',
	args: () => [],
	params: {},
};

registerSource( 'tui-7820', TUI );
