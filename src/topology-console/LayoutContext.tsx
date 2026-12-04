/**
 * LayoutContext — where the canvas is looking and where its nodes sit,
 * provided once per mount instead of threaded down through GraphView.
 *
 * `SchematicCanvas` is the only reader of the four values; GraphView and
 * ConsoleShell sit between it and the provider and touch none of them. Both
 * graph-surface mounts provide it — the topology console and the debug
 * overlay's inspector tab.
 *
 * Layout is browser state rather than part of the draft document, which is why
 * it lives here instead of in DraftContext. `useCanvasLayout` owns the map, its
 * per-scope storage key and its persistence; this context only publishes what
 * the canvas draws.
 */

import { createContext, useContext, useMemo } from '@wordpress/element';
import type { ReactNode } from 'react';
import type { Point } from '../shared/forceGraph/model';
import type { Box } from '../shared/utils/keyboardNav';

/** Where one node card sits, in world (viewBox) units. */
export type Position = Point;

/**
 * A viewBox stored as its offset from autofit — the pan in world units, the
 * zoom as a ratio to the autofit scale — which is what `deltaFromAutofit`
 * produces and what survives a canvas resize.
 */
export interface ViewportDelta {
	dcx: number;
	dcy: number;
	zoom: number;
}

/** The layout a provider publishes. */
interface Layout {
	/**
	 * Node id to its position. The canvas draws only the nodes it finds here,
	 * so the map has to be complete. Defaults to empty.
	 */
	positionOverrides: Record< string, Position >;
	/**
	 * Commits one node's new position: a card drag calls it on release, a hull
	 * drag once per node it moved.
	 */
	onPositionChange: ( id: string, pos: Position ) => void;
	/**
	 * Controlled viewBox — origin, width and height, all in world units — or
	 * null to leave the canvas autofitting. Null is "uncontrolled", not "no
	 * viewport".
	 */
	viewport: Box | null;
	/**
	 * Commits a pan or zoom together with its offset from the current
	 * autofit, which is the form the layout is stored in.
	 */
	onViewportChange: ( vp: Box | null, delta: ViewportDelta | null ) => void;
}

// Null default: that is how the hook spots an unwrapped consumer.
const LayoutContext = createContext< Layout | null >( null );

// Module-level so an omitted value keeps ONE identity across renders.
const NO_POSITIONS = Object.freeze( {} );
const NOOP = () => {};

/**
 * Publishes the layout to the graph surface, memoized on the four values so a
 * consumer re-renders only when one of them moves.
 *
 * @param props The layout, and the consumers.
 * @return The provider.
 */
export function LayoutProvider( {
	positionOverrides = NO_POSITIONS,
	onPositionChange = NOOP,
	viewport = null,
	onViewportChange = NOOP,
	children,
}: Partial< Layout > & { children?: ReactNode } ) {
	const value = useMemo(
		() => ( {
			positionOverrides,
			onPositionChange,
			viewport,
			onViewportChange,
		} ),
		[ positionOverrides, onPositionChange, viewport, onViewportChange ]
	);
	return (
		<LayoutContext.Provider value={ value }>
			{ children }
		</LayoutContext.Provider>
	);
}

/**
 * Reads the canvas layout. Throws outside a provider rather than falling back
 * to an empty map, because the canvas draws only the nodes it has a position
 * for: the fallback renders a graph with no cards on it and names nothing.
 *
 * @return The layout the nearest provider publishes.
 */
export function useLayoutContext() {
	const value = useContext( LayoutContext );
	if ( ! value ) {
		throw new Error( 'useLayoutContext called outside a LayoutProvider' );
	}
	return value;
}
