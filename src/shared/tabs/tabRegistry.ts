/**
 * tab registry — the one place a plugin declares an overlay or station
 * tab, the way it declares a topology: drop-in, contributed, shadowable. Tabs
 * are React components, so the registry is JS and a bundle registers at import
 * time; PHP only enqueues the contributed bundles, through the
 * `newspack_nodes/station_tab_bundles` filter.
 *
 * Canonical in newspack-nodes; consumed via the `@newspack-nodes/shared` alias.
 */

import type { ReactNode } from 'react';

/**
 * One registered tab. `getTabs()` returns these with `order`, `slug` and
 * `params` already resolved, so a reader never repeats the defaulting.
 */
export interface TabDescriptor {
	/** Unique key; registering it again shadows whatever held it. */
	id: string;
	/** Tab-bar label. */
	label: string;
	/** Where the tab shows: `overlay`, `station` or `both`. */
	host: string;
	/**
	 * Panel body, a component mounted with the host's `tabProps` plus `host`;
	 * each host hands its own props, so a host reads it through
	 * `isComponent`.
	 */
	component: unknown;
	/** Sort weight, ties broken alphabetically by label. */
	order?: number;
	/** Deep-link slug (`?tab=<slug>`); defaults to the id. */
	slug?: string;
	/**
	 * Every query param the tab owns, such as `topology` and `partition`, or
	 * `log`; the host clears them while another tab is active. None unless
	 * named.
	 */
	params?: string[];
	/** Excludes the tab while it returns false. */
	gate?: () => boolean;
	/** Rendered before the label in the tab bar. */
	icon?: ReactNode;
	/**
	 * The tab owns a full-height canvas, so the host gives it the bare pane,
	 * edge to edge, instead of the default inset scroll container.
	 */
	fullBleed?: boolean;
	/**
	 * The tab scrolls in a pane of its own, so the host keeps the page inset
	 * and drops the outer scroll.
	 */
	ownsScroll?: boolean;
	/**
	 * Asked before a pick or a Back takes the tab away; any answer but `true`
	 * keeps it, and `next.leave()` switches later.
	 */
	beforeLeave?: ( next: TabLeave ) => boolean;
}

/** What a host hands the tab it mounts: its own props, and `host`. */
export type TabPanelProps = Readonly< Record< string, unknown > > & {
	host: 'overlay' | 'station';
};

/** The switch a tab's `beforeLeave` is asked about. */
export interface TabLeave {
	/** The tab asked for. */
	id: string;
	/** Its slug. */
	slug: string;
	/** Carries out the switch. */
	leave: () => void;
}

/** A descriptor as registered, its order, slug and params filled. */
export type RegisteredTab = TabDescriptor &
	Required< Pick< TabDescriptor, 'order' | 'slug' | 'params' > >;

/** The registry itself. */
interface TabStore {
	/** Descriptors by id. */
	tabs: Map< string, RegisteredTab >;
	/** Sort memo; null asks the next read to rebuild it. */
	sorted: RegisteredTab[] | null;
	/** Bumped on every mutation — the `useSyncExternalStore` snapshot. */
	version: number;
	/** Subscribers called after every mutation. */
	listeners: Set< () => void >;
}

/**
 * Window key holding the one registry every copy of this module shares.
 *
 * Each tab-bearing bundle is its own IIFE and inlines this module, so a
 * module-local Map gives the station page one registry per bundle: the host reads
 * its own empty copy and shows no tabs while three bundles register into theirs.
 */
const GLOBAL_KEY = '__newspackNodesTabs';

/** `window`, carrying the registry once a copy creates it. */
type TabWindow = Window & { [ GLOBAL_KEY ]?: TabStore };

/**
 * Read the shared registry, creating it on first touch.
 *
 * @return The process-wide store.
 */
function store(): TabStore {
	// These bundles only run in the browser (jest provides window too).
	const host = window as TabWindow;
	if ( ! host[ GLOBAL_KEY ] ) {
		host[ GLOBAL_KEY ] = {
			tabs: new Map(),
			sorted: null,
			version: 0,
			listeners: new Set(),
		};
	}
	return host[ GLOBAL_KEY ];
}

/**
 * Publish a mutation: bump the version, then call every subscriber.
 *
 * @param s The store just mutated.
 */
function notify( s: TabStore ): void {
	s.version++;
	for ( const listener of s.listeners ) {
		listener();
	}
}

/**
 * The `host` values a descriptor may declare. `both` is a declaration only —
 * a read asks for `overlay` or `station`, and gets the `both` tabs as well.
 */
const HOSTS = [ 'overlay', 'station', 'both' ];

/**
 * Register a tab, replacing any tab already holding its id.
 *
 * Shadowing by id is what lets the station register a placeholder for a lazy tab
 * and the bundle then swap in the live component under the same identity.
 *
 * @param descriptor The tab to register.
 */
export function registerTab( descriptor: TabDescriptor ): void {
	const { id, label, host, component } = descriptor;
	if ( ! id || ! label || ! component ) {
		throw new Error( 'registerTab: id, label, and component are required' );
	}
	if ( ! HOSTS.includes( host ) ) {
		throw new Error(
			`registerTab: host must be 'overlay' | 'station' | 'both', got '${ host }'`
		);
	}
	// Normalize order to a finite number so the comparator never sees NaN.
	const { order: asked = 0 } = descriptor;
	const order = Number.isFinite( asked ) ? asked : 0;
	// Slug defaults to the id (normalize-at-write) so reads never fall back.
	const slug = descriptor.slug || id;
	if ( 'param' in descriptor ) {
		throw new Error(
			`registerTab: '${ id }' declares param; declare params, a list of every query param the tab owns`
		);
	}
	const params = descriptor.params ?? [];
	if (
		! Array.isArray( params ) ||
		! params.every( ( one ) => 'string' === typeof one && '' !== one )
	) {
		throw new Error(
			`registerTab: params must be a list of query param names, got ${ JSON.stringify(
				params
			) } for '${ id }'`
		);
	}
	const s = store();
	s.tabs.set( id, { ...descriptor, order, slug, params } );
	s.sorted = null;
	notify( s );
}

/**
 * Subscribe to registry changes, so a host re-renders when a bundle loading
 * after it registers a tab. Pairs with `getTabsVersion` as the
 * `useSyncExternalStore` subscribe half.
 *
 * @param listener Called after every register and reset.
 * @return Unsubscribe — drops this listener from the registry.
 */
export function subscribeTabs( listener: () => void ): () => void {
	const s = store();
	s.listeners.add( listener );
	return () => s.listeners.delete( listener );
}

/**
 * Read the version that changes on every register and reset.
 *
 * `getTabs()` builds a fresh array per call, so it cannot serve as a
 * `useSyncExternalStore` snapshot; this counter can.
 *
 * @return The current version.
 */
export function getTabsVersion() {
	return store().version;
}

/**
 * Tabs a host shows: its own plus every `both` tab, gate-passing, ordered by
 * `order` and then label.
 *
 * The sort is memoized until the next mutation, leaving a read the host and
 * gate filter alone. Gates run per read rather than at registration, so a tab
 * gated on live state appears and disappears without re-registering.
 *
 * @param host The host reading.
 * @return Matching descriptors, in tab-bar order.
 */
export function getTabs( host: 'overlay' | 'station' ): RegisteredTab[] {
	const s = store();
	if ( null === s.sorted ) {
		s.sorted = [ ...s.tabs.values() ].sort(
			( a, b ) => a.order - b.order || a.label.localeCompare( b.label )
		);
	}
	return s.sorted.filter(
		( tab ) =>
			( tab.host === host || 'both' === tab.host ) &&
			( ! tab.gate || tab.gate() )
	);
}

/**
 * Drop every registered tab — tests only. Subscribers survive, and the version
 * bump tells them the registry emptied.
 */
export function resetTabs(): void {
	const s = store();
	s.tabs.clear();
	s.sorted = null;
	notify( s );
}
