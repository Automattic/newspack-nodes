<?php
/**
 * AdminTest: unit tests for the substrate WP-Settings-API admin surface.
 *
 * The WP-Settings-API / escaping / i18n stubs it drives are shared from
 * tests/bootstrap.php (function_exists-guarded, single source): the recorder
 * stubs record their arguments into globals — assertions read those globals to
 * verify the admin registered the right keys with the right callbacks. This
 * file feeds the right shape into `$GLOBALS['_wp_test_current_user_can']` and
 * `$GLOBALS['_wp_test_valid_nonces']`, which the auth/nonce stubs consult.
 */

// WP Settings-API / escaping / i18n stubs live in tests/bootstrap.php (shared,
// function_exists-guarded, single source). Per-file copies are forbidden.

namespace {
	// Substrate Admin class is normally required by the main plugin file's
	// `is_admin()` block; in tests `is_admin()` is undefined / falsey, so
	// require it here so this test can drive the class.
	require_once \dirname( __DIR__, 3 ) . '/includes/admin/class-admin.php';
}

// -- Test class -------------------------------------------------------------

namespace Newspack_Nodes\Tests\Unit\Admin {

use PHPUnit\Framework\Attributes\CoversClass;
use Newspack_Nodes\Admin\Admin;
use Newspack_Nodes\Config;
use Newspack_Nodes\Lock_Node;
use Newspack_Nodes\Tests\TestCase;
use Newspack_Nodes\Tests\Helpers\RedirectException;
use Newspack_Nodes\Tests\Helpers\Wp_Includes;
use Newspack_Nodes\Composition;

#[CoversClass( Admin::class )]
class AdminTest extends TestCase {

	private string $base_dir;

	protected function setUp(): void {
		parent::setUp();
		// Reset state.
		$GLOBALS['_registered_settings']         = [];
		$GLOBALS['_registered_sections']         = [];
		$GLOBALS['_registered_fields']           = [];
		$GLOBALS['_options_pages']               = [];
		$GLOBALS['_admin_menu_pages']            = [];
		$GLOBALS['_admin_submenu_pages']         = [];
		$GLOBALS['_enqueued_scripts']            = [];
		$GLOBALS['_enqueued_styles']             = [];
		$GLOBALS['_registered_styles']           = [];
		$GLOBALS['_wp_register_style_calls']     = [];
		$GLOBALS['_localized_scripts']           = [];
		$GLOBALS['_style_data']                  = [];
		$GLOBALS['_wp_options']                  = [];
		$GLOBALS['_wp_actions']                  = [];
		$GLOBALS['_wp_action_registrations']     = [];
		$GLOBALS['_wp_test_current_user_can']    = [ 'manage_options' => true ];
		$GLOBALS['_wp_test_current_user_login']  = '';
		$GLOBALS['_last_redirect']               = null;
		// Sanitize $_GET so the page-gated enqueue methods aren't influenced by
		// a previous test that left a page= behind.
		$_GET = [];

		// Pre-seed the runtime bootstrap's nonce table so the Admin's
		// wp_verify_nonce() call accepts the test's nonce. Tests build the
		// posted nonce via the valid_nonce() helper.
		$GLOBALS['_wp_test_valid_nonces'] = [
			Admin::RESET_ACTION => 'nonce_' . Admin::RESET_ACTION,
		];

		// Use /tmp directly to dodge realpath/symlink mismatches on hosts whose
		// sys_get_temp_dir() returns a symlinked path (e.g. macOS /var → /private/var).
		// Config::ensure_path() requires realpath() to match the input exactly.
		$this->base_dir = (string) \realpath( \sys_get_temp_dir() ) . '/newspack-nodes-admin-test-' . \uniqid();
		\mkdir( $this->base_dir, 0755, true );

		$this->use_base_dir( $this->base_dir );
	}

	protected function tearDown(): void {
		\delete_option( 'newspack_nodes_topologies' );
		( new \ReflectionProperty( Composition::class, 'declarations' ) )->setValue( null, null );
		Config::reset();
		// Clear any registry leakage from tests that registered stock dirs;
		// the next test starts with an empty registry.
		if ( \class_exists( '\\Newspack_Nodes\\Topology_Registry' ) ) {
			\Newspack_Nodes\Topology_Registry::reset();
		}
		$this->rmdir_recursive( $this->base_dir );
		parent::tearDown();
	}

	/**
	 * Build a valid nonce matching the bootstrap's wp_verify_nonce stub.
	 */
	private function valid_nonce(): string {
		return $GLOBALS['_wp_test_valid_nonces'][ Admin::RESET_ACTION ];
	}

	// ---- register_settings ------------------------------------------------

	public function test_register_setting_calls_for_each_option(): void {
		$admin = new Admin();
		$admin->register_settings();

		$expected = [
			'newspack_nodes_base_directory',
			'newspack_nodes_num_partitions',
			'newspack_nodes_min_segments',
			'newspack_nodes_num_segments',
			'newspack_nodes_max_segments',
			'newspack_nodes_segment_size',
			'newspack_nodes_min_lifetime',
			'newspack_nodes_lifetime',
			'newspack_nodes_memcache_servers',
		];
		foreach ( $expected as $option ) {
			$this->assertArrayHasKey( $option, $GLOBALS['_registered_settings'], "missing option: $option" );
			$this->assertSame(
				Admin::OPTIONS_GROUP,
				$GLOBALS['_registered_settings'][ $option ]['group'],
				"option $option must be registered under the substrate group"
			);
			$this->assertArrayHasKey(
				'sanitize_callback',
				$GLOBALS['_registered_settings'][ $option ]['args'],
				"option $option must have a sanitize_callback"
			);
		}
	}

	public function test_register_settings_sanitizes_every_int_option_through_its_own_field(): void {
		$admin = new Admin();
		$admin->register_settings();

		$int_options = [
			'newspack_nodes_num_partitions',
			'newspack_nodes_min_segments',
			'newspack_nodes_num_segments',
			'newspack_nodes_max_segments',
			'newspack_nodes_segment_size',
			'newspack_nodes_min_lifetime',
			'newspack_nodes_lifetime',
		];
		foreach ( $int_options as $option ) {
			$cb = $GLOBALS['_registered_settings'][ $option ]['args']['sanitize_callback'];
			$this->assertIsCallable( $cb );
			// Empty stays empty — a blank means "use the file default".
			$this->assertSame( '', \call_user_func( $cb, '' ) );
			$this->assertSame( '', \call_user_func( $cb, null ) );
		}
	}

	/**
	 * The save path must enforce the SAME bounds the `settings` command does, so
	 * 4177 partitions is refused on both.
	 */
	public function test_register_settings_clamps_an_int_option_to_its_declared_bounds(): void {
		( new Admin() )->register_settings();

		$cb = $GLOBALS['_registered_settings']['newspack_nodes_num_partitions']['args']['sanitize_callback'];

		$this->assertSame( 8, \call_user_func( $cb, '4177' ), 'above max must clamp to the declared max' );
		$this->assertSame( 1, \call_user_func( $cb, '0' ), 'below min must clamp to the declared min' );
		$this->assertSame( 1, \call_user_func( $cb, '-9' ) );
		$this->assertSame( 7, \call_user_func( $cb, '7' ), 'an in-range value passes through' );
	}

	public function test_register_settings_clamps_the_remote_options_from_the_same_declaration(): void {
		( new Admin() )->register_settings();

		$cb = $GLOBALS['_registered_settings']['newspack_nodes_remote_segment_size']['args']['sanitize_callback'];

		$this->assertSame( 1048576, \call_user_func( $cb, '4177' ) );
		$this->assertSame( 4294967296, \call_user_func( $cb, (string) ( 5 * 1024 * 1024 * 1024 ) ) );
		$this->assertSame( 3145728, \call_user_func( $cb, '3145728' ) );
		$this->assertSame( '', \call_user_func( $cb, '' ) );
		$this->assertSame( '', \call_user_func( $cb, null ) );

		$cap = $GLOBALS['_registered_settings']['newspack_nodes_remote_max_segments']['args']['sanitize_callback'];
		// The hard cap keeps its own band (0 = auto, up to 64), not the count target's.
		$this->assertSame( 0, \call_user_func( $cap, '0' ) );
		$this->assertSame( 64, \call_user_func( $cap, '4177' ) );
		$this->assertSame( 21, \call_user_func( $cap, '21' ) );
	}

	public function test_register_settings_rejects_non_numeric_input_for_an_int_option(): void {
		( new Admin() )->register_settings();

		$cb = $GLOBALS['_registered_settings']['newspack_nodes_segment_size']['args']['sanitize_callback'];

		// Junk falls back to the file default rather than storing a coerced 0.
		$this->assertSame( '', \call_user_func( $cb, 'not-a-number' ) );
		$this->assertSame( '', \call_user_func( $cb, [ 4177 ] ) );
	}

	public function test_sanitize_memcache_servers_strips_invalid_entries(): void {
		$admin = new Admin();
		$admin->register_settings();

		$cb = $GLOBALS['_registered_settings']['newspack_nodes_memcache_servers']['args']['sanitize_callback'];
		$this->assertIsArray( $cb );
		$this->assertSame( 'sanitize_memcache_servers', $cb[1] );

		// Valid: host:port (incl. underscore for Docker container names). Stored as the typed array shape.
		$this->assertSame( [ '127.0.0.1:11211', 'mem-cache_1:11211' ], \call_user_func( $cb, "127.0.0.1:11211\nmem-cache_1:11211" ) );

		// Invalid lines silently dropped; valid ones survive.
		$this->assertSame( [ '127.0.0.1:11211' ], \call_user_func( $cb, "127.0.0.1:11211\nbogus_no_port\nhost:notaport" ) );

		// All-invalid input → empty array.
		$this->assertSame( [], \call_user_func( $cb, "no-port-here\nalso-bad" ) );

		// Empty / null → empty array.
		$this->assertSame( [], \call_user_func( $cb, '' ) );
		$this->assertSame( [], \call_user_func( $cb, null ) );

		// Memcache servers must NOT be autoloaded (extended option).
		$this->assertFalse( $GLOBALS['_registered_settings']['newspack_nodes_memcache_servers']['args']['autoload'] );
	}

	public function test_sanitize_log_sources_keeps_valid_and_drops_invalid_lines(): void {
		$admin = new Admin();
		$admin->register_settings();

		$cb = $GLOBALS['_registered_settings']['newspack_nodes_log_sources']['args']['sanitize_callback'];
		$this->assertIsArray( $cb );
		$this->assertSame( 'sanitize_log_sources', $cb[1] );

		// Valid `name=/absolute/path` lines survive as the typed array shape.
		$this->assertSame(
			[ 'gyro=/var/log/gyro-8841.log', 'nuclear=/var/log/importers-22.log' ],
			\call_user_func( $cb, "gyro=/var/log/gyro-8841.log\nnuclear=/var/log/importers-22.log" )
		);

		// Invalid lines silently dropped; valid ones survive.
		$this->assertSame(
			[ 'keeper=/var/log/keeper-4471.log' ],
			\call_user_func(
				$cb,
				"keeper=/var/log/keeper-4471.log\nnoequals\nBad Name=/x/y.log\nrel=not/absolute\ndots=/a/../b.log"
			)
		);

		// Empty / null → empty array.
		$this->assertSame( [], \call_user_func( $cb, '' ) );
		$this->assertSame( [], \call_user_func( $cb, null ) );

		// Extended option — not autoloaded.
		$this->assertFalse( $GLOBALS['_registered_settings']['newspack_nodes_log_sources']['args']['autoload'] );
	}

	public function test_log_sources_callback_renders_textarea_with_saved_value(): void {
		\update_option( 'newspack_nodes_log_sources', [ 'gyro=/var/log/gyro-8841.log' ] );
		$admin = new Admin();

		\ob_start();
		$admin->log_sources_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( '<textarea', $html );
		$this->assertStringContainsString( 'name="newspack_nodes_log_sources"', $html );
		$this->assertStringContainsString( 'id="log_sources"', $html );
		$this->assertStringContainsString( 'gyro=/var/log/gyro-8841.log', $html );
		$this->assertStringContainsString( 'one per line', $html );
		$this->assertStringContainsString( 'data-nn-reset="newspack_nodes_reset[newspack_nodes_log_sources]"', $html );
	}

	public function test_sanitize_sessions_backend_keeps_a_backend_and_blanks_anything_else(): void {
		$admin = new Admin();
		$admin->register_settings();

		$cb = $GLOBALS['_registered_settings']['newspack_nodes_sessions_backend']['args']['sanitize_callback'];
		$this->assertSame( 'wpdb', \call_user_func( $cb, 'wpdb' ) );
		$this->assertSame( 'sqlite', \call_user_func( $cb, 'sqlite' ) );
		$this->assertSame( '', \call_user_func( $cb, 'memcache' ), 'blank hands the row to Reset_Gate' );
		$this->assertSame( '', \call_user_func( $cb, 'WPDB' ) );
		$this->assertSame( '', \call_user_func( $cb, [ 'wpdb' ] ) );
	}

	public function test_sessions_backend_callback_renders_a_select_naming_the_default_and_the_cost(): void {
		\update_option( 'newspack_nodes_sessions_backend', 'wpdb' );

		\ob_start();
		Admin::sessions_backend_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( '<select id="sessions_backend" name="newspack_nodes_sessions_backend">', $html );
		$this->assertStringContainsString( '<option value="">Default (sqlite)</option>', $html );
		$this->assertStringContainsString( '<option value="wpdb" selected="selected">wpdb</option>', $html );
		$this->assertStringContainsString( 'drops every open session', $html );
		$this->assertStringContainsString( 'data-nn-reset="newspack_nodes_reset[newspack_nodes_sessions_backend]"', $html );
	}

	public function test_register_settings_base_directory_rejects_relative_and_traversal(): void {
		$admin = new Admin();
		$admin->register_settings();

		$cb = $GLOBALS['_registered_settings']['newspack_nodes_base_directory']['args']['sanitize_callback'];
		$this->assertIsCallable( $cb );

		$this->assertSame( '/var/log/foo', \call_user_func( $cb, '/var/log/foo/' ) ); // trailing slash trimmed
		$this->assertSame( '', \call_user_func( $cb, 'relative/path' ) ); // not absolute
		$this->assertSame( '', \call_user_func( $cb, '/etc/../foo' ) );   // traversal
		$this->assertSame( '', \call_user_func( $cb, "with\0null" ) );    // null byte
		$this->assertSame( '', \call_user_func( $cb, '' ) );              // empty
	}

	public function test_register_settings_adds_general_and_storage_sections(): void {
		$admin = new Admin();
		$admin->register_settings();

		$this->assertArrayHasKey( 'newspack_nodes_storage_section', $GLOBALS['_registered_sections'] );

		// Fields populated under the right page.
		foreach ( [ 'num_partitions', 'min_segments', 'num_segments', 'max_segments', 'segment_size', 'min_lifetime', 'lifetime', 'total_storage', 'base_directory', 'memcache_servers' ] as $field ) {
			$this->assertArrayHasKey( $field, $GLOBALS['_registered_fields'], "field $field not registered" );
			$this->assertSame( Admin::SETTINGS_PAGE, $GLOBALS['_registered_fields'][ $field ]['page'] );
		}
	}

	public function test_register_settings_registers_remote_settings_options(): void {
		$admin = new Admin();
		$admin->register_settings();

		foreach ( [
			'newspack_nodes_remote_num_segments',
			'newspack_nodes_remote_segment_size',
			'newspack_nodes_remote_min_lifetime',
			'newspack_nodes_remote_max_segments',
		] as $option ) {
			$this->assertArrayHasKey( $option, $GLOBALS['_registered_settings'], "missing option: $option" );
			// Bounded ints register as integers; they declared `string` while three
			// sibling ints declared `integer` — one kind of field, two answers.
			$this->assertSame( 'integer', $GLOBALS['_registered_settings'][ $option ]['args']['type'] );
		}
	}

	public function test_register_settings_registers_remote_settings_section(): void {
		$admin = new Admin();
		$admin->register_settings();

		$this->assertArrayHasKey( 'newspack_nodes_remote_section', $GLOBALS['_registered_sections'] );
		foreach ( [ 'remote_num_segments', 'remote_segment_size', 'remote_min_lifetime', 'remote_max_segments' ] as $field ) {
			$this->assertArrayHasKey( $field, $GLOBALS['_registered_fields'], "field $field not registered" );
			$this->assertSame( Admin::SETTINGS_PAGE, $GLOBALS['_registered_fields'][ $field ]['page'] );
		}
	}

	public function test_register_settings_does_not_render_topologies_checkboxes(): void {
		// The Topology Manager's active toggle is the sole activation UI; the
		// settings page renders no topologies field and no section for one.
		$admin = new Admin();
		$admin->register_settings();

		$this->assertArrayNotHasKey( 'topologies', $GLOBALS['_registered_fields'], 'topologies must not be a settings field' );
		$this->assertArrayNotHasKey( 'newspack_nodes_topologies_section', $GLOBALS['_registered_sections'], 'topologies section must not be registered' );
	}

	public function test_admin_has_no_topologies_render_callbacks(): void {
		// The checkbox renderer and its section header are deleted — the toggle
		// is the only activation UI.
		$this->assertFalse( \method_exists( Admin::class, 'topologies_callback' ) );
		$this->assertFalse( \method_exists( Admin::class, 'topologies_section_callback' ) );
	}

	// ---- handle_reset_settings -------------------------------------------

	public function test_handle_reset_settings_rejects_missing_nonce(): void {
		$_POST = [];
		$admin = new Admin();
		$this->expectException( \RuntimeException::class );
		$this->expectExceptionMessage( 'Security check failed' );
		$admin->handle_reset_settings();
	}

	public function test_handle_reset_settings_rejects_invalid_nonce(): void {
		$_POST = [ Admin::RESET_NONCE => 'wrong_value' ];
		$admin = new Admin();
		$this->expectException( \RuntimeException::class );
		$this->expectExceptionMessage( 'Security check failed' );
		$admin->handle_reset_settings();
	}

	public function test_handle_reset_settings_rejects_unauthorized_user(): void {
		$_POST                                                  = [ Admin::RESET_NONCE => $this->valid_nonce() ];
		$GLOBALS['_wp_test_current_user_can']['manage_options'] = false;
		$admin                                                  = new Admin();
		$this->expectException( \RuntimeException::class );
		$this->expectExceptionMessage( 'You do not have permission' );
		$admin->handle_reset_settings();
	}

	public function test_handle_reset_settings_clears_substrate_options_only(): void {
		$_POST = [ Admin::RESET_NONCE => $this->valid_nonce() ];

		// Seed substrate + unrelated options.
		\update_option( 'newspack_nodes_num_partitions', 8 );
		\update_option( 'unrelated_option', 'survives' );
		\update_option( 'newspack_event_logger_nodes_enable_logging', 1 );

		$admin = new Admin();
		try {
			$admin->handle_reset_settings();
			$this->fail( 'expected RedirectException from wp_safe_redirect()' );
		} catch ( RedirectException $e ) {
			// Expected — the handler completes via redirect.
		}

		$this->assertFalse( \get_option( 'newspack_nodes_num_partitions' ) );
		$this->assertSame( 'survives', \get_option( 'unrelated_option' ) ); // unrelated options untouched
		// Application options are NOT touched by substrate reset.
		$this->assertSame( 1, \get_option( 'newspack_event_logger_nodes_enable_logging' ) );
		$this->assertNotNull( $GLOBALS['_last_redirect'] );
		$this->assertStringContainsString( Admin::MENU_SLUG, $GLOBALS['_last_redirect'] );
		$this->assertStringContainsString( 'reset=1', $GLOBALS['_last_redirect'] );
	}

	public function test_handle_reset_settings_preserves_topologies(): void {
		// Reset clears the UI-exposed settings, but `topologies` is overlay-only
		// (managed by the Topology Manager / activate commands), so it is NOT in the
		// reset set: a settings reset must leave the active set intact.
		$_POST = [ Admin::RESET_NONCE => $this->valid_nonce() ];
		\update_option( 'newspack_nodes_topologies', [ 'combined' ] );

		$admin = new Admin();
		try {
			$admin->handle_reset_settings();
			$this->fail( 'expected RedirectException' );
		} catch ( RedirectException $e ) {
			// Expected.
		}

		$this->assertSame( [ 'combined' ], \get_option( 'newspack_nodes_topologies' ), 'reset must NOT touch the active topology set' );
	}

	// ---- handle_flush_cache ----------------------------------------------

	public function test_handle_flush_cache_redirects_to_the_page_it_is_registered_on(): void {
		// MENU_SLUG is registered with add_options_page, so the page lives at
		// options-general.php; admin.php?page=newspack-nodes is a WP error screen.
		$GLOBALS['_wp_test_valid_nonces'][ Admin::FLUSH_ACTION ] = 'nonce_' . Admin::FLUSH_ACTION;
		$_POST = [ Admin::FLUSH_NONCE => 'nonce_' . Admin::FLUSH_ACTION ];

		try {
			( new Admin() )->handle_flush_cache();
			$this->fail( 'expected RedirectException from wp_safe_redirect()' );
		} catch ( RedirectException $e ) {
			// Expected — the handler completes via redirect.
		}

		$redirect = (string) $GLOBALS['_last_redirect'];
		$this->assertStringContainsString( 'options-general.php', $redirect );
		$this->assertStringContainsString( 'page=' . Admin::MENU_SLUG, $redirect );
		$this->assertStringContainsString( 'flushed=1', $redirect );
	}

	public function test_handle_flush_cache_raises_a_failed_worker_restart_after_the_rotation(): void {
		$GLOBALS['_wp_test_valid_nonces'][ Admin::FLUSH_ACTION ] = 'nonce_' . Admin::FLUSH_ACTION;
		$_POST = [ Admin::FLUSH_NONCE => 'nonce_' . Admin::FLUSH_ACTION ];
		$exploded = new \RuntimeException( 'flush provider exploded-5237' );
		\add_filter( 'newspack_nodes/topologies', static function () use ( $exploded ): array {
			throw $exploded;
		} );
		\Newspack_Nodes\Config::reset();
		\update_option( 'newspack_nodes_cache_salt', 'kea-salt-5237' );
		\Newspack_Nodes\Cache_Backend::$salt = null;
		$salt                                 = \get_option( 'newspack_nodes_cache_salt' );

		$caught = null;
		try {
			( new Admin() )->handle_flush_cache();
		} catch ( \Throwable $e ) {
			$caught = $e;
		}

		$this->assertSame( $exploded, $caught, 'the restart failure surfaces instead of the success redirect' );
		$this->assertNotSame( $salt, \get_option( 'newspack_nodes_cache_salt' ), 'the salt still rotated' );
	}

	public function test_the_settings_page_says_a_flush_asked_every_worker_to_restart(): void {
		$_GET = [ 'flushed' => '1' ];
		\ob_start();
		try {
			( new Admin() )->render_settings_page();
		} finally {
			$html = (string) \ob_get_clean();
			$_GET = [];
		}
		$this->assertStringContainsString( 'Caches flushed; every live worker was asked to restart.', $html );
	}

	public function test_the_settings_page_says_nothing_of_a_flush_that_did_not_happen(): void {
		\ob_start();
		( new Admin() )->render_settings_page();
		$this->assertStringNotContainsString( 'Caches flushed', (string) \ob_get_clean() );
	}

	public function test_handle_flush_cache_rejects_an_unauthorized_user(): void {
		$GLOBALS['_wp_test_valid_nonces'][ Admin::FLUSH_ACTION ]  = 'nonce_' . Admin::FLUSH_ACTION;
		$_POST                                                    = [ Admin::FLUSH_NONCE => 'nonce_' . Admin::FLUSH_ACTION ];
		$GLOBALS['_wp_test_current_user_can']['manage_options']   = false;

		$this->expectException( \RuntimeException::class );
		$this->expectExceptionMessage( 'You do not have permission' );
		( new Admin() )->handle_flush_cache();
	}

	/**
	 * One wp-admin request that writes $option through $hook, then ends.
	 *
	 * @param string $option Full option name.
	 * @param string $hook   The option action WordPress fires for the write.
	 */
	private function save_in_admin( string $option, string $hook = 'updated_option' ): void {
		new Admin();
		\do_action( $hook, $option );
		\do_action( 'shutdown' );
	}

	// ---- worker restart on save -----------------------------------------

	public function test_a_save_no_op_for_unrelated_option(): void {
		$this->save_in_admin( 'completely_unrelated_option' );

		// No lock dir created — nothing happened.
		$this->assertFalse( \is_dir( $this->base_dir . '/locks' ) );
	}

	public function test_a_save_no_op_for_application_option(): void {
		// Application-prefixed options are not the substrate Admin's
		// concern; it must early-return on prefix mismatch.
		$this->prepare_lock_dir( 'request-workers', 0 );
		$this->save_in_admin( 'newspack_event_logger_nodes_log_events' );

		$this->assertFalse( \file_exists( $this->base_dir . '/locks/request-workers.p0.lock.d/restart' ) );
	}

	public function test_a_save_no_op_for_no_restart_options(): void {
		// num_partitions restarts NOTHING — even with a live
		// topology present that the classification would otherwise resolve
		// against. The fleet refreshes config each loop; touching a worker
		// here would be a correctness bug.
		$this->register_fixture_topologies();
		$this->prepare_lock_dir( 'combined', 0 );

		$this->save_in_admin( 'newspack_nodes_num_partitions' );

		$this->assertFileDoesNotExist( "{$this->base_dir}/locks/combined.p0.lock.d/" . Lock_Node::RESTART_FLAG );
	}

	public function test_saving_a_restartless_setting_still_asks_every_worker_to_re_read(): void {
		// num_partitions restarts nothing, and a running worker's option cache is
		// frozen at boot — so with no reload signal the new value waits out a
		// whole ~595s worker lifetime instead of the next 15s window.
		$this->register_fixture_topologies();
		$this->prepare_lock_dir( 'combined', 0 );
		$this->prepare_lock_dir( 'aggregator', 0 );

		$this->save_in_admin( 'newspack_nodes_num_partitions' );

		$this->assertFileExists( "{$this->base_dir}/locks/combined.p0.lock.d/" . Lock_Node::RELOAD_FLAG );
		$this->assertFileExists( "{$this->base_dir}/locks/aggregator.p0.lock.d/" . Lock_Node::RELOAD_FLAG );
		$this->assertFileDoesNotExist( "{$this->base_dir}/locks/combined.p0.lock.d/" . Lock_Node::RESTART_FLAG, 're-read, never recycle' );
	}

	public function test_a_save_memcache_servers_restarts_all_live_topologies(): void {
		// memcache_servers is 'all' → every active topology restarts (the
		// Memcached handle lives in every long-lived worker process).
		$this->register_fixture_topologies();
		$this->prepare_lock_dir( 'combined', 0 );
		$this->prepare_lock_dir( 'aggregator', 0 );

		$this->save_in_admin( 'newspack_nodes_memcache_servers' );

		$this->assertFileExists( "{$this->base_dir}/locks/combined.p0.lock.d/" . Lock_Node::RESTART_FLAG );
		$this->assertFileExists( "{$this->base_dir}/locks/aggregator.p0.lock.d/" . Lock_Node::RESTART_FLAG );
	}

	public function test_a_save_iterates_all_partitions(): void {
		// The 'multipart' fixture declares num_partitions=3 → every partition
		// lock dir of a consuming topology is flagged.
		$this->register_fixture_topologies();
		for ( $p = 0; $p < 3; $p++ ) {
			$this->prepare_lock_dir( 'multipart', $p );
		}

		$this->save_in_admin( 'newspack_nodes_memcache_servers' );

		for ( $p = 0; $p < 3; $p++ ) {
			$this->assertFileExists( "{$this->base_dir}/locks/multipart.p{$p}.lock.d/" . Lock_Node::RESTART_FLAG );
		}
	}

	public function test_saving_max_segments_restarts_live_topologies_not_phantom_groups(): void {
		// Storage geometry classifies for the Partition node type. The fixture
		// 'combined' topology has a Partition; the phantom 'request-workers'
		// worker-group label does not match any live topology and must NOT be
		// touched.
		$this->register_fixture_topologies();
		$this->prepare_lock_dir( 'combined', 0 );
		$this->prepare_lock_dir( 'request-workers', 0 );

		$this->save_in_admin( 'newspack_nodes_max_segments' );

		$this->assertFileExists( "{$this->base_dir}/locks/combined.p0.lock.d/" . Lock_Node::RESTART_FLAG );
		$this->assertFileDoesNotExist( "{$this->base_dir}/locks/request-workers.p0.lock.d/" . Lock_Node::RESTART_FLAG );
	}

	public function test_resetting_max_segments_restarts_its_topologies(): void {
		// A reset deletes the row, which fires deleted_option, not updated_option.
		$this->register_fixture_topologies();
		$this->prepare_lock_dir( 'combined', 0 );

		$this->save_in_admin( 'newspack_nodes_max_segments', 'deleted_option' );

		$this->assertFileExists( "{$this->base_dir}/locks/combined.p0.lock.d/" . Lock_Node::RESTART_FLAG );
	}

	public function test_a_save_all_restarts_every_live_topology(): void {
		// base_directory is 'all' → every active topology restarts.
		$this->register_fixture_topologies();
		$this->prepare_lock_dir( 'combined', 0 );
		$this->prepare_lock_dir( 'aggregator', 0 );

		$this->save_in_admin( 'newspack_nodes_base_directory' );

		$this->assertFileExists( "{$this->base_dir}/locks/combined.p0.lock.d/" . Lock_Node::RESTART_FLAG );
		$this->assertFileExists( "{$this->base_dir}/locks/aggregator.p0.lock.d/" . Lock_Node::RESTART_FLAG );
	}

	public function test_a_save_no_op_when_no_live_topology_consumes(): void {
		// remote_* fields classify [] → nothing restarts even with a live topology.
		$this->register_fixture_topologies();
		$this->prepare_lock_dir( 'combined', 0 );

		$this->save_in_admin( 'newspack_nodes_remote_max_segments' );

		$this->assertFileDoesNotExist( "{$this->base_dir}/locks/combined.p0.lock.d/" . Lock_Node::RESTART_FLAG );
	}

	/**
	 * A save signals after its response has gone, so it reports rather than
	 * raises: every readable topology still takes its flag, and each
	 * unresolved one is a stderr line naming the setting.
	 */
	public function test_saving_a_setting_with_an_unresolved_topology_reports_it_and_flags_the_rest(): void {
		$this->register_fixture_topologies();
		$GLOBALS['_wp_options']['newspack_nodes_topologies'][] = 'heron-9933';
		Config::reset();
		$this->prepare_lock_dir( 'combined', 0 );
		$lines = $this->capture_stderr();

		$this->save_in_admin( 'newspack_nodes_max_segments' );

		$this->assertFileExists( "{$this->base_dir}/locks/combined.p0.lock.d/" . Lock_Node::RESTART_FLAG );
		$reported = self::stderr_lines( $lines, 'heron-9933' );
		$this->assertCount( 1, $reported );
		$this->assertStringStartsWith( "settings: max_segments: unknown topology 'heron-9933': it does not resolve to a .tsl file (", $reported[0] );
	}

	/**
	 * options.php redirects after the save, so a stderr line alone never
	 * reaches the operator who saved: the failure waits for their next admin
	 * page as a notice, escaped, one per cause.
	 */
	public function test_saving_a_setting_the_fleet_never_hears_of_leaves_a_notice(): void {
		$this->register_fixture_topologies();
		$GLOBALS['_wp_options']['newspack_nodes_topologies'][] = 'heron-9936';
		Config::reset();
		$GLOBALS['_wp_test_current_user_id'] = 5521;

		$this->save_in_admin( 'newspack_nodes_max_segments' );

		\ob_start();
		\do_action( 'admin_notices' );
		$html = (string) \ob_get_clean();
		$this->assertSame( 1, \substr_count( $html, 'notice-error' ) );
		$this->assertStringContainsString( 'Changed max_segments, but the running workers were not told', $html );
		$this->assertStringContainsString( 'unknown topology &#039;heron-9936&#039;', $html );
	}

	// ---- render_settings_page --------------------------------------------

	public function test_render_settings_page_outputs_settings_fields_markup(): void {
		$admin = new Admin();
		$admin->register_settings();

		\ob_start();
		$admin->render_settings_page();
		$html = \ob_get_clean();

		// Settings-API plumbing rendered.
		$this->assertStringContainsString( 'option_page', $html );
		$this->assertStringContainsString( Admin::OPTIONS_GROUP, $html );
		$this->assertStringContainsString( 'do_settings_sections:' . Admin::SETTINGS_PAGE, $html );

		// Reset form is wired.
		$this->assertStringContainsString( Admin::RESET_ACTION, $html );
		$this->assertStringContainsString( Admin::RESET_NONCE, $html );

		// Submit + reset buttons present.
		$this->assertStringContainsString( '<input type="submit"', $html );
	}

	public function test_render_settings_page_wears_the_skinned_ui_provider_contract(): void {
		$admin = new Admin();
		$admin->register_settings();

		\ob_start();
		$admin->render_settings_page();
		$html = \ob_get_clean();

		$this->assertStringContainsString(
			'<div class="wrap newspack-nodes-settings-wrap newspack-nodes-skin-root newspack-nodes-theme newspack-nodes-ui">',
			$html
		);
		// One skin root, the wrap itself, which opens straight onto the title.
		$this->assertSame( 1, \substr_count( $html, 'newspack-nodes-skin-root' ) );
		$this->assertMatchesRegularExpression( '/newspack-nodes-ui">\s*<h1>/', $html );
		$this->assertStringNotContainsString( 'topology-app', $html );
	}

	public function test_render_settings_page_blocks_unauthorized_user(): void {
		$GLOBALS['_wp_test_current_user_can']['manage_options'] = false;
		$admin                                                  = new Admin();
		$this->expectException( \RuntimeException::class );
		$this->expectExceptionMessage( 'You do not have permission' );
		$admin->render_settings_page();
	}

	public function test_add_admin_menu_registers_options_page(): void {
		$admin = new Admin();
		$admin->add_admin_menu();
		$this->assertArrayHasKey( Admin::MENU_SLUG, $GLOBALS['_options_pages'] );
		$this->assertSame( 'manage_options', $GLOBALS['_options_pages'][ Admin::MENU_SLUG ]['capability'] );
	}

	public function test_add_admin_menu_skips_unauthorized_user(): void {
		$GLOBALS['_wp_test_current_user_can']['manage_options'] = false;
		$admin                                                  = new Admin();
		$admin->add_admin_menu();
		$this->assertArrayNotHasKey( Admin::MENU_SLUG, $GLOBALS['_options_pages'] );
	}

	// ---- section callbacks -----------------------------------------------

public function test_storage_section_callback_outputs_paragraph(): void {
		$admin = new Admin();

		\ob_start();
		$admin->storage_section_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( '<p>', $html );
		$this->assertStringContainsString( 'log storage', $html );
	}

	// ---- base_directory_callback (render_directory_field) ----------------

	public function test_base_directory_callback_renders_text_input_with_default_placeholder(): void {
		// No option saved → placeholder shows the default; value is empty.
		$admin = new Admin();

		\ob_start();
		$admin->base_directory_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( 'type="text"', $html );
		$this->assertStringContainsString( 'name="newspack_nodes_base_directory"', $html );
		$this->assertStringContainsString( 'id="base_directory"', $html );
		$this->assertStringContainsString( 'value=""', $html );
		// Default-placeholder + reset button + description block + class="regular-text code".
		$this->assertStringContainsString( 'class="regular-text code"', $html );
		$this->assertStringContainsString( 'placeholder="', $html );
		$this->assertStringContainsString( 'Base directory for logs', $html );
		// Per-field reset toggle: wrapper carries the marker name, button is the toggle.
		$this->assertStringContainsString( 'data-nn-reset="newspack_nodes_reset[newspack_nodes_base_directory]"', $html );
		$this->assertStringContainsString( 'data-nn-reset-toggle', $html );
	}

	public function test_base_directory_callback_renders_saved_value(): void {
		\update_option( 'newspack_nodes_base_directory', '/var/log/foo' );
		$admin = new Admin();

		\ob_start();
		$admin->base_directory_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( 'value="/var/log/foo"', $html );
	}

	public function test_the_dead_letter_threshold_renders_with_no_record_ceiling(): void {
		\ob_start();
		( new Admin() )->alert_deadletter_threshold_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( 'name="newspack_nodes_alert_deadletter_threshold"', $html );
		$this->assertStringContainsString( 'min="0"', $html );
		$this->assertStringContainsString( 'max="' . \PHP_INT_MAX . '"', $html );
	}

	// ---- num_partitions_callback (render_number_field, max=8 → small-text) --

	public function test_num_partitions_callback_renders_number_input_with_bounds(): void {
		$admin = new Admin();

		\ob_start();
		$admin->num_partitions_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( 'type="number"', $html );
		$this->assertStringContainsString( 'name="newspack_nodes_num_partitions"', $html );
		$this->assertStringContainsString( 'id="num_partitions"', $html );
		$this->assertStringContainsString( 'min="1"', $html );
		$this->assertStringContainsString( 'max="8"', $html );
		// max <= 999 → small-text input class.
		$this->assertStringContainsString( 'class="small-text"', $html );
		// Per-field reset toggle.
		$this->assertStringContainsString( 'data-nn-reset="newspack_nodes_reset[newspack_nodes_num_partitions]"', $html );
		$this->assertStringContainsString( 'data-nn-reset-toggle', $html );
		// No saved option → empty value, default in placeholder.
		$this->assertStringContainsString( 'value=""', $html );
	}

	public function test_num_partitions_callback_renders_saved_value_when_not_default(): void {
		// Save a value different from the default (1) — should render that value, not empty.
		\update_option( 'newspack_nodes_num_partitions', 4 );
		$admin = new Admin();

		\ob_start();
		$admin->num_partitions_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( 'value="4"', $html );
	}

	public function test_num_partitions_callback_blanks_value_when_equals_default(): void {
		// Saving a value equal to the default also blanks the input (uses placeholder).
		\update_option( 'newspack_nodes_num_partitions', 1 );
		$admin = new Admin();

		\ob_start();
		$admin->num_partitions_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( 'value=""', $html );
	}

	// ---- min_segments_callback (max=32 → small-text) ---------------------

	public function test_min_segments_callback_renders_number_input_with_bounds(): void {
		$admin = new Admin();

		\ob_start();
		$admin->min_segments_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( 'type="number"', $html );
		$this->assertStringContainsString( 'name="newspack_nodes_min_segments"', $html );
		$this->assertStringContainsString( 'id="min_segments"', $html );
		$this->assertStringContainsString( 'min="2"', $html );
		$this->assertStringContainsString( 'max="32"', $html );
		// max <= 999.
		$this->assertStringContainsString( 'class="small-text"', $html );
	}

	// ---- num_segments_callback (count target, max=32 → small-text) -------

	public function test_num_segments_callback_renders_number_input_with_bounds(): void {
		$admin = new Admin();

		\ob_start();
		$admin->num_segments_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( 'type="number"', $html );
		$this->assertStringContainsString( 'name="newspack_nodes_num_segments"', $html );
		$this->assertStringContainsString( 'id="num_segments"', $html );
		$this->assertStringContainsString( 'min="2"', $html );
		$this->assertStringContainsString( 'max="32"', $html );
		// max <= 999.
		$this->assertStringContainsString( 'class="small-text"', $html );
	}

	// ---- max_segments_callback (hard cap, 0=auto..64 → small-text) -------

	public function test_max_segments_callback_renders_number_input_with_bounds(): void {
		$admin = new Admin();

		\ob_start();
		$admin->max_segments_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( 'type="number"', $html );
		$this->assertStringContainsString( 'name="newspack_nodes_max_segments"', $html );
		$this->assertStringContainsString( 'id="max_segments"', $html );
		$this->assertStringContainsString( 'min="0"', $html );
		$this->assertStringContainsString( 'max="64"', $html );
		// max <= 999.
		$this->assertStringContainsString( 'class="small-text"', $html );
	}

	// ---- segment_size_callback (max=536870912 → regular-text) ------------

	public function test_segment_size_callback_renders_number_input_with_bounds(): void {
		$admin = new Admin();

		\ob_start();
		$admin->segment_size_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( 'type="number"', $html );
		$this->assertStringContainsString( 'name="newspack_nodes_segment_size"', $html );
		$this->assertStringContainsString( 'min="1048576"', $html );
		$this->assertStringContainsString( 'max="4294967296"', $html );
		// max > 999 → regular-text branch.
		$this->assertStringContainsString( 'class="regular-text"', $html );
	}

	// ---- min_lifetime_callback (max=604800 → regular-text) ---------------

	public function test_min_lifetime_callback_renders_number_input_with_bounds(): void {
		$admin = new Admin();

		\ob_start();
		$admin->min_lifetime_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( 'type="number"', $html );
		$this->assertStringContainsString( 'name="newspack_nodes_min_lifetime"', $html );
		$this->assertStringContainsString( 'min="0"', $html );
		$this->assertStringContainsString( 'max="604800"', $html );
		// max > 999 → regular-text branch.
		$this->assertStringContainsString( 'class="regular-text"', $html );
	}

	// ---- lifetime_callback (max=604800 → regular-text) -------------------

	public function test_lifetime_callback_renders_number_input_with_bounds(): void {
		$admin = new Admin();

		\ob_start();
		$admin->lifetime_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( 'type="number"', $html );
		$this->assertStringContainsString( 'name="newspack_nodes_lifetime"', $html );
		$this->assertStringContainsString( 'min="0"', $html );
		$this->assertStringContainsString( 'max="604800"', $html );
		// max > 999 → regular-text branch.
		$this->assertStringContainsString( 'class="regular-text"', $html );
	}

	/**
	 * A following field's placeholder is what a blank save yields: the followed
	 * key's effective value, option included, never the files' value.
	 */
	public function test_lifetime_placeholder_is_the_effective_min_lifetime(): void {
		$this->use_base_dir( $this->base_dir, [ 'min_lifetime' => 7200 ] );
		\update_option( 'newspack_nodes_min_lifetime', 5400 );
		Config::reset();

		try {
			\ob_start();
			( new Admin() )->lifetime_callback();
			$html = (string) \ob_get_clean();
		} finally {
			\delete_option( 'newspack_nodes_min_lifetime' );
		}

		$this->assertStringContainsString( 'placeholder="5400"', $html );
		$this->assertStringContainsString( 'Blank follows Min Lifetime.', $html );
	}

	/** A file that sets lifetime explicitly is the placeholder, and the blank follows nothing. */
	public function test_lifetime_placeholder_is_the_file_value_a_file_sets(): void {
		$this->use_base_dir( $this->base_dir, [ 'min_lifetime' => 7200, 'lifetime' => 900 ] );
		\update_option( 'newspack_nodes_min_lifetime', 5400 );
		Config::reset();

		try {
			\ob_start();
			( new Admin() )->lifetime_callback();
			$html = (string) \ob_get_clean();
		} finally {
			\delete_option( 'newspack_nodes_min_lifetime' );
		}

		$this->assertStringContainsString( 'placeholder="900"', $html );
		$this->assertStringNotContainsString( 'Blank follows', $html );
	}

	// ---- remote_* sanitizers ---------------------------------------------

	public function test_the_remote_bounds_come_from_the_field_not_a_hand_written_method(): void {
		// Schema derives the remote bounds from the Field, so a hand-written
		// sanitize_remote_* method would be a second definition.
		foreach ( [ 'num_segments', 'min_segments', 'max_segments', 'segment_size', 'min_lifetime', 'lifetime' ] as $axis ) {
			$this->assertFalse(
				\method_exists( Admin::class, "sanitize_remote_{$axis}" ),
				"sanitize_remote_{$axis} duplicates its Field's declared bounds"
			);
		}
		$this->assertFalse( \method_exists( Admin::class, 'sanitize_int_or_empty' ) );
	}

	public function test_registered_remote_sanitizers_clamp_each_axis_to_its_own_band(): void {
		( new Admin() )->register_settings();
		$sanitizer = static fn ( string $option ): callable =>
			$GLOBALS['_registered_settings'][ $option ]['args']['sanitize_callback'];

		$count = $sanitizer( 'newspack_nodes_remote_num_segments' );
		$this->assertSame( 2, \call_user_func( $count, '1' ) );
		$this->assertSame( 16, \call_user_func( $count, '4177' ) );
		$this->assertSame( 9, \call_user_func( $count, '9' ) );

		$lifetime = $sanitizer( 'newspack_nodes_remote_min_lifetime' );
		$this->assertSame( 0, \call_user_func( $lifetime, '0' ) );
		$this->assertSame( 4177, \call_user_func( $lifetime, '4177' ) );
		$this->assertSame( 604800, \call_user_func( $lifetime, '999999999' ) );
	}

	// ---- remote_* section + field callbacks ------------------------------

	public function test_remote_settings_section_callback_describes_geometry(): void {
		\ob_start();
		Admin::remote_settings_section_callback();
		$out = \ob_get_clean();
		$this->assertStringContainsString( '<p>', $out );
		$this->assertStringContainsString( 'remote spokes', $out );
	}

	public function test_remote_num_segments_callback_renders_number_input(): void {
		\ob_start();
		Admin::remote_num_segments_callback();
		$out = \ob_get_clean();
		$this->assertStringContainsString( 'name="newspack_nodes_remote_num_segments"', $out );
		$this->assertStringContainsString( 'type="number"', $out );
		$this->assertStringContainsString( 'min="2"', $out );
		$this->assertStringContainsString( 'max="16"', $out );
		$this->assertStringContainsString( 'data-nn-reset="newspack_nodes_reset[newspack_nodes_remote_num_segments]"', $out );
		$this->assertStringContainsString( 'data-nn-reset-toggle', $out );
	}

	public function test_remote_num_segments_callback_shows_value_when_overridden(): void {
		// 5 is distinct from any config default (2 or 8), so a default-echo
		// regression can't render it as a placeholder and still pass.
		\update_option( 'newspack_nodes_remote_num_segments', 5 );
		\ob_start();
		Admin::remote_num_segments_callback();
		$out = \ob_get_clean();
		$this->assertStringContainsString( 'value="5"', $out );
	}

	public function test_remote_max_segments_callback_renders_hard_cap_number_input(): void {
		\ob_start();
		Admin::remote_max_segments_callback();
		$out = \ob_get_clean();
		$this->assertStringContainsString( 'name="newspack_nodes_remote_max_segments"', $out );
		$this->assertStringContainsString( 'type="number"', $out );
		$this->assertStringContainsString( 'min="0"', $out );
		$this->assertStringContainsString( 'max="64"', $out );
		$this->assertStringContainsString( 'data-nn-reset="newspack_nodes_reset[newspack_nodes_remote_max_segments]"', $out );
		$this->assertStringContainsString( 'data-nn-reset-toggle', $out );
	}

	public function test_remote_max_segments_callback_shows_value_when_overridden(): void {
		// 21 is distinct from the count band (2-16) and the 0 default, so a
		// wrong-callback wiring can't render it and still pass.
		\update_option( 'newspack_nodes_remote_max_segments', 21 );
		\ob_start();
		Admin::remote_max_segments_callback();
		$out = \ob_get_clean();
		$this->assertStringContainsString( 'value="21"', $out );
	}

	public function test_remote_segment_size_callback_renders_number_input(): void {
		\ob_start();
		Admin::remote_segment_size_callback();
		$out = \ob_get_clean();
		$this->assertStringContainsString( 'name="newspack_nodes_remote_segment_size"', $out );
		$this->assertStringContainsString( 'min="' . ( 1024 * 1024 ) . '"', $out );
		$this->assertStringContainsString( 'max="' . ( 4 * 1024 * 1024 * 1024 ) . '"', $out );
	}

	public function test_remote_min_lifetime_callback_renders_number_input(): void {
		\ob_start();
		Admin::remote_min_lifetime_callback();
		$out = \ob_get_clean();
		$this->assertStringContainsString( 'name="newspack_nodes_remote_min_lifetime"', $out );
		$this->assertStringContainsString( 'min="0"', $out );
		$this->assertStringContainsString( 'max="604800"', $out );
	}

	// ---- memcache_servers_callback ---------------------------------------

	public function test_memcache_servers_callback_renders_textarea_with_placeholder(): void {
		// No saved option — textarea is empty, placeholder reflects the configured defaults
		// loaded from the installed config file (env-specific: dev container uses
		// memcache1:11211, vanilla install would use 127.0.0.1:11211). Don't pin the
		// exact host — pin the shape and the source-of-truth (Config::blank_value).
		$admin = new Admin();

		\ob_start();
		$admin->memcache_servers_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( '<textarea', $html );
		$this->assertStringContainsString( 'name="newspack_nodes_memcache_servers"', $html );
		$this->assertStringContainsString( 'id="memcache_servers"', $html );
		$this->assertStringContainsString( 'class="regular-text code"', $html );

		// Placeholder must match what Config returns as default.
		$expected = (string) ( \Newspack_Nodes\Config::blank_value( 'memcache_servers' )[0] ?? '127.0.0.1:11211' );
		$this->assertStringContainsString( 'placeholder="' . $expected . '"', $html );

		$this->assertStringContainsString( 'one per line', $html );
		// Empty textarea body.
		$this->assertMatchesRegularExpression( '/<textarea[^>]*><\/textarea>/', $html );
		// Per-field reset toggle.
		$this->assertStringContainsString( 'data-nn-reset="newspack_nodes_reset[newspack_nodes_memcache_servers]"', $html );
		$this->assertStringContainsString( 'data-nn-reset-toggle', $html );
	}

	public function test_memcache_servers_callback_renders_saved_value(): void {
		// Stored as the typed array shape; the textarea joins entries with newlines.
		\update_option( 'newspack_nodes_memcache_servers', [ '10.0.0.1:11211', '10.0.0.2:11211' ] );
		$admin = new Admin();

		\ob_start();
		$admin->memcache_servers_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( "10.0.0.1:11211\n10.0.0.2:11211", $html );
	}

	// ---- total_storage_callback ------------------------------------------

	public function test_total_storage_callback_renders_storage_display(): void {
		// No options saved — uses defaults from config.
		$admin = new Admin();

		\ob_start();
		$admin->total_storage_callback();
		$html = \ob_get_clean();

		$this->assertStringContainsString( 'id="total_storage_display"', $html );
		$this->assertStringContainsString( 'MB', $html );
		// Calculated-as caption.
		$this->assertStringContainsString( 'Calculated as', $html );
		// Description references the segment-MB and segments/log-partitions breakdown.
		$this->assertStringContainsString( 'segment ', $html );
		$this->assertStringContainsString( 'segments', $html );
		$this->assertStringContainsString( 'log partitions', $html );
	}

	public function test_total_storage_callback_counts_logs_from_disk(): void {
		// The dir-count factor reads from `Log_Discovery::on_disk()`, which
		// returns concrete per-partition dirs. Seed five so the breakdown shows
		// `× 5 log partitions`.
		foreach ( [ 'a.p0', 'b.p0', 'c.p0', 'd.p0', 'e.p0' ] as $name ) {
			\mkdir( "{$this->base_dir}/logs/{$name}", 0755, true );
		}
		\Newspack_Nodes\Log_Discovery::reset();

		$admin = new Admin();

		\ob_start();
		$admin->total_storage_callback();
		$html = \ob_get_clean();

		$this->assertMatchesRegularExpression( '/×\s*5\s*log partitions/u', $html );
	}

	public function test_total_storage_callback_does_not_double_count_partitions(): void {
		// `Log_Discovery::on_disk()` returns CONCRETE per-partition dir
		// names, so the partition dimension is already in the dir count. The
		// estimate must be segment_size × the hard cap × dir_count — NOT
		// multiplied by num_partitions a second time. num_segments=3 < the hard
		// cap (4), so the hard cap is the ceiling the estimate multiplies by.
		\update_option( 'newspack_nodes_segment_size', 10 * 1024 * 1024 );
		\update_option( 'newspack_nodes_num_segments', 3 );
		\update_option( 'newspack_nodes_max_segments', 4 );
		\update_option( 'newspack_nodes_num_partitions', 4 );
		foreach ( [ 'firehose.p0', 'firehose.p1', 'firehose.p2' ] as $name ) {
			\mkdir( "{$this->base_dir}/logs/{$name}", 0755, true );
		}
		\Newspack_Nodes\Log_Discovery::reset();

		$admin = new Admin();

		\ob_start();
		$admin->total_storage_callback();
		$html = \ob_get_clean();

		// 10 MB × 4 segments × 3 dirs = 120 MB. Multiplying by num_partitions
		// (4) a second time would give 480 MB.
		$this->assertStringContainsString( '120 MB', $html );
		$this->assertStringNotContainsString( '480 MB', $html );
	}

	public function test_total_storage_callback_shows_gb_when_total_over_one_gigabyte(): void {
		// Force a large enough total: 64MB segment × 4 hard-cap segments × 4 on-disk dirs = 1 GB.
		\update_option( 'newspack_nodes_segment_size', 64 * 1024 * 1024 );
		\update_option( 'newspack_nodes_num_segments', 3 );
		\update_option( 'newspack_nodes_max_segments', 4 );
		foreach ( [ 'firehose.p0', 'firehose.p1', 'jobs.p0', 'jobs.p1' ] as $name ) {
			\mkdir( "{$this->base_dir}/logs/{$name}", 0755, true );
		}
		\Newspack_Nodes\Log_Discovery::reset();

		$admin = new Admin();

		\ob_start();
		$admin->total_storage_callback();
		$html = \ob_get_clean();

		// "X MB (Y GB)" form when ≥ 1 GB.
		$this->assertMatchesRegularExpression( '/\(\s*\d[\d,.]*\s*GB\s*\)/u', $html );
	}

	public function test_total_storage_callback_treats_absent_options_as_defaults(): void {
		// ABSENT options fall back to config defaults (presence-based override:
		// only a deleted/never-stored row uses the file default).
		\delete_option( 'newspack_nodes_segment_size' );
		\delete_option( 'newspack_nodes_max_segments' );
		\delete_option( 'newspack_nodes_num_partitions' );

		$admin = new Admin();

		\ob_start();
		$admin->total_storage_callback();
		$html = \ob_get_clean();

		// Should render without error and contain a numeric MB value.
		$this->assertMatchesRegularExpression( '/[\d,]+\s*MB/u', $html );
	}

	// ---- blank text-like saves delete the row (presence-based config) --------

	public function test_blank_text_like_option_save_deletes_row_instead_of_storing_empty(): void {
		// A blank submission for a text-like key means "use the file default",
		// which under presence-based Config means DELETE the row — not store ''
		// (which would override the default and, for base_directory, fatal).
		$admin = new Admin();
		$admin->register_settings();
		$GLOBALS['_wp_options']['newspack_nodes_base_directory'] = '/old/path';

		$result = \apply_filters(
			'pre_update_option_newspack_nodes_base_directory',
			'',
			'/old/path',
			'newspack_nodes_base_directory'
		);

		$this->assertArrayNotHasKey(
			'newspack_nodes_base_directory',
			$GLOBALS['_wp_options'],
			'blank save must delete the row so the file default resurfaces'
		);
		$this->assertSame( '/old/path', $result, 'returns old value so update_option skips the write' );
	}

	public function test_blank_memcache_textarea_save_deletes_row(): void {
		// A blank memcache textarea
		// must delete the row (file default wins), NOT store [] (which nulls the
		// shared handle).
		$admin = new Admin();
		$admin->register_settings();
		$GLOBALS['_wp_options']['newspack_nodes_memcache_servers'] = [ 'host:11211' ];

		$result = \apply_filters(
			'pre_update_option_newspack_nodes_memcache_servers',
			[],
			[ 'host:11211' ],
			'newspack_nodes_memcache_servers'
		);

		$this->assertArrayNotHasKey( 'newspack_nodes_memcache_servers', $GLOBALS['_wp_options'] );
		$this->assertSame( [ 'host:11211' ], $result );
	}

	public function test_nonblank_text_like_option_save_passes_through(): void {
		$admin = new Admin();
		$admin->register_settings();
		$GLOBALS['_wp_options']['newspack_nodes_segment_size'] = '999';

		$result = \apply_filters(
			'pre_update_option_newspack_nodes_segment_size',
			'12345',
			'999',
			'newspack_nodes_segment_size'
		);

		$this->assertSame( '12345', $result, 'a real value must persist' );
	}

	public function test_topologies_is_outside_the_reset_gate(): void {
		// Overlay-only: topologies has no `pre_update_option_*` reset-gate filter,
		// so neither a blank save nor a per-field reset mark can delete the active
		// set — only the Topology Manager / activate commands write it.
		$admin = new Admin();
		$admin->register_settings();
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'combined' ];
		$_POST[ Admin::RESET_MARK_FIELD ]                    = [ 'newspack_nodes_topologies' => '1' ];

		try {
			$result = \apply_filters(
				'pre_update_option_newspack_nodes_topologies',
				[ 'combined' ],
				[ 'combined' ],
				'newspack_nodes_topologies'
			);
			$this->assertArrayHasKey( 'newspack_nodes_topologies', $GLOBALS['_wp_options'], 'overlay-only field must not be reset-gated' );
			$this->assertSame( [ 'combined' ], $result );
		} finally {
			unset( $_POST[ Admin::RESET_MARK_FIELD ] );
		}
	}

	public function test_reset_marked_text_field_is_deleted_even_when_value_nonblank(): void {
		// Reset wins over a non-blank submitted value (toggle marked, field not
		// yet cleared on the server side).
		$admin = new Admin();
		$admin->register_settings();
		$GLOBALS['_wp_options']['newspack_nodes_base_directory'] = '/old';
		$_POST[ Admin::RESET_MARK_FIELD ]                       = [ 'newspack_nodes_base_directory' => '1' ];

		try {
			$result = \apply_filters(
				'pre_update_option_newspack_nodes_base_directory',
				'/some/typed/value',
				'/old',
				'newspack_nodes_base_directory'
			);
			$this->assertArrayNotHasKey( 'newspack_nodes_base_directory', $GLOBALS['_wp_options'] );
			$this->assertSame( '/old', $result );
		} finally {
			unset( $_POST[ Admin::RESET_MARK_FIELD ] );
		}
	}

	// ---- worker restart on save (configuration-error path) --------------

	public function test_a_save_reports_an_unconfigurable_base_dir(): void {
		// Force Config::get_base_directory() to throw by writing a config file
		// whose `base_directory` contains a null byte — Config::ensure_path()
		// rejects these immediately. The option row is already written, so the
		// log must say that the workers never heard of it, and the save page
		// survives.
		$conf = $this->base_dir . '/bad-base-dir.php';
		\file_put_contents( $conf, "<?php\nreturn [ 'base_directory' => \"/tmp/has\\0null\" ];\n" );
		\putenv( 'LOCAL_NEWSPACK_NODES_CONF=' . $conf );
		Config::reset();
		$lines = $this->capture_stderr();

		$this->save_in_admin( 'newspack_nodes_base_directory' );

		$this->assertCount( 1, self::stderr_lines( $lines, 'settings: base_directory: ' ), 'the failure is one line naming the setting' );
	}

	// ---- topologies: overlay-only, never a settings-form option -----------

	public function test_register_settings_does_not_register_topologies_as_a_settings_option(): void {
		// The active-topologies set is managed by the Topology Manager / activate
		// commands, NOT the Nodes Runtime settings form. Registering it as a settings-group
		// option made Save (which never renders it) wipe the active set: options.php
		// sanitizes every registered option from $_POST, and an absent one sanitized
		// to []. Keep it overlay-only so Save can't touch it.
		$admin = new Admin();
		$admin->register_settings();
		$this->assertArrayNotHasKey( 'newspack_nodes_topologies', $GLOBALS['_registered_settings'] );
	}

	// ---- __construct ------------------------------------------------------

	public function test_constructor_registers_all_admin_hooks(): void {
		// Fresh action table so we observe only this construction's registrations.
		$GLOBALS['_wp_actions'] = [];
		new Admin();
		$this->assertArrayHasKey( 'admin_menu', $GLOBALS['_wp_actions'] );
		$this->assertArrayHasKey( 'admin_init', $GLOBALS['_wp_actions'] );
		$this->assertArrayHasKey( 'admin_post_' . Admin::RESET_ACTION, $GLOBALS['_wp_actions'] );
		$this->assertArrayHasKey( 'admin_enqueue_scripts', $GLOBALS['_wp_actions'] );
		$this->assertArrayHasKey( 'updated_option', $GLOBALS['_wp_actions'] );
		$this->assertArrayHasKey( 'added_option', $GLOBALS['_wp_actions'] );

		// admin_menu fires three hooks: `add_admin_menu`,
		// `register_topology_admin_page`, and `register_event_dashboard_pages`.
		$this->assertCount( 3, $GLOBALS['_wp_actions']['admin_menu'] );
	}

	public function test_constructor_admin_init_hook_invokes_register_settings(): void {
		// Drive register_settings via the registered admin_init callback to
		// verify the constructor wires the right method.
		new Admin();
		$this->assertEmpty( $GLOBALS['_registered_settings'] );
		// The bootstrap's add_action stub stores callables under _wp_actions[$hook][].
		foreach ( $GLOBALS['_wp_actions']['admin_init'] as $cb ) {
			$cb();
		}
		$this->assertArrayHasKey( 'newspack_nodes_base_directory', $GLOBALS['_registered_settings'] );
	}

	// ---- register_topology_admin_page ------------------------------------

	public function test_register_topology_admin_page_registers_top_level_menu(): void {
		$admin = new Admin();
		$admin->register_topology_admin_page();

		$this->assertArrayHasKey( Admin::STATION_MENU_SLUG, $GLOBALS['_admin_menu_pages'] );
		$entry = $GLOBALS['_admin_menu_pages'][ Admin::STATION_MENU_SLUG ];
		$this->assertSame( 'manage_options', $entry['capability'] );
		$this->assertSame( 'dashicons-networking', $entry['icon'] );
		$this->assertSame( 81, $entry['position'] );
		// Callback must point at render_station_page — the top-level "Nodes" entry is
		// the station (Console + Topologies tabs), not the bare console.
		$this->assertIsArray( $entry['callback'] );
		$this->assertInstanceOf( Admin::class, $entry['callback'][0] );
		$this->assertSame( 'render_station_page', $entry['callback'][1] );
	}

	public function test_register_topology_admin_page_skips_unauthorized_user(): void {
		$GLOBALS['_wp_test_current_user_can']['manage_options'] = false;
		$admin                                                  = new Admin();
		$admin->register_topology_admin_page();
		$this->assertArrayNotHasKey( Admin::STATION_MENU_SLUG, $GLOBALS['_admin_menu_pages'] );
	}

	// ---- render_station_page --------------------------------------------------

	public function test_render_station_page_outputs_hub_mount_element(): void {
		$admin = new Admin();

		\ob_start();
		$admin->render_station_page();
		$html = \ob_get_clean();

		// The top-level "Nodes" page is the station — its React tree
		// mounts on the station id and carries the Console + Topologies tabs.
		$this->assertStringContainsString( 'id="newspack-nodes-station"', $html );
		$this->assertStringContainsString( 'class="newspack-nodes-station-page"', $html );
		// No standalone console mount: the console loads as a station tab.
		$this->assertStringNotContainsString( 'id="newspack-nodes-topology-console"', $html );
	}

	public function test_render_station_page_anchors_notices_above_the_app(): void {
		// Without `.wp-header-end`, WordPress moves notices after the first
		// `.wrap h1` or `h2`, which on this page is inside the React tree.
		\ob_start();
		( new Admin() )->render_station_page();
		$html = (string) \ob_get_clean();

		$this->assertStringStartsWith( '<hr class="wp-header-end">', $html );
	}

	public function test_render_station_page_blocks_unauthorized_user(): void {
		$GLOBALS['_wp_test_current_user_can']['manage_options'] = false;
		$admin                                                  = new Admin();
		$this->expectException( \RuntimeException::class );
		$this->expectExceptionMessage( 'You do not have permission' );
		$admin->render_station_page();
	}

	// ---- register_topology_console_tab_bundle ----------------------------

	public function test_register_topology_console_tab_bundle_appends_console_bundle_with_localize(): void {
		// The console loads as a contributor tab bundle on the station page; the
		// bundle entry carries the partition snapshot the React dropdown reads.
		$tmp = $this->make_temp_dir( 'tsl-console-bundle-' );
		\file_put_contents( "{$tmp}/synthetic.tsl", "var num_partitions = 3\n" );
		\Newspack_Nodes\Topology_Registry::reset();
		\Newspack_Nodes\Topology_Registry::register_stock_dir( $tmp );

		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'synthetic' ];
		\Newspack_Nodes\Config::reset();

		$admin   = new Admin();
		$bundles = $admin->register_topology_console_tab_bundle( [] );

		$match = null;
		foreach ( $bundles as $bundle ) {
			if ( \is_array( $bundle ) && ( $bundle['handle'] ?? '' ) === 'newspack-nodes-topology-console' ) {
				$match = $bundle;
				break;
			}
		}
		$this->assertNotNull( $match, 'topology-console bundle not appended' );
		$this->assertStringEndsWith( 'build/topology-console', (string) $match['dir'] );
		$this->assertStringEndsWith( 'build/topology-console', (string) $match['url'] );

		// Localize carries the moved partition snapshot.
		$localize = $match['localize'];
		$this->assertSame( 'topology-console', $localize['tree'] );
		$this->assertSame( \NEWSPACK_NODES_VERSION, $localize['version'] );
		$this->assertSame( 3, $localize['topologyWorkers']['synthetic'] );
		$this->assertContains( 'synthetic', $localize['activeTopologies'] );
		$this->assertArrayHasKey( 'configNumPartitions', $localize );

		unset( $GLOBALS['_wp_options']['newspack_nodes_topologies'] );
		\Newspack_Nodes\Config::reset();
		\Newspack_Nodes\Topology_Registry::reset();
	}

	/** PHP keys the active set by name, so `7319` would reach the console an integer. */
	public function test_register_topology_console_tab_bundle_names_a_digit_named_topology_as_a_string(): void {
		$tmp = $this->make_temp_dir( 'tsl-console-digits-' );
		\file_put_contents( "{$tmp}/7319.tsl", "make_node Echo a\n" );
		\file_put_contents( "{$tmp}/kea-7323.tsl", "make_node Echo b\n" );
		\Newspack_Nodes\Topology_Registry::reset();
		\Newspack_Nodes\Topology_Registry::register_stock_dir( $tmp );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'kea-7323', '7319' ];
		\Newspack_Nodes\Config::reset();

		$bundles = ( new Admin() )->register_topology_console_tab_bundle( [] );
		$console = \array_values( \array_filter( $bundles, static fn ( $b ) => 'newspack-nodes-topology-console' === $b['handle'] ) );

		unset( $GLOBALS['_wp_options']['newspack_nodes_topologies'] );
		\Newspack_Nodes\Config::reset();
		\Newspack_Nodes\Topology_Registry::reset();
		$this->assertSame( [ '7319', 'kea-7323' ], $console[0]['localize']['activeTopologies'] );
	}

	public function test_register_topology_console_tab_bundle_preserves_existing_bundles(): void {
		$admin    = new Admin();
		$existing  = [ 'handle' => 'some-other', 'dir' => '/x', 'url' => '/x' ];
		$bundles   = $admin->register_topology_console_tab_bundle( [ $existing ] );

		$this->assertContains( $existing, $bundles );
		$this->assertCount( 2, $bundles );
	}

	public function test_topology_console_bundle_registered_on_station_tab_bundles_filter(): void {
		// Without this hook the Console tab never loads on the station — the whole
		// point of moving the console into the station.
		new Admin();
		$bundles = \apply_filters( 'newspack_nodes/station_tab_bundles', [] );

		$handles = \array_map(
			static fn ( $b ) => \is_array( $b ) ? ( $b['handle'] ?? '' ) : '',
			\Newspack_Nodes\Core::arr( $bundles )
		);
		$this->assertContains( 'newspack-nodes-topology-console', $handles );
	}

	// ---- per-field reset toggle wiring -----------------------------------

	// ---- canonical stylesheet registration -------------------------------

	public function test_registers_theme_ui_and_graph_styles_with_own_versions_and_rtl(): void {
		$methods = [
			'register_theme_style',
			'register_ui_style',
			'register_graph_style',
		];
		foreach ( $methods as $method ) {
			$this->assertTrue(
				\method_exists( Admin::class, $method ),
				"Admin::{$method}() must exist"
			);
		}

		$assets = [
			'newspack-nodes-theme' => [
				'subdir' => 'theme',
				'deps'   => [],
			],
			'newspack-nodes-ui'    => [
				'subdir' => 'ui',
				'deps'   => [ 'newspack-nodes-theme' ],
			],
			'newspack-nodes-graph' => [
				'subdir' => 'graph',
				'deps'   => [ 'newspack-nodes-ui', Admin::FONTS_HANDLE ],
			],
		];
		foreach ( $assets as $handle => $asset ) {
			$css = \NEWSPACK_NODES_DIR . "build/{$asset['subdir']}/index.css";
			$this->assertFileExists(
				$css,
				"{$handle} build asset missing — run `npm run build`"
			);
		}

		$admin = new Admin();
		$admin->register_theme_style();
		$admin->register_ui_style();
		$admin->register_graph_style();

		foreach ( $assets as $handle => $asset ) {
			$css = \NEWSPACK_NODES_DIR . "build/{$asset['subdir']}/index.css";
			$this->assertArrayHasKey( $handle, $GLOBALS['_registered_styles'] );
			$this->assertSame(
				$asset['deps'],
				$GLOBALS['_registered_styles'][ $handle ]['deps']
			);
			$this->assertSame(
				\md5_file( $css ),
				$GLOBALS['_registered_styles'][ $handle ]['version']
			);
			$this->assertNotSame(
				\NEWSPACK_NODES_VERSION,
				$GLOBALS['_registered_styles'][ $handle ]['version']
			);
			$this->assertSame(
				'replace',
				$GLOBALS['_style_data'][ $handle ]['rtl'] ?? null
			);
		}
	}

	/**
	 * The skins' web fonts are one handle of their own: the console's graph
	 * sheet pulls them in, and the theme and UI sheets, which the OAuth
	 * consent page loads, never reach them.
	 */
	public function test_registers_the_fonts_apart_from_the_theme_and_ui_sheets(): void {
		$admin = new Admin();
		$admin->register_fonts_style();
		$admin->register_theme_style();
		$admin->register_ui_style();
		$admin->register_graph_style();

		$styles = $GLOBALS['_registered_styles'];
		$this->assertSame(
			[
				'src'     => Admin::FONTS_URL,
				'deps'    => [],
				'version' => null,
			],
			$styles[ Admin::FONTS_HANDLE ]
		);
		$this->assertStringStartsWith( 'https://fonts.googleapis.com/css2?family=Inter:', Admin::FONTS_URL );

		$reach = static function ( string $handle ) use ( $styles, &$reach ): array {
			$deps = $styles[ $handle ]['deps'];
			return \array_merge( $deps, ...\array_map( $reach, $deps ) );
		};
		$this->assertContains( Admin::FONTS_HANDLE, $reach( 'newspack-nodes-graph' ) );
		$this->assertNotContains( Admin::FONTS_HANDLE, $reach( 'newspack-nodes-ui' ) );
		$this->assertNotContains( Admin::FONTS_HANDLE, $reach( 'newspack-nodes-theme' ) );
	}

	public function test_registers_the_dataviews_script_and_style_from_its_build(): void {
		$dir = \NEWSPACK_NODES_DIR . 'build/dataviews';
		$this->assertFileExists( "{$dir}/index.js", 'dataviews build missing — run `npm run build`' );
		$asset = require "{$dir}/index.asset.php";

		$GLOBALS['_registered_scripts'] = [];
		( new Admin() )->register_dataviews();

		$script = $GLOBALS['_registered_scripts'][ Admin::DATAVIEWS_HANDLE ] ?? null;
		$this->assertNotNull( $script );
		$this->assertStringEndsWith( 'build/dataviews/index.js', $script['src'] );
		$this->assertSame( $asset['dependencies'], $script['deps'] );
		$this->assertContains( 'wp-private-apis', $script['deps'] );
		$this->assertSame( $asset['version'], $script['version'] );

		$style = $GLOBALS['_registered_styles'][ Admin::DATAVIEWS_HANDLE ] ?? null;
		$this->assertNotNull( $style );
		$this->assertSame( [ 'wp-components' ], $style['deps'] );
		$this->assertSame( \md5_file( "{$dir}/index.css" ), $style['version'] );
		$this->assertSame( 'replace', $GLOBALS['_style_data'][ Admin::DATAVIEWS_HANDLE ]['rtl'] ?? null );
	}

	public function test_dataviews_registration_leaves_a_registered_handle_alone(): void {
		$GLOBALS['_registered_scripts'] = [
			Admin::DATAVIEWS_HANDLE => [
				'src'     => 'kea-dataviews-4471.js',
				'deps'    => [],
				'version' => 'kea',
			],
		];
		( new Admin() )->register_dataviews();
		$this->assertSame(
			'kea-dataviews-4471.js',
			$GLOBALS['_registered_scripts'][ Admin::DATAVIEWS_HANDLE ]['src']
		);
	}

	public function test_style_registration_is_idempotent(): void {
		$this->assertTrue(
			\method_exists( Admin::class, 'register_ui_style' ),
			'Admin::register_ui_style() must exist'
		);
		if ( ! \method_exists( Admin::class, 'register_ui_style' ) ) {
			return;
		}

		$admin = new Admin();
		$admin->register_ui_style();
		$first = $GLOBALS['_registered_styles']['newspack-nodes-ui'] ?? null;
		$admin->register_ui_style();

		$this->assertNotNull( $first );
		$this->assertSame(
			$first,
			$GLOBALS['_registered_styles']['newspack-nodes-ui'] ?? null
		);
		$this->assertSame(
			1,
			$GLOBALS['_wp_register_style_calls']['newspack-nodes-ui'] ?? 0
		);
	}

	public function test_hooks_styles_in_dependency_order_before_settings_enqueue(): void {
		$GLOBALS['_wp_record_registrations'] = true;
		try {
			new Admin();
		} finally {
			$GLOBALS['_wp_record_registrations'] = false;
		}

		$registrations = $GLOBALS['_wp_action_registrations']['admin_enqueue_scripts'] ?? [];
		$priorities    = [];
		foreach ( $registrations as $registration ) {
			$callback = $registration['callback'];
			if ( \is_array( $callback ) && \is_string( $callback[1] ?? null ) ) {
				$priorities[ $callback[1] ] = $registration['priority'];
			}
		}

		$this->assertSame(
			[
				'register_theme_style'  => 1,
				'register_ui_style'     => 2,
				'register_graph_style'  => 3,
				'register_dataviews'    => 3,
				'enqueue_settings_assets' => 4,
			],
			\array_intersect_key(
				$priorities,
				\array_flip(
					[
						'register_theme_style',
						'register_ui_style',
						'register_graph_style',
						'register_dataviews',
						'enqueue_settings_assets',
					]
				)
			)
		);
	}

	public function test_enqueue_settings_assets_enqueues_ui_on_nodes_page(): void {
		$this->assertTrue(
			\method_exists( Admin::class, 'enqueue_settings_assets' ),
			'Admin::enqueue_settings_assets() must exist'
		);
		if ( ! \method_exists( Admin::class, 'enqueue_settings_assets' ) ) {
			return;
		}

		$GLOBALS['_enqueued_scripts'] = [];
		$_GET                         = [ 'page' => Admin::MENU_SLUG ];
		( new Admin() )->enqueue_settings_assets();

		// The reset toggle rides the same head-time hook as the sheet, so the
		// sheet prints in <head> rather than as a late style after the form.
		// The skinned page draws in the skins' faces, a handle of their own.
		$this->assertSame(
			[ 'newspack-nodes-ui', Admin::FONTS_HANDLE ],
			\array_keys( $GLOBALS['_enqueued_styles'] )
		);
		$this->assertArrayHasKey( 'newspack-nodes-field-reset', $GLOBALS['_enqueued_scripts'] );
		$this->assertArrayHasKey( 'newspack-nodes-settings', $GLOBALS['_enqueued_scripts'], 'the skin mount rides the same page' );
		$this->assertArrayNotHasKey( 'newspack-nodes-settings', $GLOBALS['_localized_scripts'] ?? [], 'the skin mount reads no localized data' );
	}

	public function test_enqueue_settings_assets_skips_other_pages(): void {
		$this->assertTrue(
			\method_exists( Admin::class, 'enqueue_settings_assets' ),
			'Admin::enqueue_settings_assets() must exist'
		);
		if ( ! \method_exists( Admin::class, 'enqueue_settings_assets' ) ) {
			return;
		}

		$_GET = [ 'page' => 'not-newspack-nodes' ];
		( new Admin() )->enqueue_settings_assets();

		$this->assertEmpty( $GLOBALS['_enqueued_styles'] );
	}

	// ---- register_event_dashboard_pages ----------------------------------

	public function test_register_event_dashboard_pages_registers_no_standalone_submenu(): void {
		// Raw Logs, Worker Status and Topology Manager are `host:'station'`
		// tabs, so register_event_dashboard_pages registers no standalone submenu.
		$admin = new Admin();
		$admin->register_event_dashboard_pages();

		$this->assertArrayNotHasKey( 'newspack-nodes-rawlogs', $GLOBALS['_admin_submenu_pages'] );
	}

	public function test_register_event_dashboard_pages_does_not_register_workers_submenu(): void {
		// The station tab is the sole worker-status home; no standalone
		// Worker Status dashboard registers.
		$admin = new Admin();
		$admin->register_event_dashboard_pages();

		$this->assertArrayNotHasKey( 'newspack-nodes-workers', $GLOBALS['_admin_submenu_pages'] );
	}

	public function test_register_event_dashboard_pages_does_not_register_separate_hub_submenu(): void {
		// The station is the top-level "Nodes" page (render_station_page), so there
		// is no standalone Station submenu under STATION_MENU_SLUG.
		$admin = new Admin();
		$admin->register_event_dashboard_pages();

		$this->assertArrayNotHasKey( 'newspack-nodes-station', $GLOBALS['_admin_submenu_pages'] );
	}

	// ---- enqueue_event_dashboards_assets ----------------------------------

	public function test_enqueue_event_dashboards_assets_skips_on_wrong_page(): void {
		$_GET = [ 'page' => 'some-other-admin-page' ];
		( new Admin() )->enqueue_event_dashboards_assets();
		$this->assertEmpty( $GLOBALS['_enqueued_scripts'] );
		$this->assertEmpty( $GLOBALS['_localized_scripts'] );
	}

	public function test_enqueue_event_dashboards_assets_enqueues_for_hub_page(): void {
		// Raw Logs is a station tab, so the event-dashboards bundle (which
		// registers the Raw Logs + Topology Manager tabs) loads on the top-level
		// "Nodes" station page — not a standalone Raw Logs page.
		$asset_path = \NEWSPACK_NODES_DIR . 'build/event-dashboards/index.js';
		$this->assertFileExists( $asset_path, 'event-dashboards build asset missing — run `npm run build` before tests' );

		$_GET = [ 'page' => Admin::STATION_MENU_SLUG ];

		$admin = new Admin();
		$admin->enqueue_event_dashboards_assets();

		$handle = 'newspack-nodes-event-dashboards';
		$this->assertArrayHasKey( $handle, $GLOBALS['_enqueued_scripts'] );
		$enq = $GLOBALS['_enqueued_scripts'][ $handle ];
		$this->assertStringEndsWith( 'build/event-dashboards/index.js', (string) $enq['src'] );
		// Deps come from the wp-scripts manifest (index.asset.php), so assert
		// against the shipped manifest.
		$manifest = require \NEWSPACK_NODES_DIR . 'build/event-dashboards/index.asset.php';
		$this->assertSame( \array_values( $manifest['dependencies'] ), $enq['deps'] );
		$this->assertTrue( $enq['in_footer'] );

		$this->assertArrayHasKey( $handle, $GLOBALS['_localized_scripts'] );
		$payload = $GLOBALS['_localized_scripts'][ $handle ];
		$this->assertSame( 'NewspackNodesData', $payload['object_name'] );
		// `tree` discriminates which React mount logic kicks in inside the
		// shared event-dashboards bundle. Locking it pins the contract with
		// the JS bundle's entry point.
		$this->assertSame( 'event-dashboards', $payload['data']['tree'] );
		$this->assertSame( \NEWSPACK_NODES_VERSION, $payload['data']['version'] );
		$this->assertArrayHasKey( 'restUrl', $payload['data'] );
		$this->assertArrayHasKey( 'nonce',   $payload['data'] );
	}

	public function test_enqueue_event_dashboards_assets_skips_removed_workers_page(): void {
		// No standalone Worker Status dashboard exists, so the event-dashboards
		// bundle must NOT enqueue on the `newspack-nodes-workers` slug.
		$_GET = [ 'page' => 'newspack-nodes-workers' ];

		( new Admin() )->enqueue_event_dashboards_assets();

		$this->assertEmpty( $GLOBALS['_enqueued_scripts'] );
	}

	// ---- enqueue_station_assets --------------------------------------

	/** Declare the station's composed pages, as the plugin's load does. */
	private function declare_station_pages(): void {
		Wp_Includes::load( [ 'parse_blocks', 'serialize_blocks', 'rest_validate_value_from_schema', 'rest_sanitize_value_from_schema', 'wp_kses' ] );
		( new \ReflectionProperty( Composition::class, 'declarations' ) )->setValue( null, null );
		\add_filter( Composition::FILTER, [ Composition::class, 'declare_substrate_blocks' ], 5 );
	}

	public function test_enqueue_station_assets_enqueues_for_top_level_hub_page(): void {
		$asset_path = \NEWSPACK_NODES_DIR . 'build/station/index.js';
		$this->assertFileExists( $asset_path, 'station build asset missing — run `npm run build` before tests' );

		// The station bundle loads on the top-level "Nodes" page.
		$_GET = [ 'page' => Admin::STATION_MENU_SLUG ];
		$this->declare_station_pages();

		( new Admin() )->enqueue_station_assets();

		$handle = 'newspack-nodes-station';
		$this->assertArrayHasKey( $handle, $GLOBALS['_enqueued_scripts'] );
		$enq = $GLOBALS['_enqueued_scripts'][ $handle ];
		$this->assertStringEndsWith( 'build/station/index.js', (string) $enq['src'] );
		$this->assertSame(
			[ 'wp-components', 'newspack-nodes-graph' ],
			$GLOBALS['_enqueued_styles'][ $handle ]['deps'] ?? null
		);

		$this->assertArrayHasKey( $handle, $GLOBALS['_localized_scripts'] );
		$this->assertSame( 'station', $GLOBALS['_localized_scripts'][ $handle ]['data']['tree'] );
	}

	/**
	 * A consumer whose declaration admits an undeclared block
	 * fails no part of the station: its composed tabs read the refusal in
	 * place, and its other tabs, the Vault among them, still load.
	 */
	public function test_a_refused_declaration_set_leaves_the_station_and_its_vault_tab_standing(): void {
		$this->assertFileExists( \NEWSPACK_NODES_DIR . 'build/vault/index.js', 'vault build asset missing — run `npm run build` before tests' );
		$_GET                                 = [ 'page' => Admin::STATION_MENU_SLUG ];
		$GLOBALS['_inline_scripts']           = [];
		$GLOBALS['_wp_test_current_user_id']  = 7;
		$GLOBALS['_wp_test_current_user_can'] = [ 'manage_options' => true ];
		$this->declare_station_pages();
		$kiwi = static fn ( array $declared ): array => $declared + [
			'kiwi-desk' => [
				'blocks'   => [],
				'contexts' => [
					'kiwi-desk/board' => [
						'default'    => \dirname( __DIR__, 2 ) . '/fixtures/compositions/board.html',
						'max_blocks' => 3,
						'admits'     => [ 'newspack-nodes/aside' ],
					],
				],
			],
		];
		\add_filter( Composition::FILTER, $kiwi );
		$admin = new Admin();
		try {
			$admin->enqueue_station_assets();
			$admin->enqueue_station_tab_bundles();
		} finally {
			\remove_action( Composition::FILTER, $kiwi );
			( new \ReflectionProperty( Composition::class, 'declarations' ) )->setValue( null, null );
		}

		$prefix = 'window.' . \Newspack_Nodes\Station_Pages::GLOBAL . ' = ';
		$set    = \array_values( \array_filter( $GLOBALS['_inline_scripts'], static fn ( array $one ): bool => \str_starts_with( $one[1], $prefix ) ) );
		$data   = \json_decode( \substr( $set[0][1], \strlen( $prefix ), -1 ), true );
		$this->assertSame(
			[
				'context'     => 'newspack-nodes/station-overview',
				'error'       => 'composition declaration kiwi-desk: kiwi-desk/board admits newspack-nodes/aside, which is not a shared block',
				'declaration' => true,
			],
			$data['compositions']['newspack-nodes/station-overview']
		);
		$lazy = $GLOBALS['_localized_scripts']['newspack-nodes-station'];
		$this->assertSame( 'NewspackNodesLazyTabs', $lazy['object_name'] );
		$this->assertArrayHasKey( 'newspack-nodes-vault', $lazy['data'] );
	}

	public function test_enqueue_station_assets_sets_the_composed_pages_data_before_the_bundle(): void {
		$_GET                       = [ 'page' => Admin::STATION_MENU_SLUG ];
		$GLOBALS['_inline_scripts'] = [];
		$this->declare_station_pages();

		( new Admin() )->enqueue_station_assets();

		$set = \array_values(
			\array_filter(
				$GLOBALS['_inline_scripts'],
				static fn ( array $one ): bool => 'newspack-nodes-station' === $one[0] && \str_starts_with( $one[1], 'window.' . \Newspack_Nodes\Station_Pages::GLOBAL . ' = ' )
			)
		);
		$this->assertCount( 1, $set );
		$this->assertSame( 'before', $set[0][2] );
	}

	public function test_enqueue_station_assets_sets_no_page_data_off_the_station(): void {
		$_GET                       = [ 'page' => 'kakapo-7932' ];
		$GLOBALS['_inline_scripts'] = [];

		( new Admin() )->enqueue_station_assets();

		$this->assertSame( [], $GLOBALS['_inline_scripts'] );
	}

	// ---- register_event_dashboards_tab_bundle -----------------------------

	public function test_register_event_dashboards_tab_bundle_appends_event_dashboards_bundle(): void {
		$admin   = new Admin();
		$bundles = $admin->register_event_dashboards_tab_bundle( [] );

		$match = null;
		foreach ( $bundles as $bundle ) {
			if ( \is_array( $bundle ) && ( $bundle['handle'] ?? '' ) === 'newspack-nodes-event-dashboards' ) {
				$match = $bundle;
				break;
			}
		}
		$this->assertNotNull( $match, 'event-dashboards bundle not appended' );
		$this->assertStringEndsWith( 'build/event-dashboards', (string) $match['dir'] );
		$this->assertStringEndsWith( 'build/event-dashboards', (string) $match['url'] );
	}

	public function test_register_event_dashboards_tab_bundle_preserves_existing_bundles(): void {
		$admin    = new Admin();
		$existing  = [ 'handle' => 'some-other', 'dir' => '/x', 'url' => '/x' ];
		$bundles   = $admin->register_event_dashboards_tab_bundle( [ $existing ] );

		$this->assertContains( $existing, $bundles );
		$this->assertCount( 2, $bundles );
	}

	public function test_event_dashboards_bundle_registered_on_station_tab_bundles_filter(): void {
		// The constructor must hook register_event_dashboards_tab_bundle onto the
		// filter so the Station page enqueues event-dashboards (→ the manager tab).
		new Admin();
		$bundles = \apply_filters( 'newspack_nodes/station_tab_bundles', [] );

		$handles = \array_map(
			static fn ( $b ) => \is_array( $b ) ? ( $b['handle'] ?? '' ) : '',
			\Newspack_Nodes\Core::arr( $bundles )
		);
		$this->assertContains( 'newspack-nodes-event-dashboards', $handles );
	}

	// ---- helpers ----------------------------------------------------------

	private function prepare_lock_dir( string $group, int $partition ): string {
		$dir = "{$this->base_dir}/locks/{$group}.p{$partition}.lock.d";
		\mkdir( $dir, 0755, true );
		return $dir;
	}

	/**
	 * Register a small set of active fixture topologies so the resolver has a
	 * live graph to consult: 'combined' (Partition + Tee), 'aggregator' (Topic),
	 * 'multipart' (3 partitions, Echo). Mirrors RestartPlannerTest::setUp.
	 */
	private function register_fixture_topologies(): void {
		$tmp = $this->make_temp_dir( 'admin-restart-topologies-' );
		\Newspack_Nodes\Topology_Registry::reset();
		\Newspack_Nodes\Topology_Registry::register_stock_dir( $tmp );
		\file_put_contents( "{$tmp}/combined.tsl", "make_node Partition requests:partition <config:logs_dir>/requests.p{partition} 1 2 0\nmake_node Tee fanout\n" );
		\file_put_contents( "{$tmp}/aggregator.tsl", "make_node Topic firehose:topic <config:logs_dir>/firehose.p{partition} 1 1 2 0\n" );
		\file_put_contents( "{$tmp}/multipart.tsl", "var num_partitions = 3\nmake_node Echo relay\n" );
		\update_option( 'newspack_nodes_topologies', [ 'combined', 'aggregator', 'multipart' ] );
		Config::reset();
	}
}

} // close namespace Newspack_Nodes\Tests\Unit\Admin
