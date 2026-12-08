/**
 * The one reader of a `topologies dump` reply, which three nodes poll: the
 * console's OPEN dialog, its Path menu (`TopologyCatalogNode`) and the
 * station's Topology Manager.
 */

import {
	arrayOf,
	isBoolean,
	isNumber,
	isString,
	oneOf,
	shaped,
} from '../../runtime/guards';

/** One topology as `Topologies_CI_Node::cmd_dump()` lists it. */
export interface TopologyListing {
	/** Topology name. */
	name: string;
	/** Its provenance: shipped with a plugin, or the user's own file. */
	source: 'user' | 'stock';
	/** Whether the fleet spawns it. */
	active: boolean;
	/** Its partition count, its own frontmatter applied. */
	num_partitions: number;
	/** The topologies it includes directly. */
	includes: string[];
}

/** A `topologies dump` reply, read. */
export interface TopologyDump {
	/** Every topology, sorted by name. */
	topologies: TopologyListing[];
	/** The writable topology directory; empty until one is configured. */
	userDir: string;
}

/** Whether a `topologies dump` reply holds its listings and directory. */
const isDumpReply = shaped( {
	topologies: arrayOf(
		shaped< TopologyListing >( {
			name: isString,
			source: oneOf( 'user', 'stock' ),
			active: isBoolean,
			num_partitions: isNumber,
			includes: arrayOf( isString ),
		} )
	),
	user_dir: isString,
} );

/**
 * @param body A `topologies dump` reply.
 * @return Its listings and directory, or null for a reply of another shape.
 */
export const topologyDumpOf = ( body: unknown ): TopologyDump | null =>
	isDumpReply( body )
		? { topologies: body.topologies, userDir: body.user_dir }
		: null;
