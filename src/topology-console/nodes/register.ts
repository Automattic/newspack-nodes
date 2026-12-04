/**
 * The console's slice views, declared rather than subclassed, and the force
 * canvas's poller under its `make_node` name.
 *
 * Each view owns one polled catalog and nothing else: the palette's Node classes
 * and formatter names, and the OPEN dialog's saved topologies. Neither needs
 * more than an empty model and a guard-then-map parse, which is what
 * `sliceView()` takes as a declaration.
 *
 * A parse returns null on a shape it cannot use, keeping the slice already on
 * screen; the next tick is the retry. A stale list beats an empty one.
 */

import { CommandInterpreterNode } from '../../runtime/command-interpreter-node';
import { isRecord } from '../../runtime/message';
import { registerSliceViews } from '@newspack-nodes/shared/nodes/slice-view-node';
import { topologyDumpOf } from '@newspack-nodes/shared/utils/topologyDump';
import { ForceRowsNode } from './force-rows-node';

CommandInterpreterNode.registerNodeClasses( { ForceRows: ForceRowsNode } );

/**
 * The view classes. `useCatalogs` hands `makeNode` the class itself rather than
 * its name, because the station mounts the console against an interpreter
 * from another bundle and `includeNodes` is a per-bundle static
 * ([ADR-16](../../../docs/architecture-decisions.md)). Registering the names
 * still serves TSL and the console palette.
 */
export const views = registerSliceViews( {
	// Both lists or nothing: half a palette is worse than one a tick stale.
	ClassCatalogView: {
		empty: { classes: null, formatters: [], error: null },
		parse: ( body ) =>
			isRecord( body ) &&
			Array.isArray( body.classes ) &&
			Array.isArray( body.formatters )
				? {
						classes: body.classes,
						formatters: body.formatters,
						error: null,
				  }
				: null,
	},

	// The rows or nothing; an empty user_dir means no writable directory.
	TopologyListView: {
		empty: { topologies: null, userDir: '', error: null },
		parse: ( body ) => {
			const dump = topologyDumpOf( body );
			return dump && { ...dump, error: null };
		},
	},
} );
