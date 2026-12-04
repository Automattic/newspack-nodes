/**
 * An empty section's words and the one control that acts on them.
 *
 * @param props The words, and the control's label and attributes.
 * @return The invitation.
 */
export default function Invitation( {
	text,
	label,
	...control
}: {
	/** What the section found and what to do. */
	text: string;
	/** The control's label. */
	label: string;
	/** What the control does. */
	onClick?: () => void;
	/** Set while the control is inert. */
	'aria-disabled'?: true | 'true';
} ) {
	return (
		<>
			{ text }{ ' ' }
			<button type="button" className="button" { ...control }>
				{ label }
			</button>
		</>
	);
}
