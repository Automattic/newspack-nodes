/**
 * CatalogContext — the catalogs the canvas, the palette and the inspector read.
 *
 * Nothing between the console root and those three surfaces touches a catalog,
 * so context carries all six rather than a prop chain: the canvas takes
 * `classCatalog`, the palette `classes` and `topologies`, the inspector
 * `classes`, `formatters`, `vaults` and `composeTargets`.
 *
 * Catalogs belong here where the mutation handlers do not, because a class
 * list is the same list whether you are editing a topology or watching a live
 * worker: a catalog has no edit-versus-live branch to resolve, and a handler
 * does. Both graph-surface mounts provide them — the topology console and the
 * debug overlay's inspector tab.
 */

import { createContext, useContext, useMemo } from '@wordpress/element';
import type { ReactNode } from 'react';
import type { VaultEntry } from './components/CtorField';
import type { TopologyListing } from '@newspack-nodes/shared/utils/topologyDump';
import type { ClassEntry } from './hooks/useCatalogs';

/** The six catalogs a provider publishes. */
interface Catalogs {
	/** One class entry per shell name; the canvas reads its port flags. */
	classCatalog: Readonly< Record< string, ClassEntry > >;
	/**
	 * Class list — the palette's tiles and the inspector's command schemas.
	 */
	classes: readonly ClassEntry[];
	/** Registered formatter names, offered in the argument editors. */
	formatters: readonly string[];
	/** Vault catalog, behind the `vault_id` and `vault_group` pickers. */
	vaults: readonly VaultEntry[];
	/** `topologies dump` entries, the palette's topology tiles. */
	topologies: readonly TopologyListing[];
	/**
	 * The Compose modal's "To" list. A mount that supplies none leaves it
	 * undefined, so the inspector falls back to the ids of the graph on
	 * screen.
	 */
	composeTargets: string[] | undefined;
}

/** The registries an argument editor offers. */
export type ArgCatalogs = Pick< Catalogs, 'formatters' | 'vaults' >;

/**
 * The context itself, private to this module. `null` is the no-provider
 * sentinel `useCatalog()` refuses on, never a value a provider supplies.
 */
const CatalogContext = createContext< Catalogs | null >( null );

/**
 * The empty default every absent list catalog shares. Module-level, because a
 * fresh `[]` per render is a fresh identity: the memo below would then rebuild
 * its value every render and re-render every memoised consumer.
 */
const NO_ENTRIES = Object.freeze( [] );

/**
 * The empty default an absent `classCatalog` takes, module-level for the same
 * reason as `NO_ENTRIES`.
 */
const NO_SCHEMAS = Object.freeze( {} );

/**
 * Publishes the six catalogs to every graph surface mounted below.
 *
 * An absent list catalog is empty, and an absent `classCatalog` an empty
 * record.
 *
 * @param props The catalogs, and the consumers.
 * @return The provider.
 */
export function CatalogProvider( {
	classCatalog = NO_SCHEMAS,
	classes = NO_ENTRIES,
	formatters = NO_ENTRIES,
	vaults = NO_ENTRIES,
	topologies = NO_ENTRIES,
	// NOT defaulted: `composeTargets ?? parsed.nodes` needs undefined.
	composeTargets,
	children,
}: Partial< Catalogs > & { children?: ReactNode } ) {
	const value = useMemo(
		() => ( {
			classCatalog,
			classes,
			formatters,
			vaults,
			topologies,
			composeTargets,
		} ),
		[
			classCatalog,
			classes,
			formatters,
			vaults,
			topologies,
			composeTargets,
		]
	);
	return (
		<CatalogContext.Provider value={ value }>
			{ children }
		</CatalogContext.Provider>
	);
}

/**
 * Reads the catalogs from the nearest provider.
 *
 * Throwing beats serving empty catalogs: an empty `classes` leaves the palette
 * with nothing to drag and the inspector with no schema for the selected node,
 * which reads as a broken topology rather than a missing provider.
 *
 * @return The catalogs the nearest provider publishes.
 */
export function useCatalog() {
	const value = useContext( CatalogContext );
	if ( ! value ) {
		throw new Error( 'useCatalog called outside a CatalogProvider' );
	}
	return value;
}
