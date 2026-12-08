/**
 * The one guard kit: each guard reads one shape of a wire value, typed as
 * the type its producer sends. `shaped()` builds one from a guard per
 * field, typed against the type it guards, so a field the type names and
 * the guard does not check fails the build.
 *
 * It imports nothing, so a bundle reading only these guards by path loads
 * no runtime.
 */

/** Whether a value holds a type. */
export type Guard< T > = ( value: unknown ) => value is T;

/** A guard for each field of `T`, an optional one taking `undefined`. */
export type Fields< T > = { [ K in keyof Required< T > ]: Guard< T[ K ] > };

/**
 * Whether a value can be read by key: a struct VALUE or a command object.
 *
 * @param value Any VALUE, or a field of one.
 * @return True for a non-null object, an array included.
 */
export function isRecord( value: unknown ): value is Record< string, unknown > {
	return null !== value && 'object' === typeof value;
}

/**
 * Whether two records hold the same keys, each value alike by `same`.
 *
 * @param a    One record.
 * @param b    The other.
 * @param same Whether two values are alike; identity by default.
 * @return Whether they do.
 */
export function sameEntries(
	a: object,
	b: object,
	same: ( one: unknown, other: unknown ) => boolean = Object.is
): boolean {
	const theirs = new Map( Object.entries( b ) );
	const ours = Object.entries( a );
	return (
		ours.length === theirs.size &&
		ours.every(
			( [ key, value ] ) =>
				theirs.has( key ) && same( value, theirs.get( key ) )
		)
	);
}

/**
 * @param command The command.
 * @return The refusal of an answer its guard does not read.
 */
export const misshapen = ( command: string ): string =>
	`${ command } answered in a shape the page cannot read`;

export const isString: Guard< string > = ( value ): value is string =>
	'string' === typeof value;

export const isNumber: Guard< number > = ( value ): value is number =>
	'number' === typeof value;

export const isBoolean: Guard< boolean > = ( value ): value is boolean =>
	'boolean' === typeof value;

export const isNull: Guard< null > = ( value ): value is null => null === value;

/**
 * The guard of a value its reader checks itself.
 *
 * @param value Any value.
 * @return Always true.
 */
export const anyValue: Guard< unknown > = ( value ): value is unknown => true;

/**
 * @param guard The guard of the value when not null.
 * @return A guard taking null too.
 */
export const nullable =
	< T >( guard: Guard< T > ): Guard< T | null > =>
	( value ): value is T | null =>
		null === value || guard( value );

/**
 * @param guard The guard of the value when present.
 * @return A guard taking undefined too, for a field the producer may omit.
 */
export const optional =
	< T >( guard: Guard< T > ): Guard< T | undefined > =>
	( value ): value is T | undefined =>
		undefined === value || guard( value );

/**
 * @param guard The guard of each element.
 * @return A guard of a list of them.
 */
export const arrayOf =
	< T >( guard: Guard< T > ): Guard< T[] > =>
	( value ): value is T[] =>
		Array.isArray( value ) && value.every( guard );

/**
 * @param guard The guard of each value.
 * @return A guard of a map of them by name; a list holding anything is not
 *         one, and an empty one is PHP's empty map, which json_encode writes
 *         as `[]`.
 */
export const recordOf =
	< T >( guard: Guard< T > ): Guard< Record< string, T > > =>
	( value ): value is Record< string, T > =>
		isRecord( value ) &&
		( ! Array.isArray( value ) || 0 === value.length ) &&
		Object.values( value ).every( guard );

/**
 * @param values The strings the producer sends.
 * @return A guard of one of them.
 */
export const oneOf =
	< T extends string >( ...values: T[] ): Guard< T > =>
	( value ): value is T =>
		values.some( ( one ) => one === value );

/**
 * @param table A lookup table.
 * @return A guard of a string naming one of its own keys.
 */
export const keyOf =
	< T extends object >( table: T ): Guard< keyof T > =>
	( value ): value is keyof T =>
		'string' === typeof value && Object.hasOwn( table, value );

/**
 * @param first  A guard.
 * @param second Another, of what the value holds beside.
 * @return A guard of a value both read.
 */
export const both =
	< A, B >( first: Guard< A >, second: Guard< B > ): Guard< A & B > =>
	( value ): value is A & B =>
		first( value ) && second( value );

/**
 * @param fields A guard per field of `T`.
 * @return A guard of a record holding every field as its guard reads it.
 */
export const shaped =
	< T >( fields: Fields< T > ): Guard< T > =>
	( value ): value is T =>
		isRecord( value ) &&
		Object.entries< Guard< unknown > >( fields ).every(
			( [ key, guard ] ) => guard( value[ key ] )
		);
