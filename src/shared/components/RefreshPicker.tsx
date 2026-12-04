/**
 * RefreshPicker — the one select a dashboard picks its poll cadence with.
 * Each option keeps the value it declares, a number or a string, and the
 * select hands that value back, never the text the DOM holds.
 */

import { __ } from '@wordpress/i18n';

/**
 * One cadence the picker offers.
 */
interface RefreshOption {
	/** What the option reads. */
	label: string;
	/** What choosing it hands back. */
	value: number | string;
}

/**
 * @param props The cadences, the one chosen and what takes a pick.
 * @return The select.
 */
export default function RefreshPicker( {
	value,
	options,
	onChange,
	title,
}: {
	/** The chosen option's value. */
	value: RefreshOption[ 'value' ];
	/** The cadences offered. */
	options: RefreshOption[];
	/** Takes the value picked, in its option's type. */
	onChange: ( value: RefreshOption[ 'value' ] ) => void;
	/** A hover hint, such as a key the page binds. */
	title?: string;
} ) {
	return (
		<select
			className="newspack-nodes-select"
			value={ value }
			onChange={ ( event ) => {
				const picked = options.find(
					( option ) => String( option.value ) === event.target.value
				);
				if ( ! picked ) {
					throw new Error( 'RefreshPicker: picked option missing' );
				}
				onChange( picked.value );
			} }
			aria-label={ __( 'Refresh interval', 'newspack-nodes' ) }
			title={ title }
		>
			{ options.map( ( option ) => (
				<option key={ option.value } value={ option.value }>
					{ option.label }
				</option>
			) ) }
		</select>
	);
}
