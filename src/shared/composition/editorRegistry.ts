/**
 * editorRegistry — where a consumer's editor bundle registers the layout
 * editor for each of its contexts, and where the page's slot finds it.
 *
 * The editor half imports `@wordpress/block-editor`, so a consumer builds it
 * as a second entry that `Composition::editor()` enqueues for a `tune` caller
 * alone. Each bundle inlines its own copy of this module, so the registry
 * hangs off one window key, as `tabRegistry` does for station tabs.
 */

import type { ComponentType } from 'react';
import type { CompositionAnswer } from './useComposition';

/**
 * Window key holding the one registry every copy of this module shares.
 */
const GLOBAL_KEY = '__newspackNodesCompositionEditors';

/** What a page's slot hands its context's editor, past `context`. */
export interface SlotProps {
	/** Takes the layout the page renders next and the write behind it. */
	onDone: ( answer: CompositionAnswer | null, verb: string | null ) => void;
	/** Told whether the layout holds a change not yet saved, as that turns. */
	onDirty?: ( dirty: boolean ) => void;
	/** Whatever else the page hands its editor. */
	[ prop: string ]: unknown;
}

/** A context's editor, rendered with the slot's props. */
type Editor = ComponentType< SlotProps >;

/** The registry: context => editor component, and its subscribers. */
interface EditorStore {
	/** Context => editor. */
	editors: Map< string, Editor >;
	/** Called after every registration. */
	listeners: Set< () => void >;
}

/**
 * Read the shared registry, creating it on first touch.
 *
 * @return The page-wide store.
 */
function store(): EditorStore {
	if ( ! window[ GLOBAL_KEY ] ) {
		window[ GLOBAL_KEY ] = { editors: new Map(), listeners: new Set() };
	}
	return window[ GLOBAL_KEY ];
}

/**
 * Register the editor a context's slot renders, replacing any before it.
 *
 * @param context   A declared context, `<namespace>/<name>`.
 * @param Component The editor, rendered with the slot's props.
 */
export function registerCompositionEditor< S extends SlotProps >(
	context: string,
	Component: ComponentType< S >
): void {
	const s = store();
	// One store holds every context's editor, so each is kept at SlotProps.
	s.editors.set( context, Component as Editor );
	s.listeners.forEach( ( listener ) => listener() );
}

/**
 * The editor a context registered.
 *
 * @param context A declared context.
 * @return Its editor, or undefined before one registers.
 */
export function compositionEditor( context: string ): Editor | undefined {
	return store().editors.get( context );
}

/**
 * Subscribe to registrations, the `useSyncExternalStore` subscribe half.
 *
 * @param listener Called after every registration.
 * @return Unsubscribes.
 */
export function subscribeCompositionEditors(
	listener: () => void
): () => void {
	const s = store();
	s.listeners.add( listener );
	return () => s.listeners.delete( listener );
}
