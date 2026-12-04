/**
 * The one header a composed page's sections stand under, and one block's
 * part of a composed page's one surface: a region named and headed by its
 * heading, with any control the block keeps beside it.
 */

import { forwardRef, useId } from '@wordpress/element';
import type { ForwardedRef, ReactNode } from 'react';

/** What stands beside a heading's text. */
interface HeadingExtras {
	/** One muted line under it. */
	description?: string;
	/** Controls at the end of the line. */
	actions?: ReactNode;
}

/**
 * A row in the shared section-heading role, which rules it: a title, a
 * muted line under it, and the actions at the end of the line. A caller
 * that focuses the heading hands it a ref, and only then does the heading
 * take `tabIndex` -1.
 *
 * @param props The heading, its id and what stands beside it.
 * @param ref   The heading, for a caller that focuses it.
 * @return The header.
 */
function SectionHeaderOf(
	{
		title,
		description,
		actions,
		id,
	}: HeadingExtras & {
		/** The heading, plain text. */
		title: string;
		/** The heading's id, which names a region. */
		id?: string;
	},
	ref: ForwardedRef< HTMLHeadingElement >
) {
	return (
		<div className="newspack-nodes-composed-section-head newspack-nodes-section-heading">
			<div>
				<h2 ref={ ref } id={ id } tabIndex={ ref ? -1 : undefined }>
					{ title }
				</h2>
				{ description && (
					<p className="newspack-nodes-status is-muted">
						{ description }
					</p>
				) }
			</div>
			{ actions && (
				<div className="newspack-nodes-composed-section-actions">
					{ actions }
				</div>
			) }
		</div>
	);
}

export const SectionHeader = forwardRef( SectionHeaderOf );

/**
 * A region named by its `SectionHeader`, which heads its body.
 *
 * @param props The heading, what stands beside it, and the body.
 * @param ref   The heading, for a caller that focuses it.
 * @return The section.
 */
function SectionOf(
	{
		heading,
		description,
		actions,
		className = '',
		children,
	}: HeadingExtras & {
		/** The heading, plain text. */
		heading: string;
		/** A class beside the section's own. */
		className?: string;
		/** The body. */
		children: ReactNode;
	},
	ref: ForwardedRef< HTMLHeadingElement >
) {
	const id = useId();
	return (
		<section
			className={ `newspack-nodes-composed-section ${ className }`.trim() }
			aria-labelledby={ id }
		>
			<SectionHeader
				ref={ ref }
				id={ id }
				title={ heading }
				description={ description }
				actions={ actions }
			/>
			{ children }
		</section>
	);
}

export default forwardRef( SectionOf );
