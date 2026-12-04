/**
 * IncludeTree — one topology file's include structure, as a nested list.
 *
 * A top-level row is an include the file declares itself, so it is one line to
 * remove; a deeper row belongs to another file's declaration and is read-only,
 * because acting on it means opening that file.
 *
 * Removing an include here is what sidesteps the diamond. "Which include
 * provides this node" is a SET, since a shared node has several providers,
 * while "remove this include" is one row — so this tree is how an include you
 * have NOT selected comes out. A selected hull is unambiguous already: its own
 * panel and the Delete key remove that one.
 *
 * HullPanel renders it twice over: for the edited file, whose declared includes
 * carry the remove control, and read-only for a selected hull's own subtree.
 * Every name selects that include's hull when `onSelect` is supplied.
 */

import { __ } from '@wordpress/i18n';
import { isRecord } from '../../runtime/message';

/**
 * An include tree: each included topology's name, to what it includes. An
 * include-free leaf arrives as JSON `[]`, PHP's empty array, which every
 * reader walks with `Object.keys` or `Object.entries`, so it reads as a
 * topology that includes nothing.
 */
interface IncludeMap {
	[ name: string ]: IncludeNode;
}

/** A tree or a subtree, `[]` when it includes nothing. */
export type IncludeNode = IncludeMap | never[];

/**
 * @param value A tree an answer carries.
 * @return Whether it, and every subtree under it, is an `IncludeNode`.
 */
export function isIncludeNode( value: unknown ): value is IncludeNode {
	if ( Array.isArray( value ) ) {
		return 0 === value.length;
	}
	return isRecord( value ) && Object.values( value ).every( isIncludeNode );
}

/**
 * One include row, and beneath it the includes that row brings in.
 *
 * The remove control appears on a root row only, and only when `onRemove` is
 * supplied: a deeper row's declaration lives in a file this tree is not
 * showing, so removing it would edit something off screen. The recursion says
 * that twice, passing both `depth + 1` and a null callback.
 *
 * @param props The row's topology, its subtree and depth, and the callbacks.
 * @return One list item, nesting a child list when the include has children.
 */
function Branch( {
	name,
	subtree,
	depth,
	onRemove,
	onSelect,
}: {
	/** Topology this row stands for. */
	name: string;
	/** What `name` includes; empty renders a leaf. */
	subtree?: IncludeNode;
	/** 0 for a declared include, deeper for one inherited through it. */
	depth: number;
	/**
	 * Removes the declared include this row names. Null renders the row
	 * read-only.
	 */
	onRemove?: ( ( name: string ) => void ) | null;
	/** Selects the include this row names; absent renders the name as text. */
	onSelect?: ( name: string ) => void;
} ) {
	const kids = Object.entries( subtree || {} );
	return (
		<li className="topology-include-tree__item">
			<div className="topology-include-tree__row">
				<span className="topology-include-tree__name">
					{ onSelect ? (
						<button
							type="button"
							className="button-link"
							onClick={ () => onSelect( name ) }
						>
							{ name }
						</button>
					) : (
						name
					) }
				</span>
				{ 0 === depth && onRemove && (
					<button
						type="button"
						className="button button-small button-link-delete is-circle topology-edit-command__remove"
						data-testid={ `include-remove-${ name }` }
						aria-label={ `Remove include ${ name }` }
						onClick={ () => onRemove( name ) }
					>
						×
					</button>
				) }
			</div>
			{ kids.length > 0 && (
				<ul className="topology-include-tree__children">
					{ kids.map( ( [ k, child ] ) => (
						<Branch
							key={ k }
							name={ k }
							subtree={ child }
							depth={ depth + 1 }
							onRemove={ null }
							onSelect={ onSelect }
						/>
					) ) }
				</ul>
			) }
		</li>
	);
}

/**
 * Renders the include tree as a nested list, one row per included topology.
 *
 * Roots are the intersection of `includes` and `tree`: a name the file
 * declares but the tree does not resolve has nothing to show, so it is
 * skipped. Only roots get a remove control, and only when `onRemove` is
 * supplied — a deeper row belongs to another file's declaration.
 *
 * @param props The tree, the declared includes, and the callbacks.
 * @return The Includes section.
 */
export default function IncludeTree( {
	tree = {},
	includes = [],
	onRemove,
	onSelect,
}: {
	/** Nested include tree from `topologies expand`. Default {}. */
	tree?: IncludeNode;
	/**
	 * The file's directly-declared includes, in declaration order; selects
	 * and orders the root rows. Default [].
	 */
	includes?: string[];
	/** Removes a declared include. Null or absent renders it read-only. */
	onRemove?: ( ( name: string ) => void ) | null;
	/** Selects an include by its name, at any depth. */
	onSelect?: ( name: string ) => void;
} ) {
	const branches = new Map( Object.entries( tree ) );
	const roots = includes.filter( ( n ) => branches.has( n ) );

	return (
		<div className="topology-include-tree">
			<h4 className="topology-insp__section-title">
				{ __( 'Includes', 'newspack-nodes' ) }
			</h4>
			<ul className="topology-include-tree__list">
				{ roots.map( ( name ) => (
					<Branch
						key={ name }
						name={ name }
						subtree={ branches.get( name ) }
						depth={ 0 }
						onRemove={ onRemove }
						onSelect={ onSelect }
					/>
				) ) }
			</ul>
		</div>
	);
}
