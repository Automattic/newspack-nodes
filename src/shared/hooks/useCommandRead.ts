/**
 * useCommandRead and useCommandWrite — a page's reads and writes, each a
 * `useCommandOnce` riding the batched router tick under the caller's group,
 * so `connect <group>:shell` watches every send.
 *
 * A read is asked again whenever its arguments change and shows only the
 * answer to the question it asks now: the Fetcher's gate drops the answer to
 * a superseded ask, and the arguments a reply echoes say which question it
 * answers (ADR-7). A write is sent once per `run()` and refreshes what it
 * changed once it lands.
 *
 * A send never names a subject: a token may spell a whole URL, past the
 * length a reply address carries, so a subject would be dropped for it. A
 * write's refusal names its send by the arguments it echoes instead.
 *
 * Every answer is remembered in memory per group, keyed by verb, CI and
 * arguments, so a read mounting again paints its last answer at once, marked
 * stale, while it asks afresh, and a write dirties only its own group's
 * answers: a prefix `<verb>:` reaches that verb's answers from every CI, and
 * `<verb>:<ci>:` those from that CI alone. A refusal forgets the answer it
 * would have replaced, so a row a reader may no longer see never paints
 * after the server has said so. The memory lives in the page alone and is
 * never written to browser storage, because an answer may carry what only
 * this reader may see; a page load starts empty.
 */

import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from '@wordpress/element';
import { Core, formatCommandArgs } from '@newspack-nodes/runtime';
import { useCommandOnce } from './useCommandOnce';
import type { CommandAnswer } from './useCommandOnce';
import { misshapen } from '../../runtime/guards';
import type { Guard } from '../../runtime/guards';

/** What a command answered: its reply's payload. */
type Answer = CommandAnswer[ 'result' ];

/** Every send here is about nothing narrower than its verb. */
const NO_SUBJECT = () => null;

/** The most answers a group remembers; the least recently used goes first. */
const CACHE_MAX = 64;

/**
 * What one group keeps: the answers it remembers, `{ answer, at }` by cache
 * key, oldest use first, and its mounted reads' re-asks, each handed the
 * test of whether a write dirtied it.
 */
interface Group {
	/** Its answers. */
	answers: Map< string, { answer: Answer; at: number } >;
	/** Its re-asks. */
	reads: Set< ( dirtied: ( key: string ) => boolean ) => void >;
}

/**
 * Each page process's groups, by the node registry `Core` boots with, so a
 * page load, or a `Core.reset()`, starts with none.
 */
const registries = new WeakMap< object, Map< string, Group > >();

/**
 * One group's answers and mounted reads.
 *
 * @param group The surface.
 * @return What it keeps.
 */
function groupOf( group: string ): Group {
	let groups = registries.get( Core.registry );
	if ( ! groups ) {
		groups = new Map();
		registries.set( Core.registry, groups );
	}
	let kept = groups.get( group );
	if ( ! kept ) {
		kept = { answers: new Map(), reads: new Set() };
		groups.set( group, kept );
	}
	return kept;
}

/**
 * Refuse an option a hook does not take, naming it: the caller counts on it.
 *
 * @param  hook The hook and its command, as the refusal names them.
 * @param  rest The options left once the hook took its own.
 * @throws {TypeError} When any is left.
 */
function refuseUnknown( hook: string, rest: object ): void {
	const unknown = Object.keys( rest );
	if ( unknown.length ) {
		throw new TypeError(
			`${ hook }: no such option ${ unknown.join( ', ' ) }`
		);
	}
}

/**
 * Refuse a hook handed no guard, naming it: every answer it hands on is read.
 *
 * @param  hook  The hook and its command, as the refusal names them.
 * @param  guard What it was handed as its guard.
 * @throws {TypeError} When that is not a function.
 */
export function refuseUnguarded( hook: string, guard: unknown ): void {
	if ( 'function' !== typeof guard ) {
		throw new TypeError( `${ hook }: no guard` );
	}
}

/**
 * A guard that runs once per value in a row, answering the last verdict
 * again while it is handed the same value.
 *
 * @param guard The guard.
 * @return It, run once per value.
 */
function readsOnce< T >( guard: Guard< T > ): Guard< T > {
	let last: { value: unknown; read: boolean } | null = null;
	return ( value: unknown ): value is T => {
		if ( ! last || ! Object.is( last.value, value ) ) {
			last = { value, read: guard( value ) };
		}
		return last.read;
	};
}

/**
 * The key an answer is remembered under, `<verb>:<ci>:<args>`, so two CIs
 * answering one verb never share an answer, and a write dirties a verb's
 * reads from every CI by the prefix `<verb>:`, or from one by `<verb>:<ci>:`.
 *
 * @param command The read verb.
 * @param ci      The CI it is read from, '' for an interpreter.
 * @param args    Its argument tokens.
 * @return The key.
 */
const cacheKey = ( command: string, ci: string, args: string[] ) =>
	`${ command }:${ ci }:${ JSON.stringify( args ) }`;

/**
 * Mark a remembered answer as used now, so it is the last to be evicted.
 *
 * @param group The surface.
 * @param key   The cache key.
 */
function touch( group: string, key: string ): void {
	const memory = groupOf( group ).answers;
	const entry = memory.get( key );
	if ( entry ) {
		memory.delete( key );
		memory.set( key, entry );
	}
}

/**
 * Remember an answer as the newest, evicting the least recently used past
 * `CACHE_MAX`.
 *
 * @param group  The surface.
 * @param key    The cache key.
 * @param answer The answer.
 */
function remember( group: string, key: string, answer: Answer ): void {
	const memory = groupOf( group ).answers;
	memory.delete( key );
	memory.set( key, { answer, at: Core.now() } );
	const oldest = memory.keys().next();
	if ( CACHE_MAX < memory.size && ! oldest.done ) {
		memory.delete( oldest.value );
	}
}

/**
 * Forget every answer of a group whose key starts with one of `prefixes`,
 * and have each of its mounted reads so keyed ask again.
 *
 * @param group    The surface.
 * @param prefixes Cache-key prefixes: `<verb>:` for a verb from
 *                 every CI, `<verb>:<ci>:` from one.
 */
function dirty( group: string, prefixes: string[] ): void {
	const dirtied = ( key: string ) =>
		prefixes.some( ( prefix ) => key.startsWith( prefix ) );
	const memory = groupOf( group ).answers;
	for ( const key of memory.keys() ) {
		if ( dirtied( key ) ) {
			memory.delete( key );
		}
	}
	groupOf( group ).reads.forEach( ( revalidate ) => revalidate( dirtied ) );
}

/**
 * Ask one read command, again whenever `args` changes. Null `args` asks
 * nothing and withdraws the ask outstanding, so its late answer never shows.
 * Until the answer to `args` lands, a remembered one paints, marked stale.
 * An answer counts as current only while it is fresh: withdrawing the read
 * or a write dirtying it ends that, so the same question asked again never
 * shows what a write has since changed. A mounted read a write dirtied keeps
 * its answer, marked stale, until the new one lands.
 *
 * Every answer but null passes `guard` before it is handed on. One it
 * refuses is never remembered, answers null, and is refused as
 * `misshapen( command )`; a remembered one it refuses paints nothing.
 *
 * @param  o Options.
 * @return The answer to `args`, or the refusal alone; `loading` while it is
 *   owed with nothing remembered; `stale` while a remembered answer stands
 *   in, received at `updatedAt` (epoch seconds); and `refresh()`, which asks
 *   the same question again, an answer staying current until the next lands
 *   and a refusal giving way to `loading`.
 * @throws {TypeError} On an option it does not take, no guard, or a group,
 *   CI, scope or command other than its first render's; remount under a
 *   React key instead.
 */
export function useCommandRead< T >( {
	group,
	ci = '',
	scope,
	command,
	args,
	guard,
	retry = true,
	...rest
}: {
	/**
	 * The surface sending it, whose `<group>:shell` Tap it passes and whose
	 * memory it reads.
	 */
	group: string;
	/** The server CI mount the command lives on; omit for an interpreter command. */
	ci?: string;
	/**
	 * Names this read's nodes, a subject naming what the slice shows, so two
	 * reads on a page never share a Fetcher; `<ci>:<command>` when omitted.
	 */
	scope?: string;
	/** The read verb. */
	command: string;
	/** Its argument tokens, or null to ask nothing. */
	args: string[] | null;
	/** Whether a value is the answer the command's producer sends. */
	guard: Guard< T >;
	/** False declines re-asking a request that went missing; true when omitted. */
	retry?: boolean;
} ) {
	const hook = `useCommandRead( { command: '${ command }' } )`;
	refuseUnknown( hook, rest );
	refuseUnguarded( hook, guard );
	const key = JSON.stringify( args );
	const keyRef = useRef( key );
	keyRef.current = key;
	// The question whose last answer is fresh, and when it landed.
	const freshRef = useRef< string | null >( null );
	const freshAtRef = useRef< number | null >( null );
	// The question a write dirtied while it was asked, its answer still shown.
	const heldRef = useRef< string | null >( null );
	const [ , bump ] = useState( 0 );
	const readsAnswer = useMemo( () => readsOnce( guard ), [ guard ] );
	const { run, abandon, result, error, answeredArgs } = useCommandOnce( {
		group,
		ci,
		command,
		scope,
		retry,
		subjectOf: NO_SUBJECT,
		onDone: ( { result: landed, error: refused, args: answered } ) => {
			// A bare refusal answers whatever is being asked now.
			const question =
				refused && 0 === answered.length
					? JSON.parse( keyRef.current )
					: answered;
			if ( null === question ) {
				return;
			}
			const entry = cacheKey( command, ci, question );
			freshRef.current = JSON.stringify( question );
			freshAtRef.current = Core.now();
			heldRef.current = null;
			if ( refused || ! ( null === landed || readsAnswer( landed ) ) ) {
				groupOf( group ).answers.delete( entry );
			} else {
				remember( group, entry, landed );
			}
		},
	} );

	useEffect( () => {
		const question = JSON.parse( key );
		if ( null === question ) {
			freshRef.current = null;
			heldRef.current = null;
			abandon();
			return undefined;
		}
		const entry = cacheKey( command, ci, question );
		touch( group, entry );
		run( question );
		const revalidate = ( dirtied: ( key: string ) => boolean ) => {
			if ( ! dirtied( entry ) ) {
				return;
			}
			if ( key === freshRef.current ) {
				heldRef.current = key;
			}
			freshRef.current = null;
			bump( ( n ) => n + 1 );
			run( question );
		};
		const { reads } = groupOf( group );
		reads.add( revalidate );
		return () => {
			reads.delete( revalidate );
		};
		// The group and CI are fixed for life: useCommandOnce refuses a change.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ key, command, run, abandon ] );

	const answersKey =
		null !== answeredArgs && JSON.stringify( answeredArgs ) === key;
	// A bare refusal, such as a Router's NOT_AVAILABLE, answers this ask.
	const current =
		key === freshRef.current &&
		( answersKey ||
			( null !== answeredArgs &&
				null !== error &&
				0 === answeredArgs.length ) );
	const held =
		! current && key === heldRef.current && answersKey && null === error;
	const remembered =
		current || held || null === args
			? undefined
			: groupOf( group ).answers.get( cacheKey( command, ci, args ) );
	const shown = current || held ? result : remembered?.answer ?? null;
	const misshaped = null !== shown && ! readsAnswer( shown );
	const answer = misshaped ? null : shown;
	const recalled = undefined !== remembered && ! misshaped;
	const recalledAt = recalled ? remembered.at : null;
	const refused = current
		? error ?? ( misshaped ? misshapen( command ) : null )
		: null;
	const refresh = useCallback( () => {
		const question = JSON.parse( key );
		if ( null === question ) {
			return;
		}
		// A refusal clears while it is asked again, so the next one is news.
		if ( null !== refused && key === freshRef.current ) {
			freshRef.current = null;
			bump( ( n ) => n + 1 );
		}
		run( question );
	}, [ key, run, refused ] );
	return {
		answer,
		error: refused,
		loading: null !== args && ! current && ! held && ! recalled,
		stale: held || recalled,
		updatedAt: held ? freshAtRef.current : recalledAt,
		refresh,
	};
}

/**
 * The tokens naming every value given (`--key=value`), a list once per
 * member, as a command's repeatable option binds them. A blank value, a
 * value not given (null or undefined) and an empty list are left out, so the
 * command reads its own default for them.
 *
 * @param options By name.
 * @return The tokens.
 */
export function commandArgs(
	options: Record< string, string | number | string[] | null >
): string[] {
	return Object.entries( options ).flatMap( ( [ name, value ] ) =>
		[ value ]
			.flat()
			.filter(
				( one ) => '' !== one && null !== one && undefined !== one
			)
			.flatMap( ( one ) => formatCommandArgs( [], { [ name ]: one } ) )
	);
}

/**
 * One write command, sent once per `run( args )` with every arg named through
 * `commandArgs()`, so a value that begins `--name=` binds as the value it is
 * rather than as an option. `run()` answers the tokens it sent; a landed send
 * hands `refresh` its answer and the tokens its reply echoes, and a refused
 * one hands `onRefused` those tokens, which say which send it was, and its
 * own refusal, which a later reply in the same batch cannot overwrite. A
 * landed send first forgets every answer its group remembers under the
 * prefixes it `dirties`, and every mounted read of the group so keyed asks
 * again. The last reply's answer, its refusal, the arguments it answered and
 * whether a send is still owed its reply are `useCommandOnce`'s own. A send
 * still queued when the hook unmounts or the page is left goes all the same,
 * because a write declares it.
 *
 * A landed answer `guard` does not read, null included, still dirties, since
 * the write took effect, but skips `refresh`: `onRefused` is handed
 * `misshapen( command )` and `onUnread` the tokens, and the write reads as
 * refused so until a readable answer to the same tokens lands.
 *
 * @param  command The write verb.
 * @param  o       Options.
 * @return `run()`, the last answer its guard read, the last refusal, the
 *   arguments the last reply answered, and whether a send is still owed its
 *   reply.
 * @throws {TypeError} On an option it does not take, no guard, or a group,
 *   CI, scope or command other than its first render's; remount under a
 *   React key instead.
 */
export function useCommandWrite< T >(
	command: string,
	{
		group,
		ci,
		scope,
		guard,
		refresh,
		onRefused,
		onUnread,
		dirties = [],
		...rest
	}: {
		/**
		 * The surface sending it, whose `<group>:shell` Tap it passes and whose
		 * memory it dirties.
		 */
		group: string;
		/** The CI the command lives on. */
		ci?: string;
		/**
		 * Names this write's nodes, a subject naming what it is for, so two
		 * writes of one verb on a page never share a Fetcher; `<ci>:<command>`
		 * when omitted.
		 */
		scope?: string;
		/** Whether a value is the answer the command's producer sends. */
		guard: Guard< T >;
		/** Runs once a send lands, given its answer and the tokens it echoes. */
		refresh?: ( answer: T, tokens: string[] ) => void;
		/** Runs once a send is refused, or its answer is unreadable. */
		onRefused?: ( tokens: string[], error: string ) => void;
		/** Runs once a send lands with an answer its guard does not read. */
		onUnread?: ( tokens: string[] ) => void;
		/**
		 * Cache-key prefixes a landed send forgets and re-reads: `<verb>:` for
		 * that verb from every CI, `<verb>:<ci>:` from one.
		 */
		dirties?: string[];
	}
) {
	const hook = `useCommandWrite( '${ command }' )`;
	refuseUnknown( hook, rest );
	refuseUnguarded( hook, guard );
	const reads = useMemo( () => readsOnce( guard ), [ guard ] );
	const {
		run: send,
		result,
		error,
		answeredArgs,
		pending,
	} = useCommandOnce( {
		group,
		ci,
		command,
		scope,
		subjectOf: NO_SUBJECT,
		sendsOnRemoval: true,
		onDone: ( { error: refused, args, result: landed } ) => {
			if ( refused ) {
				onRefused?.( args, refused );
				return;
			}
			dirty( group, dirties );
			if ( ! reads( landed ) ) {
				onRefused?.( args, misshapen( command ) );
				onUnread?.( args );
				return;
			}
			refresh?.( landed, args );
		},
	} );
	const run = useCallback(
		( args: Parameters< typeof commandArgs >[ 0 ] ) => {
			const tokens = commandArgs( args );
			send( tokens );
			return tokens;
		},
		[ send ]
	);
	const readable = reads( result );
	const answer = readable ? result : null;
	const unread = null === error && null !== answeredArgs && ! readable;
	return {
		run,
		answer,
		refusal: unread ? misshapen( command ) : error,
		answeredArgs,
		pending,
	};
}

/**
 * The refusal a write's last reply gave the send whose tokens are `sent`,
 * or null: none sent, another send answered, or a send still owed its
 * reply, so a dialog never shows what an earlier send drew.
 *
 * @param write The write.
 * @param sent  The tokens its own last `run()` answered, or null.
 * @return The refusal, or null.
 */
export const refusalOfSend = (
	write: {
		refusal: string | null;
		answeredArgs: string[] | null;
		pending: boolean;
	},
	sent: string[] | null
): string | null =>
	null !== sent &&
	! write.pending &&
	Boolean( write.refusal ) &&
	JSON.stringify( write.answeredArgs ) === JSON.stringify( sent )
		? write.refusal
		: null;
