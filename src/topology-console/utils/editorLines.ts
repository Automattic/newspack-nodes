/**
 * editorLines — turning an Inspector edit into the TSL line that expresses it.
 *
 * The Inspector hands back a whole positional array with one slot changed. The
 * draft holds raw SPANS, quote characters intact, because the quote type
 * carries interpolation semantics. So only the slot the operator
 * edited is a plain value needing quotes; re-quoting the rest would add a
 * layer of quoting on every edit.
 *
 * Holes matter as much as values: positional slots are indexed, so an unset
 * earlier argument has to be written, not skipped, or the edited value lands
 * in the wrong position.
 *
 * The command half decides what a `command_node` line may say: which commands the
 * editor offers as persisted configuration, and whether the line addresses
 * the node itself or its `:config` interpreter.
 */

import { serializeDraftArg, tokenize } from '../../runtime/shell-node';
import {
	applyDefaults,
	positionalTokens,
	trimTrailingEmpties,
	variadicStart,
} from './tslArgs';
import type { ArgumentSpec, CommandSpec } from '../../runtime/node';
import type { ClassEntry } from '../hooks/useCatalogs';
import type { Invocation } from '../../runtime/draft-interpreter-node';

/**
 * The `set_arguments` statement for one node's edited constructor arguments.
 *
 * Every unset slot takes its schema default, and a trailing slot with no
 * default is dropped. An empty token in an earlier slot would not do: PHP's
 * `parse_schema_args` tests `isset()`, and `''` is set, so the declared
 * default is skipped and an int argument coerces to 0.
 *
 * A bound slot whose value still tokenizes to what `current` holds is emitted
 * as that stored span, quotes and all, so an edit re-quotes only the slot it
 * touched. A variadic tail holds spans already, and is emitted as written.
 *
 * @param id      Node name.
 * @param args    The Inspector's positional array (may be sparse).
 * @param current The node's existing arguments, as spans.
 * @param spec    Schema arg list (each entry may carry `default`).
 * @return A `set_arguments` statement.
 */
export function setArgumentsLine(
	id: string,
	args: readonly unknown[],
	current: string[] = [],
	spec: ArgumentSpec[] | null = null
) {
	const filled = positionalTokens( args, spec );
	const tail = variadicStart( spec );
	const tokens: string[] = [];
	for ( let i = 0; i < filled.length; i++ ) {
		const value = filled[ i ];
		// Untouched bound slot: it renders tokenized, so compare the VALUE.
		const span = current[ i ];
		if (
			i < tail &&
			undefined !== value &&
			undefined !== span &&
			value === tokenize( String( span ) ).join( ' ' )
		) {
			tokens.push( span );
			continue;
		}
		tokens.push( serializeDraftArg( value ?? '' ) );
	}
	return [ 'set_arguments', id, ...tokens ].join( ' ' );
}

/**
 * Whether a command may be offered as CONFIGURATION in the topology editor.
 *
 * The editor renders each configurable command as a checkbox, and ticking it
 * serializes `command_node <node>:config <verb>` into the .tsl — so the command
 * runs on every worker boot, forever. That is right for a setting and wrong
 * for an action: `purge` would discard every in-flight request on a restart.
 * A command declaring `action` stays a command, invocable on a live node from the
 * runtime panel and the REPL; it is only withheld from the persisted set.
 * `hidden` is the stronger flag — schema plumbing, shown nowhere at all.
 *
 * @param spec A node_schema `commands[]` entry.
 * @return True when the command belongs in the config editor.
 */
export function isConfigurableCommand( spec: CommandSpec ) {
	return ! spec.hidden && ! spec.action;
}

/**
 * Whether a command on this class is written bare or through `:config`.
 *
 * The form the FILE recorded wins, because that is what the operator wrote,
 * and `viaConfig` carries it. A command the Inspector just added has no recorded
 * form, so the class decides: an interpreter takes its commands bare, every
 * other class through its auto-wired `:config` sibling.
 *
 * @param invocation The command invocation from the draft.
 * @param schema     The class's catalog entry.
 * @return True when the line addresses the `:config` sibling.
 */
export function commandUsesConfig(
	invocation: Partial< Pick< Invocation, 'viaConfig' > >,
	schema: Pick< ClassEntry, 'is_interpreter' > | null | undefined
) {
	if ( undefined !== invocation.viaConfig ) {
		return invocation.viaConfig;
	}
	return ! schema?.is_interpreter;
}

/**
 * A command invocation's arguments, defaults filled and trailing empties dropped.
 *
 * The Inspector's toggle seeds one empty slot per declared argument. Written
 * out bare, those are SET as far as PHP's `parse_schema_args` is concerned, so
 * the declared default is skipped and an int argument coerces to 0 — the same
 * trap `setArgumentsLine` closes for constructor arguments.
 *
 * @param args The invocation's arguments.
 * @param spec The command's schema arg list.
 * @return Argument tokens for the `command_node` line.
 */
export function commandInvocationArgs(
	args: readonly unknown[] | undefined,
	spec: ArgumentSpec[] | null | undefined
) {
	// A schema default may be a number; invocation args are spans.
	return trimTrailingEmpties( applyDefaults( args ?? [], spec ) ).map(
		( a ) => String( a )
	);
}
