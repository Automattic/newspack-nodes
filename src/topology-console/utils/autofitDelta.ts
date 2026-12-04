import type { Box } from '@newspack-nodes/shared/utils/keyboardNav';
import type { ViewportDelta } from '../LayoutContext';

/**
 * Persist the canvas viewport as a DELTA from autofit, not as absolute viewBox
 * coordinates. The delta is `{ dcx, dcy, zoom }`: the pan is the viewport CENTER
 * minus the autofit center (world units), and `zoom` is the displayed-scale
 * RATIO to autofit (`autofit.w / viewport.w`, since scale = px/width). So the
 * zero delta `{ 0, 0, 1 }` IS autofit.
 *
 * Storing the delta instead of the viewBox means a restore re-derives against
 * the autofit for the CURRENT canvas size: a never-touched (zero-delta) view
 * stays exactly autofit no matter how the window, overlay or transcript resized
 * it, and a panned or zoomed view keeps the same world offset and zoom ratio
 * against the new fit. Convert only at the boundaries — persist, restore, and
 * the resize re-derive `viewportFromDelta( deltaFromAutofit( vp, oldFit ),
 * newFit )`; the live viewport stays a viewBox.
 *
 * Null means the inputs cannot express a delta: the resize re-derive keeps the
 * viewport it already has, and a persisted null reopens at autofit.
 *
 * @param viewport Live viewBox (world units).
 * @param autofit  Autofit viewBox for the same nodes+canvas.
 * @return The delta, or null if inputs are unusable.
 */
export function deltaFromAutofit(
	viewport: Box | null,
	autofit: Box | null
): ViewportDelta | null {
	if ( ! isBox( viewport ) || ! isBox( autofit ) ) {
		return null;
	}
	return {
		dcx: viewport.x + viewport.w / 2 - ( autofit.x + autofit.w / 2 ),
		dcy: viewport.y + viewport.h / 2 - ( autofit.y + autofit.h / 2 ),
		zoom: autofit.w / viewport.w,
	};
}

/**
 * Inverse of {@link deltaFromAutofit}: re-derive a live viewBox from a stored
 * delta and the CURRENT autofit. Takes the autofit's aspect (so
 * `preserveAspectRatio="meet"` can't letterbox), applies the zoom ratio, then
 * offsets the center by the stored pan.
 *
 * `zoom` is guarded because it divides — zero yields an infinite box and a
 * negative one mirrors the canvas — and the `> 0` form also rejects a NaN read
 * back from storage.
 *
 * @param delta   Stored delta.
 * @param autofit Autofit viewBox for the current nodes+canvas.
 * @return The viewBox, or null if inputs are unusable.
 */
export function viewportFromDelta(
	delta: ViewportDelta | null,
	autofit: Box | null
): Box | null {
	if ( ! delta || ! ( delta.zoom > 0 ) || ! isBox( autofit ) ) {
		return null;
	}
	const w = autofit.w / delta.zoom;
	const h = autofit.h / delta.zoom;
	const cx = autofit.x + autofit.w / 2 + delta.dcx;
	const cy = autofit.y + autofit.h / 2 + delta.dcy;
	return { x: cx - w / 2, y: cy - h / 2, w, h };
}

/**
 * Report whether a box can carry the delta math: present, positive in both
 * extents, finite at the origin. Width is the zoom ratio's divisor, so a zero
 * there would hand a caller an infinite zoom instead of the null it checks for.
 *
 * @param b Candidate viewBox.
 * @return True when both conversions can use the box.
 */
function isBox( b: Box | null ): b is Box {
	return (
		!! b &&
		b.w > 0 &&
		b.h > 0 &&
		Number.isFinite( b.x ) &&
		Number.isFinite( b.y )
	);
}
