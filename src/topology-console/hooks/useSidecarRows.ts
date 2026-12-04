/**
 * useSidecarRows — the live rows of the owned nodes the console shows, which
 * the schematic never draws: a sidecar in the Inspector, opened from its
 * owner's "…" or by a press of it on the force canvas, and every open grid of
 * sidecar cards. One `SidecarRowsNode` poller asks `dump_metadata -o` of
 * `_cwd` for each owner and the sidecars it lists, the owners riding on FROM
 * so only an answer about them publishes, and its first ask leaves on the
 * mount. It refreshes as the canvas does: every two seconds up to 200 rows,
 * slower past them. A change of owners re-asks the same poller at once,
 * which keeps every row it holds for a name still covered until the new
 * answer lands.
 */

import { Core } from '../../runtime/core';
import { useNodeField } from '../../runtime/react';
import { usePoller } from './usePoller';
import {
	OWNED_FLAG,
	SidecarRowsNode,
	isSidecarRowsNode,
} from '../nodes/sidecar-rows-node';
import type { MetadataGraph } from '../../runtime/metadata-node';

/** Registered name of the poller asking for the shown sidecars' rows. */
export const SIDECAR_POLLER = 'sidecar:fetch';

/**
 * Poll the rows of `owners` and of the sidecars each lists, while any is set.
 *
 * @param owners The nodes whose rows and sidecars to show; none mounts nothing.
 * @return The rows held for the owners asked, which an optimistic edit may
 *   patch; the snapshot of the last reply, which the rates sample; both null
 *   before any answer. And the names an answer covered, a row or none.
 */
export function useSidecarRows( owners: string[] ): {
	graph: MetadataGraph | null;
	snapshot: MetadataGraph | null;
	answered: string[];
} {
	const graph = usePoller( {
		name: SIDECAR_POLLER,
		nodeClass: SidecarRowsNode,
		guard: isSidecarRowsNode,
		verb: 'dump_metadata',
		args: [ OWNED_FLAG, ...owners ],
		field: 'metadata',
		subject: owners.join( ' ' ),
		enabled: owners.length > 0,
		retarget: true,
	} ).value;
	useNodeField( SIDECAR_POLLER, isSidecarRowsNode, 'snapshot' );
	const poller = graph
		? Core.nodeOf( SIDECAR_POLLER, isSidecarRowsNode )
		: null;
	return {
		graph,
		snapshot: poller?.snapshot ?? null,
		answered: poller?.answered ?? [],
	};
}
