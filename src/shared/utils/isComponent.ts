/**
 * The one test of whether a value held as `unknown` is a React component a
 * host can render: a function or class, or the object `memo()`,
 * `forwardRef()` or `lazy()` wraps one in.
 */

import type { ComponentType, ExoticComponent } from 'react';

/** The `$$typeof` of each wrapper React renders as a component. */
const WRAPPERS = new Set( [
	Symbol.for( 'react.memo' ),
	Symbol.for( 'react.forward_ref' ),
	Symbol.for( 'react.lazy' ),
] );

/**
 * Whether a value is a component; its props are the registering bundle's,
 * so go unchecked.
 *
 * @param value A registered component.
 * @return Whether a host can render it.
 */
export function isComponent< P >(
	value: unknown
): value is ComponentType< P > | ExoticComponent< P > {
	if ( 'function' === typeof value ) {
		return true;
	}
	return (
		'object' === typeof value &&
		null !== value &&
		'$$typeof' in value &&
		'symbol' === typeof value.$$typeof &&
		WRAPPERS.has( value.$$typeof )
	);
}
