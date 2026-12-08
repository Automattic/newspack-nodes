/**
 * The Event Dashboards bundle's node classes, bound to their `make_node` names.
 *
 * A name and its class are declared together here: importing this file enters
 * the names in the browser interpreter's class table, and importing `views`
 * hands a hook the class itself.
 */

import { CommandInterpreterNode } from '../../runtime/command-interpreter-node';
import { registerSliceViews } from '@newspack-nodes/shared/nodes/slice-view-node';
import { topologyDumpOf } from '@newspack-nodes/shared/utils/topologyDump';
import type { TopologyDump } from '@newspack-nodes/shared/utils/topologyDump';
import { JobstatsViewNode } from './jobstats-view-node';
import { TopicProbeViewNode } from './topic-probe-view-node';
import { TablestatsViewNode } from './tablestats-view-node';
import { LogViewerViewNode } from './log-viewer-view-node';
import { SettingsAuditViewNode } from './settings-audit-view-node';
import { WorkerStatusTransformNode } from './worker-status-transform-node';
import { WorkerStatusViewNode } from './worker-status-view-node';
import type { NodeClass } from '../../runtime/node';
import type { SourceState } from '@newspack-nodes/shared/sources/useSource';
import { isRecord, isString, nullable } from '../../runtime/guards';

/** The Topology Manager list model `TopologyManagerView` publishes. */
export interface TopologyListModel
	extends TopologyDump,
		Pick< SourceState, 'error' | 'loading' > {}

/**
 * Whether a value is the list model; the parse already checked its
 * listings.
 *
 * @param value What the list view publishes.
 * @return Whether it is the list model.
 */
export function isTopologyListModel(
	value: unknown
): value is TopologyListModel {
	return (
		isRecord( value ) &&
		Array.isArray( value.topologies ) &&
		'string' === typeof value.userDir &&
		nullable( isString )( value.error ) &&
		'boolean' === typeof value.loading
	);
}

/**
 * The classes written out rather than declared through `sliceView()`: views
 * that own more than a slice — a ring buffer, a timer, their own `fill()` —
 * plus the Worker Status transform, which sits on the graph edge ahead of its
 * view rather than owning a slice at all.
 */
const OWN_CLASSES = {
	JobstatsView: JobstatsViewNode,
	LogViewerView: LogViewerViewNode,
	SettingsAuditView: SettingsAuditViewNode,
	TablestatsView: TablestatsViewNode,
	TopicProbeView: TopicProbeViewNode,
	WorkerStatusTransform: WorkerStatusTransformNode,
	WorkerStatusView: WorkerStatusViewNode,
};
CommandInterpreterNode.registerNodeClasses( OWN_CLASSES );

/**
 * Every node class this dashboard set owns, by name.
 *
 * A name serves the text path — TSL, the console palette, `make_node` typed
 * into the REPL. A hook builds its graph by handing `makeNode` the CLASS out of
 * this map instead, because the name table is a per-bundle static and the
 * station mounts these tabs against whichever bundle's interpreter it was
 * handed ([ADR-16](../../../docs/architecture-decisions.md)).
 *
 * The widening below is load-bearing rather than a restatement of inference.
 * Spreading `registerSliceViews()`'s return drops its index signature, so
 * without it every slice-view key reads as absent and `useTopologyManager`
 * fails the type check on `views.TopologyManagerView`.
 */
export const views: Record< string, NodeClass > = {
	...OWN_CLASSES,
	...registerSliceViews( {
		// The Topology Manager list; an activate is answered on its own node.
		TopologyManagerView: {
			description:
				'Topology Manager list-model sink (the React view node).',
			empty: {
				topologies: [],
				userDir: '',
				error: null,
				loading: true,
			},
			parse: ( body ): TopologyListModel | null => {
				const dump = topologyDumpOf( body );
				return dump && { ...dump, error: null, loading: false };
			},
		},
	} ),
};
