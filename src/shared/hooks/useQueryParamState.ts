/**
 * useQueryParamState — dashboard state the address bar names.
 *
 * The URL twin of `usePersistedState`: the same restore and encode pair, with
 * `?param=` in place of localStorage, so a copied link reopens the same view.
 * The value is what the bar holds, read through `restore`: every hook reads
 * the bundle's one bar store in `utils/queryParams`, which page state reads
 * too, so two readers of one param see one value and a direct
 * `setQueryParams` reaches them both. The store cleans the bar on mount,
 * dropping a value `restore` rejected and a default written out, and every
 * write goes through `setQueryParams`' replaceState, because a filter is state
 * rather than navigation and earns no Back entry of its own.
 * `useQueryParamList` is the twin for a list, written as one repeated
 * `?param=` per item. Every hook here takes a last `{ written }` option that
 * holds its value off the bar while the view it belongs to is shut, so a
 * caller never hand-writes a gated encoder, and a `push` option that makes the
 * value navigation instead: each change after mount pushes a Back entry, and
 * Back or Forward restores the value the landed entry names.
 *
 * A page can still push entries of its own — a `?url=`-style navigation — and
 * each carries the filters current when it was pushed. The view keeps its
 * filters across Back and Forward, so the store writes the live value back
 * over the restored entry rather than let the bar name a view that is not on
 * screen.
 *
 * Canonical in newspack-nodes, consumed through the `@newspack-nodes/shared`
 * alias.
 */

import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from '@wordpress/element';
import {
	openParam,
	peekParam,
	setParam,
	setParamWritten,
	subscribeParam,
} from '../utils/queryParams';
import type { OpenParam, ParamCodec } from '../utils/queryParams';

import type { Dispatch, SetStateAction } from 'react';
import { isBoolean, isString } from '../../runtime/guards';
import type { Guard } from '../../runtime/guards';

/** What a slot holds: a param's value, which `OpenParam` leaves untyped. */
type SlotValue = OpenParam[ 'value' ];

/** What a slot's setter takes: a value, or a function of the value shown. */
export type SlotNext = SlotValue | ( ( value: SlotValue ) => SlotValue );

/**
 * Where a slot's value lives, and how it is read and written there; `S` is
 * the slot, the key the home holds its value under.
 */
export interface SlotHome< S > {
	/** Subscribes a reader. */
	subscribe: ( slot: S, listener: () => void ) => () => void;
	/** What the slot holds. */
	read: ( slot: S ) => SlotValue;
	/** What it would hold once set to a value; throws on one it refuses. */
	peek: ( slot: S, value: SlotValue ) => SlotValue;
	/** Sets it, telling every reader. */
	set: ( slot: S, value: SlotValue ) => void;
}

/** How a mirrored param meets the bar. */
interface ParamOptions {
	/** Whether the bar names the value; true by default. */
	written?: boolean;
	/** Whether a change is a Back entry; false by default. */
	push?: boolean;
}

/** A param of the bundle's bar store. */
export const BAR: SlotHome< OpenParam > = {
	subscribe: subscribeParam,
	read: ( entry ) => entry.value,
	peek: peekParam,
	set: setParam,
};

/** No set waiting to land. */
const NONE = Symbol( 'none' );

/**
 * A slot's value and its setter, with React state's contract: a set may run
 * during the setter's own render, and lands with the commit it renders in.
 * The setter peeks each value, so one the home refuses throws there and
 * never lands. The setting component shows what the slot will hold at once;
 * the set reaches the slot, and every other reader of it, in the commit's
 * passive effects, after a layout effect's navigation, so a set made beside
 * one is written into the entry it opened. A set still waiting when the
 * setter unmounts lands as it goes.
 *
 * @param home Where the slot lives.
 * @param slot The slot.
 * @return The value and its setter, taking a value
 *   or a function of the value shown.
 */
export function useSlot< S >(
	home: SlotHome< S >,
	slot: S
): [ SlotValue, ( next: SlotNext ) => void ] {
	const pending = useRef< SlotValue >( NONE );
	const [ waiting, setWaiting ] = useState< SlotValue >( NONE );
	const held = useSyncExternalStore(
		useCallback(
			( listener: () => void ) => home.subscribe( slot, listener ),
			[ home, slot ]
		),
		() => home.read( slot )
	);
	useEffect( () => {
		if ( NONE !== waiting ) {
			if ( waiting === pending.current ) {
				pending.current = NONE;
			}
			home.set( slot, waiting );
			setWaiting( ( current: SlotValue ) =>
				current === waiting ? NONE : current
			);
		}
	}, [ home, slot, waiting ] );
	useEffect(
		() => () => {
			if ( NONE !== pending.current ) {
				home.set( slot, pending.current );
			}
		},
		[ home, slot ]
	);
	const set = useCallback(
		( next: SlotNext ) => {
			const prior = pending.current;
			pending.current = home.peek(
				slot,
				'function' === typeof next
					? next( NONE === prior ? home.read( slot ) : prior )
					: next
			);
			setWaiting( pending.current );
		},
		[ home, slot ]
	);
	return [ NONE === waiting ? held : waiting, set ];
}

/**
 * Own a value mirrored into `?param=`, read as `guard` reads it: a value of
 * another kind, which a reader spelling the param otherwise left there,
 * reads as `restore` reads an absent param.
 *
 * @param param   Query-string parameter name.
 * @param guard   Whether this reader holds the value.
 * @param restore Decode and validate the param's value; receives null when
 *                absent.
 * @param encode  The param's value; null or '' omits it.
 * @param options `written` false holds the value off the bar, true by
 *                default; `push` makes each change a Back entry, false by
 *                default.
 * @return The value and its setter.
 */
export function useQueryParamState< T >(
	param: string,
	guard: Guard< T >,
	restore: ( raw: string | null ) => T,
	encode: ( value: T ) => string | null,
	options?: ParamOptions
): [ T, Dispatch< SetStateAction< T > > ] {
	const read = refusing( 'useQueryParamState', param, guard );
	const slot = useMirroredParam(
		param,
		{ parse: restore, format: ( value ) => encode( read( value ) ) },
		options
	);
	return useReadSlot( slot, guard, () => restore( null ) );
}

/**
 * Own a value mirrored into a repeated `?param=a&param=b`, one entry per item,
 * so an item may hold any character, read as `guard` reads it: a value of
 * another kind reads as `restore` reads an absent param.
 *
 * @param param   Query-string parameter name.
 * @param guard   Whether this reader holds the value.
 * @param restore Decode and validate every value the param holds; receives []
 *                when absent.
 * @param encode  The param's values; [] omits it.
 * @param options `written` false holds the list off the bar, true by default;
 *                `push` makes each change a Back entry, false by default.
 * @return The value and its setter.
 */
export function useQueryParamList< T >(
	param: string,
	guard: Guard< T >,
	restore: ( raw: string[] ) => T,
	encode: ( value: T ) => string[],
	options?: ParamOptions
): [ T, Dispatch< SetStateAction< T > > ] {
	const read = refusing( 'useQueryParamList', param, guard );
	const slot = useMirroredParam(
		param,
		{
			list: true,
			parse: restore,
			format: ( value ) => encode( read( value ) ),
		},
		options
	);
	return useReadSlot( slot, guard, () => restore( [] ) );
}

/**
 * @param  hook  The hook, as a refusal names it.
 * @param  param The param.
 * @param  guard Whether the hook writes the value.
 * @return The value written, which `guard` reads.
 * @throws {TypeError} On a value `guard` refuses, naming the param.
 */
const refusing =
	< T >( hook: string, param: string, guard: Guard< T > ) =>
	( value: unknown ): T => {
		if ( ! guard( value ) ) {
			throw new TypeError(
				`${ hook }: ?${ param }= refuses a value its guard does not read`
			);
		}
		return value;
	};

/**
 * A slot's value and setter as one reader holds them: a value `guard` refuses
 * reads as `otherwise()`, and an updater is handed the value so read.
 *
 * @param slot      The slot's value and setter.
 * @param guard     Whether the reader holds the value.
 * @param otherwise The value a refused one reads as.
 * @return The value and the typed setter.
 */
export function useReadSlot< T >(
	[ held, set ]: [ SlotValue, ( next: SlotNext ) => void ],
	guard: Guard< T >,
	otherwise: () => T
): [ T, Dispatch< SetStateAction< T > > ] {
	const reader = useRef( { guard, otherwise } );
	reader.current = { guard, otherwise };
	const read = useCallback(
		( value: unknown ): T =>
			reader.current.guard( value ) ? value : reader.current.otherwise(),
		[]
	);
	const setter = useCallback(
		( next: SetStateAction< T > ) =>
			set(
				isUpdater( next )
					? ( value: unknown ) => next( read( value ) )
					: next
			),
		[ set, read ]
	);
	return [ useMemo( () => read( held ), [ read, held ] ), setter ];
}

/**
 * Own a value the bar mirrors, through the bundle's one bar store: `restore`
 * and `encode` are the param's codec, `restore` reading an absent param and
 * `encode` saying what the bar omits, so every reader of the param, and
 * every `setQueryParams`, shares one value. The store cleans the bar on mount, writes each set back and
 * reads it off the bar again, and answers Back as `push` says.
 *
 * `written` false holds the value off the bar, for state whose view is shut:
 * it is kept as ever, the bar names nothing in its place, and names it again
 * once `written` turns true.
 *
 * @param param   Param name.
 * @param codec   `restore` and `encode`, and whether the param is one
 *                `?param=` per item.
 * @param options Options.
 * @return The value and its setter.
 */
function useMirroredParam(
	param: string,
	codec: ParamCodec,
	{ written = true, push = false }: ParamOptions = {}
): [ SlotValue, ( next: SlotNext ) => void ] {
	const entry = openParam( param, { ...codec, push } );
	useEffect( () => setParamWritten( entry, written ), [ entry, written ] );
	return useSlot( BAR, entry );
}

/**
 * Own a choice from a list, the shape of every dropdown and sort key.
 *
 * `values` is the validation whitelist, so a link naming a choice a fixed list
 * does not offer opens on `fallback`. A list that arrives with a reply passes
 * null until then, and the link is trusted meanwhile: the hook answers its
 * value at once, and drops it, bar and all, if the landed list lacks it. An
 * empty list judges nothing — a refused or empty reply is not a verdict — so
 * it is trusted the same way.
 *
 * `written` false holds the choice off the bar, as `useQueryParamState`
 * does, and the choice is still validated.
 *
 * @param param           Query-string parameter name.
 * @param values          Every choice the control offers; null
 *                        or empty while the list has not loaded.
 * @param fallback        The default, which the bar leaves out.
 * @param options         Options.
 * @param options.written Whether the bar names the choice;
 *                        true by default.
 * @return The choice and its setter.
 */
export function useQueryParamChoice(
	param: string,
	values: string[] | null,
	fallback: string,
	options?: Pick< ParamOptions, 'written' >
): [ string, Dispatch< SetStateAction< string > > ] {
	const [ choice, setChoice ] = useQueryParamState(
		param,
		isString,
		( raw ) => raw ?? fallback,
		( value ) => ( value !== fallback ? value : null ),
		options
	);
	const shown =
		! values?.length || values.includes( choice ) ? choice : fallback;

	useEffect( () => {
		if ( shown !== choice ) {
			setChoice( shown );
		}
	}, [ shown, choice, setChoice ] );

	return [ shown, setChoice ];
}

/**
 * Own an off-by-default toggle, written `?param=1` while on.
 *
 * @param param           Query-string parameter name.
 * @param options         Options.
 * @param options.written Whether the bar names the toggle, as
 *                        `useQueryParamState` reads it; true by
 *                        default.
 * @return Whether it is on, and its setter.
 */
export function useQueryParamFlag(
	param: string,
	options?: Pick< ParamOptions, 'written' >
): [ boolean, Dispatch< SetStateAction< boolean > > ] {
	return useQueryParamState(
		param,
		isBoolean,
		( raw ) => '1' === raw,
		( on ) => ( on ? '1' : null ),
		options
	);
}

/**
 * @param next What a setter was handed.
 * @return Whether it is an updater, a function of the value shown.
 */
function isUpdater< T >(
	next: SetStateAction< T >
): next is ( value: T ) => T {
	return 'function' === typeof next;
}
