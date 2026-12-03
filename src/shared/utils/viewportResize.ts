/**
 * The largest bottom inset — the band autofit reserves for the transcript —
 * that still leaves the graph's height-bound autofit scale at or above
 * `detailScale`, the scale below which a canvas drops its detail: the
 * schematic's cards to bare rects, a force graph's names. Autofit clamps
 * its inset to this, so a transcript taller than the cap overlays the graph
 * instead of shrinking it out of legibility.
 *
 * The height-bound autofit scale is `fill * ( canvasH - inset ) / bboxH`;
 * holding that at `detailScale` and solving for the inset gives the cap. Only
 * the height term is modelled, because only the inset moves it: a graph whose
 * WIDTH binds the fit sits at the scale its width allows however the band is
 * clamped. A graph already taller than the canvas caps at 0, reserving no band.
 *
 * @param args
 * @param args.canvasH     Canvas height in px.
 * @param args.bboxH       Node bounding-box height in world units.
 * @param args.detailScale Scale in px per world unit the fit must hold, a hair over the scale its detail drops at, so rounding cannot tip a fit-all view below it.
 * @param args.fill        Fraction of the canvas a fit-all viewport fills (`AUTOFIT_FILL`).
 * @return The cap in px, or Infinity when an input is missing or non-positive, which leaves the caller's clamp inert.
 */
export function maxInsetBeforeLOD( {
	canvasH,
	bboxH,
	detailScale,
	fill,
}: {
	canvasH: number;
	bboxH: number;
	detailScale: number;
	fill: number;
} ): number {
	if (
		! ( bboxH > 0 ) ||
		! ( canvasH > 0 ) ||
		! ( detailScale > 0 ) ||
		! ( fill > 0 )
	) {
		return Infinity;
	}
	const minUsableH = ( detailScale * bboxH ) / fill;
	return Math.max( 0, canvasH - minUsableH );
}

/** Share of the canvas a covered foot may take before a fit ignores it. */
const COVERED_FULL_SHARE = 0.9;

/**
 * The foot of a canvas a fit leaves clear: none when the host covers nearly
 * all of it, because a graph fitted into the sliver above is unreadable.
 *
 * @param height Canvas height in px.
 * @param inset  Pixels the host covers at the canvas's foot.
 * @return The pixels to leave clear.
 */
export const effectiveInset = ( height: number, inset: number ): number =>
	inset >= height * COVERED_FULL_SHARE ? 0 : Math.max( 0, inset );
