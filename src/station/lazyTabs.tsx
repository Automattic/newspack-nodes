/**
 * Lazy station tabs — the placeholders that keep four heavy tab bundles off the
 * station's initial page load. Console, Vault, Sessions and Aggregator
 * together weigh roughly 600KB of minified JS, and a reader opens one of them.
 *
 * Their `newspack_nodes/station_tab_bundles` contributions declare `lazy`, so
 * `Admin::enqueue_station_tab_bundles()` skips the enqueue and localizes a load
 * recipe for each onto `window.NewspackNodesLazyTabs` instead.
 *
 * This module registers a placeholder per bundle carrying that tab's shared
 * `tabMeta` — the descriptor the bundle's own `tabs` module spreads — so the tab
 * bar and the `?tab=` deep link resolve the same label, slug, order and
 * `fullBleed` flag before anything loads. Two spellings of that metadata would
 * show as two tabs.
 *
 * On first activation the placeholder injects its bundle, whose
 * `registerTab` call shadows this descriptor with the live component
 * under the same id — the registry's last-register-wins rule, not a lazy-tab
 * special case.
 */

import { useEffect } from '@wordpress/element';
import { registerTab } from '@newspack-nodes/shared/tabs/tabRegistry';
import type { TabDescriptor } from '@newspack-nodes/shared/tabs/tabRegistry';
import Skeleton from '@newspack-nodes/shared/components/Skeleton';
import consoleMeta from '../topology-console/tabMeta';
import vaultMeta from '../vault/tabMeta';
import sessionsMeta from '../sessions/tabMeta';
import aggregatorMeta from '../event-aggregator/tabMeta';
import { loadTabBundle } from './loadTabBundle';

/**
 * Every lazy tab's shared descriptor. Each carries the enqueue `handle` Admin
 * localizes its load recipe under, which is the only join between the two
 * halves and need not resemble the build directory — Aggregator ships from
 * `event-aggregator` under `newspack-nodes-aggregator-tab` — so a rename on the
 * PHP side has to land in that tab's `tabMeta` too.
 */
const LAZY_TABS: Array<
	Omit< TabDescriptor, 'component' > & { handle: string }
> = [ consoleMeta, vaultMeta, sessionsMeta, aggregatorMeta ];

/**
 * A tab's stand-in until its bundle arrives: injects the bundle on mount and
 * renders the shared skeleton in the meantime.
 *
 * The host mounts only the active tab, so mounting IS first activation. The
 * injection belongs in an effect because it appends to the document, and a
 * re-mount costs nothing — `loadTabBundle` is idempotent per handle. It waits
 * under the shared `Skeleton`. Nothing
 * here swaps in the real component: the bundle's own registration bumps the
 * registry version, and the host re-renders with what the bundle registered.
 *
 * @param props Which bundle to inject.
 * @return The loading placeholder.
 */
function LazyTabPlaceholder( {
	handle,
}: {
	/** Enqueue handle naming the bundle to inject. */
	handle: string;
} ) {
	useEffect( () => {
		loadTabBundle( handle );
	}, [ handle ] );
	return <Skeleton shape="line" count={ 3 } />;
}

/**
 * Register a placeholder for every lazy tab.
 *
 * Each descriptor's `component` closes over that tab's handle, so the mounted
 * placeholder knows which bundle to inject without reading the registry back.
 */
export function registerLazyTabs() {
	for ( const meta of LAZY_TABS ) {
		registerTab( {
			...meta,
			component: () => <LazyTabPlaceholder handle={ meta.handle } />,
		} );
	}
}
