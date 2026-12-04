/**
 * The console's catalogs — the palette's substrate classes, the OPEN dialog's
 * saved topologies and the vault pickers' entries — plus the on-demand
 * reader for one topology's body.
 *
 * Each catalog is the same slice on the batched poll: one catalog command per tick,
 * published as state. The tick IS the retry, so a session that turns over
 * recovers on its own and a save owes the OPEN dialog no reload; a bad tick
 * keeps whatever is already on screen, since an empty palette is the worse
 * answer. Batched, a catalog costs no request of its own. A one-shot load
 * behind a latch or a memoised promise is the shape this rejects: its first
 * failure empties the list for the life of the page, and nothing asks again.
 *
 * `loading` goes false the moment a failure is in hand, because the poll keeps
 * asking behind it — a broken catalog shows its error rather than a spinner
 * that never stops. Each catalog also carries the slice's `refresh()`, for a
 * caller that has just CHANGED the list and should not wait out the cadence.
 *
 * `useTopology` is the exception and stays one: one topology's BODY, asked for
 * by name on demand rather than polled.
 *
 * Every command a console control sends belongs to the group named for the
 * server CI it reaches, so each CI's traffic passes a Tap of its own —
 * `topologies:shell`, `layouts:shell`, `classes:shell` and `vault:shell` — and
 * `connect <ci>:shell` watches that family. The fleet board and the Vault
 * screen send under the `topologies` and `vault` groups too, so a page mounting
 * one of them beside the console shares that Tap. The four constants below are
 * the one spelling of each, used as both the group and the CI mount. Typed
 * REPL lines pass `_shell` instead.
 */

import { useCallback, useState } from '@wordpress/element';
import { useCatalogSlice } from '@newspack-nodes/shared/hooks/useBatchedPoll';
import { useCommandOnce } from '@newspack-nodes/shared/hooks/useCommandOnce';
import { formatCommandArgs } from '../../runtime/command-args';
import { Core } from '../../runtime/core';
import { isRecord, isStringList, optionalIs } from '../../runtime/message';
import { isMetadataGraphEdge } from '../../runtime/metadata-node';
import { isExpandedNode } from '../../runtime/draft-interpreter-node';
import { views } from '../nodes/register';
import { isIncludeNode } from '../components/IncludeTree';
// The vault dropdown reads the Vault screen's own slice, so it shares its view.
import { views as vaultViews } from '../../vault/nodes/register';
import type { VaultListModel } from '../../vault/nodes/register';
import type { ArgumentSpec, CommandSpec } from '../../runtime/node';
import type { CatalogEntry } from '../../runtime/draft-interpreter-node';
import type { TopologyListing } from '@newspack-nodes/shared/utils/topologyDump';
import type { MetadataGraphEdge } from '../../runtime/metadata-node';
import type { Expansion } from './useExpandedIncludes';

/** Topology reads and writes, the Path menu's catalog and the OPEN dialog. */
export const TOPOLOGIES_CI = 'topologies';

/** Each topology's saved canvas positions. */
export const LAYOUTS_CI = 'layouts';

/** The palette's catalog of Node classes. */
const CLASSES_CI = 'classes';

/** The vault_id and vault_group pickers' servers. */
const VAULT_CI = 'vault';

/**
 * One `classes dump` entry: a Node class the console can build, the
 * serializable half of its `node_schema()` inlined.
 */
export interface ClassEntry extends CatalogEntry {
	/** The palette group it is filed under. */
	category: string;
	/** One line saying what it does. */
	description: string;
	/** Positional constructor arguments. */
	arguments: ArgumentSpec[];
	/** Commands its `:config` answers, handlers stripped. */
	commands: CommandSpec[];
	/** Whether a card draws an input port. */
	accepts_fill: boolean;
	/** Whether a card draws an output port. */
	has_target: boolean;
	/** Addressed directly rather than through `:config`. */
	is_interpreter: boolean;
	/** Its target is a list. */
	fans_out: boolean;
	/** Events `register` accepts; the in-page catalog lists none. */
	registrations?: string[];
	/** The TM_REQUEST verbs it answers, shaped as commands. */
	requests?: CommandSpec[];
}

/** A class catalog as its readers see it, whichever runtime it lists. */
export interface ClassCatalog {
	/** The classes, sorted by category, then shell name. */
	classes: ClassEntry[];
	/** Registered formatter names. */
	formatters: string[];
	/** True until the first answer lands, false once a failure is in hand. */
	loading: boolean;
	/** The slice's refusal, a string, or null. */
	error: string | null;
}

/**
 * `topologies get`'s answer: one file, and the graph its includes compose.
 * The server sends every field; each reader copes with any but the name and
 * the TSL missing, so the type says only what a reader may count on.
 */
interface TopologyReply {
	/** The topology's name. */
	name: string;
	/** `user` or `stock`. */
	source?: string;
	/** The file's TSL source. */
	tsl: string;
	/** The includes the file declares itself. */
	includes?: string[];
	/** What those includes compose. */
	expanded?: Partial< Expansion >;
	/** The whole topology's resolved `<ns:key>` config edges. */
	resolved_config_edges?: MetadataGraphEdge[];
}

/**
 * @param value What `topologies get` answered.
 * @return Whether it is a `TopologyReply`.
 */
function isTopologyReply( value: unknown ): value is TopologyReply {
	if ( ! isRecord( value ) ) {
		return false;
	}
	const { source, includes, expanded } = value;
	const edges = value.resolved_config_edges;
	return (
		'string' === typeof value.name &&
		'string' === typeof value.tsl &&
		optionalIs( source, 'string' ) &&
		( undefined === includes || isStringList( includes ) ) &&
		( undefined === expanded || isExpansionReply( expanded ) ) &&
		( undefined === edges ||
			( Array.isArray( edges ) && edges.every( isMetadataGraphEdge ) ) )
	);
}

/**
 * Whether a value is an expansion `shape()` can complete: each list it holds
 * is well formed, and any it lacks reads as empty.
 *
 * @param value What `topologies expand` or `topologies get` answered.
 * @return Whether it is a partial `Expansion`.
 */
export function isExpansionReply(
	value: unknown
): value is Partial< Expansion > {
	if ( ! isRecord( value ) || Array.isArray( value ) ) {
		return false;
	}
	const { nodes, edges, tree, hulls } = value;
	return (
		( undefined === nodes ||
			( Array.isArray( nodes ) && nodes.every( isExpandedNode ) ) ) &&
		( undefined === edges ||
			( Array.isArray( edges ) &&
				edges.every( isMetadataGraphEdge ) ) ) &&
		( undefined === tree || isIncludeNode( tree ) ) &&
		( undefined === hulls || isHulls( hulls ) )
	);
}

/**
 * @param value An expansion's `hulls`.
 * @return Whether it maps each include to its node names.
 */
function isHulls( value: unknown ): value is Expansion[ 'hulls' ] {
	if ( Array.isArray( value ) ) {
		return 0 === value.length;
	}
	return isRecord( value ) && Object.values( value ).every( isStringList );
}

/** A polled catalog's options. */
interface CatalogOptions {
	/** False, the default, costs no request at all. */
	enabled?: boolean;
}

/**
 * The palette's catalog: every Node class this site can build, and the
 * formatter names an argument may pick from.
 *
 * @param o Whether the palette asks for its catalog.
 * @return `classes` are the `classes dump` entries — one per Node class the
 *   palette may offer, the serializable half of its `node_schema()` inlined,
 *   sorted by category then shell name; `formatters` are the registry's
 *   names. Both stay empty until the first reply lands, which is what
 *   `loading` reads.
 */
export function useClassCatalog( {
	enabled = false,
}: CatalogOptions = {} ): ClassCatalog {
	const model = useCatalogSlice< {
		classes: ClassEntry[];
		formatters: string[];
	} >( {
		group: CLASSES_CI,
		scope: 'classes',
		ci: CLASSES_CI,
		command: 'dump',
		viewClass: views.ClassCatalogView,
		key: 'classes',
		enabled,
	} );

	return {
		...model,
		classes: model.classes ?? [],
		formatters: model.formatters ?? [],
	};
}

/**
 * The OPEN dialog's catalog of saved topologies, and the directory a save
 * writes into.
 *
 * @param o Options; the dialog enables it only while it is open.
 * @return `topologies` are the `topologies dump` entries (`name`, `source`,
 *   `active`, `num_partitions`, `frontmatter`, `includes`), sorted by name;
 *   `userDir` is the writable topology directory, empty when unconfigured.
 */
export function useTopologyList( { enabled = false }: CatalogOptions = {} ) {
	const model = useCatalogSlice< {
		topologies: TopologyListing[];
		userDir: string;
	} >( {
		group: TOPOLOGIES_CI,
		scope: 'topologies',
		ci: TOPOLOGIES_CI,
		command: 'dump',
		viewClass: views.TopologyListView,
		key: 'topologies',
		enabled,
	} );

	return {
		...model,
		topologies: model.topologies ?? [],
		userDir: model.userDir ?? '',
	};
}

/**
 * The vault_id and vault_group pickers' servers, in option shape.
 *
 * @param o Whether the pickers ask for their servers.
 * @return `vaults` keeps the id, url and group of each record `vault list`
 *   answers with, dropping the username and the credential flags a dropdown
 *   cannot render.
 */
export function useVaults( { enabled = false }: CatalogOptions = {} ) {
	const model = useCatalogSlice< VaultListModel >( {
		group: VAULT_CI,
		scope: 'vault',
		ci: VAULT_CI,
		viewClass: vaultViews.VaultListView,
		key: 'servers',
		enabled,
	} );

	return {
		...model,
		vaults: ( model.servers ?? [] ).map( ( v ) => ( {
			id: v.id,
			url: v.url ?? '',
			group: v.group ?? '',
		} ) ),
	};
}

/**
 * One topology's TSL body and the metadata the console opens it with, asked for
 * by name rather than polled.
 *
 * `open( name )` names what is wanted, the next tick asks for it, and the answer
 * arrives as published state. A promise-returning `fetch( name )` cannot: minted
 * from a React callback, it leaves with that callback's task rather than in
 * the router's tick, so its POST never joins the tick's.
 *
 * Being a read, it retries — an unanswered ask is what leaves an editor open on
 * half a page. Being answered is what stops it, refusal included, so a topology
 * that does not exist costs one command rather than one every five seconds.
 *
 * @param o The reader's slice, whether it may ask, and the expansion's form.
 * @return `open()` requests a topology by name; `topology` is the answer to
 *   the most recent one — `{name, source, tsl, includes, expanded,
 *   resolved_config_edges, owned}` — or null while an ask is outstanding.
 */
export function useTopology( {
	scope,
	enabled = true,
	groupChildren = true,
}: {
	/**
	 * Names this reader's own slice, `<scope>-topology`. Two readers wanting
	 * two different topologies are two slices, never one node demultiplexing
	 * — see ADR-7.
	 */
	scope: string;
	/** Defaults to true; false makes `open()` a no-op. */
	enabled?: boolean;
	/** False asks for the expansion with each Vault_Group as written, none of its members. */
	groupChildren?: boolean;
} ) {
	const [ reply, setReply ] = useState< TopologyReply | null >( null );
	const { run, error, pending } = useCommandOnce( {
		group: TOPOLOGIES_CI,
		ci: TOPOLOGIES_CI,
		command: 'get',
		scope: `${ scope }-topology`,
		retry: true,
		onDone: ( { result: answer } ) => {
			if ( isTopologyReply( answer ) ) {
				setReply( answer );
				return;
			}
			if ( null !== answer ) {
				Core.printLessOften(
					'ERROR: useTopology: get answered no topology'
				);
			}
			setReply( null );
		},
	} );
	const open = useCallback(
		( name: string ) => {
			if ( enabled && name ) {
				run(
					formatCommandArgs(
						[ name ],
						groupChildren ? {} : { group_children: false }
					)
				);
			}
		},
		[ enabled, groupChildren, run ]
	);

	return {
		open,
		// While a newer ask is outstanding the previous answer is not "mine".
		topology: pending ? null : reply,
		loading: pending,
		error,
	};
}
