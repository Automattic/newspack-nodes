/**
 * A declaration as a bundle's store keeps it. A declarer types its parts
 * over its own params, model and attributes, each a plain function the
 * compiler holds to the guard beside it; the store holds every declaration
 * whatever it typed, because the guard where a value enters checked it.
 */

import type { Guard } from '../../runtime/guards';

/** A function its store calls with what a guard already read. */
type Part< A extends unknown[], R > = {
	// eslint-disable-next-line @typescript-eslint/method-signature-style -- the one bivariant slot
	part( ...args: A ): R;
}[ 'part' ];

/** One property as the store holds it: a guard as given, a part as `Part`. */
type StoredPart< V > = V extends Guard< unknown >
	? V
	: V extends ( ...args: infer A ) => infer R
	? Part< A, R >
	: V;

/** `T` with each function property but a guard assigned as a method is. */
export type Stored< T > = { [ K in keyof T ]: StoredPart< T[ K ] > };
