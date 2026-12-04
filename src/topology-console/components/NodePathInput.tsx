/**
 * A node path typed as text, with the graph's own node names as suggestions.
 *
 * A route names a path, not only a local node: `url:shell/_http/performance`
 * reaches a node in another process, which a picker over this graph cannot
 * offer. A native `<input list>` over a `<datalist>` suggests without
 * restricting, where WordPress's ComboboxControl refuses free text. A TSL token
 * holds no unquoted space, so a value holding one is refused with a hint
 * rather than handed on.
 */

import { __ } from '@wordpress/i18n';
import CommitInput from '@newspack-nodes/shared/components/CommitInput';

/**
 * Why a trimmed path is refused, or null.
 *
 * @param path The trimmed path.
 * @return The refusal.
 */
const refusePath = ( path: string ): string | null =>
	/\s/.test( path )
		? __( 'A node path cannot hold a space.', 'newspack-nodes' )
		: null;

/**
 * Renders a `CommitInput` that refuses a path holding a space.
 *
 * Two callbacks, for two editors. `onChange` reports every acceptable edit, as
 * the draft-backed argument fields and the dialogs reading them on Enter do;
 * `onCommit` reports once, on Enter or blur, as the routing editors want a
 * single `connect_node` per edit, and `commitOnBlur: false` leaves it Enter
 * alone. `onRefusal` tells an `onChange` owner that the box holds a path it
 * never received.
 *
 * @param props The path, its suggestions and the callbacks.
 * @return The input, list and hint.
 */
export function NodePathInput( props: {
	/** Input id; also keys the suggestion list. */
	id: string;
	/** The path the graph holds now. */
	value: string;
	/** Local node names offered. */
	suggestions: string[];
	/** Shown while empty. */
	placeholder?: string;
	/** Each acceptable edit. */
	onChange?: ( path: string ) => void;
	/** Enter or blur on a changed value. */
	onCommit?: ( path: string ) => void;
	/** Commit on blur as well as Enter; true by default. */
	commitOnBlur?: boolean;
	/** The refusal shown, or null, as it changes. */
	onRefusal?: ( refusal: string | null ) => void;
} ) {
	return (
		<CommitInput
			className="topology-edit-row__input"
			refusalClassName="topology-edit-row__hint"
			validate={ refusePath }
			{ ...props }
		/>
	);
}
