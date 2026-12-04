/**
 * Register the five station tabs the event-dashboards bundle owns: Overview
 * (order 0), Jobs (10), Tables (12), Log Viewer (20) and Config Audit
 * (30). The bundle entry imports this module for its side effect alone, so the
 * tabs register wherever the bundle loads.
 *
 * Order 0 makes Overview the station's landing tab, ahead of the Console at 15,
 * which is why `Admin::enqueue_station_tab_bundles()` enqueues this bundle
 * with the page rather than on first activation. These orders interleave with
 * every other bundle's, so Config Audit ties with Vault at 30 and the registry
 * settles that tie alphabetically by label.
 *
 * Overview, Jobs and Tables are composed pages (`stationTabs.tsx`), each a
 * layout a curator can rearrange; each claims `edit`, the param its layout
 * editor loads on, which the Console claims too, and asks its layout before a
 * switch takes it away (`beforeStationLeave`).
 *
 * The Log Viewer reads every log the substrate knows: packed partition
 * dirs and plain registry files alike, a file streamed as `sources:<name>`. It
 * declares `ownsScroll`, owning a full-height split inside the page inset
 * instead of the host's scroll container, and claims the `log` query param, which the
 * host clears from the URL while another tab is active. It renders no debug
 * overlay of its own; the station renders one around whichever tab is active.
 */

import { __ } from '@wordpress/i18n';
import { registerTab } from '@newspack-nodes/shared/tabs/tabRegistry';
import { OverviewTab, JobsTab, TablesTab } from './stationTabs';
import { beforeStationLeave } from '../station/leaveGuard';
import LogViewer from './LogViewer';
import ConfigAudit from './ConfigAudit';

registerTab( {
	id: 'overview',
	label: __( 'Overview', 'newspack-nodes' ),
	host: 'station',
	slug: 'overview',
	params: [ 'edit' ],
	beforeLeave: beforeStationLeave,
	order: 0,
	component: OverviewTab,
} );

registerTab( {
	id: 'jobs',
	label: __( 'Jobs', 'newspack-nodes' ),
	host: 'station',
	slug: 'jobs',
	params: [ 'edit' ],
	beforeLeave: beforeStationLeave,
	order: 10,
	component: JobsTab,
} );

registerTab( {
	id: 'tables',
	label: __( 'Tables', 'newspack-nodes' ),
	host: 'station',
	slug: 'tables',
	params: [ 'edit' ],
	beforeLeave: beforeStationLeave,
	order: 12,
	component: TablesTab,
} );

registerTab( {
	id: 'log-viewer',
	label: __( 'Log Viewer', 'newspack-nodes' ),
	host: 'station',
	slug: 'log-viewer',
	params: [ 'log' ],
	order: 20,
	ownsScroll: true,
	component: LogViewer,
} );

registerTab( {
	id: 'config-audit',
	label: __( 'Config Audit', 'newspack-nodes' ),
	host: 'station',
	slug: 'config-audit',
	order: 30,
	component: ConfigAudit,
} );
