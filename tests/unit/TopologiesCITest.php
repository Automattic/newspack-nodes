<?php
/**
 * TopologiesCITest: unit tests for Topologies_CI, the topologies service
 * interpreter. Uses LayoutsCITest's CommandHarness pattern and a per-test
 * stock/user directory fixture (Topology_Registry::register_stock_dir() +
 * register_user_dir() on temp dirs created in setUp).
 *
 * The interpreter returns raw payloads (decoded JSON), not
 * {code, message, status} envelopes. Errors bubble as RuntimeException;
 * CommandInterpreter::interpret() catches them and emits TM_COMMAND |
 * TM_ERROR. CommandHarness::fire() unwraps the success payload and
 * surfaces error payloads as plain strings, so tests assert "no
 * exception + decoded shape" on success and "string + message" on
 * failure.
 *
 * dump and get require read permission; save and delete require
 * manage_options.
 *
 * @package Newspack_Nodes
 */

declare(strict_types=1);

namespace Newspack_Nodes\Tests\Unit;

use PHPUnit\Framework\Attributes\CoversClass;
use Newspack_Nodes\Config;
use Newspack_Nodes\Rest\Topologies_CI_Node;
use Newspack_Nodes\Tests\Helpers\CommandHarness;
use Newspack_Nodes\Tests\TestCase;
use Newspack_Nodes\Topology_Registry;

#[CoversClass( Topologies_CI_Node::class )]
class TopologiesCITest extends TestCase {

	private string $base_dir;
	private string $stock;
	private string $user;

	/** Read-only scratch dirs a test chmods 0500; tearDown restores 0700 and removes them (make_temp_dir does NOT auto-clean). */
	private array $readonly_dirs = [];

	protected function setUp(): void {
		parent::setUp();
		$this->base_dir = $this->make_temp_dir( 'topologies-ci-' );
		// use_base_dir sets Config::load_config()['base_directory'] to
		// $base_dir so any interpreter default behavior referencing config picks
		// up the per-test sandbox.
		$this->use_base_dir( $this->base_dir );

		// Per-test stock + user dirs registered with Topology_Registry. The
		// interpreter reads through the registry; tests drop .tsl files into these
		// dirs to drive dump/get/delete fixtures.
		$this->stock = $this->make_temp_dir( 'topologies-ci-stock-' );
		$this->user  = $this->make_temp_dir( 'topologies-ci-user-' );
		Topology_Registry::reset();
		Topology_Registry::register_stock_dir( $this->stock );
		Topology_Registry::register_user_dir( $this->user );

		// Commands gate on manage_options for save/delete; allow it by default.
		$GLOBALS['_wp_test_current_user_can']['manage_options'] = true;
		$GLOBALS['_wp_actions'] = [];
	}

	protected function tearDown(): void {
		\delete_option( 'newspack_nodes_topologies' );
		CommandHarness::reset();
		Topology_Registry::reset();
		// Restore perms before removing — a 0500 dir can't have its contents unlinked.
		foreach ( $this->readonly_dirs as $dir ) {
			\chmod( $dir, 0700 );
			$this->rmdir_recursive( $dir );
		}
		$this->readonly_dirs = [];
		$this->rmdir_recursive( $this->stock );
		$this->rmdir_recursive( $this->user );
		$this->rmdir_recursive( $this->base_dir );
		// Reset here too so an assertion failure mid-test can't leak it.
		unset( $GLOBALS['_test_outbound_posts'] );
		$GLOBALS['_wp_test_current_user_can'] = [];
		$GLOBALS['_wp_actions']                = [];
		parent::tearDown();
	}

	// ── schema + connect_worker_input command ──────────────────────────────────

	public function test_node_schema_declares_its_commands(): void {
		$schema = Topologies_CI_Node::node_schema();
		$names  = \array_map( static fn ( array $v ): string => $v['name'], $schema['commands'] );
		\sort( $names );
		$this->assertSame(
			[ 'activate', 'connect_worker_input', 'deactivate', 'delete', 'dump', 'expand', 'get', 'mount_tables', 'save' ],
			$names
		);
		$this->assertNotEmpty( $schema['description'] );
	}

	public function test_connect_worker_input_mounts_only_the_named_worker(): void {
		// Two live workers (lock dir + ipc input dir); we connect only one.
		\mkdir( "{$this->base_dir}/locks/firehose-workers.p0.lock.d", 0755, true );
		\mkdir( "{$this->base_dir}/ipc/firehose-workers.p0/input", 0755, true );
		\mkdir( "{$this->base_dir}/locks/firehose-workers.p1.lock.d", 0755, true );
		\mkdir( "{$this->base_dir}/ipc/firehose-workers.p1/input", 0755, true );

		// connect_worker_input returns '' (no reply), so call dispatch directly
		// rather than CommandHarness::fire, which requires a response payload. The
		// reader id rides as the command argument.
		$result = ( new Topologies_CI_Node() )->dispatch( 'connect_worker_input', [ 'firehose-workers.p0' ] );

		$this->assertSame( '', $result, 'connect_worker_input must not emit a reply' );
		// The named worker's input Partition is a node in the request graph,
		// so an attached command (TO=`firehose-workers.p0`) in the same /command
		// batch resolves and writes to the worker — instead of NOT_AVAILABLE.
		$this->assertInstanceOf(
			\Newspack_Nodes\Partition_Node::class,
			\Newspack_Nodes\Core::node( 'firehose-workers.p0' ),
			'connect_worker_input must mount the named worker input Partition'
		);
		// The other live worker is NOT mounted — we mount only what we're told.
		$this->assertNull(
			\Newspack_Nodes\Core::node( 'firehose-workers.p1' ),
			'connect_worker_input must mount only the named worker, not every live worker'
		);
	}

	// ── mount_tables command ─────────────────────────────────────────────────

	public function test_mount_tables_mounts_what_an_active_topology_declares(): void {
		\file_put_contents( "{$this->stock}/kea-base.tsl", "make_node Table lab-7:rook rook:p{partition} 37 sqlite\n" );
		\file_put_contents( "{$this->stock}/kea-a.tsl", "var num_partitions = 2\ninclude kea-base\nmake_node Table lab-7:kea kea:p{partition} 777 sqlite\n" );
		\update_option( 'newspack_nodes_topologies', [ 'kea-a' ] );
		Config::reset();
		foreach ( [ 'lab-7:kea', 'lab-7:rook' ] as $table ) {
			foreach ( [ 0, 1 ] as $p ) {
				new \Newspack_Nodes\Sqlite_Arm( \Newspack_Nodes\Table_Node::file( $table, $p ), 'kea:p3' );
			}
		}
		\Newspack_Nodes\Bootstrap::mount_request_graph();

		$this->assertSame( '', ( new Topologies_CI_Node() )->dispatch( 'mount_tables', [ 'kea-a' ] ) );

		$this->assertInstanceOf( \Newspack_Nodes\Table_Node::class, \Newspack_Nodes\Core::node( 'lab-7:kea.p1' ) );
		$this->assertInstanceOf( \Newspack_Nodes\Table_Node::class, \Newspack_Nodes\Core::node( 'lab-7:rook.p1' ), 'an included Table mounts too' );
		$this->assertTrue( \Newspack_Nodes\Bootstrap::door_mounted( 'lab-7:kea.p1' ), 'the door may route to what the mount built' );
	}

	/**
	 * The door routes a message only to what a gated mount built: a node
	 * merely registered by name, or a mounted node replaced under the same
	 * name, is not on the record.
	 */
	public function test_only_a_gated_mount_puts_a_node_on_the_door_record(): void {
		\mkdir( "{$this->base_dir}/locks/firehose-workers.p0.lock.d", 0755, true );
		\mkdir( "{$this->base_dir}/ipc/firehose-workers.p0/input", 0755, true );
		( new Topologies_CI_Node() )->dispatch( 'connect_worker_input', [ 'firehose-workers.p0' ] );
		$this->assertTrue( \Newspack_Nodes\Bootstrap::door_mounted( 'firehose-workers.p0' ) );

		$named = new \Newspack_Nodes\Partition_Node();
		$named->name( 'kea:topic' );
		$this->assertFalse( \Newspack_Nodes\Bootstrap::door_mounted( 'kea:topic' ) );

		\Newspack_Nodes\Core::node( 'firehose-workers.p0' )->remove_node();
		( new \Newspack_Nodes\Partition_Node() )->name( 'firehose-workers.p0' );
		$this->assertFalse( \Newspack_Nodes\Bootstrap::door_mounted( 'firehose-workers.p0' ), 'a replacement under the mounted name is not the mount' );
	}

	public function test_mount_tables_leaves_a_row_table_unmounted(): void {
		\file_put_contents( "{$this->stock}/wombat-a.tsl", "make_node Row_Table wombats-6620 Wombat\nmake_node Table lab-7:kea kea:p{partition} 777 sqlite\n" );
		\update_option( 'newspack_nodes_topologies', [ 'wombat-a' ] );
		Config::reset();
		new \Newspack_Nodes\Sqlite_Arm( \Newspack_Nodes\Table_Node::file( 'lab-7:kea', 0 ), 'kea:p3' );
		\Newspack_Nodes\Bootstrap::mount_request_graph();

		$this->assertSame( '', ( new Topologies_CI_Node() )->dispatch( 'mount_tables', [ 'wombat-a' ] ) );

		$this->assertInstanceOf( \Newspack_Nodes\Table_Node::class, \Newspack_Nodes\Core::node( 'lab-7:kea.p0' ) );
		$this->assertNull( \Newspack_Nodes\Core::node( 'wombats-6620.p0' ), 'a Row_Table answers ROWS to its owner alone' );
	}

	public function test_mount_tables_refuses_an_inactive_topology(): void {
		\file_put_contents( "{$this->stock}/kea-idle.tsl", "make_node Table lab-7:kea kea:p{partition} 777 sqlite\n" );
		\Newspack_Nodes\Bootstrap::mount_request_graph();
		try {
			Topologies_CI_Node::cmd_mount_tables( [ 'topology' => 'kea-idle' ] );
			$this->fail( 'an inactive topology mounted its Tables' );
		} catch ( \RuntimeException $e ) {
			$this->assertSame( 'mount_tables: kea-idle is not active', $e->getMessage() );
		}
		$this->assertNull( \Newspack_Nodes\Core::node( 'lab-7:kea.p0' ) );
	}

	public function test_mount_tables_is_refused_to_a_caller_without_manage(): void {
		\file_put_contents( "{$this->stock}/kea-a.tsl", "make_node Table lab-7:kea kea:p{partition} 777 sqlite\n" );
		\update_option( 'newspack_nodes_topologies', [ 'kea-a' ] );
		Config::reset();
		$GLOBALS['_wp_test_current_user_can'] = [];

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'mount_tables', [ 'kea-a' ] );

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'permission denied: manage capability required', $result );
		$this->assertNull( \Newspack_Nodes\Core::node( 'lab-7:kea.p0' ) );
	}

	public function test_mount_tables_is_a_manage_command(): void {
		$entry = \array_values( \array_filter( Topologies_CI_Node::node_schema()['commands'], static fn ( array $c ): bool => 'mount_tables' === $c['name'] ) )[0];
		$this->assertArrayNotHasKey( 'capability', $entry, 'the mount is the gate (ADR-23)' );
	}

	// ── dump command ─────────────────────────────────────────────────────────

	public function test_dump_returns_every_topology_with_its_nested_structure(): void {
		\file_put_contents( "{$this->user}/dumped-alpha.tsl", "include stockbase\nmake_node Echo alpha\n" );
		\file_put_contents( "{$this->stock}/stockbase.tsl", "make_node Echo base\n" );

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'dump' );

		$this->assertIsArray( $result );
		$this->assertArrayHasKey( 'user_dir', $result );
		$names = \array_column( $result['topologies'], 'name' );
		$this->assertContains( 'dumped-alpha', $names );
		$row = $result['topologies'][ \array_search( 'dumped-alpha', $names, true ) ];
		$this->assertSame( 'user', $row['source'] );
		$this->assertIsArray( $row['frontmatter'] );
		$this->assertSame( [ 'stockbase' ], $row['includes'], 'each row nests its include list' );
	}

	/** The verb is `dump`; nothing answers to `list`, per docs/stability.md. */
	public function test_list_is_refused_as_an_unknown_command(): void {
		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'list' );

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'unknown command: list', $result );
	}

	public function test_dump_returns_empty_when_no_topologies(): void {
		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'dump' );

		$this->assertIsArray( $result );
		$this->assertSame( [], $result['topologies'] );
		$this->assertSame( $this->user, $result['user_dir'] );
	}

	public function test_dump_returns_stock_topology_with_source_stock(): void {
		\file_put_contents( "{$this->stock}/alpha.tsl", "make_node Echo a\n" );

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'dump' );

		$this->assertCount( 1, $result['topologies'] );
		$entry = $result['topologies'][0];
		$this->assertSame( 'alpha', $entry['name'] );
		$this->assertSame( 'stock', $entry['source'] );
		$this->assertFalse( $entry['active'] );
		$this->assertIsArray( $entry['frontmatter'] );
	}

	public function test_dump_returns_user_topology_with_source_user(): void {
		\file_put_contents( "{$this->user}/beta.tsl", "make_node Echo b\n" );

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'dump' );

		$this->assertCount( 1, $result['topologies'] );
		$this->assertSame( 'user', $result['topologies'][0]['source'] );
	}

	public function test_dump_sends_a_digit_named_topology_name_as_a_string(): void {
		\file_put_contents( "{$this->user}/7319.tsl", "make_node Echo e\n" );

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'dump' );

		$this->assertSame( '7319', $result['topologies'][0]['name'] );
	}

	public function test_dump_names_a_stock_topology_stock_beside_an_inert_user_copy(): void {
		\file_put_contents( "{$this->stock}/dual.tsl", "make_node Echo s\n" );
		\file_put_contents( "{$this->user}/dual.tsl",  "make_node Echo u\n" );

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'dump' );

		$this->assertSame( 'stock', $result['topologies'][0]['source'] );
	}

	public function test_dump_sorts_alphabetically(): void {
		\file_put_contents( "{$this->stock}/zeta.tsl",  "" );
		\file_put_contents( "{$this->stock}/alpha.tsl", "" );
		\file_put_contents( "{$this->stock}/middle.tsl", "" );

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'dump' );
		$names  = \array_column( $result['topologies'], 'name' );

		$this->assertSame( [ 'alpha', 'middle', 'zeta' ], $names );
	}

	public function test_dump_is_denied_to_a_caller_holding_nothing(): void {
		$GLOBALS['_wp_test_current_user_can'] = [];
		\file_put_contents( "{$this->stock}/alpha.tsl", "make_node Echo a\n" );

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'dump' );

		// `dump` reads; the role it names in the refusal is its declared one.
		$this->assertSame( "permission denied: read capability required\n", $result );
	}

	public function test_dump_marks_active_via_topologies_filter(): void {
		\file_put_contents( "{$this->stock}/active-one.tsl", "" );
		\file_put_contents( "{$this->stock}/inactive.tsl",   "" );
		\add_filter(
			'newspack_nodes/topologies',
			static function ( array $topologies ): array {
				$topologies['active-one'] = [
					'topology'       => 'active-one',
					'num_partitions' => 1,
					'stale_timeout'  => 60,
				];
				return $topologies;
			}
		);
		// `active` is derived from the operator overlay, not catalog membership.
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'active-one' ];
		Config::reset();

		try {
			$result  = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'dump' );
			$by_name = \array_column( $result['topologies'], null, 'name' );

			$this->assertTrue( $by_name['active-one']['active'] );
			$this->assertFalse( $by_name['inactive']['active'] );
		} finally {
			unset( $GLOBALS['_wp_options']['newspack_nodes_topologies'] );
			Config::reset();
		}
	}

	public function test_dump_includes_frontmatter_from_tsl(): void {
		\file_put_contents(
			"{$this->stock}/with-vars.tsl",
			"var num_partitions = 4\nvar stale_timeout = 120\nmake_node Echo e\n"
		);

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'dump' );
		$entry  = $result['topologies'][0];

		$this->assertSame( 'with-vars', $entry['name'] );
		$this->assertSame( '4',   $entry['frontmatter']['num_partitions'] );
		$this->assertSame( '120', $entry['frontmatter']['stale_timeout'] );
	}

	public function test_dump_includes_num_partitions_derived_from_frontmatter(): void {
		\file_put_contents(
			"{$this->stock}/with-vars.tsl",
			"var num_partitions = 4\nmake_node Echo e\n"
		);

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'dump' );
		$entry  = $result['topologies'][0];

		// The Path menu needs a numeric partition count; the raw frontmatter
		// value is a string, so the entry carries a derived int alongside it.
		$this->assertSame( 4, $entry['num_partitions'] );
	}

	public function test_dump_num_partitions_prefers_catalog_count(): void {
		\file_put_contents( "{$this->stock}/cat.tsl", '' );
		\add_filter(
			'newspack_nodes/topologies',
			static function ( array $topologies ): array {
				$topologies['cat'] = [
					'topology'       => 'cat',
					'num_partitions' => 3,
					'stale_timeout'  => 60,
				];
				return $topologies;
			}
		);

		$result  = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'dump' );
		$by_name = \array_column( $result['topologies'], null, 'name' );

		$this->assertSame( 3, $by_name['cat']['num_partitions'] );
	}

	// ── get command ──────────────────────────────────────────────────────────

	public function test_get_returns_tsl_body_with_source_stock(): void {
		\file_put_contents( "{$this->stock}/some-topology.tsl", "make_node Echo e\n" );

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'get',
			'some-topology'
		);

		$this->assertSame( 'some-topology', $result['name'] );
		$this->assertSame( 'stock', $result['source'] );
		// cmd_get returns the topology body verbatim — the reserved `_repl` anchor
		// is injected editor-side (withReplAnchor), never baked into the response,
		// so it can't round-trip into a persisted .tsl.
		$this->assertSame(
			"make_node Echo e\n",
			$result['tsl']
		);
	}

	/**
	 * A user file does not shadow stock, so `get` shows what actually RUNS —
	 * the stock body. `source` still reports both copies exist, because they do;
	 * a user file that resolution ignores is exactly what an operator needs to
	 * see.
	 */
	public function test_get_returns_the_stock_body_that_actually_runs(): void {
		\file_put_contents( "{$this->stock}/dual.tsl", "make_node Echo stock\n" );
		\file_put_contents( "{$this->user}/dual.tsl",  "make_node Echo user\n" );

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'get',
			'dual'
		);

		$this->assertSame( 'stock', $result['source'] );
		$this->assertSame(
			"make_node Echo stock\n",
			$result['tsl']
		);
	}

	/**
	 * Refuse the write rather than accept a file resolution will ignore. Saved
	 * under a stock name, it would sit inert on disk while the editor reported
	 * success.
	 */
	public function test_save_refuses_a_name_a_stock_dir_already_provides(): void {
		\file_put_contents( "{$this->stock}/dual.tsl", "make_node Echo stock\n" );

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'dual', "make_node Echo mine\n" ]
		);

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'a stock topology owns that name', $result );
		$this->assertFileDoesNotExist( "{$this->user}/dual.tsl" );
	}

	public function test_get_rejects_unknown_topology(): void {
		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'get',
			'does-not-exist'
		);

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'no topology named', $result );
		$this->assertStringContainsString( 'does-not-exist', $result );
	}

	public function test_get_rejects_invalid_name(): void {
		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'get',
			'../etc/passwd'
		);

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'invalid name', $result );
	}

	// ── save command ─────────────────────────────────────────────────────────

	public function test_save_writes_tsl_file_under_user_dir(): void {
		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'fresh', "make_node Echo e\n" ]
		);

		$this->assertSame( 'fresh', $result['name'] );
		$this->assertSame( "{$this->user}/fresh.tsl", $result['path'] );
		$this->assertSame( [], $result['restarted_fleets'] );
		$this->assertSame(
			"make_node Echo e\n",
			\file_get_contents( "{$this->user}/fresh.tsl" )
		);
	}

	/**
	 * A save writes `<name>.tsl`, so a `<name>.tsl.php` already in the user dir
	 * must not win, or the save silently does nothing.
	 */
	public function test_a_saved_topology_wins_over_a_guarded_file_in_the_user_dir(): void {
		\file_put_contents( "{$this->user}/ferry.tsl.php", Topology_Registry::GUARD_LINE . "\nmake_node Echo stale\n" );

		CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'ferry', "make_node Echo saved\n" ]
		);

		$this->assertSame( "{$this->user}/ferry.tsl", Topology_Registry::resolve( 'ferry' ) );
		$this->assertStringContainsString( 'make_node Echo saved', (string) \file_get_contents( (string) Topology_Registry::resolve( 'ferry' ) ) );
	}

	public function test_save_then_get_round_trips(): void {
		CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'roundtrip', "make_node Tee t\nmake_node Echo e\n" ]
		);
		CommandHarness::reset();

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'get',
			'roundtrip'
		);

		$this->assertSame( 'user', $result['source'] );
		$this->assertSame(
			"make_node Tee t\nmake_node Echo e\n",
			$result['tsl']
		);
	}

	/**
	 * The saved body's OWN make_node can collide with a borrowed one. Caught at
	 * save, not at boot: `make_node` throws on a conflicting redeclaration, so a
	 * body that saves clean here would kill the worker on its next spawn.
	 */
	public function test_save_rejects_a_node_that_conflicts_with_an_included_one(): void {
		\file_put_contents( "{$this->stock}/zebra-base.tsl", "make_node Tee shared-tee\n" );

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'clash-top', "include zebra-base\nmake_node Echo shared-tee\n" ]
		);

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'validation failed', $result );
		$this->assertStringContainsString( 'shared-tee', $result );
	}

	/**
	 * An include whose `make_node` its class refuses — an InvalidArgumentException
	 * at load — fails the save under the same prefix as a parse error.
	 */
	public function test_save_reports_an_included_line_the_class_refuses_as_a_validation_failure(): void {
		\file_put_contents( "{$this->stock}/ibis-base-5108.tsl", "make_node Remote_Source pull:ibis ibis-4403 /var/ibis/off /var/ibis/dl egret.p3=heron-8812\n" );

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'ibis-top-5108', "include ibis-base-5108\nmake_node Echo e\n" ]
		);

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'validation failed: ', $result );
		$this->assertStringContainsString( 'too many arguments: 4 given, 3 accepted', \html_entity_decode( $result, \ENT_QUOTES ) );
		$this->assertFileDoesNotExist( "{$this->user}/ibis-top-5108.tsl" );
	}

	/** An IDENTICAL redeclaration is legal — make_node collapses it. */
	public function test_save_accepts_a_node_declared_identically_by_an_include(): void {
		\file_put_contents( "{$this->stock}/zebra-base.tsl", "make_node Grep shared-grep giraffe-pattern\n" );

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'twin-top', "include zebra-base\nmake_node Grep shared-grep giraffe-pattern\n" ]
		);

		$this->assertIsArray( $result );
		$this->assertSame( 'twin-top', $result['name'] );
	}

	public function test_save_rejects_invalid_tsl_with_line_number(): void {
		// Line 3 ends with a trailing backslash and nothing follows it, so the
		// statement never terminates. The interpreter must report the 1-based
		// PHYSICAL line so the editor can position the cursor. (Unknown verbs are
		// NOT a save-time error — they surface at runtime as `unknown command`.)
		$tsl = "make_node Echo e\nmake_node Tee t\nmake_node Echo x\\\n";

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'bad-verb', $tsl ]
		);

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'validation failed', $result );
		$this->assertStringContainsString( 'line 3', $result );
	}

	/**
	 * The reported line must be the SOURCE line, not the statement index.
	 * `split_statements()` drops blank lines and collapses a quoted run spanning
	 * several physical lines, so counting statements puts the editor's cursor on
	 * the wrong line — the one thing this validation exists to get right. Here
	 * the fault is on physical line 7 and is only the 3rd statement.
	 */
	public function test_save_reports_the_physical_source_line_not_the_statement_index(): void {
		$tsl = "make_node Echo e\n"          // line 1, statement 1
			. "\n"                           // line 2 (dropped)
			. "make_node Grep g \"multi\n"   // line 3, statement 2 starts
			. "line\n"                       // line 4
			. "quoted\"\n"                   // line 5 — statement 2 ends
			. "\n"                           // line 6 (dropped)
			. "make_node Echo x\\\n";        // line 7, statement 3 — unterminated

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'off-by-lines', $tsl ]
		);

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'validation failed', $result );
		$this->assertStringContainsString( 'line 7', $result );
		$this->assertStringNotContainsString( 'line 3', $result );
	}

	/**
	 * A trailing backslash mid-file is a legal continuation the runtime joins;
	 * only an unterminated one at EOF is an error. Rejecting every continuation
	 * made a body the Shell executes fine unsaveable.
	 */
	public function test_save_accepts_a_backslash_continuation_that_terminates(): void {
		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'continued-top', "make_node Grep g \\\n    zebra-pattern\n" ]
		);

		$this->assertIsArray( $result );
		$this->assertSame( 'continued-top', $result['name'] );
	}

	public function test_save_rejects_body_too_large(): void {
		// Arguments just over 1 MiB: a `big` name plus a padded comment-line
		// body. The size guard measures the whole packed envelope and trips
		// before the body is parsed.
		$args = [ 'big', '# ' . \str_repeat( 'x', 1048577 ) ];
		$this->assertGreaterThan( 1048576, \strlen( $args[1] ) );

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'save', $args );

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'too large', $result );
	}

	public function test_save_accepts_large_body_under_one_mib(): void {
		// A real captured graph (hundreds of KiB of make_node lines) is well
		// over 64 KiB but under the 1 MiB cap — it must save.
		// The guard measures BYTES, so the padding rides in the node names:
		// 200 declarations weigh more than 10,000 bare ones and parse in a
		// fiftieth of the time, which keeps the case inside its budget.
		$body = '';
		for ( $i = 0; $i < 200; $i++ ) {
			$body .= 'make_node Tee t' . $i . \str_repeat( 'x', 400 ) . "\n";
		}
		$this->assertGreaterThan( 65536, \strlen( $body ) );
		$this->assertLessThan( 1048576, \strlen( $body ) );

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'save', [ 'big', $body ] );

		$this->assertIsArray( $result );
		$this->assertSame( 'big', $result['name'] );
		$this->assertSame( $body, \file_get_contents( "{$this->user}/big.tsl" ) );
	}

	public function test_save_rejects_invalid_name(): void {
		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'bad.name', "make_node Echo e\n" ]
		);

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'invalid name', $result );
	}

	public function test_save_rejects_missing_tsl(): void {
		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			'no-body'
		);

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'tsl', $result );
	}

	public function test_save_requires_manage_options(): void {
		$GLOBALS['_wp_test_current_user_can'] = [];

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'nope', "make_node Echo e\n" ]
		);

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'permission denied', $result );
	}

	public function test_save_fires_restart_fleet_for_active_topology(): void {
		\add_filter(
			'newspack_nodes/topologies',
			static function ( array $topologies ): array {
				$topologies['active-one'] = [
					'topology'       => 'active-one',
					'num_partitions' => 1,
					'stale_timeout'  => 60,
				];
				return $topologies;
			}
		);
		$fired = [];
		\add_action(
			'newspack_nodes/restart_fleet',
			static function ( string $name ) use ( &$fired ): void {
				$fired[] = $name;
			}
		);

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'active-one', "make_node Echo e\n" ]
		);

		$this->assertSame( [ 'active-one' ], $result['restarted_fleets'] );
		$this->assertSame( [ 'active-one' ], $fired );
	}

	/**
	 * A topology's content changes when any of its INCLUDES changes, so saving
	 * a child leaves every parent that composes it running the old graph —
	 * silently, because the child itself is usually not an active fleet.
	 */
	public function test_save_restarts_the_active_parents_that_include_it(): void {
		\add_filter(
			'newspack_nodes/topologies',
			static function ( array $topologies ): array {
				$topologies['parent-fleet'] = [
					'topology'       => 'parent-fleet',
					'num_partitions' => 1,
					'stale_timeout'  => 60,
				];
				return $topologies;
			}
		);
		\file_put_contents(
			"{$this->user}/shared-child.tsl",
			"make_node Echo child\n"
		);
		\file_put_contents(
			"{$this->user}/parent-fleet.tsl",
			"include shared-child\nmake_node Echo own\n"
		);
		$fired = [];
		\add_action(
			'newspack_nodes/restart_fleet',
			static function ( string $name ) use ( &$fired ): void {
				$fired[] = $name;
			}
		);

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'shared-child', "make_node Echo renamed\n" ]
		);

		$this->assertSame( [ 'parent-fleet' ], $result['restarted_fleets'] );
		$this->assertSame( [ 'parent-fleet' ], $fired );
	}

	/**
	 * The write already happened. An active fleet whose include graph cannot
	 * be resolved — including the one the just-deleted child left dangling —
	 * must not turn a completed delete into a reported failure.
	 */
	public function test_delete_survives_an_active_fleet_with_a_broken_include(): void {
		\add_filter(
			'newspack_nodes/topologies',
			static function ( array $topologies ): array {
				$topologies['parent-fleet'] = [
					'topology'       => 'parent-fleet',
					'num_partitions' => 1,
					'stale_timeout'  => 60,
				];
				return $topologies;
			}
		);
		\file_put_contents(
			"{$this->user}/doomed-child.tsl",
			"make_node Echo child\n"
		);
		\file_put_contents(
			"{$this->user}/parent-fleet.tsl",
			"include doomed-child\nmake_node Echo own\n"
		);

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'delete',
			[ 'doomed-child' ]
		);

		$this->assertIsArray( $result );
		$this->assertFileDoesNotExist( "{$this->user}/doomed-child.tsl" );
	}

	/**
	 * A dangling include is not the only way a fleet's file resists reading:
	 * `direct_includes` PARSES, and the tokenizer throws on an unterminated
	 * quote. One active fleet carrying an unbalanced quote turned every later
	 * save and delete into a reported failure — after the write had already
	 * happened, and with earlier fleets already restarted.
	 */
	public function test_delete_survives_an_active_fleet_whose_tsl_will_not_parse(): void {
		\add_filter(
			'newspack_nodes/topologies',
			static function ( array $topologies ): array {
				$topologies['unparseable-fleet'] = [
					'topology'       => 'unparseable-fleet',
					'num_partitions' => 1,
					'stale_timeout'  => 60,
				];
				return $topologies;
			}
		);
		\file_put_contents(
			"{$this->user}/spare-child.tsl",
			"make_node Echo child\n"
		);
		// Unterminated quote: parse_statements raises "got EOF while waiting".
		\file_put_contents(
			"{$this->user}/unparseable-fleet.tsl",
			"make_node Grep own 'never-closed\n"
		);

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'delete',
			[ 'spare-child' ]
		);

		$this->assertIsArray( $result );
		$this->assertFileDoesNotExist( "{$this->user}/spare-child.tsl" );
	}

	/**
	 * One fleet with a dangling include must not be restarted by every
	 * unrelated save from then on — that is a permanent restart loop.
	 */
	public function test_save_ignores_a_broken_fleet_that_does_not_name_it(): void {
		\add_filter(
			'newspack_nodes/topologies',
			static function ( array $topologies ): array {
				$topologies['broken-fleet'] = [
					'topology'       => 'broken-fleet',
					'num_partitions' => 1,
					'stale_timeout'  => 60,
				];
				return $topologies;
			}
		);
		\file_put_contents(
			"{$this->user}/broken-fleet.tsl",
			"include nonesuch\nmake_node Echo own\n"
		);
		$fired = [];
		\add_action(
			'newspack_nodes/restart_fleet',
			static function ( string $name ) use ( &$fired ): void {
				$fired[] = $name;
			}
		);

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'unrelated', "make_node Echo e\n" ]
		);

		$this->assertSame( [], $result['restarted_fleets'] );
		$this->assertSame( [], $fired );
	}

	/**
	 * A substring test would restart `broken-fleet` when saving `log`, whose
	 * name appears inside `catalog` in the failure message.
	 */
	public function test_broken_fleet_matches_on_a_token_not_a_substring(): void {
		\add_filter(
			'newspack_nodes/topologies',
			static function ( array $topologies ): array {
				$topologies['broken-fleet'] = [
					'topology'       => 'broken-fleet',
					'num_partitions' => 1,
					'stale_timeout'  => 60,
				];
				return $topologies;
			}
		);
		\file_put_contents(
			"{$this->user}/broken-fleet.tsl",
			"include catalog\nmake_node Echo own\n"
		);
		$fired = [];
		\add_action(
			'newspack_nodes/restart_fleet',
			static function ( string $name ) use ( &$fired ): void {
				$fired[] = $name;
			}
		);

		CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'log', "make_node Echo e\n" ]
		);

		$this->assertSame( [], $fired );
	}

	/**
	 * A fleet that genuinely composes the saved topology must restart even
	 * when its graph will not COMPOSE — a make_node conflict names nodes, not
	 * topologies, so matching the error text misses exactly this case.
	 */
	public function test_save_restarts_a_parent_whose_graph_will_not_compose(): void {
		\add_filter(
			'newspack_nodes/topologies',
			static function ( array $topologies ): array {
				$topologies['parent-fleet'] = [
					'topology'       => 'parent-fleet',
					'num_partitions' => 1,
					'stale_timeout'  => 60,
				];
				return $topologies;
			}
		);
		\file_put_contents(
			"{$this->user}/shared-child.tsl",
			"make_node Echo clash\n"
		);
		// Same node name, a DIFFERENT type: composing throws make_node conflict.
		\file_put_contents(
			"{$this->user}/parent-fleet.tsl",
			"include shared-child\nmake_node Tee clash\n"
		);
		$fired = [];
		\add_action(
			'newspack_nodes/restart_fleet',
			static function ( string $name ) use ( &$fired ): void {
				$fired[] = $name;
			}
		);

		CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'shared-child', "make_node Echo clash\n" ]
		);

		$this->assertSame( [ 'parent-fleet' ], $fired );
	}

	public function test_save_does_not_fire_restart_for_inactive_topology(): void {
		$fired = [];
		\add_action(
			'newspack_nodes/restart_fleet',
			static function ( string $name ) use ( &$fired ): void {
				$fired[] = $name;
			}
		);

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'dormant', "make_node Echo e\n" ]
		);

		$this->assertSame( [], $result['restarted_fleets'] );
		$this->assertSame( [], $fired );
	}

	public function test_save_creates_user_dir_when_missing(): void {
		$nested = $this->user . '/nested/deeper';
		Topology_Registry::register_user_dir( $nested );

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'auto-mkdir', "make_node Echo e\n" ]
		);

		$this->assertDirectoryExists( $nested );
		$this->assertFileExists( $nested . '/auto-mkdir.tsl' );
		$this->assertSame( $nested . '/auto-mkdir.tsl', $result['path'] );
	}

	// ── delete command ───────────────────────────────────────────────────────

	public function test_delete_removes_user_file_and_returns_path(): void {
		$path = "{$this->user}/to-delete.tsl";
		\file_put_contents( $path, "make_node Echo e\n" );

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'delete',
			'to-delete'
		);

		$this->assertSame( [ 'name', 'deleted', 'pruned_active', 'restarted_fleets' ], \array_keys( $result ) );
		$this->assertSame( 'to-delete', $result['name'] );
		$this->assertSame( $path, $result['deleted'] );
		$this->assertFileDoesNotExist( $path );
	}

	public function test_delete_that_prunes_the_active_set_asks_live_workers_to_reload(): void {
		\file_put_contents( "{$this->user}/orphan.tsl", "make_node Echo e\n" );
		\file_put_contents( "{$this->user}/other.tsl", "make_node Echo o\n" );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'orphan', 'other' ];
		$other = "{$this->base_dir}/locks/other.p0.lock.d";
		\mkdir( $other, 0755, true );
		\file_put_contents( "{$other}/heartbeat", (string) \getmypid() );

		CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'delete', 'orphan' );

		$this->assertFileExists( "{$other}/" . \Newspack_Nodes\Lock_Node::RELOAD_FLAG );
	}

	public function test_delete_prunes_active_entry_when_no_stock_copy_remains(): void {
		// User-only topology, in the active set. After delete there is no stock
		// copy to fall back to, so a dangling active entry would be orphaned —
		// the delete must prune it from newspack_nodes_topologies.
		\file_put_contents( "{$this->user}/orphan.tsl", "make_node Echo e\n" );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'orphan', 'other' ];

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'delete',
			'orphan'
		);

		$this->assertTrue( $result['pruned_active'] );
		$this->assertSame(
			[ 'other' ],
			$GLOBALS['_wp_options']['newspack_nodes_topologies']
		);
	}

	/** A prune keeps an entry that is not a string, so the unreadable report still names it. */
	public function test_delete_prune_keeps_an_active_set_entry_that_is_not_a_string(): void {
		\file_put_contents( "{$this->user}/kea-7324.tsl", "make_node Echo e\n" );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'kea-7324', 7319 ];

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'delete', 'kea-7324' );

		$this->assertTrue( $result['pruned_active'] );
		$this->assertSame( [ 7319 ], $GLOBALS['_wp_options']['newspack_nodes_topologies'] );
	}

	public function test_delete_keeps_active_entry_when_a_stock_copy_exists(): void {
		// A user file sits beside a stock copy of the same name. Deleting it
		// leaves the stock version resolving and running, so the active entry
		// must stay: pruning it would stop a topology that still exists.
		\file_put_contents( "{$this->stock}/shadowed.tsl", "make_node Echo s\n" );
		\file_put_contents( "{$this->user}/shadowed.tsl",  "make_node Echo u\n" );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'shadowed' ];

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'delete',
			'shadowed'
		);

		$this->assertFalse( $result['pruned_active'] );
		$this->assertSame(
			[ 'shadowed' ],
			$GLOBALS['_wp_options']['newspack_nodes_topologies']
		);
	}

	public function test_delete_fires_restart_fleet_for_active_topology(): void {
		// Symmetry with save: the deleted file ran, so its fleet restarts.
		\file_put_contents( "{$this->user}/kiwi-41.tsl", "make_node Echo u\n" );
		$fired = $this->record_restarts( 'kiwi-41' );

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'delete', 'kiwi-41' );

		$this->assertSame( [ 'kiwi-41' ], $result['restarted_fleets'] );
		$this->assertSame( [ 'kiwi-41' ], $fired->getArrayCopy() );
	}

	/** A user file beside a stock copy never ran, so deleting it restarts nothing. */
	public function test_delete_beside_a_stock_copy_restarts_nothing(): void {
		\file_put_contents( "{$this->stock}/shadowed.tsl", "make_node Echo s\n" );
		\file_put_contents( "{$this->user}/shadowed.tsl",  "make_node Echo u\n" );
		$fired = $this->record_restarts( 'shadowed' );

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'delete', 'shadowed' );

		$this->assertSame( [], $result['restarted_fleets'] );
		$this->assertSame( [], $fired->getArrayCopy() );
	}

	/**
	 * Declare `$name` an active one-partition topology and record each
	 * `newspack_nodes/restart_fleet` fired.
	 *
	 * @param string $name Topology name.
	 * @return \ArrayObject<int,string> The fleets restarted, in order.
	 */
	private function record_restarts( string $name ): \ArrayObject {
		\add_filter(
			'newspack_nodes/topologies',
			static function ( array $topologies ) use ( $name ): array {
				$topologies[ $name ] = [
					'topology'       => $name,
					'num_partitions' => 1,
					'stale_timeout'  => 60,
				];
				return $topologies;
			}
		);
		$fired = new \ArrayObject();
		\add_action(
			'newspack_nodes/restart_fleet',
			static function ( string $fleet ) use ( $fired ): void {
				$fired[] = $fleet;
			}
		);
		return $fired;
	}

	public function test_delete_does_not_fire_restart_for_inactive_topology(): void {
		\file_put_contents( "{$this->user}/dormant.tsl", "make_node Echo e\n" );
		$fired = [];
		\add_action(
			'newspack_nodes/restart_fleet',
			static function ( string $name ) use ( &$fired ): void {
				$fired[] = $name;
			}
		);

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'delete',
			'dormant'
		);

		$this->assertSame( [], $result['restarted_fleets'] );
		$this->assertSame( [], $fired );
	}

	public function test_delete_rejects_when_no_user_file_exists(): void {
		// Stock copy present, but no user file — delete is illegal because
		// stock topologies are immutable.
		\file_put_contents( "{$this->stock}/stock-only.tsl", "make_node Echo e\n" );

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'delete',
			'stock-only'
		);

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'no user-saved topology', $result );
	}

	public function test_delete_rejects_invalid_name(): void {
		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'delete',
			'../bad'
		);

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'invalid name', $result );
	}

	public function test_save_succeeds_without_arming_a_gc_flag(): void {
		// The GC runs every fleet config-check tick against the
		// config-declared set, so save arms no dirty flag — it just
		// persists the topology.
		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'armed', "make_node Partition p\n" ]
		);

		$this->assertSame( 'armed', $result['name'] );
		$this->assertFileExists( $result['path'] );
	}

	public function test_delete_succeeds_without_arming_a_gc_flag(): void {
		CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'to-remove', "make_node Partition p\n" ]
		);
		CommandHarness::reset();

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'delete',
			'to-remove'
		);

		$this->assertSame( 'to-remove', $result['name'] );
		$this->assertStringEndsWith( 'to-remove.tsl', $result['deleted'] );
	}

	public function test_get_reports_read_failure_when_resolved_file_is_unreadable(): void {
		// resolve() succeeds (the file exists), but file_get_contents fails — the
		// command surfaces a read-failure error rather than returning an empty body.
		$path = "{$this->stock}/unreadable.tsl";
		\file_put_contents( $path, "make_node Echo e\n" );
		\chmod( $path, 0000 );

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'get', 'unreadable' );

		\chmod( $path, 0644 );
		$this->assertIsString( $result );
		$this->assertStringContainsString( 'failed to read topology file', $result );
	}

	/**
	 * One condition, one message. save and delete each resolve the same
	 * `<user_dir>/<name>.tsl`, and each carried its own wording for "there is no
	 * user dir" — so an operator hitting the identical misconfiguration read two
	 * different errors depending on which command they reached first.
	 */
	public function test_save_and_delete_report_a_missing_user_dir_identically(): void {
		Topology_Registry::register_user_dir( '' );

		$saved = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'orphan', "make_node Echo e\n" ]
		);
		CommandHarness::reset();
		$deleted = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'delete', 'orphan' );

		$this->assertIsString( $saved );
		$this->assertIsString( $deleted );
		$this->assertSame( $saved, $deleted );
		$this->assertStringContainsString( 'no user dir configured', $saved );
	}

	public function test_save_reports_mkdir_failure_when_user_dir_path_is_blocked(): void {
		// A regular file sits where a path segment of the user dir must be a
		// directory, so the recursive mkdir can't create it.
		$blocker = "{$this->base_dir}/blocker";
		\file_put_contents( $blocker, 'x' );
		Topology_Registry::register_user_dir( "{$blocker}/sub" );

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'fresh', "make_node Echo e\n" ]
		);

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'failed to create user dir', $result );
	}

	public function test_save_reports_write_failure_into_readonly_user_dir(): void {
		$readonly              = $this->make_temp_dir( 'topologies-ci-readonly-' );
		$this->readonly_dirs[] = $readonly; // tearDown restores 0700 + removes it.
		Topology_Registry::register_user_dir( $readonly );
		\chmod( $readonly, 0500 );

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'fresh', "make_node Echo e\n" ]
		);

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'failed to write topology file', $result );
	}

	public function test_delete_reports_unlink_failure_when_user_dir_is_readonly(): void {
		// The file exists (is_file passes through the dir's r-x bits), but the
		// directory is read-only so the unlink can't remove it.
		$readonly = $this->make_temp_dir( 'topologies-ci-locked-' );
		\file_put_contents( "{$readonly}/stuck.tsl", "make_node Echo e\n" );
		$this->readonly_dirs[] = $readonly; // tearDown restores 0700 + removes it.
		Topology_Registry::register_user_dir( $readonly );
		\chmod( $readonly, 0500 );

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'delete', 'stuck' );

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'failed to unlink topology file', $result );
	}

	// ── activate / deactivate commands ─────────────────────────────────────────

	public function test_activate_adds_to_active_set_and_returns_spawn_count(): void {
		\file_put_contents( "{$this->stock}/alpha.tsl", "var num_partitions = 2\nmake_node Echo e\n" );
		$GLOBALS['_test_outbound_posts'] = [];

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'activate', 'alpha' );

		$this->assertSame( 'alpha', $result['name'] );
		$this->assertTrue( $result['active'] );
		$this->assertSame( 2, $result['spawned'] );
		$this->assertContains( 'alpha', (array) \get_option( 'newspack_nodes_topologies', [] ) );
	}

	public function test_activate_rejects_unknown_topology(): void {
		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'activate', 'ghost' );

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'unknown topology', $result );
	}

	public function test_deactivate_removes_from_active_set(): void {
		\file_put_contents( "{$this->stock}/alpha.tsl", "make_node Echo e\n" );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'alpha' ];
		Config::reset();

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'deactivate', 'alpha' );

		$this->assertSame( 'alpha', $result['name'] );
		$this->assertFalse( $result['active'] );
		$this->assertNotContains( 'alpha', (array) \get_option( 'newspack_nodes_topologies', [] ) );
	}

	public function test_delete_requires_manage_options(): void {
		\file_put_contents( "{$this->user}/locked.tsl", "make_node Echo e\n" );
		$GLOBALS['_wp_test_current_user_can'] = [];

		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'delete',
			'locked'
		);

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'permission denied', $result );
		// File must still exist — permission check prevents the unlink.
		$this->assertFileExists( "{$this->user}/locked.tsl" );
	}

	// ── expand command + list includes ──────────────────────────────────────

	public function test_expand_command_returns_the_composed_graph_with_provenance(): void {
		\file_put_contents( "{$this->stock}/wombat-base.tsl", "make_node Tee shared-tee\n" );
		\file_put_contents( "{$this->stock}/wombat-top.tsl", "include wombat-base\nmake_node Echo top-echo\n" );

		$out = Topologies_CI_Node::cmd_expand( [ 'names' => [ 'wombat-top' ], 'group_children' => true ] );

		$names = \array_column( $out['nodes'], 'name' );
		$this->assertContains( 'shared-tee', $names );
		$this->assertContains( 'top-echo', $names );
		$this->assertSame( [ 'wombat-top' => [ 'wombat-base' => [] ] ], $out['tree'] );
	}

	public function test_dump_reports_each_topology_direct_includes(): void {
		\file_put_contents( "{$this->stock}/wombat-base.tsl", "make_node Tee shared-tee\n" );
		\file_put_contents( "{$this->stock}/wombat-top.tsl", "include wombat-base\nmake_node Echo top-echo\n" );

		$out    = Topologies_CI_Node::cmd_dump();
		$byName = [];
		foreach ( $out['topologies'] as $entry ) {
			$byName[ $entry['name'] ] = $entry;
		}

		$this->assertSame( [ 'wombat-base' ], $byName['wombat-top']['includes'] );
		$this->assertSame( [], $byName['wombat-base']['includes'] );
	}

	public function test_expand_command_throws_on_unknown_topology(): void {
		$this->expectException( \RuntimeException::class );
		Topologies_CI_Node::cmd_expand( [ 'names' => [ 'no-such-topology' ], 'group_children' => true ] );
	}

	// ── save resolves includes ──────────────────────────────────────────────

	public function test_save_rejects_a_tsl_including_an_unknown_topology(): void {
		$result = CommandHarness::fire(
			new Topologies_CI_Node(),
			'topologies',
			'save',
			[ 'broken-include', "include no-such-topology\n" ]
		);

		$this->assertIsString( $result, 'save must reject an unresolvable include, not write it to disk' );
		$this->assertStringContainsString( 'no-such-topology', $result );
		$this->assertFileDoesNotExist( "{$this->user}/broken-include.tsl" );
	}

	/**
	 * The console seeds its canvas from `get` BEFORE dump_metadata arrives. A
	 * topology that only `include`s others owns few nodes of its own, so seeding
	 * the parsed file alone paints a sliver and the rest pops in on the next poll.
	 * `get` therefore ships the COMPOSED graph with the file — one round trip, not
	 * two (get, then expand), which is what made an include-based topology feel
	 * slow to load next to a flat one.
	 */
	public function test_get_ships_the_composed_graph_with_the_file(): void {
		\file_put_contents( "{$this->stock}/zebra-base.tsl", "make_node Tee zebra:tee\n" );
		\file_put_contents(
			"{$this->stock}/zebra-top.tsl",
			"include zebra-base\nmake_node Echo wombat-echo\n"
		);

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'get', 'zebra-top' );

		$this->assertIsArray( $result );
		$this->assertSame( [ 'zebra-base' ], $result['includes'] );
		$names = \array_column( $result['expanded']['nodes'], 'name' );
		$this->assertSame( [ 'zebra:tee' ], $names, 'the BORROWED nodes ride along' );
	}

	/** The editor asks for the include's groups unexpanded; every other reader gets the members. */
	public function test_get_ships_a_vault_group_without_its_members_on_request(): void {
		$this->seed_vault_servers( [ 'tw0' => [ 'url' => 'https://tw0.example', 'group' => 'tw-edge' ] ] );
		\file_put_contents( "{$this->stock}/pull-base.tsl", "make_node Vault_Group herons Remote_Source tw-edge o/{id} d/{id}\n" );
		\file_put_contents( "{$this->stock}/pull-top.tsl", "include pull-base\n" );

		$names = static fn ( array $r ): array => \array_column( $r['expanded']['nodes'], 'name' );

		$this->assertSame( [ 'herons', 'herons:tw0' ], $names( CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'get', 'pull-top' ) ) );
		\Newspack_Nodes\Core::reset();
		$this->assertSame( [ 'herons' ], $names( CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'get', 'pull-top --group_children=false' ) ) );
	}

	public function test_expand_ships_a_vault_group_without_its_members_on_request(): void {
		$this->seed_vault_servers( [ 'tw0' => [ 'url' => 'https://tw0.example', 'group' => 'tw-edge' ] ] );
		\file_put_contents( "{$this->stock}/pull-base.tsl", "make_node Vault_Group herons Remote_Source tw-edge o/{id} d/{id}\n" );

		$names = static fn ( array $r ): array => \array_column( $r['nodes'], 'name' );

		$this->assertSame( [ 'herons', 'herons:tw0' ], $names( CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'expand', 'pull-base' ) ) );
		\Newspack_Nodes\Core::reset();
		$this->assertSame( [ 'herons' ], $names( CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'expand', 'pull-base --group_children=false' ) ) );
	}

	/** A topology with no includes ships an empty expansion, not a missing key. */
	public function test_get_ships_an_empty_expansion_when_there_are_no_includes(): void {
		\file_put_contents( "{$this->stock}/flat.tsl", "make_node Echo wombat-echo\n" );

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'get', 'flat' );

		$this->assertSame( [], $result['includes'] );
		$this->assertSame( [], $result['expanded']['nodes'] );
	}

	/** A flat topology keeps its own nodes editable while shipping resolved config routing for the console seed. */
	public function test_get_ships_resolved_config_edges_without_putting_own_nodes_in_the_include_expansion(): void {
		\Newspack_Nodes\Core::register_config_namespace(
			'wombat_get_seed',
			static fn ( string $key ): ?string => 'stats_sink' === $key ? 'violet-stats-sink-947' : null
		);
		\file_put_contents(
			"{$this->stock}/flat-config-target.tsl",
			"make_node Echo cerulean-flame-builder-619\n"
			. "make_node Echo violet-stats-sink-947\n"
			. "cmd cerulean-flame-builder-619:config set_stats_target <wombat_get_seed:stats_sink>\n"
		);

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'get', 'flat-config-target' );

		$this->assertSame( [], $result['includes'] );
		$this->assertSame( [], $result['expanded']['nodes'], 'own nodes must not become borrowed include nodes' );
		$this->assertSame(
			[
				[
					'from'         => 'cerulean-flame-builder-619',
					'to'           => 'violet-stats-sink-947',
					'origin'       => [ 'flat-config-target' ],
					'roles'        => [ 'config' ],
					'config_slots' => [ 'set_stats_target' ],
				],
			],
			$result['resolved_config_edges']
		);
	}

	/** No line declares an owned node and no canvas draws one, so `get` ships none. */
	public function test_get_ships_no_owned_list(): void {
		\file_put_contents( "{$this->stock}/kea-crawl.tsl", "make_node Crawler kea-crawl-5531 4019\n" );

		$result = CommandHarness::fire( new Topologies_CI_Node(), 'topologies', 'get', 'kea-crawl' );

		$this->assertIsArray( $result );
		$this->assertArrayHasKey( 'tsl', $result );
		$this->assertArrayNotHasKey( 'owned', $result );
	}
}
