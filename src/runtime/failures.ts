/**
 * The browser half of PHP's `Worker_Should_Stop::attempt_each()` and
 * `raise()`: a loop that must attempt every step collects what each one
 * threw, and throws it after the last. The browser has no cooperative stop,
 * so nothing is ranked — one failure is rethrown as it was caught, and
 * several become an AggregateError whose message reads as PHP's `Failures`.
 */

import { isRecord } from './message';

/**
 * Offer every item to `step`, whatever an earlier one threw.
 *
 * @param items Items to offer, in order.
 * @param step  Called once per item.
 * @return Everything the steps threw, in order.
 */
export function attemptEach< T >(
	items: Iterable< T >,
	step: ( item: T ) => void
): unknown[] {
	const caught: unknown[] = [];
	for ( const item of items ) {
		try {
			step( item );
		} catch ( e ) {
			caught.push( e );
		}
	}
	return caught;
}

/**
 * Throw what a run of attempts caught: nothing, the one, or all of them. It
 * runs on every success path, so the empty case returns before allocating.
 *
 * @param  caught Every throwable caught, in order.
 * @throws {Error} The one caught, or an AggregateError over several.
 */
export function raise( caught: unknown[] ): void {
	if ( 0 === caught.length ) {
		return;
	}
	const all = caught.flatMap( ( e ): unknown[] =>
		e instanceof AggregateError ? e.errors : [ e ]
	);
	if ( 1 === all.length ) {
		throw all[ 0 ];
	}
	const messages = all.map( messageOf ).join( ' | ' );
	throw new AggregateError( all, `${ all.length } failures: ${ messages }` );
}

/**
 * What a throw says: the string `message` an Error or a rejection record
 * carries, or anything else as a string, since a throw need not be an Error.
 *
 * @param e What was caught.
 * @return Its message.
 */
export function messageOf( e: unknown ): string {
	return isRecord( e ) && 'string' === typeof e.message
		? e.message
		: String( e );
}
