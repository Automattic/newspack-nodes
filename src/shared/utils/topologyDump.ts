/**
 * The one reader of a `topologies dump` reply, which three nodes poll: the
 * console's OPEN dialog, its Path menu (`TopologyCatalogNode`) and the
 * station's Topology Manager.
 */

import { isRecord, isStringList } from '../../runtime/message';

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

/**
 * @param body A `topologies dump` reply.
 * @return Its listings and directory, or null for a reply of another shape.
 */
export function topologyDumpOf( body: unknown ): TopologyDump | null {
	if (
		! isRecord( body ) ||
		! Array.isArray( body.topologies ) ||
		! body.topologies.every( isTopologyListing ) ||
		'string' !== typeof body.user_dir
	) {
		return null;
	}
	return { topologies: body.topologies, userDir: body.user_dir };
}

/**
 * @param value One entry of a dump's `topologies`.
 * @return Whether it is a topology as the dump lists it.
 */
function isTopologyListing( value: unknown ): value is TopologyListing {
	return (
		isRecord( value ) &&
		'string' === typeof value.name &&
		( 'user' === value.source || 'stock' === value.source ) &&
		'boolean' === typeof value.active &&
		'number' === typeof value.num_partitions &&
		isStringList( value.includes )
	);
}
