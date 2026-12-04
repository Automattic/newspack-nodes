import { __ } from '@wordpress/i18n';
import type { ReactNode } from 'react';
import { LIVE } from '../nodes/seekTracker';
import './LogBrowser.scss';

/** A clicked or arrived item's key; null for none. */
type ItemKey = string | number | null;

/**
 * LogBrowser — the shared Kafka-UI-style browse sidebar: a Live/Replay control
 * pair above a selectable item list whose rows the render props shape. The
 * Log Viewer drives it as a SEGMENT browser from `dump_log.segments`.
 *
 * It keeps no state. `useSegmentBrowse` supplies every callback and both keys:
 * `useLogPositions` owns the clicked segment, and `mode` is the view node's
 * `SeekTracker.mode`. Live/Replay therefore stays one state machine, rather
 * than a second copy here that could disagree with the records arriving.
 *
 * `T` is the listed item — a segment row carrying `id` and `size` in both
 * dashboards.
 *
 * @param props The mode and its two controls, the items and how each draws.
 * @return The sidebar.
 */
export default function LogBrowser< T >( {
	mode,
	onFollow,
	onReplay,
	items,
	selectedKey = null,
	activeKey = null,
	onSelectItem,
	itemKey,
	itemLabel,
	itemMeta,
	title,
	emptyLabel,
}: {
	/** Displayed mode: 'live' lights Live, anything else lights Replay. */
	mode: string;
	/**
	 * Return to the live tail. Wired straight to the button's `onClick`, so
	 * a click event arrives and goes unread.
	 */
	onFollow: () => void;
	/**
	 * Replay from the earliest record; the same `onClick` wiring as
	 * `onFollow`.
	 */
	onReplay: () => void;
	/** The rows to list, drawn in array order. */
	items: T[];
	/**
	 * Key of the clicked item. NOT guaranteed to name a listed item:
	 * replay-from-start passes the literal `'start'` token, which matches no
	 * id, and `activeKey` lights the row instead.
	 */
	selectedKey?: ItemKey;
	/**
	 * Key of the item the newest record ARRIVED from; it outranks
	 * `selectedKey` for the highlight.
	 */
	activeKey?: ItemKey;
	/** Browse that item. */
	onSelectItem: ( item: T ) => void;
	/**
	 * The row's React key, and the value both highlight keys are matched
	 * against.
	 */
	itemKey: ( item: T ) => string | number;
	/** The row's primary line. */
	itemLabel: ( item: T ) => ReactNode;
	/** The row's secondary line; omitted, the row is label-only. */
	itemMeta?: ( item: T ) => ReactNode;
	/** Sidebar heading; omitted, none is drawn. */
	title?: string;
	/** Drawn in place of the list when `items` is empty. */
	emptyLabel?: ReactNode;
} ) {
	const isLive = LIVE === mode;
	// Last-received wins the highlight; else the clicked item.
	const highlightKey = activeKey ?? selectedKey;
	return (
		<div className="newspack-nodes-log-browser">
			<div className="newspack-nodes-log-browser__controls">
				<button
					type="button"
					className={ `newspack-nodes-log-browser__mode newspack-nodes-log-browser__mode--live${
						isLive ? ' is-active' : ''
					}` }
					aria-pressed={ isLive }
					onClick={ onFollow }
				>
					{ __( 'Live', 'newspack-nodes' ) }
				</button>
				<button
					type="button"
					className={ `newspack-nodes-log-browser__mode newspack-nodes-log-browser__mode--replay${
						isLive ? '' : ' is-active'
					}` }
					aria-pressed={ ! isLive }
					onClick={ onReplay }
				>
					{ __( 'Replay', 'newspack-nodes' ) }
				</button>
			</div>

			{ title && (
				<div className="newspack-nodes-log-browser__title">
					{ title }
				</div>
			) }

			{ 0 === items.length ? (
				<div className="newspack-nodes-empty-state is-quiet newspack-nodes-log-browser__empty">
					{ emptyLabel }
				</div>
			) : (
				<ul className="newspack-nodes-log-browser__list">
					{ items.map( ( item ) => {
						const key = itemKey( item );
						const active = key === highlightKey;
						return (
							<li key={ key }>
								<button
									type="button"
									className={ `newspack-nodes-log-browser__item${
										active ? ' is-active' : ''
									}` }
									onClick={ () => onSelectItem( item ) }
								>
									<span className="newspack-nodes-log-browser__item-label">
										{ itemLabel( item ) }
									</span>
									{ itemMeta && (
										<span className="newspack-nodes-status newspack-nodes-log-browser__item-meta">
											{ itemMeta( item ) }
										</span>
									) }
								</button>
							</li>
						);
					} ) }
				</ul>
			) }
		</div>
	);
}
