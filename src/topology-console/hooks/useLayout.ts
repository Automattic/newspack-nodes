/**
 * useLayout — canvas-position layouts (`layouts get` / `layouts save`) on the
 * console's batched tick.
 *
 * A layout is stored apart from the topology it arranges, one file per name.
 * Positions written into the .tsl would route every drag through `topologies
 * save`, which restarts the matching active fleet.
 *
 * Two hooks' worth of nodes, not one: a get and a save can be outstanding at
 * once, and a node carries a single command. Splitting them is what keeps each
 * reply unambiguous without an op-id (ADR-7).
 *
 * The get is a READ, so it re-asks a request that goes missing. The console
 * holds the canvas until the layout resolves, and a lost reply would leave it
 * waiting instead of auto-fitting. The save is a write and goes exactly once.
 */

import { useCallback } from '@wordpress/element';
import { useCommandOnce } from '@newspack-nodes/shared/hooks/useCommandOnce';
import { formatCommandArgs } from '../../runtime/command-args';
import { isRecord } from '../../runtime/message';
import { LAYOUT_AUTO } from './useCanvasLayout';
import { LAYOUTS_CI } from './useCatalogs';
import type { OnDone } from '@newspack-nodes/shared/hooks/useCommandOnce';

/** Saved positions by node id, or `LAYOUT_AUTO` for an untouched layout. */
export type SavedPositions = Record< string, number[] > | typeof LAYOUT_AUTO;

/** What `layouts get` and `layouts save` answer. */
export interface LayoutAnswer {
	/** The topology the layout arranges. */
	name: string;
	positions: SavedPositions;
}

/**
 * @param value What a `layouts` command answered.
 * @return Whether it is a `LayoutAnswer`.
 */
export function isLayoutAnswer( value: unknown ): value is LayoutAnswer {
	if ( ! isRecord( value ) || 'string' !== typeof value.name ) {
		return false;
	}
	const { positions } = value;
	return (
		LAYOUT_AUTO === positions ||
		( isRecord( positions ) &&
			! Array.isArray( positions ) &&
			Object.values( positions ).every(
				( point ) =>
					Array.isArray( point ) &&
					point.every( ( one ) => 'number' === typeof one )
			) )
	);
}

/**
 * Mounts the `layouts get` and `layouts save` commands on the console's batched
 * tick and hands back the sender for each.
 *
 * @param o Reply handlers, each run once per reply.
 * @return `fetchLayout()` asks for a topology's saved positions; `saveLayout()`
 *   writes them, `positions` keying each node id to its `[x, y]` pair or
 *   being LAYOUT_AUTO. Neither returns a promise — the answer arrives at the
 *   handler.
 */
export function useLayout( {
	onFetched,
	onSaved,
}: {
	/**
	 * Runs on the get's reply. `result` is `{name, positions}`,
	 * `positions` a map or LAYOUT_AUTO, which is also the answer without
	 * a saved file; `args[0]` names the topology it was asked for.
	 */
	onFetched?: OnDone;
	/**
	 * Runs on the save's reply. `result` is `{name, path, positions}`,
	 * the positions being LAYOUT_AUTO, the file removed, or the entries
	 * that survived the server's validation.
	 */
	onSaved?: OnDone;
} = {} ) {
	const { run: runGet } = useCommandOnce( {
		group: LAYOUTS_CI,
		ci: LAYOUTS_CI,
		command: 'get',
		retry: true,
		onDone: onFetched,
	} );
	const { run: runSave } = useCommandOnce( {
		group: LAYOUTS_CI,
		ci: LAYOUTS_CI,
		command: 'save',
		sendsOnRemoval: true,
		onDone: onSaved,
	} );

	/** Ask for one topology's saved positions by name. */
	const fetchLayout = useCallback(
		( name: string ) => runGet( formatCommandArgs( [ name ] ) ),
		[ runGet ]
	);

	/**
	 * Send `save <name> <positions-json>`, the blob whole in one token. The
	 * name leads, so the reply is addressed by it rather than by a body that
	 * would overrun the substrate's FROM cap.
	 */
	const saveLayout = useCallback(
		( { name, positions }: { name: string; positions: object | string } ) =>
			runSave(
				formatCommandArgs( [ name, JSON.stringify( positions ) ] )
			),
		[ runSave ]
	);

	return { fetchLayout, saveLayout };
}
