/**
 * CanvasToggles — which canvas the console draws, and how the force canvas
 * draws it. GraphView owns the flags and hands this to the Inspector, whose
 * button style it wears.
 */

import { __ } from '@wordpress/i18n';
import type { ReactNode } from 'react';
import { classes } from '@newspack-nodes/shared/components/Modal';

/**
 * The toggles: the force canvas, and while it is on, what acts on it alone.
 *
 * @param props The three flags and their toggles.
 * @return The toggles, as a section of the Inspector.
 */
export default function CanvasToggles( {
	force,
	sinks,
	warm,
	onForce,
	onSinks,
	onWarm,
}: {
	/** Whether the force canvas shows. */
	force: boolean;
	/** Whether it draws sinks. */
	sinks: boolean;
	/** Whether its layout keeps moving. */
	warm: boolean;
	/** Runs on a press of the first. */
	onForce: () => void;
	/** Runs on a press of the second. */
	onSinks: () => void;
	/** Runs on a press of the third. */
	onWarm: () => void;
} ) {
	return (
		<div className="topology-insp__section">
			<div className="topology-insp__commands">
				<Toggle
					className="topology-insp__actions-full"
					isOn={ force }
					onToggle={ onForce }
				>
					{ __( 'Force canvas', 'newspack-nodes' ) }
				</Toggle>
				{ force && (
					<>
						<Toggle isOn={ sinks } onToggle={ onSinks }>
							{ __( 'Show sinks', 'newspack-nodes' ) }
						</Toggle>
						<Toggle isOn={ warm } onToggle={ onWarm }>
							{ __( 'Keep warm', 'newspack-nodes' ) }
						</Toggle>
					</>
				) }
			</div>
		</div>
	);
}

/**
 * One toggle.
 *
 * @param props The state, its toggle, and the label.
 * @return The button.
 */
function Toggle( {
	isOn,
	onToggle,
	className,
	children,
}: {
	/** Whether it is on. */
	isOn: boolean;
	/** Runs on a press. */
	onToggle: () => void;
	/** A class beside its style. */
	className?: string;
	children: ReactNode;
} ) {
	return (
		<button
			type="button"
			className={ classes(
				'button is-compact',
				isOn && 'is-active',
				className
			) }
			aria-pressed={ isOn }
			onClick={ onToggle }
		>
			{ children }
		</button>
	);
}
