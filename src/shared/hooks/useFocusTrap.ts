/**
 * useFocusTrap — what `aria-modal="true"` promises the keyboard: Tab and
 * Shift+Tab stay inside the dialog, and closing it returns focus to the
 * element a `returnFocus` ref holds, else to whatever held it when the
 * dialog opened.
 *
 * Only the two edges are handled. Tab between inner fields is left to the
 * browser, so the trap adds nothing to the dialog's own tab order. Focus on
 * the dialog itself or on the title that labels it sits before the first
 * control, so Tab goes to the first and Shift+Tab to the last. Focus on any
 * other element off the tabbable list is left to the browser while a control
 * lies beyond it in the Tab's direction; past the last control, Tab wraps to
 * the first, and before the first, Shift+Tab wraps to the last.
 *
 * Only a Tab from inside the dialog is trapped, as WordPress's `Modal` trapped
 * its own frame. A popover the dialog opened renders into a slot outside it,
 * and keeps its own Tab order; so does anything else outside.
 *
 * The opener is read during the first render: effects run child-first, so a
 * dialog or a child focusing itself on mount would otherwise be read instead.
 */

import { useEffect, useRef, useState } from '@wordpress/element';
import type { RefObject } from 'react';

/** Every element Tab can reach, by the browser's own rule. */
export const TABBABLE =
	'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), iframe, summary, audio[controls], video[controls], [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"])';

/**
 * Keeps Tab inside `ref`, and on unmount returns focus to the element
 * `returnFocus` held as the dialog opened, else to what held focus then.
 *
 * @param ref         The dialog element.
 * @param returnFocus The element closing hands focus to, such as the dialog's trigger.
 * @param isActive    Whether this trap answers Tab now; a dialog beneath another answers false, leaving Tab to the browser.
 */
export function useFocusTrap(
	ref: RefObject< HTMLElement >,
	returnFocus: RefObject< HTMLElement > | null = null,
	isActive: () => boolean = () => true
): void {
	const [ opener ] = useState( () => {
		const active =
			'undefined' === typeof document
				? null
				: // eslint-disable-next-line @wordpress/no-global-active-element -- no ref yet
				  document.activeElement;
		return active instanceof window.HTMLElement ||
			active instanceof window.SVGElement
			? active
			: null;
	} );
	// An inline-arrow caller would otherwise re-run the effect, and refocus.
	const isActiveRef = useRef( isActive );
	isActiveRef.current = isActive;
	useEffect( () => {
		const doc = ref.current?.ownerDocument;
		if ( ! doc ) {
			return;
		}
		const onKey = ( e: KeyboardEvent ) => {
			const el = ref.current;
			if (
				'Tab' !== e.key ||
				! el ||
				! (
					e.target instanceof window.Node && el.contains( e.target )
				) ||
				! isActiveRef.current()
			) {
				return;
			}
			const tabbable = Array.from(
				el.querySelectorAll< HTMLElement >( TABBABLE )
			);
			if ( 0 === tabbable.length ) {
				e.preventDefault();
				return;
			}
			const first = tabbable[ 0 ];
			const last = tabbable[ tabbable.length - 1 ];
			const edge = e.shiftKey ? first : last;
			const held = doc.activeElement;
			if ( ! held ) {
				throw new Error( 'useFocusTrap: no element holds focus' );
			}
			const named = el.getAttribute( 'aria-labelledby' );
			// Focus on the box or its title sits before the first control.
			const before =
				held === el ||
				( !! named && held === doc.getElementById( named ) );
			// Off the list, focus wraps once every control lies behind it.
			const beyond = e.shiftKey
				? held.DOCUMENT_POSITION_PRECEDING
				: held.DOCUMENT_POSITION_FOLLOWING;
			const stranded =
				! tabbable.some( ( t ) => t === held ) &&
				! tabbable.some(
					( t ) => held.compareDocumentPosition( t ) & beyond
				);
			if ( held === edge || before || stranded ) {
				e.preventDefault();
				( e.shiftKey ? last : first ).focus();
			}
		};
		doc.addEventListener( 'keydown', onKey );
		const back = returnFocus?.current ?? opener;
		return () => {
			doc.removeEventListener( 'keydown', onKey );
			if ( back?.isConnected ) {
				back.focus();
			}
		};
	}, [ ref, opener, returnFocus ] );
}
