/**
 * useSource — read a declared source under params, as every block on a page
 * does, so N blocks with equal params share one live source and one fetch.
 *
 * A live source is built by the substrate's own hooks: a poll by
 * `useBatchedPoll` and `addSliceFetcher`, a command by `useCommandRead`, a
 * stream by `useLogTailStream`, whose readers also get its view node and
 * controls, and a derived source by reading its inputs as a block would. A
 * poll's and a command's readers also get `refresh()`, which asks again at
 * once. A hook
 * runs only inside a component, so a `SourcesProvider` renders one host per
 * held key inside the page's own tree, under its StrictMode and its
 * boundaries, built by this bundle's hooks. A block only holds its key and
 * reads what the host publishes, so a block unmounting never tears down a source another block still reads, and
 * a block remounting in the same commit holds the same graph again. The last
 * release unmounts the host, whose hook takes its nodes away. Each kind
 * pauses with a hidden tab as its hook does.
 *
 * `ComposedLayout` and `mountComposedEditor` render the provider; a page of
 * its own wraps its tree in `SourcesProvider`. A provider inside another
 * reuses the outer one's sources, so every layout on a page shares one fetch
 * per key. A bundle reads only the sources its own modules declare.
 *
 * A params change is a new key: the hook reads the new key's model at once,
 * empty until its own answer lands, and the old key's late answer reaches
 * only the old key's nodes, gone with its last holder.
 */

import {
	Component,
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from '@wordpress/element';
import {
	Core,
	isFetcherNode,
	kindGuard,
	useNodeField,
} from '@newspack-nodes/runtime';
import { useBatchedPoll } from '../hooks/useBatchedPoll';
import { usePageStateValue } from '../composition/page/pageState';
import { refuseUnguarded, useCommandRead } from '../hooks/useCommandRead';
import { useLogTailStream } from '../hooks/useLogTailStream';
import { useGlobBrowse } from '../hooks/useStreamGraph';
import useRouterTick from '../hooks/useRouterTick';
import { addSliceFetcher } from '../helpers/addSliceFetcher';
import { egressPath } from '../helpers/egressPath';
import { sliceView } from '../nodes/slice-view-node';
import { errorMessage } from '../errorMessage';
import {
	acquire,
	createSources,
	hold,
	sourceDeclaration,
	heldSources,
	isHeld,
	isKind,
	paramKeys,
	publish,
	refusedParams,
	release,
	settle,
	sourceKey,
	subscribe,
} from './registry';
import type { ReactElement, ReactNode } from 'react';
import type { Node } from '../../runtime/node';
import type { StreamGraph, StreamView } from '../hooks/useStreamGraph';
import type {
	DeclaredSource,
	Entry,
	PollSource,
	SourceParams,
	Sources,
} from './registry';
import { anyValue, isRecord, misshapen, shaped } from '../../runtime/guards';
import type { Guard } from '../../runtime/guards';

/**
 * What a source shows: its model, its refusal, whether its first answer is
 * owed, and whether the model is a remembered one standing in.
 */
export interface SourceState< M = unknown > {
	/** The view model, as the reader's guard reads it; null until one lands. */
	model: M | null;
	/** The refusal, or null. */
	error: string | null;
	/** Whether its first answer is owed. */
	loading: boolean;
	/** Whether a remembered answer stands in. */
	stale: boolean;
	/** A stream's view node and controls. */
	stream?: StreamControls;
	/** A poll's or a command's re-ask, now. */
	refresh?: () => void;
}

/**
 * A stream source's view node and the controls its readers send it, shared
 * by every reader of the key.
 */
export interface StreamControls {
	/** The view node, null before the build. */
	node: () => StreamView | null;
	/** Pause or resume the stream. */
	setPaused: ( paused: boolean ) => void;
	/** Admit only rows matching a term. */
	setFilter: ( term: string ) => void;
	/** Empty the view. */
	clear: () => void;
	/** The subscription it tails. */
	subscribe: string[];
	/**
	 * A browsed stream's partition pick, rail and jump (`useGlobBrowse`);
	 * null for one that browses none.
	 */
	browse: ReturnType< typeof useGlobBrowse > | null;
	/**
	 * Deliver one record while paused, once a browsed stream has picked a
	 * dir.
	 */
	step: ( () => void ) | undefined;
}

/** What a key shows before its host publishes anything. */
const UNSTARTED = Object.freeze( {
	model: null,
	error: null,
	loading: true,
	stale: false,
} );

/** A node publishing a render model on `view`, whichever view class it is. */
const holdsView = kindGuard< Node & { view: unknown } >( 'view' );

const SourcesContext = createContext< Sources | null >( null );

/**
 * A poll's cadence in milliseconds: the value of the page-state key its
 * `cadence` names, else its `intervalMs`. The key's hook runs or not by the
 * declaration, which is fixed for the host's life.
 *
 * @param decl The poll's declaration.
 * @return The cadence.
 */
function useCadence( decl: PollSource ): number {
	if ( ! decl.cadence ) {
		return decl.intervalMs;
	}
	// eslint-disable-next-line react-hooks/rules-of-hooks -- fixed per declaration
	return Number( usePageStateValue( decl.cadence ) );
}

/**
 * A poll: one Fetcher on its own Tee and Timer, asking its args each tick at
 * the interval its params set. Its view is the declared `viewClass`, with a
 * `transformClass` node on the edge before it, or else a slice holding the
 * transform of each answer under the key's params. It asks at the cadence
 * its `cadence` page-state key holds, re-armed in place on its grid when that
 * moves, else at its `intervalMs`. `retry: false` sets its Fetcher's
 * `retry_after_s` to 0, as `useCommandOnce` maps `retry`, so a question asks
 * once a poll however long its answer takes. Args answering null ask
 * nothing. `refresh()` asks again at once; a held page asks nothing, and
 * its next tick asks at once.
 *
 * @param entry        The live source.
 * @param entry.decl   What its name declares.
 * @param entry.params What it was asked with.
 * @param entry.prefix Names its nodes.
 * @param paused       Whether the page holds every source still.
 * @return What it shows.
 */
function usePollSource( entry: Entry, paused: boolean ): SourceState {
	const decl = declOf( entry, 'poll' );
	const { params, prefix } = entry;
	const [ tokens ] = useState( () =>
		decl.args ? decl.args( params ) : []
	);
	const { pollNow } = useBatchedPoll( {
		build: ( { interpreter, tee } ) => {
			addSliceFetcher( interpreter, {
				fetcher: `${ prefix }:fetch`,
				receiver: `${ prefix }:in`,
				command: decl.command,
				view: `${ prefix }:view`,
				viewClass:
					decl.viewClass ??
					sliceView( {
						empty: UNSTARTED,
						parse: ( answer ) => {
							const model = decl.transform
								? decl.transform( answer, params )
								: answer;
							// readModel() skips a null, so judge one here.
							const refused =
								null === model && ! decl.model( model );
							return {
								model,
								stale: false,
								error: refused ? misshapen( entry.name ) : null,
							};
						},
					} ),
				...( decl.transformClass && {
					transform: {
						name: `${ prefix }:transform`,
						nodeClass: decl.transformClass,
					},
				} ),
				tee,
				target: egressPath( decl.group, decl.ci ),
				argsFn: () => tokens,
			} );
			if ( false === decl.retry ) {
				const fetcher = Core.nodeOf(
					`${ prefix }:fetch`,
					isFetcherNode
				);
				if ( null === fetcher ) {
					throw new Error( `useSource: ${ prefix }:fetch missing` );
				}
				fetcher.retry_after_s = 0;
			}
		},
		timerName: `${ prefix }:timer`,
		teeName: `${ prefix }:tee`,
		paused,
		intervalMs: useCadence( decl ),
		passenger: true,
	} );
	const view = useNodeField( `${ prefix }:view`, holdsView, 'view' );
	return useMemo( () => {
		const record = isRecord( view ) ? view : null;
		if ( ! decl.viewClass ) {
			return { ...UNSTARTED, ...record, refresh: pollNow };
		}
		return {
			model: view ?? null,
			error: 'string' === typeof record?.error ? record.error : null,
			loading: undefined === view,
			stale: false,
			refresh: pollNow,
		};
	}, [ decl, view, pollNow ] );
}

/**
 * A command: one read, asked once and again only when it went missing, its
 * remembered answer standing in, stale, while a fresh one is owed.
 * `retry: false` declines that re-ask, as a poll's does, and `refresh()`
 * asks the same question again at once.
 *
 * @param entry        The live source.
 * @param entry.decl   What its name declares.
 * @param entry.params What it was asked with.
 * @param entry.prefix Names its nodes.
 * @return What it shows.
 */
function useCommandSource( entry: Entry ): SourceState {
	const decl = declOf( entry, 'command' );
	const { params, prefix } = entry;
	const [ tokens ] = useState( () => decl.args( params ) );
	const { answer, error, loading, stale, refresh } = useCommandRead( {
		group: decl.group,
		ci: decl.ci,
		scope: prefix,
		command: decl.command,
		args: tokens,
		guard: anyValue,
		retry: false !== decl.retry,
	} );
	return useMemo(
		() => ( { model: answer, error, loading, stale, refresh } ),
		[ answer, error, loading, stale, refresh ]
	);
}

/**
 * A stream: one declared tail riding the page's stream link on the key's
 * subscription, opened where its mode says, its view emptied before each open
 * when it declares `clearOnOpen`. One declaring `browse` browses its glob
 * and steps a picked dir (`useGlobBrowse`), its readers getting the browse
 * model and the step, under the `group` it names. One naming a `cadence`
 * page-state key sends its view a `snapshot` control as it arms and at the
 * milliseconds that key holds.
 *
 * @param entry        The live source.
 * @param entry.decl   What its name declares.
 * @param entry.params What it was asked with.
 * @param entry.prefix Names its nodes.
 * @return What it shows.
 */
function useStreamSource( entry: Entry ): SourceState {
	const decl = declOf( entry, 'stream' );
	const { params, prefix } = entry;
	const [ subscription ] = useState( () => decl.subscribe( params ) );
	const graph = useLogTailStream( {
		name: prefix,
		subscribe: subscription,
		viewClass: decl.viewClass,
		mode: decl.mode,
		group: decl.group,
		clearOnOpen: decl.clearOnOpen ?? false,
	} );
	const { viewRef, setPaused, setFilter, clear, control } = graph;
	const browse = decl.browse
		? // eslint-disable-next-line react-hooks/rules-of-hooks -- fixed per declaration
		  useGlobBrowse( { glob: subscription, graph } )
		: null;
	if ( decl.cadence ) {
		// eslint-disable-next-line react-hooks/rules-of-hooks -- fixed per declaration
		useSnapshots( decl.cadence, prefix, control );
	}
	const view = useNodeField( `${ prefix }:view`, holdsView, 'view' );
	const node = useCallback( () => viewRef.current, [ viewRef ] );
	const stream = useMemo(
		() => ( {
			node,
			setPaused,
			setFilter,
			clear,
			subscribe: [ subscription ],
			browse,
			step: browse?.step,
		} ),
		[ node, setPaused, setFilter, clear, subscription, browse ]
	);
	return useMemo(
		() => ( {
			model: view ?? null,
			error: null,
			loading: undefined === view,
			stale: false,
			stream,
		} ),
		[ view, stream ]
	);
}

/**
 * Send a stream's view a `snapshot` control as the cadence its declaration's
 * page-state key holds arms, and at that cadence after, so a page shows the
 * view's first snapshot without waiting out an interval.
 *
 * @param cadence The page-state key holding the stream's cadence.
 * @param prefix  Names the timer.
 * @param control Mints a control into the view.
 */
function useSnapshots(
	cadence: string,
	prefix: string,
	control: StreamGraph[ 'control' ]
): void {
	const intervalMs = Number( usePageStateValue( cadence ) );
	const onTick = useCallback(
		() => control( { action: 'snapshot' } ),
		[ control ]
	);
	useRouterTick( { name: `${ prefix }:timer`, onTick, intervalMs } );
	useEffect( () => {
		onTick();
	}, [ onTick, intervalMs ] );
}

/**
 * The params one input of a derived source is read with: those of the
 * derived key's params the input declares.
 *
 * @param name   The input.
 * @param params The derived key's params.
 * @return The params the input is read with.
 */
const inputParams = ( name: string, params: SourceParams ): SourceParams =>
	Object.fromEntries(
		paramKeys( sourceDeclaration( name ) ).map( ( key ) => [
			key,
			params[ key ],
		] )
	);

/**
 * A derived source: every source it reads from held as any block holds one,
 * so a block reading an input directly shares its fetch, and its model what
 * `derive` makes of their models once every input has finished loading, a
 * model an input has yet to publish handed over as null. It shows the first input's refusal,
 * and none of its own, and its `refresh()` refreshes every input that has
 * one.
 *
 * @param entry        The live source.
 * @param entry.decl   What its name declares.
 * @param entry.params What it was asked with.
 * @return What it shows.
 */
function useDerivedSource( entry: Entry ): SourceState {
	const decl = declOf( entry, 'derived' );
	const { params } = entry;
	const inputs = decl.from.map( ( name ) =>
		// eslint-disable-next-line react-hooks/rules-of-hooks -- `from` is fixed per declaration
		useSource( name, inputParams( name, params ), anyValue )
	);
	const models = inputs.map( ( input ) => input.model );
	const waiting = inputs.some( ( input ) => input.loading );
	const error = inputs.find( ( input ) => input.error )?.error ?? null;
	const model = useMemo(
		() => ( waiting ? null : decl.derive( models, params ) ),
		// eslint-disable-next-line react-hooks/exhaustive-deps -- the models key the derivation
		[ waiting, ...models ]
	);
	const refreshes = inputs.map( ( input ) => input.refresh );
	const refresh = useCallback(
		() => refreshes.forEach( ( one ) => one?.() ),
		// eslint-disable-next-line react-hooks/exhaustive-deps -- the inputs' refreshes key it
		refreshes
	);
	return useMemo(
		() => ( {
			model,
			error,
			loading: waiting && ! error,
			stale: false,
			refresh,
		} ),
		[ model, error, waiting, refresh ]
	);
}

/**
 * A live source's declaration, as the kind its host runs.
 *
 * @param  entry The live source.
 * @param  kind  The kind its host runs.
 * @return Its declaration.
 * @throws {TypeError} When it declares another kind.
 */
function declOf< K extends DeclaredSource[ 'kind' ] >(
	entry: Entry,
	kind: K
): Extract< DeclaredSource, { kind: K } > {
	if ( ! isKind( entry.decl, kind ) ) {
		throw new TypeError( `source ${ entry.key } is not a ${ kind }` );
	}
	return entry.decl;
}

/** A host's props: the live source, and whether the page is held. */
interface HostProps {
	entry: Entry;
	held: boolean;
}

/** `Contained`'s props: the source, and the host it keeps. */
interface ContainedProps {
	entry: Entry;
	children: ReactNode;
}

/** `Contained`'s state: whether its host has thrown. */
interface ContainedState {
	failed: boolean;
}

/** The props of a component wrapping the tree that reads sources. */
interface TreeProps {
	children: ReactNode;
}

/** Each kind's host hook, by the `kind` a declaration names. */
const KINDS = {
	poll: usePollSource,
	command: useCommandSource,
	stream: useStreamSource,
	derived: useDerivedSource,
};

/**
 * Runs one live source's kind hook and publishes what it shows, its model
 * once its declared guard reads it, save while the page is held, when its
 * readers keep what it last showed.
 *
 * @param props       The live source, and whether the page is held.
 * @param props.entry The live source.
 * @param props.held  Whether the page is held.
 * @return Nothing; a host renders nothing.
 */
function KindHost( { entry, held }: HostProps ): null {
	const useKind = KINDS[ entry.decl.kind ];
	if ( ! useKind ) {
		throw new TypeError( `no source kind '${ entry.decl.kind }'` );
	}
	const state = useKind( entry, held );
	const checked = useMemo(
		() => readModel( entry, state ),
		[ entry, state ]
	);
	useEffect( () => {
		if ( ! held ) {
			publish( entry, checked );
		}
	}, [ entry, checked, held ] );
	return null;
}

/**
 * What a source shows once its declared guard has read its model: a model
 * it refuses reads as none, under the source's own error, else one naming
 * the source.
 *
 * @param entry The live source.
 * @param state What its kind hook shows.
 * @return What its readers are shown.
 */
function readModel( entry: Entry, state: SourceState ): SourceState {
	if ( null === state.model || entry.decl.model( state.model ) ) {
		return state;
	}
	return {
		...state,
		model: null,
		stale: false,
		error: state.error ?? misshapen( entry.name ),
	};
}

/**
 * Keeps one source's failure to its own key: the key shows the error, and
 * the provider's other sources keep running.
 */
class Contained extends Component< ContainedProps, ContainedState > {
	/**
	 * @param props          The source and its host.
	 * @param props.entry    The source.
	 * @param props.children Its host.
	 */
	constructor( props: ContainedProps ) {
		super( props );
		this.state = { failed: false };
	}

	/** @return The failed state. */
	static getDerivedStateFromError(): ContainedState {
		return { failed: true };
	}

	/** @param error What the host threw. */
	componentDidCatch( error: Error ): void {
		publish( this.props.entry, {
			...UNSTARTED,
			loading: false,
			error: errorMessage( error ),
		} );
	}

	/** @return The host, until it fails. */
	render(): ReactNode {
		return this.state.failed ? null : this.props.children;
	}
}

/**
 * One held source's host, which settles the source once it unmounts.
 *
 * @param props       The live source, and whether the page is held.
 * @param props.entry The live source.
 * @param props.held  Whether the page is held.
 * @return Its contained kind host.
 */
function SourceHost( { entry, held }: HostProps ): ReactElement {
	useEffect( () => () => settle( entry ), [ entry ] );
	return (
		<Contained entry={ entry }>
			<KindHost entry={ entry } held={ held } />
		</Contained>
	);
}

/**
 * Holds the live sources of the tree beneath it, one host for each a
 * reader holds, rendered beside that tree.
 *
 * @param props          The tree reading sources.
 * @param props.children The tree.
 * @return The tree and its hosts.
 */
function OwnSources( { children }: TreeProps ): ReactElement {
	const [ sources ] = useState( createSources );
	useSyncExternalStore(
		useCallback(
			( listener ) => subscribe( sources, listener ),
			[ sources ]
		),
		() => sources.version
	);
	return (
		<SourcesContext.Provider value={ sources }>
			{ children }
			{ heldSources( sources ).map( ( entry ) => (
				<SourceHost
					key={ entry.prefix }
					entry={ entry }
					held={ isHeld( entry ) }
				/>
			) ) }
		</SourcesContext.Provider>
	);
}

/**
 * The live sources of the tree beneath it: the ones of a provider already
 * above it, so every layout on a page shares one fetch per key, or else
 * its own.
 *
 * @param props          The tree reading sources.
 * @param props.children The tree.
 * @return The tree, with its hosts when it holds its own sources.
 */
export function SourcesProvider( { children }: TreeProps ): ReactNode {
	if ( useContext( SourcesContext ) ) {
		return children;
	}
	return <OwnSources>{ children }</OwnSources>;
}

/**
 * Read a declared source under `params`, holding it while mounted, its model
 * as its declaration's guard reads it and then as `guard` does: a model
 * either refuses reads as an error naming the source. A name carries no
 * type, so `guard` types the model; handed the declaration's own guard, it
 * checks nothing again, and any other checks each model once. Params the
 * declaration's `params` guards refuse read as an error too, and the source
 * is never held, so nothing is asked.
 *
 * @param  name   A name this bundle's `registerSource()` declared.
 * @param  params What it is read with; equal params share it.
 * @param  guard  Whether this reader reads a model; `anyValue` reads any
 *                its declaration does.
 * @return What the key shows now.
 * @throws {Error} Outside a `SourcesProvider`, when nothing declares `name`,
 *                 or handed no guard.
 */
export function useSource< M >(
	name: string,
	params: SourceParams,
	guard: Guard< M >
): SourceState< M > {
	refuseUnguarded( 'useSource', guard );
	const sources = useContext( SourcesContext );
	if ( ! sources ) {
		throw new Error(
			`useSource( '${ name }' ) reads through a SourcesProvider above it: a composed page's ComposedLayout renders one, and a page of its own wraps its tree in <SourcesProvider>`
		);
	}
	const decl = sourceDeclaration( name );
	const key = sourceKey( name, params );
	const paramsRef = useRef( params );
	paramsRef.current = params;
	const scope = useMemo(
		() => scopeOf( decl, paramsRef.current ),
		// eslint-disable-next-line react-hooks/exhaustive-deps -- key names the params
		[ decl, key ]
	);
	const readable = null !== scope;
	const state = useSyncExternalStore(
		useCallback(
			( listener ) => subscribe( sources, listener ),
			[ sources ]
		),
		() => sources.entries.get( key )?.state ?? UNSTARTED
	);
	useEffect( () => {
		if ( ! readable ) {
			return undefined;
		}
		const entry = acquire( sources, name, paramsRef.current );
		return () => release( entry );
	}, [ sources, name, key, readable ] );
	const shown = useLastModel( decl, name, scope ?? '', state );
	const { model } = shown;
	const read = useMemo( () => {
		const reads = ( value: unknown ): value is M =>
			guard === decl.model || guard( value );
		return null === model || reads( model ) ? { model } : null;
	}, [ model, guard, decl ] );
	return useMemo( () => {
		if ( ! readable ) {
			return {
				...UNSTARTED,
				loading: false,
				error: refusedParams( name ),
			};
		}
		if ( ! read ) {
			return {
				...shown,
				model: null,
				stale: false,
				error: misshapen( name ),
			};
		}
		return { ...shown, model: read.model };
	}, [ readable, name, shown, read ] );
}

/**
 * A source's state as a reader shows it: while a new key loads, the model
 * the reader last showed under the declaration, stale, unless the source's
 * scope (`scopeOf()`) differs under the new params, so a reader keeps its
 * rows and its figures on screen across a new question. A stream's view is
 * its own subscription's, so a stream keeps none.
 *
 * @param decl  The source's declaration.
 * @param name  The source.
 * @param scope The scope it is read under.
 * @param state What its key shows.
 * @return What the reader shows.
 */
function useLastModel(
	decl: DeclaredSource,
	name: string,
	scope: string,
	state: SourceState
): SourceState {
	const keeps = 'stream' !== decl.kind;
	const last = useRef< {
		name: string;
		scope: string;
		model: SourceState[ 'model' ];
	} | null >( null );
	if ( keeps && null !== state.model ) {
		last.current = { name, scope, model: state.model };
	}
	const kept = last.current;
	const standsIn =
		keeps &&
		null === state.model &&
		state.loading &&
		kept?.name === name &&
		kept.scope === scope;
	const model = kept && standsIn ? kept.model : null;
	return useMemo(
		() => ( standsIn ? { ...state, model, stale: true } : state ),
		[ standsIn, state, model ]
	);
}

/**
 * The scope a source is read under: what its declaration's `scope` answers,
 * else for a derived source its inputs' scopes, each under its own params,
 * else none; null for params its declared guards refuse, and none for an
 * input's, whose own reader answers the refusal.
 *
 * @param decl   The declaration.
 * @param params What it is read with.
 * @return The scope, or null.
 */
function scopeOf( decl: DeclaredSource, params: SourceParams ): string | null {
	if ( ! shaped( decl.params )( params ) ) {
		return null;
	}
	if ( decl.scope ) {
		return decl.scope( params );
	}
	if ( 'derived' !== decl.kind ) {
		return '';
	}
	return decl.from
		.map(
			( input ) =>
				scopeOf(
					sourceDeclaration( input ),
					inputParams( input, params )
				) ?? ''
		)
		.join( '\n' );
}

/**
 * Keep the page's sources in `groups`, or every source when `groups` is
 * null, still while `held`: no poll asks and no source shows anything new, so
 * nothing moves under a pointer mid-drag or behind a window over the page.
 * Its next tick asks at once once the last hold ends.
 *
 * @param  held   Whether to hold them now.
 * @param  groups The groups it holds, an empty list none; null holds every
 *                source.
 * @throws {Error} Outside a `SourcesProvider`.
 */
export function useSourcesPaused(
	held: boolean,
	groups: string[] | null = null
): void {
	const sources = useContext( SourcesContext );
	if ( ! sources ) {
		throw new Error(
			'useSourcesPaused() holds the sources of a SourcesProvider above it'
		);
	}
	const named = groups ? JSON.stringify( groups ) : null;
	useEffect( () => {
		if ( ! held || '[]' === named ) {
			return undefined;
		}
		const list = null === named ? null : JSON.parse( named );
		hold( sources, true, list );
		return () => hold( sources, false, list );
	}, [ sources, held, named ] );
}
