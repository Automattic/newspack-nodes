/**
 * composeTargets — the destinations the message composer offers, read off the
 * graph the operator is looking at.
 *
 * Both canvases share it: the topology console passes `parsed.nodes`, the
 * debug overlay `graph.nodes`.
 */

import names from '../../runtime/reserved-node-names.json';
import type { MetadataGraphNode } from '../../runtime/metadata-node';

/**
 * Build the composer's full "To (node)" list from the VIEWED graph.
 *
 * The source is the viewed graph and never `Core.nodes`, which at a remote
 * worker cwd holds only the browser's own scaffolding (SseIn, HttpOut and the
 * rest) rather than the worker's nodes. `_command_interpreter` leads for two
 * reasons: `parseMetadata` hides the backbone, so graphs never carry it, and
 * the modal preselects the first entry, which is the destination a command
 * wants. Every other node contributes its own id, plus its `<id>:config`
 * interpreter ONLY when `node.has_config` reports one registered — most nodes
 * have none, so synthesizing that address for all of them offers dead targets.
 *
 * @param nodes The graph on screen.
 * @return Compose target ids: `_command_interpreter`, then the rest
 *         deduplicated and sorted. A node with no id is skipped.
 */
export function buildComposeTargets(
	nodes: Partial< Pick< MetadataGraphNode, 'id' | 'has_config' > >[]
) {
	const rest = new Set< string >();
	for ( const node of nodes || [] ) {
		const id = node?.id;
		if ( ! id || id === names.COMMAND_INTERPRETER ) {
			continue;
		}
		rest.add( id );
		if ( node.has_config ) {
			rest.add( `${ id }:config` );
		}
	}
	return [ names.COMMAND_INTERPRETER, ...Array.from( rest ).sort() ];
}
