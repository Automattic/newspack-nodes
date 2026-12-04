/**
 * Layout primitives the inspector panels compose: a titled section wrapper and
 * a read-only key/value row. Both carry the canonical `topology-insp__section`
 * and `topology-field-row` markup, so a panel never redeclares heading or row
 * styling, and they sit apart from Inspector and ProcessStats because both
 * import them.
 */

import type { ReactNode } from 'react';

/**
 * One read-only key/value line inside a Section.
 *
 * @param props The label, the value and its classes.
 * @return The field row.
 */
export function FieldRow( {
	k,
	v,
	vClass,
}: {
	/** Field label, shown on the left. */
	k: string;
	/**
	 * Value shown on the right, already formatted — the row formats nothing
	 * itself.
	 */
	v: ReactNode;
	/**
	 * Extra classes on the value span. The modifiers compose — `--num`
	 * right-aligns and bolds, `--dim` only recolors — so a caller passes
	 * classes rather than one variant name.
	 */
	vClass?: string;
} ) {
	return (
		<div className="topology-field-row">
			<span className="topology-field-row__key">{ k }</span>
			<span
				className={ `topology-field-row__val${
					vClass ? ' ' + vClass : ''
				}` }
			>
				{ v }
			</span>
		</div>
	);
}

/**
 * One titled panel of the inspector — Identity, Routing, Throughput, and the rest.
 *
 * @param props The heading, its qualifier, and the body.
 * @return The section wrapper.
 */
export function Section( {
	title,
	meta,
	children,
}: {
	/** Section heading. */
	title: string;
	/**
	 * Qualifier rendered beside the heading, such as the activity window or
	 * `cumulative`; a falsy value omits the span.
	 */
	meta?: string;
	/**
	 * Panel body: field rows, editor fields, sparklines or command buttons.
	 */
	children: ReactNode;
} ) {
	return (
		<div className="topology-insp__section">
			<h4 className="topology-insp__section-title">
				{ title }
				{ meta && (
					<span className="topology-insp__section-meta">
						{ meta }
					</span>
				) }
			</h4>
			{ children }
		</div>
	);
}

/**
 * A comma-separated run of node names, each selecting its node when clicked.
 *
 * A name outside `nodeIds` renders as dim text instead: it points at something
 * the graph on screen does not hold, and a button that selects nothing reads
 * as broken.
 *
 * @param props The names, the ids on screen, and the callbacks.
 * @return The name list.
 */
export function NodeLinks( {
	names,
	nodeIds,
	onSelect,
	onHover,
}: {
	/** Names in display order; empty renders an em dash. */
	names?: string[];
	/** Ids present in the graph; anything else is not a link. */
	nodeIds?: Set< string >;
	/** Selects the clicked node. */
	onSelect?: ( name: string ) => void;
	/** Highlights it on the canvas, null on leave. */
	onHover?: ( name: string | null ) => void;
} ) {
	if ( ! names || ! names.length ) {
		return (
			<span className="topology-field-row__val topology-field-row__val--dim">
				—
			</span>
		);
	}
	return (
		<span className="topology-field-row__val">
			{ names.map( ( name, i ) => {
				const known = nodeIds && nodeIds.has( name );
				const sep = i < names.length - 1 ? ', ' : '';
				if ( ! known ) {
					return (
						<span
							key={ name }
							className="topology-field-row__val--dim"
						>
							{ name }
							{ sep }
						</span>
					);
				}
				return (
					<span key={ name }>
						<button
							type="button"
							className="button button-small topology-field-row__nav"
							onClick={ () => {
								// Unmounting may skip mouseleave.
								onHover?.( null );
								onSelect?.( name );
							} }
							onMouseEnter={ () => onHover && onHover( name ) }
							onMouseLeave={ () => onHover && onHover( null ) }
						>
							{ name }
						</button>
						{ sep }
					</span>
				);
			} ) }
		</span>
	);
}
