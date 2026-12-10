/**
 * What a host builds its graph with: the lighting a selection gives the nodes
 * and lines.
 */

import { classes } from '../components/Modal';
import type { GraphLink, GraphNode, HostGraph } from './model';

/** The nodes and lines a host hands the graph. */
type LitGraph = Pick< HostGraph, 'nodes' | 'links' >;

/**
 * The graph with a node's lines and what they reach lit, the rest dimmed,
 * each class added to those the host gave.
 *
 * @param graph    The graph.
 * @param selected The node's id, or null to light none.
 * @return The graph it was handed, for null.
 */
export function lightGraph(
	graph: LitGraph,
	selected: string | null
): LitGraph {
	if ( null === selected ) {
		return graph;
	}
	const touches = ( { source, target }: GraphLink ) =>
		selected === source || selected === target;
	const lit = new Set( [
		selected,
		...graph.links
			.filter( touches )
			.flatMap( ( { source, target } ) => [ source, target ] ),
	] );
	const shade = < T extends GraphNode | GraphLink >(
		item: T,
		on: boolean
	) => ( {
		...item,
		className: classes( item.className, on ? 'is-lit' : 'is-dimmed' ),
	} );
	return {
		nodes: graph.nodes.map( ( node ) => shade( node, lit.has( node.id ) ) ),
		links: graph.links.map( ( link ) => shade( link, touches( link ) ) ),
	};
}
