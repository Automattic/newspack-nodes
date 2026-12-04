/**
 * ChromeContext — the panel chrome the canvas surface reacts to, provided once
 * per mount instead of threaded down through GraphView.
 *
 * It carries the three values GraphView never reads: the palette's collapse
 * state and its toggle, which `Palette` consumes, and the height of the REPL
 * transcript overlay, which `SchematicCanvas` reserves while it autofits. Both
 * graph-surface mounts provide it — the topology console and the debug
 * overlay's inspector tab.
 *
 * `inspectorCollapsed` and `onInspectorToggle` fit the same shape and stay out
 * deliberately: GraphView renders the inspector's chevron and reads them both,
 * so lifting them here would move a prop away from its only consumer.
 */

import { createContext, useContext, useMemo } from '@wordpress/element';
import type { ReactNode } from 'react';

/** The panel chrome a provider publishes. */
interface Chrome {
	/** Palette dock collapsed. */
	paletteCollapsed: boolean;
	/** Flips that state; the palette's chevron calls it. */
	onPaletteToggle: () => void;
	/**
	 * Canvas px the REPL transcript overlay covers, which autofit keeps the
	 * graph above.
	 */
	bottomObstructionPx: number;
}

// Null default, so `useChrome` can tell an unwrapped consumer from a provider.
const ChromeContext = createContext< Chrome | null >( null );

// Module-level so an omitted toggle keeps ONE identity across renders.
const NOOP = () => {};

/**
 * Publishes the chrome to everything the graph surface renders, memoized on the
 * three values so a consumer re-renders only when one of them moves.
 *
 * Absent, `paletteCollapsed` is false, `onPaletteToggle` does nothing and
 * `bottomObstructionPx` is 0.
 *
 * @param props The chrome, and the consumers.
 * @return The provider.
 */
export function ChromeProvider( {
	paletteCollapsed = false,
	onPaletteToggle = NOOP,
	bottomObstructionPx = 0,
	children,
}: Partial< Chrome > & { children?: ReactNode } ) {
	const value = useMemo(
		() => ( { paletteCollapsed, onPaletteToggle, bottomObstructionPx } ),
		[ paletteCollapsed, onPaletteToggle, bottomObstructionPx ]
	);
	return (
		<ChromeContext.Provider value={ value }>
			{ children }
		</ChromeContext.Provider>
	);
}

/**
 * Reads the panel chrome. Throws outside a provider rather than falling back to
 * defaults, because a zero obstruction silently autofits the graph underneath
 * the transcript overlay.
 *
 * @return The chrome the nearest provider publishes.
 */
export function useChrome() {
	const value = useContext( ChromeContext );
	if ( ! value ) {
		throw new Error( 'useChrome called outside a ChromeProvider' );
	}
	return value;
}
