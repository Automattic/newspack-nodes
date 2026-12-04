/**
 * TopologySection — one topology's live node/log tree, drawn as one
 * `TreeEntity` per root entity of a `topologyGraph.buildTopologySections`
 * section.
 *
 * It renders no heading of its own. `TopologyRow`, its only embedder, already
 * heads the card with the topology name, the per-partition pills, the ALL RUN
 * / ALL DEAD badge and the activate/restart/edit controls, so a heading here
 * would say all of it twice.
 *
 * Fold state stays with the caller, as `collapsed` + `onToggle`. Overview owns
 * that Set and persists it through `overviewPrefs`, so a fold survives a
 * reload; state held here would reset with the component.
 */

import { memo } from '@wordpress/element';
import TreeEntity from './TreeEntity';
import type { TreeEntityProps } from './TreeEntity';
import type { TreeSection } from './topologyGraph';
import type { WorkerRow } from './nodes/reconstructWorkers';

/** What a section is handed: its section, and the props each root's tree takes. */
type TopologySectionProps = Omit< TreeEntityProps, 'entity' | 'depth' > & {
	/** One `buildTopologySections` section; its `tree` holds the root entities. */
	section: TreeSection;
	/**
	 * The section's worker descriptors. No entity in the tree reads the list —
	 * a `node` entity carries its own rows.
	 */
	workers?: WorkerRow[];
	/** Snapshot timestamp, unix seconds. No entity in the tree reads it. */
	currentTime?: number;
};

const TopologySection = memo(
	/**
	 * Renders one `TreeEntity` per root entity, spreading every prop into each,
	 * so one call paints a whole subtree. `section.tree` is all this component
	 * reads; the rest of the props go to the tree.
	 *
	 * @param props The section, and what each root's tree is handed.
	 * @return One subtree per root entity.
	 */
	function TopologySection( props: TopologySectionProps ) {
		const { section } = props;

		return section.tree.map( ( entity ) => (
			<TreeEntity
				key={ entity.key }
				{ ...props }
				entity={ entity }
				depth={ 0 }
			/>
		) );
	}
);

export default TopologySection;
