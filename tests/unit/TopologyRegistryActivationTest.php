<?php
/**
 * TopologyRegistryActivationTest: unit tests for the shared activation logic
 * extracted onto Topology_Registry — the option-write + cache-invalidate +
 * spawn/drain that BOTH the Topologies_CI_Node commands and the
 * `wp nodes activate` / `deactivate` CLI commands call.
 *
 * `activate()` materializes the effective active set (Bootstrap::get_topologies()),
 * refuses a write-conflict, adds the name, writes the option, invalidates the
 * config cache, then spawns the fleet via Topology_Registry's spawn path — captured
 * via the bootstrap-installed Core::$curl_exec seam into
 * $GLOBALS['_test_outbound_posts']. `deactivate()` is the symmetric drain:
 * remove the name, write, invalidate, then kill the fleet via
 * its kill_readers path (asserted via the restart flags on each lock dir).
 *
 * @package Newspack_Nodes
 */

declare(strict_types=1);

namespace Newspack_Nodes\Tests\Unit;

use PHPUnit\Framework\Attributes\CoversClass;
use Newspack_Nodes\Config;
use Newspack_Nodes\Lock_Node;
use Newspack_Nodes\Tests\TestCase;
use Newspack_Nodes\Topology_Registry;

#[CoversClass( Topology_Registry::class )]
class TopologyRegistryActivationTest extends TestCase {

	private string $base_dir;
	private string $stock;
	private string $user;

	protected function setUp(): void {
		parent::setUp();
		$this->base_dir = $this->make_temp_dir( 'topology-activation-' );
		$this->use_base_dir( $this->base_dir );

		$this->stock = $this->make_temp_dir( 'topology-activation-stock-' );
		$this->user  = $this->make_temp_dir( 'topology-activation-user-' );
		Topology_Registry::reset();
		Topology_Registry::register_stock_dir( $this->stock );
		Topology_Registry::register_user_dir( $this->user );

		$GLOBALS['_wp_actions']          = [];
		$GLOBALS['_test_outbound_posts'] = [];
	}

	protected function tearDown(): void {
		Topology_Registry::reset();
		$this->rmdir_recursive( $this->stock );
		$this->rmdir_recursive( $this->user );
		$this->rmdir_recursive( $this->base_dir );
		$GLOBALS['_wp_actions']          = [];
		$GLOBALS['_test_outbound_posts'] = [];
		unset( $GLOBALS['_wp_options']['newspack_nodes_topologies'] );
		Config::reset();
		parent::tearDown();
	}

	// ── activate ───────────────────────────────────────────────────────────────

	public function test_activate_adds_name_to_option_and_spawns_fleet(): void {
		\file_put_contents( "{$this->stock}/alpha.tsl", "var num_partitions = 2\nmake_node Echo e\n" );

		$result = Topology_Registry::activate( 'alpha' );

		$this->assertSame( 'alpha', $result['name'] );
		$this->assertTrue( $result['active'] );
		$this->assertSame( 2, $result['spawned'] );

		$this->assertContains( 'alpha', (array) \get_option( 'newspack_nodes_topologies', [] ) );

		$posts = $GLOBALS['_test_outbound_posts'] ?? [];
		$this->assertCount( 2, $posts );
		foreach ( $posts as $post ) {
			$this->assertSame( 'alpha', $post['args']['body']['type'] );
		}
	}

	public function test_activate_is_idempotent_no_duplicate_entry(): void {
		\file_put_contents( "{$this->stock}/alpha.tsl", "make_node Echo a\n" );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'alpha' ];
		Config::reset();

		Topology_Registry::activate( 'alpha' );

		$active = (array) \get_option( 'newspack_nodes_topologies', [] );
		$this->assertSame( [ 'alpha' ], \array_values( $active ) );
	}

	public function test_activate_preserves_already_active_names(): void {
		\file_put_contents( "{$this->stock}/alpha.tsl", "make_node Echo a\n" );
		\file_put_contents( "{$this->stock}/beta.tsl", "make_node Echo b\n" );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'beta' ];
		Config::reset();

		Topology_Registry::activate( 'alpha' );

		$active = (array) \get_option( 'newspack_nodes_topologies', [] );
		$this->assertContains( 'alpha', $active );
		$this->assertContains( 'beta', $active );
	}

	/** PHP keys the active set by name, so `7319` comes back an integer. */
	public function test_activate_and_deactivate_keep_a_digit_named_active_topology(): void {
		\file_put_contents( "{$this->stock}/7319.tsl", "make_node Echo a\n" );
		\file_put_contents( "{$this->stock}/kea-7322.tsl", "make_node Echo b\n" );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ '7319' ];
		Config::reset();

		Topology_Registry::activate( 'kea-7322' );
		$this->assertSame( [ '7319', 'kea-7322' ], \get_option( 'newspack_nodes_topologies' ) );

		Topology_Registry::deactivate( 'kea-7322' );
		$this->assertSame( [ '7319' ], \get_option( 'newspack_nodes_topologies' ) );
	}

	public function test_activate_throws_on_unknown_topology_without_writing(): void {
		$e = $this->caught(
			fn () => Topology_Registry::activate( 'does-not-exist' ),
			'expected RuntimeException for unknown topology'
		);
		$this->assertStringContainsString( 'unknown topology', $e->getMessage() );
		$this->assertStringContainsString( 'does-not-exist', $e->getMessage() );

		$this->assertArrayNotHasKey( 'newspack_nodes_topologies', $GLOBALS['_wp_options'] );
		$this->assertEmpty( $GLOBALS['_test_outbound_posts'] ?? [] );
	}

	public function test_activate_throws_on_write_conflict_without_writing(): void {
		$partition = 'make_node Partition requests:partition <config:logs_dir>/requests.p{partition} <config:segment_size> <config:min_segments> <config:max_segments> <config:min_lifetime> <config:max_lifetime>';
		\file_put_contents( "{$this->stock}/alpha.tsl", "var num_partitions = 2\n{$partition}\n" );
		\file_put_contents( "{$this->stock}/beta.tsl", "var num_partitions = 2\nmake_node Partition requests:partition <config:logs_dir>/requests.p{partition} 1048576 2 4 0 0\n" );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'alpha' ];
		Config::reset();

		$e = $this->caught(
			fn () => Topology_Registry::activate( 'beta' ),
			'expected RuntimeException for write-conflict'
		);
		$this->assertStringContainsString( 'conflict', $e->getMessage() );
		$this->assertStringContainsString( 'beta', $e->getMessage() );

		$active = (array) \get_option( 'newspack_nodes_topologies', [] );
		$this->assertContains( 'alpha', $active );
		$this->assertNotContains( 'beta', $active );
		$this->assertEmpty( $GLOBALS['_test_outbound_posts'] ?? [] );
	}

	public function test_activate_skips_an_unreadable_active_topology_and_keeps_it_configured(): void {
		\file_put_contents( "{$this->stock}/alpha.tsl", "make_node Echo gamma_echo\n" );
		\file_put_contents( "{$this->stock}/broken.tsl", "include no-such-topology\n" );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'broken' ];
		Config::reset();

		$result = Topology_Registry::activate( 'alpha' );

		$this->assertSame( 'alpha', $result['name'] );
		$this->assertSame( [ 'broken', 'alpha' ], \array_values( (array) \get_option( 'newspack_nodes_topologies', [] ) ) );
	}

	public function test_activate_names_the_active_topologies_it_could_not_check(): void {
		\file_put_contents( "{$this->stock}/alpha.tsl", "make_node Echo gamma_echo\n" );
		\file_put_contents( "{$this->stock}/broken-4410.tsl", "include no-such-topology\n" );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'broken-4410' ];
		Config::reset();

		$result = Topology_Registry::activate( 'alpha' );

		$this->assertArrayNotHasKey( 'unchecked', $result, 'the warning carries the names' );
		$this->assertSame( 'these active topologies could not be checked for conflicts: broken-4410', $result['warning'] );
	}

	public function test_activate_with_every_peer_readable_warns_of_nothing(): void {
		\file_put_contents( "{$this->stock}/alpha.tsl", "make_node Echo a\n" );

		$result = Topology_Registry::activate( 'alpha' );

		$this->assertArrayNotHasKey( 'unchecked', $result );
		$this->assertNull( $result['warning'] );
	}

	public function test_activate_still_refuses_an_unreadable_name_being_activated(): void {
		\file_put_contents( "{$this->stock}/broken.tsl", "include no-such-topology\n" );

		$e = $this->caught(
			fn () => Topology_Registry::activate( 'broken' ),
			'expected the unreadable topology to refuse its own activation'
		);
		$this->assertStringContainsString( 'no-such-topology', $e->getMessage() );
		$this->assertArrayNotHasKey( 'newspack_nodes_topologies', $GLOBALS['_wp_options'] );
	}

	// ── deactivate ───────────────────────────────────────────────────────────

	public function test_deactivate_removes_name_from_option_and_drains_fleet(): void {
		\file_put_contents( "{$this->stock}/alpha.tsl", "var num_partitions = 2\nmake_node Echo e\n" );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'alpha' ];
		Config::reset();

		foreach ( [ 0, 1 ] as $p ) {
			$dir = "{$this->base_dir}/locks/alpha.p{$p}.lock.d";
			\mkdir( $dir, 0755, true );
			\file_put_contents( "{$dir}/heartbeat", (string) \getmypid() );
		}

		$result = Topology_Registry::deactivate( 'alpha' );

		$this->assertSame( 'alpha', $result['name'] );
		$this->assertFalse( $result['active'] );

		$this->assertNotContains( 'alpha', (array) \get_option( 'newspack_nodes_topologies', [] ) );

		foreach ( [ 0, 1 ] as $p ) {
			$this->assertTrue(
				Lock_Node::is_restart_pending( "{$this->base_dir}/locks/alpha.p{$p}.lock.d" ),
				"partition p{$p} must have restart flag dropped"
			);
		}
	}

	/** A live worker of `$name` partition 0: its lock dir with a fresh heartbeat. */
	private function live_worker( string $name ): string {
		$dir = "{$this->base_dir}/locks/{$name}.p0.lock.d";
		\mkdir( $dir, 0755, true );
		\file_put_contents( "{$dir}/heartbeat", (string) \getmypid() );
		return $dir;
	}

	// A live writer keeps its wake map for its whole life unless told to reload,
	// so a newly activated on-demand reader would wait out the writer's lifetime.
	public function test_activate_asks_every_live_worker_to_reload(): void {
		\file_put_contents( "{$this->stock}/alpha.tsl", "make_node Echo a\n" );
		\file_put_contents( "{$this->stock}/beta.tsl", "make_node Echo b\n" );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'beta' ];
		Config::reset();
		$beta = $this->live_worker( 'beta' );

		Topology_Registry::activate( 'alpha' );

		$this->assertFileExists( "{$beta}/" . Lock_Node::RELOAD_FLAG );
	}

	public function test_activate_spawns_before_a_reload_flag_that_will_not_land_raises(): void {
		\file_put_contents( "{$this->stock}/alpha.tsl", "var num_partitions = 2\nmake_node Echo a\n" );
		\file_put_contents( "{$this->stock}/beta.tsl", "make_node Echo b\n" );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'beta' ];
		Config::reset();
		$beta = $this->live_worker( 'beta' );
		\chmod( $beta, 0555 );

		try {
			$this->caught( fn () => Topology_Registry::activate( 'alpha' ), 'expected the refused flag to raise' );
		} finally {
			\chmod( $beta, 0755 );
		}

		$this->assertCount( 2, $GLOBALS['_test_outbound_posts'] ?? [], 'the fleet spawned first' );
		$this->assertContains( 'alpha', (array) \get_option( 'newspack_nodes_topologies', [] ) );
	}

	public function test_deactivate_asks_every_remaining_worker_to_reload(): void {
		\file_put_contents( "{$this->stock}/alpha.tsl", "make_node Echo a\n" );
		\file_put_contents( "{$this->stock}/beta.tsl", "make_node Echo b\n" );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'alpha', 'beta' ];
		Config::reset();
		$beta = $this->live_worker( 'beta' );

		Topology_Registry::deactivate( 'alpha' );

		$this->assertFileExists( "{$beta}/" . Lock_Node::RELOAD_FLAG );
	}

	public function test_deactivate_preserves_other_active_names(): void {
		\file_put_contents( "{$this->stock}/alpha.tsl", "make_node Echo a\n" );
		\file_put_contents( "{$this->stock}/beta.tsl", "make_node Echo b\n" );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'alpha', 'beta' ];
		Config::reset();

		Topology_Registry::deactivate( 'alpha' );

		$active = (array) \get_option( 'newspack_nodes_topologies', [] );
		$this->assertNotContains( 'alpha', $active );
		$this->assertContains( 'beta', $active );
	}
}
