/**
 * CompositionEditSlot — the place on a page where a context's layout editor
 * renders once the editor's bundle has registered it.
 *
 * It renders nothing until then, so on a reader's page, which never loads
 * the editor bundle, the slot shows nothing and costs no editor script.
 */

import { useCallback, useSyncExternalStore } from '@wordpress/element';
import {
	compositionEditor,
	subscribeCompositionEditors,
} from './editorRegistry';
import { isComponent } from '../utils/isComponent';
import type { ReactElement } from 'react';
import type { SlotProps } from './editorRegistry';

/**
 * @param props         The slot's props, every one past `context` the editor's.
 * @param props.context A declared context, `<namespace>/<name>`.
 * @return The registered editor with the rest of the props, or nothing.
 */
export default function CompositionEditSlot( {
	context,
	...props
}: SlotProps & { context: string } ): ReactElement | null {
	const read = useCallback( () => compositionEditor( context ), [ context ] );
	const Editor = useSyncExternalStore( subscribeCompositionEditors, read );
	if ( undefined === Editor ) {
		return null;
	}
	if ( ! isComponent< SlotProps >( Editor ) ) {
		throw new TypeError(
			`CompositionEditSlot: ${ context } editor missing`
		);
	}
	return <Editor { ...props } />;
}
