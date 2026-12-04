<?php
/**
 * Admin: the substrate's whole wp-admin surface — the top-level "Nodes"
 * station, the Settings → Nodes Runtime page, and the React-bundle
 * enqueues both hosts share.
 *
 * Owns no field list of its own. `Settings_Schema` declares every substrate
 * setting and carries its default in code (ADR-20), and this class derives the
 * register, render and reset loops from that declaration. Every
 * setting a request changes reaches `Restart_Planner::listen()`, which
 * recycles the partitions running a node that consumes it.
 *
 * @package Newspack_Nodes
 */

namespace Newspack_Nodes\Admin;

use Newspack_Nodes\Capabilities;

use Newspack_Nodes\Bootstrap;
use Newspack_Nodes\Cache_Backend;
use Newspack_Nodes\Command_Auth;
use Newspack_Nodes\Config;
use Newspack_Nodes\Config_System\Field_Reset_Assets;
use Newspack_Nodes\Config_System\Reset_Gate;
use Newspack_Nodes\Config_System\Restart_Planner;
use Newspack_Nodes\Config_System\Settings_Renderer;
use Newspack_Nodes\Core;
use Newspack_Nodes\Station_Pages;
use Newspack_Nodes\Lock_Node;
use Newspack_Nodes\Log_Sources;
use Newspack_Nodes\Settings_Schema;
use Newspack_Nodes\Worker_Base;

\defined( 'ABSPATH' ) || exit;

/**
 * Substrate admin surface: two hosts and the assets both need.
 *
 * The top-level "Nodes" page is a React mount div; every dashboard reaches it
 * as a station tab bundle rather than its own submenu, so one station renders
 * Overview, Jobs, Tables, Console, Log Viewer, Config Audit, Vault,
 * Sessions and Aggregator. The Settings → Nodes Runtime page is server-rendered
 * through the WP Settings API.
 *
 * Every `*_callback` static here is a callable `Settings_Schema` names — a
 * `Field`'s renderer or a section's intro. WordPress invokes them through
 * `do_settings_sections()`; nothing in this class calls them directly. They are
 * static because the schema names them as `[ Admin::class, '…' ]` pairs, which
 * reach no instance. Building the schema still loads this class:
 * `Field::__construct()` runs `is_callable()` over each pair, which autoloads
 * Admin even inside a worker.
 */
class Admin {

	/** Top-level menu slug for the station — the "Nodes" landing page, whose tabs deep-link as `&tab=<slug>`. */
	public const STATION_MENU_SLUG = 'newspack-nodes-station';

	/** Menu page slug for add_options_page() (the `?page=` fragment). */
	public const MENU_SLUG = 'newspack-nodes';

	/** The head script putting the stored skin's `theme-<slug>` on `<html>`. */
	public const EARLY_SKIN_HANDLE = 'newspack-nodes-early-skin';

	/**
	 * Head-skin read seam. Replaces the read of the built `early-skin` bundle,
	 * a `file_get_contents()` behind an `is_readable()` check; tests reassign
	 * it to seed the body, or to answer false for an entry the build lacks.
	 * Signature: `function (string $path): string|false`.
	 *
	 * @var (\Closure(string): (string|false))|null
	 */
	public static ?\Closure $read_early_skin = null;

	/**
	 * The script and style handle of the one `@wordpress/dataviews` copy, which
	 * the build kit externalizes every consumer's import to.
	 */
	public const DATAVIEWS_HANDLE = 'newspack-nodes-dataviews';

	/**
	 * The style handle of the web fonts the skins name. Only the console's
	 * graph sheet and the settings pages load it, so a page that never asked
	 * for the skins' faces, the OAuth consent page among them, sends nothing to
	 * the font host.
	 */
	public const FONTS_HANDLE = 'newspack-nodes-fonts';

	/** Every face a skin names, in one stylesheet request. */
	public const FONTS_URL =
		'https://fonts.googleapis.com/css2?'
		. 'family=Inter:wght@400;500;600;700'
		. '&family=Anonymous+Pro:wght@400;700'
		. '&family=Archivo:wght@500;700'
		. '&family=Archivo+Black'
		. '&family=Barlow+Semi+Condensed:wght@500;700'
		. '&family=Bitter:wght@500;700'
		. '&family=Chakra+Petch:wght@400;600'
		. '&family=DM+Mono:wght@400;500'
		. '&family=Fira+Code:wght@400;600'
		. '&family=Fraunces:wght@500;700'
		. '&family=Fredoka:wght@400;600'
		. '&family=IBM+Plex+Mono:wght@400;500;600'
		. '&family=JetBrains+Mono:wght@300;400;500;700'
		. '&family=Josefin+Sans:wght@500;700'
		. '&family=Major+Mono+Display'
		. '&family=Monoton'
		. '&family=Noto+Sans+JP:wght@500;700'
		. '&family=Orbitron:wght@500;700'
		. '&family=Quicksand:wght@500;700'
		. '&family=Rajdhani:wght@500;600'
		. '&family=Saira+Condensed:wght@500;700'
		. '&family=Saira+Stencil+One'
		. '&family=Share+Tech+Mono'
		. '&family=Sora:wght@500;700'
		. '&family=Space+Mono:wght@400;700'
		. '&family=Spectral:wght@400;600'
		. '&family=Spline+Sans+Mono:wght@400;500;700'
		. '&family=Syne:wght@600;800'
		. '&family=Teko:wght@500;600'
		. '&family=VT323'
		. '&family=Workbench'
		. '&display=swap';

	/** Settings group for register_setting() / options.php. */
	public const OPTIONS_GROUP = 'newspack_nodes';

	/** WP-option name prefix; worker-restart classification keys off it. */
	public const OPTION_PREFIX = 'newspack_nodes_';

	/** Nonce action / field for the reset-to-defaults form. */
	public const RESET_ACTION = 'newspack_nodes_reset_settings';

	/** Hidden-input array name carrying per-field reset marks ({option} => "1"). */
	public const RESET_MARK_FIELD = 'newspack_nodes_reset';

	/** Nonce field name on the reset form; RESET_ACTION is the action it verifies. */
	public const RESET_NONCE  = 'newspack_nodes_reset_nonce';

	/** THE cache flush: rotates the shared salt every plugin's keys hang off. */
	public const FLUSH_ACTION = 'newspack_nodes_flush_cache';

	/** Nonce field name on the flush form; FLUSH_ACTION is the action it verifies. */
	public const FLUSH_NONCE  = 'newspack_nodes_flush_nonce';

	/** Steps of the ordinal Cobalt scale chip; `_scale-chip.scss` emits this many. */
	public const SCALE_CHIP_STEPS = 6;

	/** Settings page slug for add_settings_field() / do_settings_sections(). */
	public const SETTINGS_PAGE = 'newspack_nodes';

	/**
	 * Wire every admin hook: the top-level menu and the settings submenu, settings
	 * registration, the reset and flush admin-post handlers, the stylesheet and
	 * bundle enqueues, the tab-bundle filters, the worker-restart request on save,
	 * the Effective Configuration panel and the fleet-alert notice.
	 *
	 * Stylesheet registration runs at priorities 1 to 3 so the token sheet exists
	 * before the appearance sheet that consumes it, and both exist before any
	 * dashboard enqueue declares them as a dependency.
	 */
	public function __construct() {
		\add_action( 'admin_menu', [ $this, 'add_admin_menu' ] );
		\add_action( 'admin_menu', [ $this, 'register_topology_admin_page' ] );
		\add_action( 'admin_menu', [ $this, 'register_event_dashboard_pages' ], 11 );
		\add_action( 'admin_init', [ $this, 'register_settings' ] );
		\add_action( 'admin_post_' . self::RESET_ACTION, [ $this, 'handle_reset_settings' ] );
		\add_action( 'admin_post_' . self::FLUSH_ACTION, [ $this, 'handle_flush_cache' ] );
		\add_action( 'admin_enqueue_scripts', [ $this, 'register_fonts_style' ], 1 );
		\add_action( 'admin_enqueue_scripts', [ $this, 'register_theme_style' ], 1 );
		\add_action( 'admin_enqueue_scripts', [ $this, 'register_ui_style' ], 2 );
		\add_action( 'admin_enqueue_scripts', [ $this, 'register_graph_style' ], 3 );
		\add_action( 'admin_enqueue_scripts', [ $this, 'register_dataviews' ], 3 );
		\add_action( 'admin_enqueue_scripts', [ $this, 'enqueue_settings_assets' ], 4 );
		\add_action( 'admin_enqueue_scripts', [ $this, 'enqueue_event_dashboards_assets' ] );
		\add_action( 'admin_enqueue_scripts', [ $this, 'enqueue_station_assets' ] );
		\add_action( 'admin_enqueue_scripts', [ $this, 'enqueue_station_tab_bundles' ] );

		// Every station tab arrives through this filter, eager or lazy.
		\add_filter( 'newspack_nodes/station_tab_bundles', [ $this, 'register_event_dashboards_tab_bundle' ] );
		\add_filter( 'newspack_nodes/station_tab_bundles', [ $this, 'register_vault_tab_bundle' ] );
		\add_filter( 'newspack_nodes/station_tab_bundles', [ $this, 'register_sessions_tab_bundle' ] );
		\add_filter( 'newspack_nodes/station_tab_bundles', [ $this, 'register_aggregator_tab_bundle' ] );
		\add_filter( 'newspack_nodes/station_tab_bundles', [ $this, 'register_topology_console_tab_bundle' ] );

		Restart_Planner::listen( Settings_Schema::get() );

		\add_action( 'newspack_nodes/settings_after_form', [ $this, 'render_effective_config_section' ] );

		\add_action( 'admin_notices', [ $this, 'render_alert_notice' ] );
	}

	/**
	 * Enqueue the event-dashboards bundle on the top-level "Nodes" station page,
	 * where its five `host:'station'` tabs register: Overview, Jobs, Tables,
	 * Log Viewer and Config Audit.
	 *
	 * @param string $hook `admin_enqueue_scripts` hook suffix, ignored: the page
	 *                     gate is `?page=`, which reads the same for a top-level
	 *                     page and a submenu while the hook suffix does not.
	 */
	public function enqueue_event_dashboards_assets( string $hook = '' ): void {
		self::enqueue_react_page(
			[
				'handle'   => 'newspack-nodes-event-dashboards',
				'page'     => self::STATION_MENU_SLUG,
				'dir'      => self::build_dir( 'event-dashboards' ),
				'url'      => self::build_url( 'event-dashboards' ),
				'localize' => [
					'tree'    => 'event-dashboards',
					'version' => \NEWSPACK_NODES_VERSION,
				],
			]
		);
	}

	/**
	 * Enqueue the station bundle on the top-level "Nodes" page — the shell
	 * that renders the tab strip and mounts whichever tab is selected.
	 *
	 * Its stylesheet depends on the graph sheet rather than the UI sheet, because
	 * the station draws topology canvases and the graph sheet already pulls the UI
	 * sheet in behind it. The station's composed pages read the page data
	 * `Station_Pages::enqueue()` sets before it, and an edit load gets the
	 * page's layout editor.
	 *
	 * @param string $hook `admin_enqueue_scripts` hook suffix, ignored; see
	 *                     enqueue_event_dashboards_assets().
	 */
	public function enqueue_station_assets( string $hook = '' ): void {
		$handle = self::enqueue_react_page(
			[
				'handle'     => 'newspack-nodes-station',
				'page'       => self::STATION_MENU_SLUG,
				'dir'        => self::build_dir( 'station' ),
				'url'        => self::build_url( 'station' ),
				'style_deps' => [ 'wp-components', 'newspack-nodes-graph' ],
				'localize'   => [
					'tree'    => 'station',
					'version' => \NEWSPACK_NODES_VERSION,
				],
			]
		);
		if ( null !== $handle ) {
			Station_Pages::enqueue( $handle, \rtrim( self::build_dir( '' ), '/' ), \rtrim( self::build_url( '' ), '/' ) );
		}
	}

	/**
	 * Enqueue every plugin-registered station tab bundle on the station page.
	 *
	 * A contributor returns `{ handle, dir, url[, localize][, lazy] }` through the
	 * `newspack_nodes/station_tab_bundles` filter — the `enqueue_react_page`
	 * shape without the `page` gate, which this method supplies as the station slug.
	 * A plain bundle is enqueued so its tabs register as the station shell boots. A
	 * `lazy` bundle is not enqueued at all: its load recipe goes into the
	 * `NewspackNodesLazyTabs` map on the station handle, and the shell fetches it on
	 * first tab activation. An entry missing `handle`, `dir` or `url`, or carrying
	 * a non-scalar one, is skipped whole, as is a plain one whose `localize`
	 * `enqueue_react_page` refuses, with a line naming it, so one malformed
	 * contribution cannot break the others; the three that pass are cast to string. The
	 * build-existence gate and manifest resolution belong to `enqueue_react_page`
	 * and `lazy_tab_script`.
	 *
	 * @param string $hook `admin_enqueue_scripts` hook suffix, ignored; see
	 *                     enqueue_event_dashboards_assets().
	 */
	public function enqueue_station_tab_bundles( string $hook = '' ): void {
		// Station-only: each lazy recipe hashes and stats a build directory.
		// phpcs:ignore WordPress.Security.NonceVerification.Recommended
		$page = isset( $_GET['page'] ) && \is_string( $_GET['page'] ) ? \sanitize_text_field( \wp_unslash( $_GET['page'] ) ) : '';
		if ( self::STATION_MENU_SLUG !== $page ) {
			return;
		}
		$bundles = \apply_filters( 'newspack_nodes/station_tab_bundles', [] );
		if ( ! \is_array( $bundles ) ) {
			return;
		}
		$pages = [ self::STATION_MENU_SLUG ];
		$lazy  = [];
		foreach ( $bundles as $bundle ) {
			if ( ! \is_array( $bundle ) || ! isset( $bundle['handle'], $bundle['dir'], $bundle['url'] ) ) {
				continue;
			}
			if ( ! \is_scalar( $bundle['handle'] ) || ! \is_scalar( $bundle['dir'] ) || ! \is_scalar( $bundle['url'] ) ) {
				continue;
			}
			$raw      = $bundle['localize'] ?? null;
			$localize = \is_array( $raw ) ? \array_filter( $raw, '\is_string', \ARRAY_FILTER_USE_KEY ) : [];

			// A `lazy` bundle ships on tab-click, not up front.
			if ( ! empty( $bundle['lazy'] ) ) {
				try {
					$entry = self::lazy_tab_script( (string) $bundle['dir'], (string) $bundle['url'], $localize );
				} catch ( \LogicException $refused ) {
					Core::print_less_often( 'skipped station tab bundle ' . (string) $bundle['handle'] . ': ' . $refused->getMessage() );
					continue;
				}
				if ( null !== $entry ) {
					$lazy[ (string) $bundle['handle'] ] = $entry;
				}
				continue;
			}
			try {
				self::enqueue_react_page(
					[
						'handle'   => (string) $bundle['handle'],
						'page'     => $pages,
						'dir'      => (string) $bundle['dir'],
						'url'      => (string) $bundle['url'],
						'localize' => $localize,
					]
				);
			} catch ( \InvalidArgumentException | \LogicException $refused ) {
				Core::print_less_often( 'skipped station tab bundle ' . (string) $bundle['handle'] . ': ' . $refused->getMessage() );
			}
		}

		if ( [] !== $lazy ) {
			\wp_localize_script( 'newspack-nodes-station', 'NewspackNodesLazyTabs', $lazy );
		}
	}

	/**
	 * Build the on-demand load recipe for one lazy station tab bundle: the
	 * versioned script URL, the optional style URL, and the tab's own localize
	 * extras, which the bundle reads through the station's `tabData()`. The
	 * shared `restUrl` and `nonce` stay on `NewspackNodesData` alone, so a
	 * renewed nonce has one copy. Returns null when the bundle has no built
	 * `index.js`, so a missing build never poisons the lazy map.
	 *
	 * The version rides in the URL query rather than through `wp_enqueue_script`,
	 * because the browser injects this script itself and never reaches WordPress's
	 * cache-busting.
	 *
	 * @param string              $dir      Filesystem path to the build subdirectory.
	 * @param string              $url      Public URL of the build subdirectory.
	 * @param array<string,mixed> $localize Per-tab localize payload (string keys only).
	 * A bundle reading DataViews gets the handle enqueued up front, because the
	 * station injects the tab's script alone.
	 *
	 * @return array{src:string, data:array<string,mixed>, style?:string}|null Load
	 *   recipe for the station shell, or null when the bundle has no build.
	 * @throws \LogicException When the bundle reads DataViews and its handle is not registered.
	 */
	private static function lazy_tab_script( string $dir, string $url, array $localize ): ?array {
		$dir = \rtrim( $dir, '/' );
		$url = \rtrim( $url, '/' );
		$js  = "{$dir}/index.js";
		if ( ! \file_exists( $js ) ) {
			return null;
		}

		[ $deps, $version ] = self::bundle_manifest( $dir, $js, \NEWSPACK_NODES_VERSION );
		self::enqueue_dataviews_for( $deps );
		$entry = [
			'src'  => "{$url}/index.js?ver=" . \rawurlencode( $version ),
			'data' => $localize,
		];

		$css = "{$dir}/index.css";
		if ( \file_exists( $css ) ) {
			$style_version   = self::css_cache_version( $css, $version );
			$entry['style'] = "{$url}/index.css?ver=" . \rawurlencode( $style_version );
		}

		return $entry;
	}

	/** How many parallel log partitions the fleet runs. */
	public static function num_partitions_callback(): void {
		self::render_number( 'num_partitions', \__( 'Number of log partitions for parallel processing.', 'newspack-nodes' ) );
	}

	/** Floor the age rule may not prune past. */
	public static function min_segments_callback(): void {
		self::render_number( 'min_segments', \__( 'Floor for the age rule: keep at least this many segments even when pruning old ones by max lifetime.', 'newspack-nodes' ) );
	}

	/** Target the count rule prunes down to; `min_lifetime` spares younger segments. */
	public static function num_segments_callback(): void {
		self::render_number( 'num_segments', \__( 'Count-rule target: prune the oldest back to this many segments — but only ones older than min lifetime.', 'newspack-nodes' ) );
	}

	/** Unconditional ceiling: `min_lifetime` spares nothing above it. */
	public static function max_segments_callback(): void {
		self::render_number( 'max_segments', \__( 'True hard cap: prune the oldest UNCONDITIONALLY above this many segments (min lifetime does not protect them). 0 = automatic (twice num segments).', 'newspack-nodes' ) );
	}

	/** Size at which a partition rotates to a new segment. */
	public static function segment_size_callback(): void {
		self::render_number( 'segment_size', \__( 'Maximum segment size in bytes.', 'newspack-nodes' ) );
	}

	/** Age below which the count rule spares a segment. */
	public static function min_lifetime_callback(): void {
		self::render_number( 'min_lifetime', \__( 'Floor for the count rule: keep segments younger than this many seconds even when over num segments. 0 = pure count-based.', 'newspack-nodes' ) );
	}

	/** Age above which the age rule prunes, down to `min_segments`. */
	public static function lifetime_callback(): void {
		self::render_number( 'lifetime', \__( 'Age rule: prune segments older than this many seconds down to min segments. 0 = disabled (no age-based pruning).', 'newspack-nodes' ) );
	}

	/** Count-rule target on remote spokes. */
	public static function remote_num_segments_callback(): void {
		self::render_number( 'remote_num_segments', \__( 'Count-rule target: number of log segments to keep on remote servers (2-16).', 'newspack-nodes' ) );
	}

	/** Floor the age rule may not prune past on remote spokes. */
	public static function remote_min_segments_callback(): void {
		self::render_number( 'remote_min_segments', \__( 'Floor for the age rule: keep at least this many segments on remote servers even when pruning by lifetime.', 'newspack-nodes' ) );
	}

	/** Age above which the age rule prunes on remote spokes. */
	public static function remote_lifetime_callback(): void {
		self::render_number( 'remote_lifetime', \__( 'Age rule: prune remote segments older than this many seconds down to remote min segments. 0 = disabled.', 'newspack-nodes' ) );
	}

	/** Unconditional ceiling on remote spokes: `remote_min_lifetime` spares nothing above it. */
	public static function remote_max_segments_callback(): void {
		self::render_number( 'remote_max_segments', \__( 'True hard cap on remote servers: prune the oldest UNCONDITIONALLY above this many segments. 0 = automatic (twice remote num segments).', 'newspack-nodes' ) );
	}

	/** Segment rotation size on remote spokes. */
	public static function remote_segment_size_callback(): void {
		self::render_number( 'remote_segment_size', \__( 'Segment size on remote servers in bytes (1MB-4GB).', 'newspack-nodes' ) );
	}

	/** Age below which the count rule spares a remote segment. */
	public static function remote_min_lifetime_callback(): void {
		self::render_number( 'remote_min_lifetime', \__( 'Minimum retention on remote servers in seconds. Spokes keep data at least this long for the aggregator to pull. 0 = disabled (pure count-based).', 'newspack-nodes' ) );
	}

	/** Consumer lag, in bytes, that raises a fleet alert. */
	public static function alert_lag_threshold_callback(): void {
		self::render_number( 'alert_lag_threshold', \__( 'Warn when a consumer falls more than this many bytes behind its partition end. 0 = warn on any lag.', 'newspack-nodes' ) );
	}

	/** Quarantined dead-letter record count that raises an alert. */
	public static function alert_deadletter_threshold_callback(): void {
		self::render_number( 'alert_deadletter_threshold', \__( 'Warn when more than this many dead-letter records are quarantined. 0 = warn on the first.', 'newspack-nodes' ) );
	}

	/** Rate limit between alert-action emission bursts. */
	public static function alert_emit_interval_callback(): void {
		self::render_number( 'alert_emit_interval', \__( 'Minimum seconds between alert-action emission bursts (rate limit).', 'newspack-nodes' ) );
	}

	/**
	 * Echo one bounded number field, the shape every numeric setting renders as.
	 *
	 * The value is the stored option and the placeholder is the effective default
	 * — the schema's code default as the config files override it — so a blank box
	 * shows what the field falls back to instead of hiding it: `Config::blank_value()`,
	 * which for a field that follows another and is not set in any file is the
	 * followed key's effective value, stored option included, and the
	 * description then says it follows.
	 *
	 * Refuses to render a field the schema does not declare, or declares without a
	 * min and max. An unbounded number box accepts a partition count of 900 or a
	 * segment size of 0 and sanitizes clean; a missing declaration is a schema bug
	 * to surface, not to paper over with an open input.
	 *
	 * @param string $field       Short field key, without OPTION_PREFIX.
	 * @param string $description Translated help text below the input.
	 * @throws \RuntimeException When the schema declares no bounds for the field.
	 */
	private static function render_number( string $field, string $description ): void {
		$schema = Settings_Schema::get();
		$bounds = $schema->field_for_short( $field );
		if ( null === $bounds || null === $bounds->min || null === $bounds->max ) {
			throw new \RuntimeException(
				\esc_html( "settings field declares no bounds: {$field}" )
			);
		}
		$min     = $bounds->min;
		$max     = $bounds->max;
		$followed = Config::blank_follows( $field );
		$default  = '' === $followed
			? self::blank_int( $field, Core::as_int( $bounds->default, 0 ) )
			: Core::as_int( Config::value( $followed ), 0 );
		if ( '' !== $followed ) {
			$description .= ' ' . \sprintf(
				/* translators: %s: label of the setting this one follows */
				\__( 'Blank follows %s.', 'newspack-nodes' ),
				$schema->followed( $bounds )->label()
			);
		}
		$value   = \get_option( self::OPTION_PREFIX . $field, '' );
		$html    = Settings_Renderer::number(
			$field,
			self::OPTION_PREFIX . $field,
			Core::as_string( $value ),
			$default,
			$min,
			$max,
			$description,
			self::reset_mark_name( $field )
		);
		echo $html; // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- Settings_Renderer escapes every field.
	}

	/**
	 * Advertise the event-dashboards bundle as a station tab bundle so the station
	 * page enqueues it and its five `host: 'station'` tabs — Overview, Jobs, Tables, Partition
	 * Viewer and Config Audit — register there. Eager rather than
	 * lazy because Overview sits at order 0 and is therefore the station's landing
	 * tab, so its bundle has to be there before anyone clicks anything.
	 * `enqueue_event_dashboards_assets()` also enqueues this handle, and runs
	 * first. WordPress deduplicates the SCRIPT by handle but concatenates the
	 * localize blocks, so the `restUrl` and `nonce` this path builds are emitted
	 * second and are what `NewspackNodesData` ends up holding.
	 *
	 * @param array<int,mixed> $bundles Existing tab bundles.
	 * @return array<int,mixed> Bundles with the event-dashboards bundle appended.
	 */
	public function register_event_dashboards_tab_bundle( array $bundles ): array {
		return self::append_tab_bundle( $bundles, 'newspack-nodes-event-dashboards', 'event-dashboards' );
	}

	/**
	 * Advertise the vault bundle as a lazy station tab bundle, so the station page
	 * ships its `host: 'station'` Vault tab only once someone opens that tab.
	 *
	 * @param array<int,mixed> $bundles Existing tab bundles.
	 * @return array<int,mixed> Bundles with the vault bundle appended.
	 */
	public function register_vault_tab_bundle( array $bundles ): array {
		return self::append_tab_bundle( $bundles, 'newspack-nodes-vault', 'vault', [], true );
	}

	/**
	 * Advertise the sessions bundle as a lazy station tab bundle, so the station page
	 * ships its `host: 'station'` Sessions tab only once someone opens that tab.
	 *
	 * @param array<int,mixed> $bundles Existing tab bundles.
	 * @return array<int,mixed> Bundles with the sessions bundle appended.
	 */
	public function register_sessions_tab_bundle( array $bundles ): array {
		return self::append_tab_bundle( $bundles, 'newspack-nodes-sessions', 'sessions', [], true );
	}

	/**
	 * Advertise the aggregator bundle as a lazy station tab bundle, so the
	 * station ships its `host: 'station'` Aggregator tab only once someone opens it.
	 *
	 * @param array<int,mixed> $bundles Existing tab bundles.
	 * @return array<int,mixed> Bundles with the aggregator bundle appended.
	 */
	public function register_aggregator_tab_bundle( array $bundles ): array {
		return self::append_tab_bundle( $bundles, 'newspack-nodes-aggregator-tab', 'event-aggregator', [], true );
	}

	/**
	 * Advertise the topology-console bundle as a lazy station tab bundle, so the
	 * station page ships its `host: 'station'` Console tab only once someone opens it.
	 *
	 * Carries the partition snapshot the React dropdown reads, derived exactly the
	 * way the `topologies.dump` command derives it. Two derivations would let the
	 * page-load snapshot and the live refetch disagree, and the console would
	 * redraw its dropdown for no reason a reader could see.
	 *
	 * Wires the runtime first, because that is where the registry learns the
	 * per-deployment topology directory; without it the catalog is the stock
	 * directories alone and a saved `.tsl` never reaches the dropdown.
	 *
	 * @param array<int,mixed> $bundles Existing tab bundles.
	 * @return array<int,mixed> Bundles with the topology-console bundle appended.
	 */
	public function register_topology_console_tab_bundle( array $bundles ): array {
		Bootstrap::ensure_runtime_wired();

		// Per-topology partition counts for the React dropdown.
		$topology_workers = [];
		$catalog          = Bootstrap::get_topology_catalog();
		foreach ( \Newspack_Nodes\Topology_Registry::list() as $name ) {
			if ( '' === $name ) {
				continue;
			}
			$topology_workers[ $name ] = Bootstrap::num_partitions_for( $name, $catalog );
		}
		\ksort( $topology_workers );

		// Active topologies (catalog + operator overlay) the fleet spawns.
		$active_topologies = \array_map( 'strval', \array_keys( Bootstrap::get_topologies() ) );
		\sort( $active_topologies );

		// Client fallbacks for the settings panel's unset-frontmatter hints.
		$config_np  = Config::value( 'num_partitions' );
		$default_np = Core::as_int( $config_np, 1 );
		$idle       = \max( 0, Core::num_int( Config::value( 'on_demand_idle' ), 0 ) );

		return self::append_tab_bundle(
			$bundles,
			'newspack-nodes-topology-console',
			'topology-console',
			[
				'tree'                => 'topology-console',
				'version'             => \NEWSPACK_NODES_VERSION,
				'topologyWorkers'     => $topology_workers,
				'activeTopologies'    => $active_topologies,
				'configNumPartitions' => $default_np,
				'configStaleTimeout'  => Lock_Node::STALE_TIMEOUT,
				'configOnDemandIdle'  => $idle,
			],
			true
		);
	}

	/**
	 * Append one station tab bundle, in the shared `{handle, dir, url[, localize]
	 * [, lazy]}` shape, to the running list. Every `register_*_tab_bundle` filter
	 * callback delegates its append here, so the shape is spelled once.
	 *
	 * @param array<int,mixed>    $bundles  Existing tab bundles.
	 * @param string              $handle   Script handle.
	 * @param string              $subdir   Build subdirectory under `build/`.
	 * @param array<string,mixed> $localize Optional localize payload.
	 * @param bool                $lazy     Ship the bundle on first activation of
	 *                                      its tab rather than with the station, so a
	 *                                      tab that is never opened costs no
	 *                                      download.
	 * @return array<int,mixed> Bundles with this one appended.
	 */
	private static function append_tab_bundle( array $bundles, string $handle, string $subdir, array $localize = [], bool $lazy = false ): array {
		$bundle = [
			'handle' => $handle,
			'dir'    => self::build_dir( $subdir ),
			'url'    => self::build_url( $subdir ),
		];
		if ( [] !== $localize ) {
			$bundle['localize'] = $localize;
		}
		if ( $lazy ) {
			$bundle['lazy'] = true;
		}
		$bundles[] = $bundle;
		return $bundles;
	}

	/**
	 * Register the product-token stylesheet: the single definition of the `--np-*`
	 * custom properties every Nodes and sibling-plugin dashboard resolves its
	 * colors and spacing against.
	 */
	public function register_theme_style(): void {
		$this->register_built_style( 'newspack-nodes-theme', 'theme', [] );
	}

	/**
	 * Register the Nodes and Event Logger appearance stylesheet. Opt-in: a page
	 * gets it by enqueuing the handle or naming it as a style dependency, so a
	 * plugin embedding one dashboard does not restyle the rest of wp-admin.
	 */
	public function register_ui_style(): void {
		$this->register_built_style(
			'newspack-nodes-ui',
			'ui',
			[ 'newspack-nodes-theme' ]
		);
	}

	/**
	 * Register the topology-canvas artwork and layout. Depends on the appearance
	 * sheet, so a page loading the graph gets both in the right cascade order,
	 * and on the skins' web fonts, which the console draws in.
	 */
	public function register_graph_style(): void {
		$this->register_built_style(
			'newspack-nodes-graph',
			'graph',
			[ 'newspack-nodes-ui', self::FONTS_HANDLE ]
		);
	}

	/**
	 * Register the one `@wordpress/dataviews` copy as a script and a style under
	 * `DATAVIEWS_HANDLE`. A bundle reading DataViews names the script in its
	 * manifest, and `enqueue_react_page()` enqueues the style beside it, since
	 * WordPress has no way for a script to pull in a stylesheet. An
	 * already-registered handle is left exactly as it is.
	 */
	public function register_dataviews(): void {
		if (
			! \function_exists( 'wp_register_script' )
			|| \wp_script_is( self::DATAVIEWS_HANDLE, 'registered' )
		) {
			return;
		}

		$dir = self::build_dir( 'dataviews' );
		$js  = "{$dir}/index.js";
		if ( ! \file_exists( $js ) ) {
			return;
		}

		[ $deps, $version ] = self::bundle_manifest( $dir, $js, \NEWSPACK_NODES_VERSION );
		\wp_register_script(
			self::DATAVIEWS_HANDLE,
			self::build_url( 'dataviews' ) . '/index.js',
			$deps,
			$version,
			true
		);
		$this->register_built_style( self::DATAVIEWS_HANDLE, 'dataviews', [ 'wp-components' ] );
	}

	/**
	 * Register one built stylesheet and its RTL replacement, versioned on the
	 * file's own content hash. Registers rather than enqueues, so a page opts in by
	 * naming the handle; an already-registered handle is left exactly as it is.
	 *
	 * @param string   $handle Style handle.
	 * @param string   $subdir Build subdirectory.
	 * @param string[] $deps   Style dependencies.
	 */
	private function register_built_style(
		string $handle,
		string $subdir,
		array $deps
	): void {
		if (
			! \function_exists( 'wp_register_style' )
			|| \wp_style_is( $handle, 'registered' )
		) {
			return;
		}

		$dir = self::build_dir( $subdir );
		$url = self::build_url( $subdir );
		$css = "{$dir}/index.css";
		if ( ! \file_exists( $css ) ) {
			return;
		}

		$version = self::css_cache_version( $css, \NEWSPACK_NODES_VERSION );
		\wp_register_style( $handle, "{$url}/index.css", $deps, $version );
		if ( \file_exists( "{$dir}/index-rtl.css" ) && \function_exists( 'wp_style_add_data' ) ) {
			\wp_style_add_data( $handle, 'rtl', 'replace' );
		}
	}

	/**
	 * Base-directory field: an absolute path whose placeholder is the effective
	 * default — the schema's, as the config files override it. Blank means "use
	 * that default", which is what makes the field resettable without a magic
	 * sentinel value.
	 */
	public static function base_directory_callback(): void {
		$value = \get_option( 'newspack_nodes_base_directory', '' );
		$html  = Settings_Renderer::directory(
			'base_directory',
			'newspack_nodes_base_directory',
			Core::as_string( $value ),
			Core::as_string( Config::blank_value( 'base_directory' ) ),
			\__( 'Base directory for logs, locks, and offsets.', 'newspack-nodes' ),
			self::reset_mark_name( 'base_directory' )
		);
		echo $html; // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- Settings_Renderer escapes every field.
	}

	/**
	 * Memcache servers field: a textarea of newline-separated `host:port` entries.
	 * The default list is both the placeholder and part of the description, since
	 * a placeholder alone vanishes the moment the operator types one server.
	 */
	public static function memcache_servers_callback(): void {
		$default_servers = Config::blank_value( 'memcache_servers' ) ?? [ '127.0.0.1:11211' ];
		if ( ! \is_array( $default_servers ) ) {
			$default_servers = [ '127.0.0.1:11211' ];
		}
		// Coerce each entry to string exactly as implode/esc_* already would.
		$default_servers = \array_map( static fn ( $server ): string => Core::as_string( $server ), $default_servers );
		// Stored as typed array shape; textarea joins entries with newlines.
		$value = \get_option( 'newspack_nodes_memcache_servers', [] );
		$value = Core::arr( $value );
		$value = \array_map( static fn ( $server ): string => Core::as_string( $server ), $value );
		$html  = Settings_Renderer::textarea(
			'memcache_servers',
			'newspack_nodes_memcache_servers',
			\implode( "\n", $value ),
			\implode( "\n", $default_servers ),
			\sprintf(
				/* translators: %s: comma-separated default server list. */
				\__( 'Memcache servers (one per line, format: host:port). Used for stats aggregation and SSE. Default: %s', 'newspack-nodes' ),
				\implode( ', ', $default_servers )
			),
			self::reset_mark_name( 'memcache_servers' )
		);
		echo $html; // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- Settings_Renderer escapes every field.
	}

	/**
	 * Log sources field: a textarea of newline-separated `name=/absolute/path`
	 * entries. These are additions to what `Log_Sources` already resolves — the
	 * built-in sources and the ones inferred from the active topologies — and both
	 * `/messages/stream`'s `sources:<name>` and `list_logs` read the combined set.
	 */
	public static function log_sources_callback(): void {
		$value = \get_option( 'newspack_nodes_log_sources', [] );
		$value = Core::arr( $value );
		$value = \array_map( static fn ( $entry ): string => Core::as_string( $entry ), $value );
		$html  = Settings_Renderer::textarea(
			'log_sources',
			'newspack_nodes_log_sources',
			\implode( "\n", $value ),
			'',
			\__( 'Extra log sources for the Log Viewer (one per line, format: name=/absolute/path). Built-ins and active-topology logs are always included.', 'newspack-nodes' ),
			self::reset_mark_name( 'log_sources' )
		);
		echo $html; // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- Settings_Renderer escapes every field.
	}

	/**
	 * Sessions backend field: a select of the backends, led by a blank choice
	 * naming the default it restores, because a stored copy of the default
	 * would shadow it.
	 */
	public static function sessions_backend_callback(): void {
		$default = Core::as_string( Config::blank_value( 'sessions_backend' ) );
		$html    = Settings_Renderer::select(
			'sessions_backend',
			'newspack_nodes_sessions_backend',
			Core::as_string( \get_option( 'newspack_nodes_sessions_backend', '' ) ),
			[
				/* translators: %s: the backend a blank setting resolves to. */
				'' => \sprintf( \__( 'Default (%s)', 'newspack-nodes' ), $default ),
			] + \array_combine( Command_Auth::SESSIONS_BACKENDS, Command_Auth::SESSIONS_BACKENDS ),
			\__( 'Where command sessions live: sqlite, a file on this host, or wpdb, a database table every web host shares. Changing it drops every open session; dashboards and MCP clients mint a new one.', 'newspack-nodes' ),
			self::reset_mark_name( 'sessions_backend' )
		);
		echo $html; // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- Settings_Renderer escapes every field.
	}

	/** Hidden-input name that flags $field for per-field reset (deleted on Save). */
	private static function reset_mark_name( string $field ): string {
		return Reset_Gate::mark_name( self::RESET_MARK_FIELD, self::OPTION_PREFIX . $field );
	}

	/**
	 * Read-only total-storage row: the disk ceiling the current geometry implies,
	 * as segment size × the effective hard cap × the on-disk log partitions.
	 *
	 * The hard cap is `max_segments`, or twice `num_segments` when it is left on
	 * automatic. Multiplying by the hard cap rather than the count target is what
	 * makes this the ceiling `Partition_Node::cleanup_segments()` enforces; the
	 * count target yields a number the fleet routinely exceeds.
	 *
	 * @throws \RuntimeException Through `Log_Discovery::on_disk()`, when the
	 *   runtime base directory will not resolve.
	 */
	public static function total_storage_callback(): void {
		$segment_size = \get_option( 'newspack_nodes_segment_size', '' );
		$num_segments = \get_option( 'newspack_nodes_num_segments', '' );
		$max_segments = \get_option( 'newspack_nodes_max_segments', '' );

		$segment_size = '' === $segment_size ? self::blank_int( 'segment_size', 64 * 1024 * 1024 ) : Core::as_int( $segment_size );
		$num_segments = '' === $num_segments ? self::blank_int( 'num_segments', 8 ) : Core::as_int( $num_segments );
		$max_segments = '' === $max_segments ? self::blank_int( 'max_segments', 0 ) : Core::as_int( $max_segments );
		$max_segments = \Newspack_Nodes\Partition_Node::derive_max_segments( $num_segments, $max_segments );

		// on_disk() is already per-partition; don't multiply by num_partitions.
		$num_log_dirs = \count( \Newspack_Nodes\Log_Discovery::on_disk() );
		$total_bytes  = $segment_size * $max_segments * $num_log_dirs;
		$total_mb     = \round( $total_bytes / ( 1024 * 1024 ) );
		$total_gb     = \round( $total_bytes / ( 1024 * 1024 * 1024 ), 2 );
		$segment_mb   = \round( $segment_size / ( 1024 * 1024 ) );

		if ( $total_gb >= 1 ) {
			$display = \sprintf( '%s MB (%s GB)', \number_format( $total_mb ), \number_format( $total_gb, 2 ) );
		} else {
			$display = \sprintf( '%s MB', \number_format( $total_mb ) );
		}
		?>
		<div id="total_storage_display" style="font-weight: 500; font-size: 14px; padding: 8px 0;">
			<?php echo \esc_html( $display ); ?>
		</div>
		<p class="description">
		<?php
		\printf(
			/* translators: 1: segment size in MB, 2: hard-cap segment count, 3: number of on-disk log partitions */
			\esc_html__( 'Calculated as: %1$s MB segment × %2$s hard-cap segments × %3$s log partitions', 'newspack-nodes' ),
			\esc_html( (string) $segment_mb ),
			\esc_html( (string) $max_segments ),
			\esc_html( (string) $num_log_dirs )
		);
		?>
		</p>
		<?php
	}

	/**
	 * What an int key reads with no option row (`Config::blank_value()`),
	 * coerced as `(int)` would, taking the fallback for null or a non-scalar.
	 *
	 * @param string $key      Unprefixed substrate config key.
	 * @param int    $fallback Value for a null or non-scalar entry.
	 * @return int The value this field renders as its placeholder.
	 */
	private static function blank_int( string $key, int $fallback ): int {
		return Core::as_int( Config::blank_value( $key ) ?? $fallback, $fallback );
	}

	/**
	 * Enqueue the per-field reset toggle on the server-rendered settings page,
	 * at head time, the `settings` bundle that skins the page, and the skins'
	 * web fonts. The toggle brings the appearance stylesheet with it; the React
	 * hosts get that sheet through their own bundles' style dependencies, and
	 * the skin bundle emits no stylesheet, so the page opts in here.
	 *
	 * @param string $hook `admin_enqueue_scripts` hook suffix, ignored; see
	 *                     enqueue_event_dashboards_assets().
	 */
	public function enqueue_settings_assets( string $hook = '' ): void {
		// phpcs:ignore WordPress.Security.NonceVerification.Recommended
		$page = isset( $_GET['page'] ) && \is_string( $_GET['page'] ) ? \sanitize_text_field( \wp_unslash( $_GET['page'] ) ) : '';
		if ( self::MENU_SLUG !== $page ) {
			return;
		}
		Field_Reset_Assets::enqueue();
		\wp_enqueue_style( self::FONTS_HANDLE );
		self::enqueue_react_page(
			[
				'handle'   => 'newspack-nodes-settings',
				'page'     => self::MENU_SLUG,
				'dir'      => self::build_dir( 'settings' ),
				'url'      => self::build_url( 'settings' ),
				'localize' => false,
			]
		);
	}

	/** Public URL of a build subdirectory; the constant is undefined off a WP runtime. */
	private static function build_url( string $subdir ): string {
		return ( \defined( 'NEWSPACK_NODES_URL' ) ? \NEWSPACK_NODES_URL : '' ) . 'build/' . $subdir;
	}

	/**
	 * Shared React-dashboard enqueue registrar.
	 *
	 * Performs ONLY the mechanics every dashboard enqueue site shares: the page
	 * gate, the `index.js` existence gate, manifest-versus-fallback deps and
	 * version, the CSS sidecar with its RTL activation, the
	 * `NewspackNodesData` localize, and the head script applying the stored
	 * skin before first paint, which a footer bundle would apply only after
	 * the page had painted in the default. Returns the script handle so a
	 * caller can layer per-tree extras — an inline script, a secondary bundle —
	 * on top. `localize` set to `false` localizes nothing, for a bundle that
	 * reads no `NewspackNodesData`.
	 *
	 * A missing `index.js` returns null rather than enqueueing: a plugin whose
	 * assets were never built then renders an empty mount div instead of a 404
	 * on every admin page load.
	 *
	 * @api Sibling plugins enqueue their own dashboards through this.
	 * @param array{handle:string, page:string|array<int,string>, dir:string, url:string,
	 *   localize?:array<string,mixed>|false, version_fallback?:string, style_deps?:array<int,string>} $args
	 *   Script handle, the `?page=` slug or slugs it may load on, the build
	 *   directory and its public URL, and optional localize extras, version
	 *   fallback and stylesheet dependencies.
	 * @return string|null Enqueued script handle, or null when nothing was enqueued.
	 * @throws \LogicException When the plugin is built but its head-skin entry is not.
	 * @throws \InvalidArgumentException When a localize extra is a non-string scalar.
	 * @throws \LogicException When the bundle reads DataViews and its handle is not registered.
	 */
	public static function enqueue_react_page( array $args ): ?string {
		if ( ! \function_exists( 'wp_enqueue_script' ) ) {
			return null;
		}

		// phpcs:ignore WordPress.Security.NonceVerification.Recommended
		$page  = isset( $_GET['page'] ) && \is_string( $_GET['page'] ) ? \sanitize_text_field( \wp_unslash( $_GET['page'] ) ) : '';
		$pages = (array) $args['page'];
		if ( ! \in_array( $page, $pages, true ) ) {
			return null;
		}

		$localize = $args['localize'] ?? [];
		$data     = false === $localize ? null : self::localize_data( $localize );
		$dir      = \rtrim( $args['dir'], '/' );
		$url     = \rtrim( $args['url'], '/' );
		$js_path = "{$dir}/index.js";
		if ( ! \file_exists( $js_path ) ) {
			return null;
		}

		$fallback           = $args['version_fallback'] ?? \NEWSPACK_NODES_VERSION;
		[ $deps, $version ] = self::bundle_manifest( $dir, $js_path, $fallback );
		self::enqueue_dataviews_for( $deps );

		self::enqueue_early_skin();
		$handle = $args['handle'];
		\wp_enqueue_script( $handle, "{$url}/index.js", $deps, $version, true );

		if ( \file_exists( "{$dir}/index.css" ) ) {
				// Canonical appearance also provides the token sheet.
			$style_deps    = $args['style_deps'] ?? [ 'wp-components', 'newspack-nodes-ui' ];
			$style_version = self::css_cache_version( "{$dir}/index.css", $version );
			\wp_enqueue_style( $handle, "{$url}/index.css", $style_deps, $style_version );
			if ( \file_exists( "{$dir}/index-rtl.css" ) && \function_exists( 'wp_style_add_data' ) ) {
				\wp_style_add_data( $handle, 'rtl', 'replace' );
			}
		}

		if ( null !== $data ) {
			\wp_localize_script( $handle, 'NewspackNodesData', $data );
		}

		return $handle;
	}

	/**
	 * Cache-bust a stylesheet on its OWN content hash rather than on the JS bundle
	 * hash or the plugin version. A SCSS-only rebuild leaves both of those
	 * unchanged, so a stylesheet keyed on either serves from cache behind a stale
	 * `?ver=` and only a hard refresh lands the change.
	 *
	 * Falls back to the caller's version when the file is unreadable, checked
	 * first so `md5_file()` never runs on an unreadable path and warns.
	 *
	 * @api Pyrobase, event-logger-nodes and nuclear-gyrobase version their own
	 *      stylesheets through this.
	 * @param string $css_path Filesystem path to the stylesheet.
	 * @param string $fallback Version to use when the file is unreadable.
	 * @return string Content hash, or the fallback.
	 */
	public static function css_cache_version( string $css_path, string $fallback ): string {
		if ( ! \is_readable( $css_path ) ) {
			return $fallback;
		}
		return \md5_file( $css_path ) ?: $fallback;
	}

	/**
	 * Enqueue the head script that puts the stored skin's `theme-<slug>` on
	 * `<html>` before first paint, registering it, source-less, the first time a
	 * page asks. Its body is the `early-skin` bundle the build emits from
	 * `src/shared/skinStore.ts`, inlined whole, so it reads the same store and
	 * the same exact slug list `theme.ts` does. An unbuilt plugin enqueues
	 * nothing, and `theme.ts` applies the skin at load; a built one missing the
	 * entry is a broken build, and throws.
	 *
	 * @throws \LogicException When the plugin is built but the entry is not.
	 */
	private static function enqueue_early_skin(): void {
		if ( ! \wp_script_is( self::EARLY_SKIN_HANDLE, 'registered' ) ) {
			$path = self::build_dir( 'early-skin' ) . '/index.js';
			$read = self::$read_early_skin ?? static fn ( string $file ): string|false => \is_readable( $file )
				// phpcs:ignore WordPressVIPMinimum.Performance.FetchingRemoteData.FileGetContentsUnknown -- this plugin's own build.
				? \file_get_contents( $file )
				: false;
			$body = $read( $path );
			if ( false === $body ) {
				if ( ! \is_dir( self::build_dir( '' ) ) ) {
					return;
				}
				throw new \LogicException( 'newspack-nodes-early-skin has no body: check that newspack-nodes was built with its build/early-skin/' );
			}
			\wp_register_script( self::EARLY_SKIN_HANDLE, false, [], \NEWSPACK_NODES_VERSION, [ 'in_footer' => false ] );
			\wp_add_inline_script( self::EARLY_SKIN_HANDLE, $body );
		}
		\wp_enqueue_script( self::EARLY_SKIN_HANDLE );
	}

	/** Filesystem path to a build subdirectory ('vault' → '{plugin}/build/vault'). */
	private static function build_dir( string $subdir ): string {
		return \NEWSPACK_NODES_DIR . 'build/' . $subdir;
	}

	/**
	 * Enqueue the DataViews script and its stylesheet for a bundle whose
	 * dependencies name `DATAVIEWS_HANDLE`. WordPress has no way for a script to
	 * pull in a stylesheet, and the station injects a lazy tab's script alone,
	 * so both go on the page here.
	 *
	 * @param list<string> $deps The bundle's script dependencies.
	 * @throws \LogicException When the bundle reads DataViews and the handle is
	 *   not registered, which WordPress would answer by dropping the bundle.
	 */
	private static function enqueue_dataviews_for( array $deps ): void {
		if ( ! \in_array( self::DATAVIEWS_HANDLE, $deps, true ) ) {
			return;
		}
		if ( ! \wp_script_is( self::DATAVIEWS_HANDLE, 'registered' ) ) {
			throw new \LogicException(
				self::DATAVIEWS_HANDLE . ' is not registered: enqueue the bundle on admin_enqueue_scripts after priority 3, where Admin::register_dataviews() runs, and check that newspack-nodes was built with its build/dataviews/'
			);
		}
		\wp_enqueue_script( self::DATAVIEWS_HANDLE );
		\wp_enqueue_style( self::DATAVIEWS_HANDLE );
	}

	/**
	 * Resolve a built bundle's script dependencies and cache-busting version.
	 *
	 * Reads the wp-scripts `index.asset.php` manifest when the build wrote one.
	 * Without it, falls back to the four `wp-*` globals every dashboard imports
	 * and to the bundle's mtime, so a hand-built or partially-built tree still
	 * loads with a version that changes when the file does.
	 *
	 * The ONE resolver behind both the eager enqueue and the lazy tab recipe: a
	 * second copy would let the two disagree on a version and serve one host a
	 * cached bundle the other had already busted.
	 *
	 * @param string $dir      Filesystem path to the build subdirectory.
	 * @param string $js_path  Path to the bundle's index.js.
	 * @param string $fallback Version when neither manifest nor mtime resolve.
	 * @return array{0:list<string>, 1:string} Dependencies, then version.
	 */
	private static function bundle_manifest( string $dir, string $js_path, string $fallback ): array {
		$asset_path = "{$dir}/index.asset.php";
		$asset      = \file_exists( $asset_path ) ? require $asset_path : null;
		if ( \is_array( $asset ) ) {
			$manifest_deps = \is_array( $asset['dependencies'] ?? null ) ? $asset['dependencies'] : [];
			return [
				\array_values( \array_filter( $manifest_deps, '\is_string' ) ),
				\is_string( $asset['version'] ?? null ) ? $asset['version'] : $fallback,
			];
		}
		return [
			[ 'wp-element', 'wp-components', 'wp-api-fetch', 'wp-i18n' ],
			(string) ( \filemtime( $js_path ) ?: $fallback ),
		];
	}

	/**
	 * The `NewspackNodesData` payload an enqueued bundle localizes: the shared
	 * `restUrl` and `nonce` under the per-bundle extras.
	 *
	 * A bundle may override either shared key, since the extras merge last. Both
	 * fall back to a literal outside a WordPress runtime so building the payload
	 * never fatals in a hermetic test harness.
	 *
	 * `wp_localize_script()` sends every top-level scalar as a string, so an
	 * extra that is a bool, int or float would reach the browser as `'1'`,
	 * `''` or `'7'`; it is refused. An array keeps its types.
	 *
	 * @param array<string,mixed> $localize Per-bundle extras (string keys).
	 * @return array<string,mixed> The payload localized as `NewspackNodesData`.
	 * @throws \InvalidArgumentException When an extra is a non-string scalar.
	 */
	private static function localize_data( array $localize ): array {
		foreach ( $localize as $key => $value ) {
			if ( \is_scalar( $value ) && ! \is_string( $value ) ) {
				throw new \InvalidArgumentException( \esc_html( "localize extra {$key} is " . \get_debug_type( $value ) . ', not a string or an array: wp_localize_script() would send it as a string' ) );
			}
		}
		$rest_url = \function_exists( 'rest_url' ) ? \rest_url() : '/wp-json/';
		$nonce    = \function_exists( 'wp_create_nonce' ) ? \wp_create_nonce( 'wp_rest' ) : '';
		return \array_merge(
			[
				'restUrl' => \esc_url_raw( $rest_url ),
				'nonce'   => $nonce,
			],
			$localize
		);
	}

	/**
	 * Register the skins' web fonts under `FONTS_HANDLE`, unversioned, since
	 * the font host answers the URL itself.
	 */
	public function register_fonts_style(): void {
		if (
			! \function_exists( 'wp_register_style' )
			|| \wp_style_is( self::FONTS_HANDLE, 'registered' )
		) {
			return;
		}
		\wp_register_style( self::FONTS_HANDLE, self::FONTS_URL, [], null );
	}

	/**
	 * Classes for scale chips on a weighted list, ranked once: keys rank by
	 * weight, the heaviest key lightest (step 1), and the ranks spread evenly
	 * onto 1..SCALE_CHIP_STEPS, `1 + round( rank x ( STEPS - 1 ) / ( count - 1 ) )`;
	 * a lone key takes step 1. Keys of equal weight share the lighter rank (the
	 * number of strictly heavier keys). A chip carries the theme class itself,
	 * so its `--np-*` tokens resolve with no wrapper scope.
	 *
	 * @api Pyrobase and nuclear-gyrobase rank their cron cadences through this.
	 * @param array<string,int|float> $weights Weight by key, every ranked key.
	 * @return array<string,string> Class attribute value by key.
	 */
	public static function scale_chip_classes( array $weights ): array {
		$count  = \count( $weights );
		$sorted = $weights;
		\arsort( $sorted );
		// One pass: a key's rank is its count of strictly heavier keys.
		$ranks = [];
		$rank  = 0;
		$seen  = 0;
		$last  = null;
		foreach ( $sorted as $key => $weight ) {
			if ( null !== $last && $weight < $last ) {
				$rank = $seen;
			}
			$ranks[ $key ] = $rank;
			$last          = $weight;
			++$seen;
		}
		$classes = [];
		foreach ( \array_keys( $weights ) as $key ) {
			$step            = 1 === $count ? 1 : 1 + (int) \round( $ranks[ $key ] * ( self::SCALE_CHIP_STEPS - 1 ) / ( $count - 1 ) );
			$classes[ $key ] = 'newspack-nodes-theme np-scale-chip--' . $step;
		}
		return $classes;
	}

	/**
	 * Render ONE fleet-alert notice: the count the `Alerts` evaluator returns and
	 * the worst severity among them, linked to Site Health for the detail.
	 *
	 * One summary rather than a notice per alert: `evaluate()` returns an entry per
	 * worker, per lagging consumer and per dead-lettering reader, so a fleet-wide
	 * problem yields a screenful. Shown only where the `?page=` slug begins
	 * `newspack-nodes`, and only to a user holding the MANAGE role;
	 * nothing renders when the fleet is clean.
	 *
	 * @throws \RuntimeException Through `Alerts::evaluate()`, when the runtime base
	 *   directory will not resolve.
	 */
	public function render_alert_notice(): void {
		if ( ! Capabilities::can( Capabilities::MANAGE ) ) {
			return;
		}
		// phpcs:ignore WordPress.Security.NonceVerification.Recommended
		$page = isset( $_GET['page'] ) && \is_string( $_GET['page'] ) ? \sanitize_text_field( \wp_unslash( $_GET['page'] ) ) : '';
		if ( ! \str_starts_with( $page, 'newspack-nodes' ) ) {
			return;
		}
		$alerts = \Newspack_Nodes\Alerts::evaluate();
		if ( empty( $alerts ) ) {
			return;
		}
		$worst = \Newspack_Nodes\Alerts::worst_severity( $alerts );
		$class = \Newspack_Nodes\Alerts::SEVERITY_CRITICAL === $worst ? 'notice-error' : 'notice-warning';
		$message = \sprintf(
			/* translators: 1: number of active fleet alerts, 2: worst severity (warning|critical). */
			\__( 'Newspack Nodes: %1$d fleet alert(s), worst severity %2$s.', 'newspack-nodes' ),
			\count( $alerts ),
			$worst
		);
		\printf(
			'<div class="notice %s"><p>%s <a href="%s">%s</a></p></div>',
			\esc_attr( $class ),
			\esc_html( $message ),
			\esc_url( \admin_url( 'site-health.php' ) ),
			\esc_html__( 'View fleet health', 'newspack-nodes' )
		);
	}

	/**
	 * Register the station as the top-level "Nodes" admin menu. The page it
	 * renders is the station's React mount div; Overview, the Console and every other
	 * tab arrive on it as tab bundles.
	 */
	public function register_topology_admin_page(): void {
		if ( ! Capabilities::can( Capabilities::MANAGE ) ) {
			return;
		}
		if ( ! \function_exists( 'add_menu_page' ) ) {
			return;
		}
		\add_menu_page(
			\__( 'Nodes Station', 'newspack-nodes' ),
			\__( 'Nodes', 'newspack-nodes' ),
			Capabilities::cap_for( Capabilities::MANAGE ),
			self::STATION_MENU_SLUG,
			[ $this, 'render_station_page' ],
			'dashicons-networking',
			81
		);
	}

	/**
	 * Register the event-dashboard admin pages, of which there are none: every
	 * event dashboard is a `host:'station'` tab on the top-level "Nodes"
	 * page. The body is the permission check and nothing after it, so this
	 * `admin_menu` callback — priority 11, running once the station menu exists —
	 * has no effect.
	 */
	public function register_event_dashboard_pages(): void {
		if ( ! Capabilities::can( Capabilities::MANAGE ) ) {
			return;
		}
	}

	/**
	 * Render the station mount element, the whole server-side output of the
	 * top-level "Nodes" landing page, after the anchor admin notices land on.
	 * Every tab on it comes from a bundle the `newspack_nodes/station_tab_bundles`
	 * filter contributed.
	 */
	public function render_station_page(): void {
		if ( ! Capabilities::can( Capabilities::MANAGE ) ) {
			\wp_die( \esc_html__( 'You do not have permission to access this page.', 'newspack-nodes' ) );
		}
		// Notices go after `.wp-header-end`; without one, inside the app.
		echo '<hr class="wp-header-end"><div id="newspack-nodes-station" class="newspack-nodes-station-page"></div>';
	}

	/**
	 * Register the server-rendered settings page as Settings → Nodes Runtime.
	 */
	public function add_admin_menu(): void {
		if ( ! Capabilities::can( Capabilities::MANAGE ) ) {
			return;
		}
		if ( ! \function_exists( 'add_options_page' ) ) {
			return;
		}
		\add_options_page(
			\__( 'Nodes Runtime Settings', 'newspack-nodes' ),
			\__( 'Nodes Runtime', 'newspack-nodes' ),
			Capabilities::cap_for( Capabilities::MANAGE ),
			self::MENU_SLUG,
			[ $this, 'render_settings_page' ]
		);
	}

	/**
	 * Render the settings page: the Settings-API form, plus a hidden form each for
	 * Reset to Defaults and Flush Caches.
	 *
	 * The wrap wears the three roots every dashboard does, the head script puts
	 * the stored skin on `<html>`, and the `settings` bundle runs
	 * `paintSkinGutters` on the wrap, so the printed form and the admin gutters
	 * take the skin without a second root.
	 *
	 * The two destructive actions post to `admin-post.php` rather than riding the
	 * settings form, because `options.php` would treat them as a save. Their
	 * buttons live in the settings form's submit row and submit the hidden form
	 * they belong to, so the page reads as one control panel.
	 */
	public function render_settings_page(): void {
		if ( ! Capabilities::can( Capabilities::MANAGE ) ) {
			\wp_die( \esc_html__( 'You do not have permission to access this page.', 'newspack-nodes' ) );
		}
		$reset_url = \function_exists( 'admin_url' )
			? \admin_url( 'admin-post.php' )
			: '/wp-admin/admin-post.php';
		?>
		<div class="wrap newspack-nodes-settings-wrap newspack-nodes-skin-root newspack-nodes-theme newspack-nodes-ui">
			<h1><?php \esc_html_e( 'Nodes Runtime Settings', 'newspack-nodes' ); ?></h1>
			<?php
			// phpcs:ignore WordPress.Security.NonceVerification.Recommended -- read-only notice flag.
			if ( isset( $_GET['flushed'] ) ) {
				echo '<div class="notice notice-success is-dismissible"><p>'
					. \esc_html__( 'Caches flushed; every live worker was asked to restart.', 'newspack-nodes' )
					. '</p></div>';
			}
			?>
			<form method="post" action="options.php">
				<?php
				\settings_fields( self::OPTIONS_GROUP );
				\do_settings_sections( self::SETTINGS_PAGE );
				?>
				<p class="submit">
					<?php \submit_button( \__( 'Save Settings', 'newspack-nodes' ), 'primary', 'submit', false ); ?>
					<span style="display:inline-block; margin-left: 10px;">
						<input type="button" class="button button-secondary"
							value="<?php \esc_attr_e( 'Reset to Defaults', 'newspack-nodes' ); ?>"
							onclick="if ( confirm( '<?php echo \esc_js( \__( 'Are you sure you want to reset all substrate settings to defaults? This cannot be undone.', 'newspack-nodes' ) ); ?>' ) ) { document.getElementById( 'newspack-nodes-reset-form' ).submit(); }" />
					</span>
					<?php // Flush posts its own form; submit it from this row. ?>
					<span style="display:inline-block; margin-left: 10px;">
						<input type="button" class="button button-secondary"
							value="<?php \esc_attr_e( 'Flush Caches', 'newspack-nodes' ); ?>"
							onclick="document.getElementById( 'newspack-nodes-flush-form' ).submit();" />
					</span>
				</p>
			</form>
			<form id="newspack-nodes-reset-form" method="post" action="<?php echo \esc_url( $reset_url ); ?>" style="display:none;">
				<input type="hidden" name="action" value="<?php echo \esc_attr( self::RESET_ACTION ); ?>">
				<?php \wp_nonce_field( self::RESET_ACTION, self::RESET_NONCE ); ?>
			</form>
			<form id="newspack-nodes-flush-form" method="post" action="<?php echo \esc_url( $reset_url ); ?>" style="display:none;">
				<input type="hidden" name="action" value="<?php echo \esc_attr( self::FLUSH_ACTION ); ?>">
				<?php \wp_nonce_field( self::FLUSH_ACTION, self::FLUSH_NONCE ); ?>
			</form>
			<?php
			// Extension plugins inject sections below the form.
			\do_action( 'newspack_nodes/settings_after_form' );
			?>
		</div>
		<?php
	}

	/**
	 * Rotate the install's cache salt — THE flush — which asks every live worker
	 * to restart.
	 *
	 * One rotation orphans every Newspack plugin's cached values at once and
	 * touches no co-tenant install sharing the server. None of the plugins
	 * keeps a salt of its own, deliberately: with three independent rotations,
	 * flushing one leaves the other two serving stale values. A restart that
	 * fails propagates after the rotation, in place of the success redirect.
	 *
	 * @throws \Throwable What resolving or flagging the fleet threw.
	 */
	public function handle_flush_cache(): void {
		// phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized
		$nonce = isset( $_POST[ self::FLUSH_NONCE ] ) && \is_string( $_POST[ self::FLUSH_NONCE ] ) ? \sanitize_text_field( \wp_unslash( $_POST[ self::FLUSH_NONCE ] ) ) : '';
		if ( '' === $nonce || ! \wp_verify_nonce( $nonce, self::FLUSH_ACTION ) ) {
			\wp_die( \esc_html__( 'Security check failed.', 'newspack-nodes' ) );
		}
		if ( ! Capabilities::can( Capabilities::MANAGE ) ) {
			\wp_die( \esc_html__( 'You do not have permission to perform this action.', 'newspack-nodes' ) );
		}

		Cache_Backend::rotate_salt();

		// options-general.php: MENU_SLUG is an add_options_page() submenu.
		\wp_safe_redirect(
			\add_query_arg(
				[
					'page'    => self::MENU_SLUG,
					'flushed' => '1',
				],
				\admin_url( 'options-general.php' )
			)
		);
		exit;
	}

	/**
	 * Reset every substrate setting to its default, verifying the nonce and the
	 * permission before it deletes anything.
	 *
	 * Deletes the option rows rather than writing defaults into them, so the field
	 * default in `Settings_Schema` — and any config-file override of it — is what
	 * the site reads afterwards. Only rows the schema names and the prefix matches
	 * are touched, so a co-tenant plugin's options survive.
	 */
	public function handle_reset_settings(): void {
		// phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized
		$nonce = isset( $_POST[ self::RESET_NONCE ] ) && \is_string( $_POST[ self::RESET_NONCE ] ) ? \sanitize_text_field( \wp_unslash( $_POST[ self::RESET_NONCE ] ) ) : '';
		if ( '' === $nonce || ! \wp_verify_nonce( $nonce, self::RESET_ACTION ) ) {
			\wp_die( \esc_html__( 'Security check failed.', 'newspack-nodes' ) );
		}
		if ( ! Capabilities::can( Capabilities::MANAGE ) ) {
			\wp_die( \esc_html__( 'You do not have permission to perform this action.', 'newspack-nodes' ) );
		}

		$options = Settings_Schema::get()->setting_option_names();
		foreach ( $options as $option ) {
			if ( \str_starts_with( $option, self::OPTION_PREFIX ) ) {
				\delete_option( $option );
			}
		}

		\wp_safe_redirect(
			\add_query_arg(
				[
					'page'  => self::MENU_SLUG,
					'reset' => '1',
				],
				\admin_url( 'options-general.php' )
			)
		);
		exit;
	}

	/**
	 * The admin page slugs, beyond the station, that mount the debug overlay — collected
	 * through the `newspack_nodes/overlay_pages` filter.
	 *
	 * A bundle contributing an overlay tab enqueues that tab on every slug listed
	 * here, so an overlay embedded by one plugin still shows another plugin's tab.
	 * Without the shared list each bundle would only reach the station and its own
	 * pages, and the tab set would differ per page for no reason a user could see.
	 *
	 * @api Sibling plugins read this to place their overlay tabs.
	 * @return string[] Deduplicated overlay-page slugs; non-strings are filtered out.
	 */
	public static function overlay_pages(): array {
		return \array_values( \array_unique( \array_filter(
			(array) \apply_filters( 'newspack_nodes/overlay_pages', [] ),
			'\is_string'
		) ) );
	}

	/**
	 * Render the read-only "Effective Configuration" table below the settings form,
	 * so an operator can see the value each setting resolves to once the
	 * config files and the option rows have both been applied.
	 *
	 * Hooked to `newspack_nodes/settings_after_form` and delegated to
	 * `Settings_Renderer`, which event-logger-nodes' settings page calls the same
	 * way: the panel is one implementation, not one per plugin.
	 */
	public function render_effective_config_section(): void {
		Settings_Renderer::render_effective_config_section( Settings_Schema::get(), self::OPTION_PREFIX, Config::load_config() );
	}

	/**
	 * Register every substrate option, its sanitizer, and the Storage, Remote and
	 * Alerting sections — all derived from the one `Settings_Schema` declaration.
	 *
	 * Also arms `Reset_Gate`, which deletes an option row when the field carries a
	 * reset mark or is saved blank. Deleting is what hands the field back to its
	 * code default; storing an empty string would shadow that default forever.
	 */
	public function register_settings(): void {
		$schema = Settings_Schema::get();
		$schema->register_options( self::OPTIONS_GROUP );

		Reset_Gate::register(
			self::RESET_MARK_FIELD,
			$schema->setting_option_names(),
			$schema->delete_on_blank_options()
		);

		$schema->register_sections_and_fields( self::SETTINGS_PAGE );
	}

	/**
	 * Sanitize a base-directory path: absolute, no null byte, no `..`, trailing
	 * slash stripped. Returns '' on any violation, which `Reset_Gate` reads as a
	 * blank save and turns into a delete, so a rejected path leaves the field on
	 * its config-file default rather than on a traversable one.
	 *
	 * @param mixed $value Input value.
	 * @return string The cleaned absolute path, or '' when it fails any rule.
	 */
	public static function sanitize_base_directory( $value ): string {
		if ( ! \is_string( $value ) ) {
			return '';
		}
		$value = \sanitize_text_field( $value );
		if ( \str_contains( $value, "\0" ) || \str_contains( $value, '..' ) ) {
			return '';
		}
		if ( '' === $value || '/' !== $value[0] ) {
			return '';
		}
		return \rtrim( $value, '/' );
	}

	/**
	 * Sanitize memcache servers from the newline-separated `host:port` textarea.
	 * Hostnames may carry underscores, which container DNS names routinely do.
	 *
	 * Stores the typed array shape, so the raw option overlay in
	 * `Config::load_config()` yields an array directly and its one consumer,
	 * `Bootstrap::init_memcached()`, can gate on `is_array()`. A line that fails
	 * the pattern is dropped rather than passed through, because one malformed
	 * entry would otherwise poison the whole server pool.
	 *
	 * @param mixed $value Newline-separated server list.
	 * @return array<int,string> Validated `host:port` entries, empty when every entry fails.
	 */
	public static function sanitize_memcache_servers( $value ): array {
		if ( ! \is_scalar( $value ) ) {
			return [];
		}
		$lines           = \explode( "\n", (string) $value );
		$sanitized_lines = [];
		foreach ( $lines as $line ) {
			$line = \trim( $line );
			if ( '' === $line ) {
				continue;
			}
			if ( \preg_match( '/^[a-zA-Z0-9._\-]+:\d{1,5}$/D', $line ) ) {
				$sanitized_lines[] = $line;
			}
		}
		return $sanitized_lines;
	}

	/**
	 * Sanitize log sources from the newline-separated `name=/absolute/path`
	 * textarea, validating each line through `Log_Sources::parse_entry()` — the
	 * same rule the registry reads them back with, so every line this accepts
	 * resolves later.
	 *
	 * Stores the typed array shape, so the raw option overlay in
	 * `Config::load_config()` yields an array directly, as memcache_servers does.
	 *
	 * @param mixed $value Newline-separated source list.
	 * @return array<int,string> Validated entries, empty when every entry fails.
	 */
	public static function sanitize_log_sources( $value ): array {
		if ( ! \is_scalar( $value ) ) {
			return [];
		}
		$sanitized_lines = [];
		foreach ( \explode( "\n", (string) $value ) as $line ) {
			$line = \trim( $line );
			if ( '' === $line || null === Log_Sources::parse_entry( $line ) ) {
				continue;
			}
			$sanitized_lines[] = $line;
		}
		return $sanitized_lines;
	}

	/**
	 * Sanitize the sessions backend: one of `Command_Auth::SESSIONS_BACKENDS`,
	 * else '', which `Reset_Gate` reads as a blank save and deletes, so the
	 * declared default stands.
	 *
	 * @param mixed $value Input value.
	 * @return string The backend, or ''.
	 */
	public static function sanitize_sessions_backend( $value ): string {
		return \is_string( $value ) && \in_array( $value, Command_Auth::SESSIONS_BACKENDS, true ) ? $value : '';
	}

	/** Intro paragraph for the Storage section. */
	public static function storage_section_callback(): void {
		echo '<p>' . \esc_html__( 'Configure log storage and memcache infrastructure. Changing storage layout (base directory, segment size, retention) restarts every worker.', 'newspack-nodes' ) . '</p>';
	}

	/** Intro paragraph for the Remote section. */
	public static function remote_settings_section_callback(): void {
		echo '<p>' . \esc_html__( 'Storage geometry pushed to remote spokes (may differ from hub settings). Blank fields use the config-file default.', 'newspack-nodes' ) . '</p>';
	}
	/** Intro paragraph for the Alerting section. */
	public static function alerting_section_callback(): void {
		echo '<p>' . \esc_html__( 'Thresholds for the fleet-health alerts (Site Health, admin notice, alert action). Read live each fleet sweep; no worker restart. Blank fields use the config-file default.', 'newspack-nodes' ) . '</p>';
	}

}
