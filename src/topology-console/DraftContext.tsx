/**
 * DraftContext — the draft document's editor surface.
 *
 * The document has two faces, and only one of them is TSL.
 *
 * The COMMAND face is the grammar: `run( line )` sends the same line live mode
 * sends, and the only difference is which interpreter receives it — a cwd.
 *
 * The EDITOR face is everything an editor needs that TSL cannot say, plus the
 * one thing it can say only a line at a time. One rule covers it:
 *
 *   **TSL edits one thing per line; an editor holds the whole map.**
 *
 * `command_node` only ever appends and has no removal spelling, so "these are
 * the commands" needs `replaceCommands`. `secure` sets a level and a bare
 * `secure` means 1, while `insecure` declares a third state rather than
 * removing the line, so "undeclared" needs `clearSecure`. `replaceFrontmatter`
 * is the weaker case: `var <name> =` DOES delete, so it is expressible as a
 * diff — it stays because the settings panel holds the whole map already.
 * `load` replaces a whole document, which is why loading is not a command either.
 *
 * This module IS that editor face. Nothing outside it touches the interpreter:
 * a consumer that reached past these operations would be inventing a second,
 * undocumented way to change the document, and two spellings drift apart.
 *
 * `graph` is a READ of the interpreter, re-derived after every change. The
 * interpreter is the document; the graph is what the canvas draws. `refusals`
 * is the other read: the statements the last `run` or `load` refused, which
 * the console shows, since a draft keeps loading past a broken line.
 *
 * The document also knows whether it has diverged from what is stored. That
 * baseline lives here because it is a property of the document: held outside,
 * every operation that replaces or writes the document has to re-establish it,
 * and one that forgets leaves the editor claiming unsaved changes to a
 * document already on disk.
 */

import {
	createContext,
	useContext,
	useCallback,
	useMemo,
	useState,
} from '@wordpress/element';
import type { ReactNode } from 'react';
import { DraftInterpreterNode } from '../runtime/draft-interpreter-node';
import type {
	Invocation,
	TopologyExpansion,
} from '../runtime/draft-interpreter-node';
import type { MetadataGraphEdge } from '../runtime/metadata-node';
import { draftToGraph } from './utils/draftToGraph';
import { withResolvedConfigEdges } from './utils/consoleGraph';
import type { IncludeNode } from './components/IncludeTree';

/** One draft's editor surface, as `useDraftInterpreter` builds it. */
type DraftSurface = ReturnType< typeof useDraftInterpreter >;

/**
 * The editor surface a `DraftProvider` publishes to the console's tree; null
 * until one does, which is what `useDraft` refuses on.
 */
const DraftContext = createContext< DraftSurface | null >( null );

/**
 * Own a draft document and expose its editor surface.
 *
 * @return `{ graph, refusals, isDirty, markSaved, run, load, reseed, dump,
 *         replaceCommands, replaceFrontmatter, clearSecure, setCatalog,
 *         assertResolved, revertIncludes }`.
 */
export function useDraftInterpreter() {
	// It names itself `_command_interpreter` in a registry of its own.
	const [ doc ] = useState( () => new DraftInterpreterNode() );
	const [ graph, setGraph ] = useState( () => draftToGraph( doc ) );
	const [ refusals, setRefusals ] = useState( doc.refusals );
	// What the document last equalled on disk.
	const [ baseline, setBaseline ] = useState< string | null >( () =>
		JSON.stringify( draftToGraph( doc ) )
	);

	/**
	 * Re-read the interpreter into a graph and publish it.
	 *
	 * Every mutation ends here, so every mutation re-reads exactly once.
	 *
	 * @return The new graph.
	 */
	const commit = useCallback( () => {
		const next = draftToGraph( doc );
		setGraph( next );
		setRefusals( doc.refusals );
		return next;
	}, [ doc ] );

	/**
	 * Run one TSL line against the draft interpreter, exactly as live mode runs
	 * it against the live one.
	 *
	 * @param line One statement, or several the Shell's `;` split separates.
	 * @return The new graph, as every mutator returns.
	 */
	const run = useCallback(
		( line: string ) => {
			doc.run( line );
			return commit();
		},
		[ doc, commit ]
	);

	/**
	 * Replace the whole document. A loaded document IS its baseline — that is
	 * what makes the load clean — unless it came from somewhere with no stored
	 * copy to be equal to, which is an upload.
	 *
	 * @param tsl         The document source.
	 * @param expansion   Include expansion, or null.
	 * @param configEdges Resolved config edges, or null.
	 * @param opts        `stored: false` for an upload, which has no stored
	 *                    copy to be equal to.
	 * @return The new graph.
	 */
	const load = useCallback(
		(
			tsl: string,
			expansion: TopologyExpansion | null = null,
			configEdges: MetadataGraphEdge[] | null = null,
			{ stored = true }: { stored?: boolean } = {}
		) => {
			doc.load( tsl, expansion, configEdges );
			const next = commit();
			// A serialization is never null: an unstored document is dirty.
			setBaseline( stored ? JSON.stringify( next ) : null );
			return next;
		},
		[ doc, commit ]
	);

	/**
	 * The document was written. The caller passes what it SENT: the reply lands
	 * seconds later with the canvas live throughout, so baselining whatever is
	 * here on reply would adopt an edit made in flight as already saved.
	 *
	 * @param written Serialization of the graph that was written.
	 */
	const markSaved = useCallback( ( written: string ) => {
		setBaseline( written );
	}, [] );

	/**
	 * Whether the document differs from what was last stored.
	 *
	 * One serialization per mutation, not per render.
	 */
	const isDirty = useMemo(
		() => JSON.stringify( graph ) !== baseline,
		[ graph, baseline ]
	);

	/**
	 * Re-run this document against a different include expansion.
	 *
	 * Dumping against the expansion it was loaded with and loading against the
	 * new one is what keeps the document while its borrowed half changes.
	 *
	 * @param from The expansion the document currently holds.
	 * @param to   The expansion to seed the reload from.
	 * @return The new graph.
	 */
	const reseed = useCallback(
		( from: TopologyExpansion | null, to: TopologyExpansion | null ) => {
			doc.load( doc.dumpDocument( from ), to, doc.resolvedConfigEdges );
			return commit();
		},
		[ doc, commit ]
	);

	/**
	 * The document as TSL, in the order a topology file requires.
	 *
	 * @param expansion The expansion a fresh load starts from; omit it for a
	 *                  document that includes nothing.
	 * @return TSL, or '' for an empty document.
	 */
	const dump = useCallback(
		( expansion: TopologyExpansion | null = null ): string =>
			doc.dumpDocument( expansion ),
		[ doc ]
	);

	/**
	 * Declare a node's whole command set. `command_node` only appends, so a removal
	 * has no line to write.
	 *
	 * @param name        Node name.
	 * @param invocations Its whole declared set.
	 * @return The new graph.
	 */
	const replaceCommands = useCallback(
		( name: string, invocations: Invocation[] ) => {
			doc.replaceInvocations( name, invocations );
			return commit();
		},
		[ doc, commit ]
	);

	/**
	 * Replace the whole frontmatter map.
	 *
	 * @param map Name to value.
	 * @return The new graph.
	 */
	const replaceFrontmatter = useCallback(
		( map: Record< string, string > ) => {
			doc.replaceFrontmatter( map );
			return commit();
		},
		[ doc, commit ]
	);

	/**
	 * Undeclare `secure`. Its absence has no TSL spelling, because `insecure`
	 * declares a third state rather than removing the line.
	 *
	 * @return The new graph.
	 */
	const clearSecure = useCallback( () => {
		doc.clearSecureLevel();
		return commit();
	}, [ doc, commit ] );

	/**
	 * Hand the interpreter its class catalog: which classes fan out, and which
	 * command arguments are node references.
	 *
	 * @param classes Class records, as `classes dump` returns them.
	 */
	const setCatalog = useCallback(
		( classes: DraftInterpreterNode[ 'catalog' ] | null ) => {
			doc.catalog = classes || [];
		},
		[ doc ]
	);

	/**
	 * Throw when a `<ns:key>` config target has no resolved edge to name — the
	 * SAME guard the live seed applies, over the same composed graph, so the
	 * editor and the canvas cannot disagree about which file is loadable.
	 *
	 * Only a load with a server response can check this; an uploaded file
	 * carries tokens nothing client-side can resolve.
	 *
	 * @param configEdges Server-resolved `<ns:key>` targets.
	 */
	const assertResolved = useCallback(
		( configEdges: unknown ) => {
			withResolvedConfigEdges( draftToGraph( doc ), configEdges );
		},
		[ doc ]
	);

	/**
	 * Expand-error backstop: drop the includes the last good tree lacks.
	 *
	 * Commits only when an include actually WENT. Committing regardless makes
	 * a new graph on every call, and a caller re-running on graph identity
	 * would then spin — which is what a persistent expand error does.
	 *
	 * @param lastGood `topologies expand`'s last good `tree`.
	 * @return The new graph, or null when nothing was removed.
	 */
	const revertIncludes = useCallback(
		( lastGood: IncludeNode | null ) => {
			const good = lastGood || {};
			const stale = doc.includes.filter( ( name ) => ! ( name in good ) );
			if ( ! stale.length ) {
				return null;
			}
			for ( const name of stale ) {
				doc.run( `remove_include ${ name }` );
			}
			return commit();
		},
		[ doc, commit ]
	);

	return useMemo(
		() => ( {
			graph,
			refusals,
			isDirty,
			markSaved,
			run,
			load,
			reseed,
			dump,
			replaceCommands,
			replaceFrontmatter,
			clearSecure,
			setCatalog,
			assertResolved,
			revertIncludes,
		} ),
		[
			graph,
			refusals,
			isDirty,
			markSaved,
			run,
			load,
			reseed,
			dump,
			replaceCommands,
			replaceFrontmatter,
			clearSecure,
			setCatalog,
			assertResolved,
			revertIncludes,
		]
	);
}

/**
 * Publish one draft's editor surface to everything below it.
 *
 * @param props The surface, and the consumers.
 * @return The provider.
 */
export function DraftProvider( {
	draft,
	children,
}: {
	/** From `useDraftInterpreter`. */
	draft: DraftSurface;
	/** Consumers. */
	children?: ReactNode;
} ) {
	return (
		<DraftContext.Provider value={ draft }>
			{ children }
		</DraftContext.Provider>
	);
}

/**
 * Read the draft document's editor surface from context.
 *
 * @return The document's editor surface.
 */
export function useDraft() {
	const value = useContext( DraftContext );
	if ( ! value ) {
		// Loud: a default here would read as "the topology is empty".
		throw new Error( 'useDraft called outside a DraftProvider' );
	}
	return value;
}
