/**
 * usePersistedState — state that outlives the page, in one place.
 *
 * `usePersistedState` and `usePersistedChoice` run the same four steps: read
 * the key, validate what came back against what the UI still offers, fall
 * back when nothing usable survived, then write it back in an effect. Only
 * the codec and the cardinality differ, so the caller supplies both: `restore`
 * decodes and validates, `encode` serializes. `usePersistedFlag` stores a
 * boolean only when the reader toggles it.
 *
 * @package
 */

import { useCallback, useEffect, useState } from '@wordpress/element';
import type { Dispatch, SetStateAction } from 'react';
import { readStorage, writeStorage } from '../utils/storage';

/**
 * Own a value persisted under `key`.
 *
 * The setter comes from React, so it takes either a value or an updater —
 * `useColumnPicker` toggles one column off the previous selection that way.
 *
 * `encode` joins the write effect's dependencies, so pass a stable reference
 * (`String`, `JSON.stringify`, a module-scope function) — an inline arrow
 * rewrites storage on every render.
 *
 * The effect also runs on mount, which writes the fallback back on a first
 * visit. Changing that fallback later therefore moves nobody who has already
 * loaded the page; only a value `restore` rejects sends them to the new one.
 * A boolean that should store nothing until the reader acts takes
 * `usePersistedFlag` instead.
 *
 * @param key     localStorage key.
 * @param restore Decode and validate the stored string; receives null when
 *                nothing is stored.
 * @param encode  Serialize for storage.
 * @return The value and its setter.
 */
export function usePersistedState< T >(
	key: string,
	restore: ( raw: string | null ) => T,
	encode: ( value: T ) => string
): [ T, Dispatch< SetStateAction< T > > ] {
	const [ value, setValue ] = useState( () => restore( readStorage( key ) ) );

	useEffect( () => {
		writeStorage( key, encode( value ) );
	}, [ key, value, encode ] );

	return [ value, setValue ];
}

/**
 * Own a choice from a fixed option list, the shape every refresh-interval
 * dropdown takes.
 *
 * Matching the stored text against each option's own `String( value )` is what
 * lets one hook serve both the Gyroscope's numeric seconds and the Performance
 * dashboard's string milliseconds: the restored value comes back in the
 * option's type, not storage's.
 *
 * `options` doubles as the validation whitelist, so a stored value the list no
 * longer offers takes `fallback` rather than selecting something the dropdown
 * cannot render.
 *
 * @param key      localStorage key.
 * @param options  The dropdown's options.
 * @param fallback Choice to use when nothing usable is stored.
 * @return The choice and its setter.
 */
export function usePersistedChoice< T extends string | number >(
	key: string,
	options: Array< { value: T } >,
	fallback: T
): [ T, Dispatch< SetStateAction< T > > ] {
	return usePersistedState(
		key,
		( raw ) =>
			options.find( ( opt ) => String( opt.value ) === String( raw ) )
				?.value ?? fallback,
		String
	);
}

/**
 * Read a stored flag: '1' is true, '0' is false, anything else is `def`.
 *
 * @param key Storage key.
 * @param def Value when storage holds neither '1' nor '0'.
 * @return The flag.
 */
function readFlag( key: string, def: boolean ): boolean {
	const stored = readStorage( key );
	if ( '1' === stored ) {
		return true;
	}
	return '0' === stored ? false : def;
}

/**
 * Own a boolean persisted under `key` as '1' or '0'.
 *
 * Only `toggle` stores, so an untouched flag keeps following `def`; the
 * setter changes state without storing it. A changed `key` or `def` re-reads
 * storage during render, so a render never answers with the previous key's
 * value and one key's value is never written under another.
 *
 * @param key Storage key.
 * @param def Value when storage holds no answer.
 * @return The flag, a setter that does not persist, and a toggle that does.
 */
export function usePersistedFlag(
	key: string,
	def: boolean
): [ boolean, Dispatch< SetStateAction< boolean > >, () => void ] {
	const [ state, setState ] = useState( () => ( {
		key,
		def,
		value: readFlag( key, def ),
	} ) );
	let current = state;
	if ( state.key !== key || state.def !== def ) {
		current = { key, def, value: readFlag( key, def ) };
		setState( current );
	}
	const { value } = current;
	const set = useCallback(
		( next: SetStateAction< boolean > ) =>
			setState( ( prev ) => ( {
				...prev,
				value: 'function' === typeof next ? next( prev.value ) : next,
			} ) ),
		[]
	);
	const toggle = useCallback( () => {
		writeStorage( key, value ? '0' : '1' );
		set( ! value );
	}, [ key, value, set ] );
	return [ value, set, toggle ];
}
