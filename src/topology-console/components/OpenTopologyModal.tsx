/**
 * OpenTopologyModal — pick a saved topology to load into the edit-mode draft.
 * Entries group by source in a fixed order — user, both, stock — with an
 * `active` badge. Picking reports the name and nothing else: the console owns
 * the switch to edit mode and the confirm a dirty draft needs. A pick or a
 * cancel runs once the exit has played, the first one given alone.
 */

import { useRef } from '@wordpress/element';
import { __ } from '@wordpress/i18n';
import Skeleton from '@newspack-nodes/shared/components/Skeleton';
import type { TopologyListEntry } from '../nodes/topology-catalog-node';
import { ModalShell, handleOf } from './Modal';
import type { DialogHandle } from '@newspack-nodes/shared/hooks/useDialog';

/**
 * Saved-topology picker.
 *
 * Cancel takes first focus, so Enter dismisses instead of loading whichever
 * topology happens to sort first.
 *
 * @param props The catalog, its fetch state, and the two answers.
 * @return The modal.
 */
export default function OpenTopologyModal( {
	topologies,
	loading,
	error,
	onPick,
	onCancel,
}: {
	/**
	 * Catalog entries; each carries `name`, `source` (`user`, `both`, or
	 * `stock` — anything else groups under stock), and `active`.
	 */
	topologies: TopologyListEntry[];
	/** The catalog fetch has not settled. */
	loading: boolean;
	/**
	 * Failure from the catalog poll. Only its presence is read: the banner
	 * carries a fixed message, and it sits above whatever the last good tick
	 * listed rather than replacing it.
	 */
	error: string | null;
	/**
	 * Receives the chosen topology name, picked on the item's mousedown
	 * rather than its click, once the exit has played.
	 */
	onPick: ( name: string ) => void;
	/** Dismiss without choosing, once the exit has played. */
	onCancel: () => void;
} ) {
	const cancelRef = useRef< HTMLButtonElement >( null );
	const handleRef = useRef< DialogHandle >( null );

	const grouped: Record< string, TopologyListEntry[] > = {
		user: [],
		stock: [],
	};
	for ( const t of topologies ) {
		( grouped[ t.source ] || grouped.stock ).push( t );
	}

	return (
		<ModalShell
			title={ __( 'Open topology', 'newspack-nodes' ) }
			onDismiss={ onCancel }
			handleRef={ handleRef }
			initialFocus={ cancelRef }
			className="topology-modal--wide"
		>
			<div className="topology-modal__body">
				{ loading && <Skeleton shape="line" count={ 2 } /> }
				{ error && (
					<div className="newspack-nodes-error-banner topology-edit-empty topology-edit-empty--error">
						{ __( 'Failed to load list.', 'newspack-nodes' ) }
					</div>
				) }
				{ ! loading && ! error && ! topologies.length && (
					<div className="newspack-nodes-empty-state topology-edit-empty">
						{ __( 'No topologies registered.', 'newspack-nodes' ) }
					</div>
				) }

				{ [ 'user', 'stock' ].map( ( src ) => {
					const items = grouped[ src ];
					if ( ! items.length ) {
						return null;
					}
					return (
						<div key={ src } className="topology-open-group">
							<h4 className="topology-open-group__title">
								{ src }
							</h4>
							<ul className="topology-open-list">
								{ items.map( ( t ) => (
									<li key={ t.name }>
										<button
											type="button"
											className="button topology-open-item"
											onMouseDown={ () =>
												handleOf( handleRef ).closeWith(
													() => onPick( t.name )
												)
											}
										>
											<span className="topology-open-item__name">
												{ t.name }
											</span>
											{ t.active && (
												<span className="newspack-nodes-badge topology-open-item__badge">
													{ __(
														'active',
														'newspack-nodes'
													) }
												</span>
											) }
										</button>
									</li>
								) ) }
							</ul>
						</div>
					);
				} ) }
			</div>
			<div className="topology-modal__actions">
				<button
					ref={ cancelRef }
					type="button"
					className="button"
					onClick={ () => handleOf( handleRef ).close() }
				>
					{ __( 'Cancel', 'newspack-nodes' ) }
				</button>
			</div>
		</ModalShell>
	);
}
