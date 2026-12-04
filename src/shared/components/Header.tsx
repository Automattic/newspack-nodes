/**
 * Top header — the brand, the subtitle, the cwd path selector and the mode
 * buttons — for every surface the substrate and its consumers mount: the
 * station, the topology console, the debug overlay and an application's own
 * standalone dashboards.
 *
 * ONE wordmark, `NEWSPACK::NODES`, whatever the host: the subtitle names the
 * SURFACE and the version stamps the plugin that owns it, so a reader learns
 * which page they are on and which release put it there without a second brand
 * competing with the first. A consumer's page that names itself passes a
 * `title` instead, which takes the brand's place as the page's one `h1`; the
 * debug overlay's own header still stamps the version and the host.
 *
 * The brand and the controls are exported separately so ONE header can serve
 * every tab of a host: `HeaderControls` is the control cluster alone, which a
 * tab portals into the shared header's slot, and `Header` renders the brand
 * plus either its own inline controls or the empty slot the active tab fills.
 */

import { useRef } from '@wordpress/element';
import { __ } from '@wordpress/i18n';
import type { RefCallback } from 'react';
import type { NodesDataWindow } from '../../runtime/nodes-data';
import CloseIcon from './CloseIcon';

/** The page's `window`, narrowed to the localized payload. */
const NODES_WINDOW: NodesDataWindow = window;

/**
 * Plugin version the subtitle stamps, empty on a page that enqueued a bundle
 * without the payload. PHP localizes the payload before any bundle runs, so
 * reading it once at module load is enough.
 */
const VERSION =
	( NODES_WINDOW.NewspackNodesData &&
		NODES_WINDOW.NewspackNodesData.version ) ||
	'';

/**
 * Hostname the subtitle stamps, so the header names the install it drives.
 */
const HOST = window.location.hostname;

/** The control cluster's props, every one optional. */
export interface HeaderControlsProps {
	/**
	 * Selectable cwds; the selector renders in view mode only, and only with
	 * at least two.
	 */
	pathOptions?: string[];
	/**
	 * Current cwd. A value not in `pathOptions` (set by `cd`) is appended as
	 * an extra option.
	 */
	path?: string;
	/** Called with the newly selected cwd. */
	onPathChange?: ( path: string ) => void;
	/** SSE status; `'open'` in view mode marks LIVE active and pulses its LED. */
	streamStatus?: string;
	/**
	 * Worker uptime for the LIVE button; an em-dash holds the slot until the
	 * first value.
	 */
	uptime?: string | null;
	/** `'view'` (live) or `'edit'` (editor); gates which buttons render. */
	mode?: string;
	/** Whether the cwd resolves to a worker, so EDIT is offered. */
	canEdit?: boolean;
	/** Switch to `'edit'` or `'view'`. */
	onModeChange?: ( mode: 'view' | 'edit' ) => void;
	/** SAVE the draft; edit mode only. */
	onSave?: () => void;
	/** DOWNLOAD the editor topology as a .tsl file. */
	onDownload?: () => void;
	/** Receives the .tsl the hidden file input picked up. */
	onUpload?: ( file: File ) => void;
	/** OPEN the topology picker, which lands in edit mode. */
	onOpen?: () => void;
	/** NEW: start a blank topology. */
	onNew?: () => void;
	/** DELETE the current user-saved topology. */
	onDelete?: () => void;
	/** Whether the current topology is user-saved, so DELETE renders. */
	canDelete?: boolean;
	/** Toggle the topology settings panel. */
	onSettings?: () => void;
	/** Whether that panel is open, which highlights SETTINGS. */
	settingsActive?: boolean;
	/** Overlay only: renders a lone close X in place of the mode buttons. */
	onClose?: () => void;
}

/**
 * The control cluster — path selector plus the mode and action buttons — with
 * no wrapper element, so a tab can portal it into the shared header's slot.
 *
 * Every prop is optional. The debug overlay passes `mode` and `onClose`, plus
 * whatever path props its active tab publishes; `onClose` swaps the whole
 * button row for a single close X, and every other handler is guarded at its
 * call site.
 *
 * @param props The cwd, the mode and the handlers the buttons run.
 * @return The controls, as a Fragment.
 */
export function HeaderControls( {
	pathOptions = [],
	path = '',
	onPathChange,
	streamStatus,
	uptime,
	mode = 'view',
	canEdit,
	onModeChange,
	onSave,
	onDownload,
	onUpload,
	onOpen,
	onNew,
	onDelete,
	canDelete,
	onSettings,
	settingsActive = false,
	onClose,
}: HeaderControlsProps ) {
	// Hidden file input the UPLOAD button proxies its click onto.
	const uploadInputRef = useRef< HTMLInputElement >( null );
	return (
		<>
			{ /* Live feed only; hidden when there is a single option. */ }
			{ mode !== 'edit' && pathOptions.length > 1 && (
				<>
					<span className="topology-ctl-label">
						{ __( 'Path', 'newspack-nodes' ) }
					</span>
					<select
						className="topology-select"
						value={ path }
						onChange={ ( e ) =>
							onPathChange && onPathChange( e.target.value )
						}
					>
						{ /* Add a `cd`-set off-menu cwd as an option. */ }
						{ ( pathOptions.includes( path )
							? pathOptions
							: [ ...pathOptions, path ]
						).map( ( cwd ) => (
							<option key={ cwd } value={ cwd }>
								/{ cwd }
							</option>
						) ) }
					</select>
				</>
			) }
			{ onClose ? (
				<div className="topology-overlay-mode">
					<button
						type="button"
						className="topology-mode__btn topology-mode__btn--close"
						onClick={ onClose }
						aria-label={ __( 'Close', 'newspack-nodes' ) }
						title={ __( 'Close', 'newspack-nodes' ) }
					>
						<CloseIcon />
					</button>
				</div>
			) : (
				<div className="topology-mode">
					{ /* @longform NEW and OPEN work from live too, and OPEN
					     lands you in edit. The debug overlay has no editor
					     and takes the onClose branch above, so neither
					     renders there without a guard. Live's controls are
					     a SUBSET of edit's, so nothing shows only in live. */ }
					<button
						type="button"
						className="topology-mode__btn topology-mode__btn--new"
						onClick={ () => onNew && onNew() }
					>
						{ __( 'NEW', 'newspack-nodes' ) }
					</button>
					<button
						type="button"
						className="topology-mode__btn topology-mode__btn--open"
						onClick={ () => onOpen && onOpen() }
					>
						{ __( 'OPEN', 'newspack-nodes' ) }
					</button>
					{ /* @longform Edit only: view mode holds no document,
					     and a live SAVE could dump nothing but the EXPANDED
					     graph, writing every included node back as this
					     file's own. */ }
					{ mode === 'edit' && (
						<button
							type="button"
							className="topology-mode__btn topology-mode__btn--save"
							onClick={ () => onSave && onSave() }
						>
							{ __( 'SAVE', 'newspack-nodes' ) }
						</button>
					) }
					{ mode === 'edit' && (
						<button
							type="button"
							className="topology-mode__btn topology-mode__btn--download"
							onClick={ () => onDownload && onDownload() }
							title={ __(
								'Download the editor topology as a .tsl file',
								'newspack-nodes'
							) }
						>
							{ __( 'DOWNLOAD', 'newspack-nodes' ) }
						</button>
					) }
					{ mode === 'edit' && (
						<>
							<button
								type="button"
								className="topology-mode__btn topology-mode__btn--upload"
								onClick={ () =>
									uploadInputRef.current &&
									uploadInputRef.current.click()
								}
								title={ __(
									'Load a .tsl file into the editor (replaces the draft)',
									'newspack-nodes'
								) }
							>
								{ __( 'UPLOAD', 'newspack-nodes' ) }
							</button>
							<input
								ref={ uploadInputRef }
								type="file"
								accept=".tsl,text/plain"
								style={ { display: 'none' } }
								onChange={ ( e ) => {
									const file =
										e.target.files && e.target.files[ 0 ];
									if ( file && onUpload ) {
										onUpload( file );
									}
									// Re-fire when the same file is re-picked.
									e.target.value = '';
								} }
							/>
						</>
					) }
					{ mode === 'edit' && canDelete && (
						<button
							type="button"
							className="topology-mode__btn topology-mode__btn--delete"
							onClick={ () => onDelete && onDelete() }
							title={ __(
								'Delete this user-saved topology (stock copies are protected)',
								'newspack-nodes'
							) }
						>
							{ __( 'DELETE', 'newspack-nodes' ) }
						</button>
					) }
					{ mode === 'edit' && (
						<button
							type="button"
							className={ `topology-mode__btn topology-mode__btn--settings${
								settingsActive ? ' is-active' : ''
							}` }
							onClick={ () => onSettings && onSettings() }
							title={ __(
								'Topology settings (partitions and other frontmatter)',
								'newspack-nodes'
							) }
						>
							{ __( 'SETTINGS', 'newspack-nodes' ) }
						</button>
					) }
					{ canEdit && (
						<button
							type="button"
							className={ `topology-mode__btn${
								mode === 'edit' ? ' is-active' : ''
							}` }
							onClick={ () =>
								onModeChange && onModeChange( 'edit' )
							}
						>
							{ __( 'EDIT', 'newspack-nodes' ) }
						</button>
					) }
					{
						<button
							type="button"
							className={ `topology-mode__btn topology-mode__btn--live${
								mode === 'view' && streamStatus === 'open'
									? ' is-active'
									: ''
							}` }
							onClick={ () =>
								onModeChange && onModeChange( 'view' )
							}
						>
							<span
								className={ `topology-live-led${
									mode === 'view' && streamStatus === 'open'
										? ' is-pulsing'
										: ''
								}` }
							/>
							{ __( 'LIVE', 'newspack-nodes' ) }
							{ /* Em-dash holds the width until uptime. */ }
							<span className="topology-uptime">
								{ uptime || '—' }
							</span>
						</button>
					}
				</div>
			) }
		</>
	);
}

/**
 * Renders the header bar: the brand and subtitle, then either the control
 * cluster inline or the empty slot the active tab portals its own controls
 * into. A host picks one of those two, never both.
 *
 * Props other than the five below are forwarded to `HeaderControls`, so a
 * caller rendering inline configures the cluster through this component.
 *
 * @param props The page's name or the brand, and where the controls go.
 * @return The header.
 */
export default function Header( {
	title = '',
	showBrand = true,
	showControls = true,
	subtitle = '',
	controlsSlotRef,
	...controlProps
}: HeaderControlsProps & {
	/**
	 * The page's own name, rendered as its `h1` in place of the brand, the
	 * subtitle, the version and the host.
	 */
	title?: string;
	/** Render the brand + subtitle. */
	showBrand?: boolean;
	/** Render the controls cluster inline. */
	showControls?: boolean;
	/**
	 * Names the SURFACE this header rides, not the tab open on it — a shared
	 * header outlives any one tab. There is no default: a shared component
	 * cannot name one host's surface for another, and a wrong name is worse
	 * than none.
	 */
	subtitle?: string;
	/**
	 * Callback ref for an EMPTY `.topology-header__controls` slot, receiving
	 * the element, or null on unmount — when set, the active tab portals its
	 * controls in (the shared header), and the inline controls are not
	 * rendered. The station hands it a `useState` setter.
	 */
	controlsSlotRef?: RefCallback< HTMLDivElement >;
} ) {
	return (
		<header className="topology-header">
			{ title && <h1 className="topology-page-title">{ title }</h1> }
			{ ! title && showBrand && (
				<>
					<div className="topology-brand">
						NEWSPACK
						<span className="topology-brand__colon">::</span>
						NODES
					</div>
					<div className="topology-subtitle">
						{ subtitle }
						{ VERSION ? ` · v${ VERSION }` : '' }
						{ ' · ' }
						{ HOST }
					</div>
				</>
			) }
			{ controlsSlotRef ? (
				// Shared header's slot: active tab portals its controls here.
				<div
					className="topology-header__controls"
					ref={ controlsSlotRef }
				/>
			) : (
				showControls && (
					<div className="topology-header__controls">
						<HeaderControls { ...controlProps } />
					</div>
				)
			) }
		</header>
	);
}
