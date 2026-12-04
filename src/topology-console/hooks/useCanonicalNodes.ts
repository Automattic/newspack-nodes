/**
 * useCanonicalNodes — the node names a topology DECLARES, and the drift test
 * that reads them.
 *
 * A topology declares its own `make_node`s and everything its `include`s
 * bring, since `topologies get` ships the composed graph; an owner's sidecars
 * never reach the canvas, so they need no place here. A live node outside
 * that set, and outside the reserved `_`-prefixed console infrastructure, was
 * added at runtime through the console or a `make_node` command: the canvas
 * paints that drift distinctly.
 *
 * The set is empty until the `.tsl` answer lands, and stays empty for a name
 * with no registered `.tsl` behind it — no topology open, or an unsaved draft.
 * It is empty too while the PHP class catalog is loading or has failed, since
 * the graph cannot be read without it.
 * Callers MUST read an empty set as "no drift information", never as
 * "everything drifted".
 */

import { useEffect, useMemo } from '@wordpress/element';
import { useTopology } from './useCatalogs';
import type { ClassCatalog } from './useCatalogs';
import { graphFromTsl } from '../utils/draftToGraph';
import type { MetadataGraphNode } from '../../runtime/metadata-node';

/**
 * The live nodes a topology does not declare — the runtime drift to paint.
 *
 * A `_`-prefixed name is reserved console infrastructure the worker mounts,
 * never a line a topology file carries, so it is never drift. A node a
 * declared node publishes, at any depth along its `owner` chain, is declared
 * through it: a `Vault_Group`'s children are built from the Vault, not written
 * in the `.tsl` (ADR-21). Null is the "canonical set unknown" answer: it makes
 * the caller skip drift coloring altogether, where an empty set would flag
 * every node on the canvas.
 *
 * @param nodes     Live graph nodes.
 * @param canonical Canonical node names from the `.tsl`.
 * @return Drifted node ids, or null when canonical is empty.
 */
export function driftNodeIds(
	nodes: Pick< MetadataGraphNode, 'id' | 'owner' >[] | null,
	canonical: Set< string > | null
): Set< string > | null {
	if ( ! canonical || canonical.size === 0 ) {
		return null;
	}
	const ownerOf = new Map< string, string | undefined >(
		( nodes || [] ).map( ( n ) => [ n.id, n.owner ] )
	);
	const declared = ( id: string ) => {
		const seen = new Set< string >();
		for (
			let at: string | undefined = id;
			at && ! seen.has( at );
			at = ownerOf.get( at )
		) {
			if ( canonical.has( at ) ) {
				return true;
			}
			seen.add( at );
		}
		return false;
	};
	const out = new Set< string >();
	for ( const n of nodes || [] ) {
		if ( ! n.id.startsWith( '_' ) && ! declared( n.id ) ) {
			out.add( n.id );
		}
	}
	return out;
}

/**
 * The one empty set every "canonical set unknown" render hands back, so a
 * consumer comparing by reference never re-renders on it.
 */
const NO_NAMES = new Set< string >();

/**
 * The node names `topology` declares, read from its registered `.tsl`.
 *
 * The reader publishes one answer at a time, so the answer counts only once
 * `loaded.name` matches the name asked for. Reading the previous topology's
 * answer would paint every node of the new one as drift.
 *
 * @param topology Topology name, or '' for none.
 * @param catalog  The PHP class catalog slice, `{ classes, loading, error }`: a topology is always read against it.
 * @return Canonical node names from the topology's `.tsl`.
 */
export function useCanonicalNodes(
	topology: string,
	catalog: ClassCatalog
): Set< string > {
	const { open, topology: loaded } = useTopology( {
		scope: 'canonical',
		enabled: !! topology,
	} );

	useEffect( () => {
		open( topology );
	}, [ topology, open ] );

	return useMemo( () => {
		// Without the class catalog no graph can be read: the set is unknown.
		if (
			! topology ||
			loaded?.name !== topology ||
			catalog.loading ||
			catalog.error
		) {
			return NO_NAMES;
		}
		// Seeded: a file's own edges may name a borrowed node.
		const parsed = graphFromTsl(
			loaded.tsl,
			loaded.expanded ?? null,
			catalog.classes
		);
		// A borrowed node is canonical: declared, just in another file.
		const borrowed = ( loaded.expanded?.nodes || [] ).map(
			( n ) => n.name
		);
		return new Set( [ ...parsed.nodes.map( ( n ) => n.id ), ...borrowed ] );
	}, [ topology, loaded, catalog.classes, catalog.loading, catalog.error ] );
}
