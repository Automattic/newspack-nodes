import { useEffect, useCallback, useRef, useState } from '@wordpress/element';
import { __ } from '@wordpress/i18n';
import type { ReactElement } from 'react';
import TabHost from '@newspack-nodes/shared/tabs/TabHost';
import Header from '../shared/components/Header';
import type { HeaderControlsProps } from '../shared/components/Header';
import { isTypingTarget } from '../shared/utils/isTypingTarget';
import { lockPageScroll, unlockPageScroll } from './pageScrollLock';
import { useDebugFrame } from './useDebugFrame';
import type { Frame } from './useDebugFrame';

/**
 * How a tab hands the panel's shared Header its extras, spread over the
 * Header's props; null retracts them.
 */
type PublishHeader = ( extras: HeaderControlsProps | null ) => void;

/** The props the panel hands every `overlay` tab, through `tabProps`. */
export interface OverlayTabProps {
	storageKey: string;
	frame: Frame;
	publishHeader: PublishHeader;
	buildRepl?: boolean;
}

/**
 * The overlay's panel. It owns the floating-window concerns (draggable/resizable
 * frame via useDebugFrame, the wheel eater, the page-scroll lock, the eight
 * resize handles) AND the ONE shared header: the shared Header is rendered
 * here, once, above the tab bar — so every tab sits under the SAME header
 * (same height, same place) instead of each tab duplicating its own. The
 * active tab publishes any header extras it wants (the Console publishes its cwd
 * PATH selector) up via `publishHeader`; the body itself (Console graph+REPL, or
 * the I/O Overview) is header-less and lives in its tab component. The frame
 * geometry rides along in `tabProps`, which is how a tab sizes its own body
 * against the current panel height.
 *
 * Mounted by DebugOverlay ONLY while open, so the active tab's graph-building
 * hooks construct their infra BEFORE the subtree's first render; closing the
 * panel unmounts this component and tears that infra down.
 *
 * @param props
 * @param props.storageKey Canvas-layout persistence key (per dashboard).
 * @param props.onClose    Close the panel (parent's setOpen(false)).
 * @param props.buildRepl  False while the station's own Console tab is active, where a second graph and REPL would collide on `_output`; the overlay's Console tab then builds neither.
 * @return The panel.
 */
export default function DebugPanel( {
	storageKey,
	onClose,
	buildRepl = true,
}: {
	storageKey: string;
	onClose: () => void;
	buildRepl?: boolean;
} ): ReactElement {
	// Panel ref created before the frame hook so it mutates style on drag.
	const panelRef = useRef< HTMLDivElement | null >( null );

	const {
		frame,
		style: frameStyle,
		onHeaderPointerDown,
		getResizeHandlers,
		toggleMaximize,
		maximized,
		// Global frame key — same overlay dimensions across every dashboard.
	} = useDebugFrame( 'newspack-nodes:debug:frame', true, panelRef );

	// The active tab publishes the header controls it owns; merged into Header.
	const [ headerExtras, setHeaderExtras ] =
		useState< HeaderControlsProps | null >( null );

	// Eat the wheel inside the panel so the page behind it can't scroll.
	useEffect( () => {
		const el = panelRef.current;
		if ( ! el ) {
			return undefined;
		}
		// A scrollable ancestor with room left owns the wheel, not the page.
		const consumedByInnerScroll = (
			target: EventTarget | null,
			deltaY: number
		) => {
			let node = target;
			while ( node instanceof Element && node !== el ) {
				if ( node.scrollHeight > node.clientHeight ) {
					const oy = window.getComputedStyle( node ).overflowY;
					if ( 'auto' === oy || 'scroll' === oy ) {
						const atTop = node.scrollTop <= 0;
						const atBottom =
							node.scrollTop + node.clientHeight >=
							node.scrollHeight - 1;
						if (
							( deltaY < 0 && ! atTop ) ||
							( deltaY > 0 && ! atBottom )
						) {
							return true;
						}
					}
				}
				node = node.parentNode;
			}
			return false;
		};
		const onWheel = ( e: WheelEvent ) => {
			if ( ! consumedByInnerScroll( e.target, e.deltaY ) ) {
				e.preventDefault();
			}
		};
		el.addEventListener( 'wheel', onWheel, { passive: false } );
		return () => el.removeEventListener( 'wheel', onWheel );
	}, [] );

	// Unmount fires no pointerleave, so detach must release the lock.
	const setPanelRef = useCallback( ( node: HTMLDivElement | null ) => {
		panelRef.current = node;
		if ( ! node ) {
			unlockPageScroll();
		}
	}, [] );

	const resizeHandlers = getResizeHandlers();

	return (
		// The overlay root provides the skin; a provider here would nest.
		<div style={ { display: 'contents' } }>
			<div
				ref={ setPanelRef }
				className={ `nodes-debug__panel${
					maximized ? ' is-maximized' : ''
				}` }
				data-testid="debug-panel"
				style={ frameStyle }
				// Pin page while pointer inside (Safari ignores wheel PD).
				onPointerEnter={ lockPageScroll }
				onPointerLeave={ unlockPageScroll }
			>
				{ /* The ONE shared header, identical for every tab. */ }
				<div
					className="nodes-debug__header-drag"
					data-testid="overlay-header"
					onPointerDown={ onHeaderPointerDown }
					onDoubleClick={ ( e ) => {
						// Don't maximize from an interactive header control.
						const el = e.target as Element;
						if (
							isTypingTarget( el ) ||
							el?.closest?.( 'button' )
						) {
							return;
						}
						toggleMaximize();
					} }
				>
					<Header
						subtitle={ __( 'Debug Overlay', 'newspack-nodes' ) }
						mode="view"
						onClose={ onClose }
						{ ...headerExtras }
					/>
				</div>
				<TabHost
					host="overlay"
					tabProps={
						{
							storageKey,
							frame,
							publishHeader: setHeaderExtras,
							buildRepl,
						} satisfies OverlayTabProps
					}
				/>
				{ Object.entries( resizeHandlers ).map( ( [ key, h ] ) => (
					<div
						key={ key }
						className={ `nodes-debug__resize nodes-debug__resize--${ key }` }
						onPointerDown={ h.onPointerDown }
					/>
				) ) }
			</div>
		</div>
	);
}
