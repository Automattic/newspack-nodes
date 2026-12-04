/**
 * useSaveTopology — `topologies save`, as a one-shot on the batched tick.
 *
 * A save writes the user TSL file and restarts every fleet running that
 * topology, so it must go exactly once: a replayed save restarts those fleets
 * a second time. That is why it is a `useCommandOnce` and not a poll.
 *
 * `save()` hands back no Promise. The server replies TO=FROM, so the answer
 * lands on this hook's own result node and reaches the caller through `onDone`
 * (ADR-7).
 *
 * `useCommandOnce` names each send by its first token, so the topology name —
 * never the TSL body — is what addresses the reply. A body in that position is
 * a document rather than an identity, and past 128 characters it is dropped.
 */

import { useCallback } from '@wordpress/element';
import { useCommandOnce } from '@newspack-nodes/shared/hooks/useCommandOnce';
import { formatCommandArgs } from '../../runtime/command-args';
import { isRecord, isStringList } from '../../runtime/message';
import { TOPOLOGIES_CI } from './useCatalogs';
import type { OnDone } from '@newspack-nodes/shared/hooks/useCommandOnce';

/** What `topologies save` answers, as far as the console reads it. */
export interface SaveAnswer {
	/** The topology written. */
	name: string;
	/** The fleets the write restarted. */
	restarted_fleets?: string[];
}

/**
 * @param value What `topologies save` answered.
 * @return Whether it is a `SaveAnswer`.
 */
export function isSaveAnswer( value: unknown ): value is SaveAnswer {
	return (
		isRecord( value ) &&
		'string' === typeof value.name &&
		( undefined === value.restarted_fleets ||
			isStringList( value.restarted_fleets ) )
	);
}

/**
 * Mounts the `topologies save` command on the console's batched tick.
 *
 * @param onDone Runs once per reply. `args[0]` is the topology the reply
 *               answered for, and `result` carries the command's
 *               `{name, path, restarted_fleets}`; `restarted_fleets` is what
 *               tells the operator which workers the write took down and
 *               brought back.
 * @return `save()` parks the write for the next tick; `pending` holds while
 *   one is outstanding.
 */
export function useSaveTopology( onDone?: OnDone ) {
	const { run, pending } = useCommandOnce( {
		group: TOPOLOGIES_CI,
		ci: TOPOLOGIES_CI,
		command: 'save',
		sendsOnRemoval: true,
		onDone,
	} );

	// `save <name> <tsl…>`: name then the rest-of-line .tsl body.
	const save = useCallback(
		( { name, tsl }: { name: string; tsl: string } ) =>
			run( formatCommandArgs( [ name, tsl ] ) ),
		[ run ]
	);

	return { save, pending };
}
