<?php
/**
 * WorkersCITest: unit tests for Workers_CI, the workers service interpreter.
 *
 * Each test instantiates the interpreter with stubbed dependencies, fires a
 * command through CommandHarness, and asserts on the decoded payload.
 *
 * @package Newspack_Nodes
 */

namespace Newspack_Nodes\Tests\Unit;

use PHPUnit\Framework\Attributes\CoversClass;
use PHPUnit\Framework\Attributes\DataProvider;
use Newspack_Nodes\Bootstrap;
use Newspack_Nodes\Consumer_Node;
use Newspack_Nodes\Core;
use Newspack_Nodes\Message;
use Newspack_Nodes\Probe_Record;
use Newspack_Nodes\Rest\Workers_CI_Node;
use Newspack_Nodes\Tests\Helpers\CommandHarness;
use Newspack_Nodes\Tests\TestCase;

#[CoversClass( Workers_CI_Node::class )]
class WorkersCITest extends TestCase {

	private ?string $tmp = null;
	private ?int $slot_ttl = null;

	protected function setUp(): void {
		parent::setUp();
		// Topology_Registry is static (stock dirs + a segment_size-override
		// cache). Reset per method or a prior test's topology state leaks —
		// e.g. dump_metadata reads a stale empty override cache and reports the
		// global segment_size for logs that should carry a literal override.
		// Matches the pattern in TopologyLoaderTest / CliWorkerCommandTest.
		\Newspack_Nodes\Topology_Registry::reset();
		$this->slot_ttl                       = \Newspack_Nodes\SSE_Slot_Pool::$ttl;
		$GLOBALS['_wp_options']               = [];
		$GLOBALS['_wp_test_current_user_can'] = [ 'manage_options' => true ];
		$GLOBALS['_wp_actions']               = [];
	}

	protected function tearDown(): void {
		CommandHarness::reset();
		\Newspack_Nodes\SSE_Slot_Pool::$ttl   = $this->slot_ttl;
		$GLOBALS['_wp_options']               = [];
		$GLOBALS['_wp_test_current_user_can'] = [];
		$GLOBALS['_wp_actions']               = [];
		if ( null !== $this->tmp ) {
			$this->rmdir_recursive( $this->tmp );
			$this->tmp = null;
		}
		parent::tearDown();
	}

	/**
	 * Set up a per-test base dir + register topologies so the dump_metadata
	 * command has a fleet to enumerate. Mirrors WorkersControllerRealShapeTest's
	 * topology filter and the per-test tmp-dir pattern from PerformanceCITest.
	 *
	 * @return string The base dir path (so tests can seed files under it).
	 */
	/** `collect_dump_metadata()` over one read of the active set, as a poll makes it. */
	private static function dump_metadata(): array {
		$topologies = Bootstrap::get_topologies();
		return Workers_CI_Node::collect_dump_metadata( $topologies, Bootstrap::split_readable( $topologies ) );
	}

	private function arrange_base_dir(): string {
		$this->tmp = (string) \realpath( \sys_get_temp_dir() ) . '/workers-ci-test-' . \uniqid();
		\mkdir( $this->tmp, 0755, true );
		$this->use_base_dir(
			$this->tmp,
			[
				'num_partitions' => 1,
				'max_segments'   => 8,
				'segment_size'   => 16 * 1024 * 1024,
			]
		);
		\add_filter(
			'newspack_nodes/topologies',
			static function ( array $topologies ): array {
				foreach (
					[
						'demo-workers',
						'request-workers',
						'job-workers',
						'aggregator',
					] as $name
				) {
					$topologies[ $name ] = [
						'topology'       => $name,
						'num_partitions' => 1,
						'stale_timeout'  => 60,
					];
				}
				return $topologies;
			}
		);
		// Catalog registration does not activate; declare the active set so
		// get_topologies()/the dump_metadata enumerate path sees these fleets.
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [
			'demo-workers',
			'request-workers',
			'job-workers',
			'aggregator',
		];
		\Newspack_Nodes\Config::reset();
		return $this->tmp;
	}

	/**
	 * Seed a Topic_Probe record at logs/topicprobe.p0 for a `{source}.p{partition}`
	 * consumer — the single enumeration + cursor source dump_metadata reads.
	 * Accepts an offsetlog-shaped `$extra` (seg/off/source_log/name) and
	 * maps it onto the probe record's fields. Appends so several seeds accumulate.
	 */
	private function seed_probe_record( string $base_dir, string $source_basename, int $partition, array $extra = [] ): void {
		$dir = "{$base_dir}/logs/topicprobe.p0";
		if ( ! \is_dir( $dir ) ) {
			\mkdir( $dir, 0755, true );
		}
		$record                             = [];
		$record[ Probe_Record::SOURCE ]     = $extra['source'] ?? $extra['source_log'] ?? "{$source_basename}.p{$partition}";
		$record[ Probe_Record::READER ]     = "{$source_basename}.p{$partition}";
		$record[ Probe_Record::CURSOR_SEGMENT ] = $extra['segment'] ?? 0;
		$record[ Probe_Record::CURSOR_OFF ] = $extra['offset'] ?? 0;
		$record[ Probe_Record::END_SEGMENT ]    = $extra['end_segment'] ?? 0;
		$record[ Probe_Record::END_SIZE ]   = $extra['end_size'] ?? 0;
		$record[ Probe_Record::DISTANCE ]   = $extra['distance'] ?? $extra['bytes_behind'] ?? 0;
		$record[ Probe_Record::MSGS_DELTA ]       = $extra['msgs'] ?? 0;
		$message                   = Message::new_message();
		$message[ Message::TYPE ]  = Message::TM_STRUCT;
		$message[ Message::VALUE ] = $record;
		$message[ Message::TIMESTAMP ] -= $extra['age_s'] ?? 0;
		\file_put_contents( "{$dir}/0.log", Message::packed( $message ) . "\n", FILE_APPEND );
	}

	/**
	 * Seed a heartbeat file under a worker lock dir so its status flips to
	 * `running` and `live=true`.
	 */
	private function seed_heartbeat( string $base_dir, string $type, int $partition, int $age_seconds = 0 ): string {
		$lock_dir = "{$base_dir}/locks/{$type}.p{$partition}.lock.d";
		if ( ! \is_dir( $lock_dir ) ) {
			\mkdir( $lock_dir, 0755, true );
		}
		$hb = "{$lock_dir}/heartbeat";
		\touch( $hb, \time() - $age_seconds );
		return $lock_dir;
	}

	/**
	 * Seed a segment file in the FLAT partition layout
	 * `{base}/logs/{name}.p{partition}/{seg}.log` so the resolver-driven logs
	 * enumeration picks it up. `$log_name` is the basename without any suffix;
	 * the partition is part of the concrete dir NAME (flat Partition layout),
	 * not a nested `p{N}` subdir.
	 */
	private function seed_log_segment( string $base_dir, string $log_name, int $partition, int $segment_id, int $size = 64 ): void {
		$dir = "{$base_dir}/logs/{$log_name}.p{$partition}";
		if ( ! \is_dir( $dir ) ) {
			\mkdir( $dir, 0755, true );
		}
		\file_put_contents( "{$dir}/{$segment_id}.log", \str_repeat( 'x', $size ) );
	}

	/**
	 * Drop a `.tsl` declaring `$name`'s flat-layout Partition nodes so the
	 * resolver (`resolved_resource_dirs`) yields concrete per-partition log dir
	 * names for the enumeration. One `make_node Partition` per basename.
	 *
	 * @param array<int,string> $basenames Log basenames (e.g. `firehose`, `requests`).
	 */
	private function declare_partitions( string $base_dir, string $topology, array $basenames, int $num_partitions = 1 ): void {
		$stock = "{$base_dir}/topologies";
		if ( ! \is_dir( $stock ) ) {
			\mkdir( $stock, 0755, true );
		}
		$lines = '';
		if ( 1 !== $num_partitions ) {
			$lines .= "var num_partitions = {$num_partitions}\n";
		}
		foreach ( $basenames as $basename ) {
			$lines .= "make_node Partition {$basename}:partition <config:logs_dir>/{$basename}.p{partition} <config:segment_size> <config:min_segments> <config:num_segments> <config:min_lifetime> <config:lifetime>\n";
		}
		\file_put_contents( "{$stock}/{$topology}.tsl", $lines );
		\Newspack_Nodes\Topology_Registry::register_stock_dir( $stock );
		// Retention + dashboard catalog follow the ACTIVE set, not the disk glob.
		$active                                              = $GLOBALS['_wp_options']['newspack_nodes_topologies'] ?? [];
		$active[]                                            = $topology;
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = \array_values( \array_unique( $active ) );
		\Newspack_Nodes\Config::reset();
	}

	public function test_node_schema_declares_its_commands(): void {
		$schema = Workers_CI_Node::node_schema();
		$names  = \array_map( static fn ( array $v ): string => $v['name'], $schema['commands'] );
		\sort( $names );
		$this->assertSame(
			[ 'dump_cleanup', 'dump_graph', 'heartbeat', 'inspect', 'list', 'restart' ],
			$names
		);
		$this->assertNotEmpty( $schema['description'] );
	}

	public function test_dump_metadata_command_is_no_longer_registered(): void {
		// The dashboard payload verb is dump_graph; dump_metadata must
		// dispatch to nothing. CommandInterpreter throws
		// "unknown command: <name>" and wraps it as TM_COMMAND|TM_ERROR, so
		// the harness surfaces the error-message string.
		$this->arrange_base_dir();
		$interpreter        = new Workers_CI_Node();
		$interpreter->cli   = $this->stub_cli();

		$result = CommandHarness::fire( $interpreter, 'workers', 'dump_metadata' );

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'unknown command: dump_metadata', $result );
	}

	public function test_dump_graph_payload_includes_per_topology_tsl_graph(): void {
		// dump_graph attaches a `graph` map: active-topology-name ->
		// Topology_Analyzer::graph_for(name) ({nodes, edges}). Seed a topology
		// whose .tsl has a make_node so graph[name]['nodes'] is non-empty.
		$base  = $this->arrange_base_dir();
		$stock = "{$base}/topologies";
		\mkdir( $stock, 0755, true );
		\file_put_contents(
			"{$stock}/demo-workers.tsl",
			"make_node Consumer firehose:consumer <config:logs_dir>/firehose.p0\n"
			. "make_node Callback request-builder\n"
			. "connect_node firehose:consumer request-builder\n"
		);
		\Newspack_Nodes\Topology_Registry::register_stock_dir( $stock );

		$interpreter        = new Workers_CI_Node();
		$interpreter->cli   = $this->stub_cli();

		$result = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$this->assertArrayHasKey( 'graph', $result );
		$this->assertIsArray( $result['graph'] );
		// One entry per active topology declared in arrange_base_dir().
		foreach ( [ 'demo-workers', 'request-workers', 'job-workers', 'aggregator' ] as $name ) {
			$this->assertArrayHasKey( $name, $result['graph'], "missing graph for topology: $name" );
			$this->assertArrayHasKey( 'nodes', $result['graph'][ $name ] );
			$this->assertArrayHasKey( 'edges', $result['graph'][ $name ] );
		}
		// The seeded .tsl yields a non-empty node list for demo-workers.
		$this->assertNotEmpty( $result['graph']['demo-workers']['nodes'] );
		$node_names = \array_column( $result['graph']['demo-workers']['nodes'], 'name' );
		$this->assertContains( 'firehose:consumer', $node_names );

		\Newspack_Nodes\Topology_Registry::reset();
	}

	/** An engine fault behind an unreadable topology reaches a read caller as a fixed line. */
	public function test_an_engine_fault_in_a_topology_reaches_a_read_caller_as_a_fixed_line(): void {
		$base  = $this->arrange_base_dir();
		$stock = "{$base}/topologies";
		\mkdir( $stock, 0755, true );
		\file_put_contents( "{$stock}/request-workers.tsl", "make_node Engine_Fault weta-8823\n" );
		\Newspack_Nodes\Topology_Registry::register_stock_dir( $stock );
		\Newspack_Nodes\Capabilities::$session_scope = \Newspack_Nodes\Capabilities::READ;

		try {
			$meta = self::dump_metadata();
		} finally {
			\Newspack_Nodes\Topology_Registry::reset();
		}

		$this->assertSame( [ 'request-workers' => 'request-workers: internal error; the reason is in the server\'s log' ], $meta['unreadable'] );
	}

	public function test_dump_graph_reports_a_topology_including_a_dormant_providers_name(): void {
		// aggregator-eve.tsl includes `aggregator`; when the plugin providing
		// `aggregator` is dormant, the include is unresolvable. That topology
		// answers its own `unreadable` row, never a graph that reads as
		// "declares nothing", and the rest of the fleet still draws.
		$base  = $this->arrange_base_dir();
		$stock = "{$base}/topologies";
		\mkdir( $stock, 0755, true );
		\file_put_contents(
			"{$stock}/demo-workers.tsl",
			"include orphaned-topology-7311\n"
		);
		\Newspack_Nodes\Topology_Registry::register_stock_dir( $stock );

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();

		$result = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$this->assertIsArray( $result, 'one broken topology answers the rest' );
		$this->assertSame( [ 'demo-workers' ], \array_keys( $result['unreadable'] ) );
		$this->assertStringContainsString( 'orphaned-topology-7311', $result['unreadable']['demo-workers'] );
		$this->assertSame( [ 'request-workers', 'job-workers', 'aggregator' ], \array_keys( $result['graph'] ) );

		\Newspack_Nodes\Topology_Registry::reset();
	}

	/**
	 * `Alerts::evaluate()` reads this envelope, so a fleet it cannot expand
	 * must not read as a fleet with no workers.
	 */
	public function test_alerts_propagate_a_failed_worker_expansion(): void {
		$this->arrange_base_dir();
		$refused = new \RuntimeException( 'catalog refused-8812' );
		$calls   = 0;
		\add_filter(
			'newspack_nodes/topologies',
			static function ( array $topologies ) use ( $refused, &$calls ): array {
				if ( 1 === ++$calls ) {
					throw $refused;
				}
				return $topologies;
			},
			20
		);

		$e = $this->caught(
			fn () => \Newspack_Nodes\Alerts::evaluate(),
			'a catalog that will not load must propagate'
		);
		$this->assertSame( $refused, $e );
	}

	/**
	 * An unreadable topology fails its own row: the envelope names it and why,
	 * and every worker is still reported.
	 */
	public function test_collect_dump_metadata_names_an_unreadable_topology_beside_the_fleet(): void {
		$base  = $this->arrange_base_dir();
		$stock = "{$base}/topologies";
		\mkdir( $stock, 0755, true );
		\file_put_contents( "{$stock}/request-workers.tsl", "include orphaned-topology-5530\n" );
		\Newspack_Nodes\Topology_Registry::register_stock_dir( $stock );

		try {
			$meta = self::dump_metadata();
		} finally {
			\Newspack_Nodes\Topology_Registry::reset();
		}

		$this->assertSame( [ 'request-workers' ], \array_keys( $meta['unreadable'] ) );
		$this->assertStringContainsString( 'orphaned-topology-5530', $meta['unreadable']['request-workers'] );
		$this->assertSame(
			[ 'demo-workers', 'request-workers', 'job-workers', 'aggregator' ],
			\array_column( $meta['workers'], 'type' )
		);
	}

	public function test_dump_graph_payload_includes_heartbeat_interval(): void {
		// The dashboard computes a stall threshold from the substrate heartbeat
		// cadence; dump_graph must emit it so the frontend doesn't hardcode it.
		$this->arrange_base_dir();

		$interpreter        = new Workers_CI_Node();
		$interpreter->cli   = $this->stub_cli();

		$result = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$this->assertArrayHasKey( 'heartbeat_interval_s', $result );
		$this->assertSame(
			\Newspack_Nodes\Worker_Base::HEARTBEAT_INTERVAL_S,
			$result['heartbeat_interval_s']
		);
	}

	public function test_dump_graph_payload_includes_on_disk_log_partition_count(): void {
		// The Overview/Topologies "log partitions" card counts the concrete .pN
		// dirs on disk — globbed fresh (not the active-topology logs[]).
		$base = $this->arrange_base_dir();
		$this->seed_log_segment( $base, 'firehose', 0, 0 );
		$this->seed_log_segment( $base, 'requests', 0, 0 );
		$this->seed_log_segment( $base, 'errors', 0, 0 );

		$interpreter        = new Workers_CI_Node();
		$interpreter->cli   = $this->stub_cli();

		$result = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$this->assertArrayHasKey( 'log_partitions', $result );
		$this->assertSame( 3, $result['log_partitions'] );
	}

	public function test_dump_graph_log_catalog_equals_the_gc_declared_set(): void {
		// The dashboard log catalog is sourced from the SAME declared set the GC
		// sweeps against (Log_Cleaner::declared_log_dirs) — one source of truth — so
		// an externally-written, GC-whitelisted log (settings.p0) that a topology
		// only CONSUMES shows its segments instead of "No segments".
		$base = $this->arrange_base_dir();
		$this->declare_partitions( $base, 'demo-workers', [ 'firehose' ] );

		$interpreter        = new Workers_CI_Node();
		$interpreter->cli   = $this->stub_cli();

		$result = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$catalog = \array_column( $result['logs'], 'name' );
		// Every GC-declared log dir must appear in the dashboard catalog (the catalog
		// is a SUPERSET: dump_graph also append_log_sinks() the active Log file-sinks
		// on top, so assert subset, not equality).
		foreach ( \Newspack_Nodes\Log_Cleaner::declared_log_dirs() as $declared ) {
			$this->assertContains( $declared, $catalog, "declared log '{$declared}' missing from catalog" );
		}
		// The whitelisted non-.tsl log (only CONSUMED by topologies) must resolve.
		// topicprobe.p0 is TSL-declared (the topic-probe include) and rides
		// the declared-set loop above when a declaring topology is active.
		$this->assertContains( 'settings.p0', $catalog );

		\Newspack_Nodes\Topology_Registry::reset();
	}

	public function test_dump_graph_logs_carry_the_real_enumerated_partition_number(): void {
		// Each concrete per-partition log dir's `partition`
		// field must be its enumerated partition index, NOT a hardcoded 0. The
		// dashboard joins logs[] to consumers[] on `${name}#${partition}`; a
		// hardcoded 0 makes P1+ miss the join and ignore the consumer offset.
		$base = $this->arrange_base_dir();
		$this->declare_partitions( $base, 'firehose-workers', [ 'firehose' ], 2 );

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();

		$result = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$by_name = [];
		foreach ( $result['logs'] as $log ) {
			$by_name[ $log['name'] ] = $log;
		}

		$this->assertArrayHasKey( 'firehose.p0', $by_name );
		$this->assertArrayHasKey( 'firehose.p1', $by_name );
		$this->assertSame( 0, $by_name['firehose.p0']['partitions'][0]['partition'] );
		$this->assertSame( 1, $by_name['firehose.p1']['partitions'][0]['partition'] );

		\Newspack_Nodes\Topology_Registry::reset();
	}

	public function test_list_command_returns_workers_from_cli(): void {
		$fake_cli = new class {
			public function ls_workers(): array {
				return [
					[ 'type' => 'demo-workers', 'partition' => 0, 'live' => true ],
				];
			}
			public function read_probe_frames(): array { return []; }
			public function live_position( array $index, string $type, int $partition ): ?array {
				return [ 'segment' => 0, 'offset' => 100 ];
			}
			public function restart_workers( array $workers, array $filter = [], int $partition = -1 ): int { return 0; }
		};
		$interpreter = new Workers_CI_Node();
		$interpreter->cli = $fake_cli;

		$result = CommandHarness::fire( $interpreter, 'workers', 'list' );

		$this->assertIsArray( $result );
		$this->assertCount( 1, $result );
		$this->assertSame( 'demo-workers', $result[0]['type'] );
	}

	public function test_restart_command_calls_cli_and_returns_count(): void {
		$fake_cli = new class {
			public ?array $called_with = null;
			public function ls_workers(): array {
				return [
					[ 'type' => 'demo-workers', 'partition' => 0 ],
					[ 'type' => 'job-workers',  'partition' => 0 ],
				];
			}
			public function read_probe_frames(): array { return []; }
			public function live_position( array $index, string $type, int $partition ): ?array { return null; }
			public function restart_workers( array $workers, array $filter = [], int $partition = -1 ): int {
				$this->called_with = [ 'workers' => $workers, 'filter' => $filter, 'partition' => $partition ];
				$matched = 0;
				foreach ( $workers as $w ) {
					if ( ! empty( $filter ) && empty( $filter[ $w['type'] ?? '' ] ) ) {
						continue;
					}
					++$matched;
				}
				return $matched;
			}
		};
		$interpreter = new Workers_CI_Node();
		$interpreter->cli = $fake_cli;

		$result = CommandHarness::fire( $interpreter, 'workers', 'restart', 'demo-workers' );

		$this->assertSame( [ 'restarted' => 1 ], $result );
		$this->assertSame( [ 'demo-workers' => true ], $fake_cli->called_with['filter'] );
	}

	/**
	 * The dashboard sibling of the CLI footgun: `(int) 'abc'` is 0, so a
	 * malformed option would restart partition 0 and report a success count.
	 */
	/** The dialog pre-fills a declared default, so a sentinel the type refuses cannot be one. */
	public function test_restart_partition_declares_no_default_and_absent_reaches_the_fleet_as_every_partition(): void {
		$restart = \array_values( \array_filter( Workers_CI_Node::node_schema()['commands'], static fn ( array $v ): bool => 'restart' === $v['name'] ) )[0];
		$partition = \array_values( \array_filter( $restart['args'], static fn ( array $a ): bool => 'partition' === $a['name'] ) )[0];
		$this->assertArrayNotHasKey( 'default', $partition );

		$fake_cli = new class {
			public ?int $partition = null;
			public function ls_workers(): array { return [ [ 'type' => 'tui-workers', 'partition' => 3 ] ]; }
			public function read_probe_frames(): array { return []; }
			public function live_position( array $index, string $type, int $partition ): ?array { return null; }
			public function restart_workers( array $workers, array $filter = [], int $partition = 42 ): int {
				$this->partition = $partition;
				return 1;
			}
		};
		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $fake_cli;

		CommandHarness::fire( $interpreter, 'workers', 'restart', [ 'tui-workers' ] );

		$this->assertSame( -1, $fake_cli->partition );
	}

	public function test_restart_command_refuses_a_malformed_partition_option(): void {
		$fake_cli = new class {
			public ?array $called_with = null;
			public function ls_workers(): array {
				return [ [ 'type' => 'demo-workers', 'partition' => 0 ] ];
			}
			public function read_probe_frames(): array { return []; }
			public function live_position( array $index, string $type, int $partition ): ?array { return null; }
			public function restart_workers( array $workers, array $filter = [], int $partition = -1 ): int {
				$this->called_with = [ 'partition' => $partition ];
				return \count( $workers );
			}
		};
		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $fake_cli;

		$result = CommandHarness::fire( $interpreter, 'workers', 'restart', [ 'demo-workers', '--partition=abc' ] );

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'partition', $result );
		$this->assertNull( $fake_cli->called_with, 'a refused command must not reach the fleet' );
	}

	public function test_heartbeat_command_refreshes_slot_via_pool(): void {
		// The client sends only the exact lease pair; the server applies its own
		// deliberately non-default TTL (47), not a client-provided fallback.
		$memd                            = new \Newspack_Nodes\Tests\Helpers\InMemoryMemcached();
		\Newspack_Nodes\Core::$memd      = $memd;
		\Newspack_Nodes\SSE_Slot_Pool::$ttl = 47;
		// Acquire through the WIRED seam, exactly as SSE_Out does. Passing a
		// namespace by hand would let this test agree with a caller that had
		// drifted onto the wrong one — both wrong, and green.
		\Newspack_Nodes\SSE_Slot_Pool::wire();
		$lease = ( \Newspack_Nodes\Rest\SSE_Out_Node::$acquire_slot )( -1 );
		$this->assertIsArray( $lease );
		$this->assertSame( 0, $lease['slot'], 'first acquire claims slot 0' );

		$interpreter     = new Workers_CI_Node();
		$interpreter->cli   = $this->stub_cli();
		$result = CommandHarness::fire(
			$interpreter,
			'workers',
			'heartbeat',
			[ (string) $lease['slot'], (string) $lease['owner'] ]
		);

		$this->assertSame( [ 'success' => true, 'slot' => 0 ], $result );
		$lease_key = \array_values( \array_filter(
			$memd->keys(),
			static fn ( string $key ): bool => \str_ends_with( $key, ':lease:' . $lease['owner'] )
		) )[0];
		$this->assertGreaterThanOrEqual( \time() + 46, $memd->expiries()[ $lease_key ] );
		$this->assertLessThanOrEqual( \time() + 47, $memd->expiries()[ $lease_key ] );
		\Newspack_Nodes\Core::$memd = null;
	}

	// ── heartbeat error paths ───────────────────────────────────────────────

	public function test_heartbeat_command_errors_when_no_memd_configured(): void {
		// The shared Memcached handle is wired in production by the application
		// bootstrap; absent it, the command fails fast with a clear runtime error
		// so the dashboard caller sees the misconfiguration instead of a silent
		// no-op. CommandInterpreter catches command exceptions and wraps them as
		// TM_COMMAND|TM_ERROR with the message in VALUE, so the payload IS the
		// error string.
		\Newspack_Nodes\Core::$memd = null;
		$interpreter = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();

		$result = CommandHarness::fire( $interpreter, 'workers', 'heartbeat', [ '7', '42424243' ] );

		$this->assertSame( "cache not configured\n", $result );
	}

	/**
	 * @return array<string,array{0:list<string>,1:string}>
	 */
	public static function malformed_heartbeat_arguments(): array {
		return [
			'missing owner'       => [ [ '7' ], 'missing required argument: owner' ],
			'extra client ttl'    => [ [ '7', '42424243', '89' ], 'too many arguments: 3 given, 2 accepted' ],
			'negative slot'       => [ [ '-7', '42424243' ], "slot wants a whole number, got '-7'" ],
			'non-decimal slot'    => [ [ '7x', '42424243' ], "slot wants a whole number, got '7x'" ],
			'non-canonical slot'  => [ [ '07', '42424243' ], "slot wants a whole number, got '07'" ],
			'zero owner'          => [ [ '7', '0' ], 'invalid heartbeat owner' ],
			'negative owner'      => [ [ '7', '-42424243' ], "owner wants a whole number, got '-42424243'" ],
			'non-decimal owner'   => [ [ '7', '42424243x' ], "owner wants a whole number, got '42424243x'" ],
			'non-canonical owner' => [ [ '7', '042424243' ], "owner wants a whole number, got '042424243'" ],
			'owner out of range'  => [ [ '7', \PHP_INT_MAX . '0' ], "owner wants a whole number, got '" . \PHP_INT_MAX . "0'" ],
		];
	}

	#[DataProvider( 'malformed_heartbeat_arguments' )]
	public function test_heartbeat_command_rejects_malformed_lease( array $args, string $expected ): void {
		\Newspack_Nodes\Core::$memd = new \Newspack_Nodes\Tests\Helpers\InMemoryMemcached();
		$interpreter = new Workers_CI_Node();
		$interpreter->cli   = $this->stub_cli();

		$result = CommandHarness::fire( $interpreter, 'workers', 'heartbeat', $args );

		// Command errors are newline-terminated; the provider carries the message.
		$this->assertSame( $expected . "\n", $result );
		\Newspack_Nodes\Core::$memd = null;
	}

	public function test_heartbeat_command_throws_on_owner_mismatch(): void {
		\Newspack_Nodes\Core::$memd = new \Newspack_Nodes\Tests\Helpers\InMemoryMemcached();
		$lease = \Newspack_Nodes\SSE_Slot_Pool::acquire(
			\Newspack_Nodes\SSE_Slot_Pool::namespace_key(),
			\Newspack_Nodes\SSE_Slot_Pool::identity(),
			8,
			8,
			83
		);
		$this->assertIsArray( $lease );
		$wrong_owner = \PHP_INT_MAX === $lease['owner']
			? $lease['owner'] - 1
			: $lease['owner'] + 1;

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result = CommandHarness::fire(
			$interpreter,
			'workers',
			'heartbeat',
			[ (string) $lease['slot'], (string) $wrong_owner ]
		);

		$this->assertSame( "SSE slot lease not owned: pointer_owner_mismatch\n", $result );
	}

	public function test_heartbeat_command_tells_a_released_slot_from_a_stolen_one(): void {
		// release() tombstones the pointer to 0, which is not a takeover: an idle
		// stream ending releases its slot, and a client heartbeat already in
		// flight lands on the tombstone. Reporting that as an owner mismatch
		// makes a routine reconnect race look like an eviction.
		$memd                       = new \Newspack_Nodes\Tests\Helpers\InMemoryMemcached();
		\Newspack_Nodes\Core::$memd = $memd;
		$lease = \Newspack_Nodes\SSE_Slot_Pool::acquire(
			\Newspack_Nodes\SSE_Slot_Pool::namespace_key(),
			\Newspack_Nodes\SSE_Slot_Pool::identity(),
			8,
			8,
			83
		);
		$this->assertIsArray( $lease );
		\Newspack_Nodes\SSE_Slot_Pool::release(
			\Newspack_Nodes\SSE_Slot_Pool::namespace_key(),
			$lease['slot'],
			$lease['owner']
		);

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result = CommandHarness::fire(
			$interpreter,
			'workers',
			'heartbeat',
			[ (string) $lease['slot'], (string) $lease['owner'] ]
		);

		$this->assertSame( "SSE slot lease not owned: slot_released\n", $result );
		\Newspack_Nodes\Core::$memd = null;
	}

	public function test_heartbeat_command_names_a_slot_that_was_never_claimed(): void {
		// Nothing ever acquired this slot — a pool namespace mismatch (the request
		// reached a different host, user or IP than the stream did) reads this way.
		\Newspack_Nodes\Core::$memd = new \Newspack_Nodes\Tests\Helpers\InMemoryMemcached();
		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();

		$result = CommandHarness::fire( $interpreter, 'workers', 'heartbeat', [ '4', '9182736455' ] );

		$this->assertSame( "SSE slot lease not owned: pointer_missing\n", $result );
		\Newspack_Nodes\Core::$memd = null;
	}

	public function test_heartbeat_command_names_a_lease_that_expired_under_a_live_pointer(): void {
		// The client went quiet longer than the slot TTL, or memcached evicted the
		// liveness key. Distinct from a steal: the pointer still names this owner.
		$memd                       = new \Newspack_Nodes\Tests\Helpers\InMemoryMemcached();
		\Newspack_Nodes\Core::$memd = $memd;
		$lease = \Newspack_Nodes\SSE_Slot_Pool::acquire(
			\Newspack_Nodes\SSE_Slot_Pool::namespace_key(),
			\Newspack_Nodes\SSE_Slot_Pool::identity(),
			8,
			8,
			83
		);
		$this->assertIsArray( $lease );
		foreach ( $memd->keys() as $key ) {
			if ( \str_ends_with( $key, ':lease:' . $lease['owner'] ) ) {
				$memd->delete( $key );
			}
		}

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result = CommandHarness::fire(
			$interpreter,
			'workers',
			'heartbeat',
			[ (string) $lease['slot'], (string) $lease['owner'] ]
		);

		$this->assertSame( "SSE slot lease not owned: liveness_missing\n", $result );
		\Newspack_Nodes\Core::$memd = null;
	}

	// ── dump_cleanup command ──────────────────────────────────────────────

	public function test_dump_cleanup_returns_diagnostic_envelope_with_orphans(): void {
		// The command mirrors the Log_Cleaner sweep: it globs the flat `{base}/logs/*` dirs
		// (GLOB_ONLYDIR, layout-agnostic — no `.p{N}` regex) and diffs against the
		// resolved declared set, so the diagnostic matches what the GC actually deletes
		// (including non-`.p{N}`-shaped dir names like `0-req`).
		$base = $this->arrange_base_dir();
		$logs = "{$base}/logs";
		\mkdir( "{$logs}/0-req",    0755, true );  // declared (token-in-prefix layout)
		\mkdir( "{$logs}/1-req",    0755, true );  // declared
		\mkdir( "{$logs}/ghost",    0755, true );  // not declared, no `.p{N}` suffix
		\file_put_contents( "{$logs}/req.0", 'X' ); // a Log segment FILE — GLOB_ONLYDIR skips it

		// A real .tsl declares the token-in-prefix `{partition}-req` layout (2 parts),
		// and the operator ACTIVATES it (the declared set follows the active fleet).
		$stock = "{$base}/topologies";
		\mkdir( $stock, 0755, true );
		\file_put_contents(
			"{$stock}/req-workers.tsl",
			"var num_partitions = 2\n"
			. "make_node Partition req:p <config:logs_dir>/{partition}-req 1 2 0\n"
		);
		\Newspack_Nodes\Topology_Registry::register_stock_dir( $stock );
		\Newspack_Nodes\Topology_Registry::reset_basename_cache();
		$active                                              = $GLOBALS['_wp_options']['newspack_nodes_topologies'] ?? [];
		$active[]                                            = 'req-workers';
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = \array_values( \array_unique( $active ) );
		\Newspack_Nodes\Config::reset();

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result = CommandHarness::fire( $interpreter, 'workers', 'dump_cleanup' );

		$this->assertSame( $logs, $result['logs_dir'] );
		$this->assertSame( [ '0-req', '1-req', 'ghost' ], $result['on_disk_basenames'] );
		// settings.p0 is the one remaining whitelisted substrate log. jobstats.p0
		// and topicprobe.p0 are TSL-declared (job-worker / the topic-probe
		// include), and neither declaring topology is active here.
		$this->assertSame( [ '0-req', '1-req', 'settings.p0' ], $result['expected_basenames'] );
		$this->assertSame( [ 'ghost' ], $result['orphans'] );

		\Newspack_Nodes\Topology_Registry::reset();
	}

	public function test_dump_cleanup_handles_empty_layout(): void {
		// Defensive: no flat log dirs on disk and no declared topologies →
		// every list is empty, no orphans.
		$base = $this->arrange_base_dir();
		\mkdir( "{$base}/logs", 0755, true );
		\Newspack_Nodes\Topology_Registry::reset();

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result = CommandHarness::fire( $interpreter, 'workers', 'dump_cleanup' );

		$this->assertSame( [], $result['on_disk_basenames'] );
		$this->assertSame( [], $result['expected_basenames'] );
		$this->assertSame( [], $result['orphans'] );
	}

	// ── a tree that will not list ───────────────────────────────────────────

	/** A logs root that will not list answers TM_ERROR naming it, never an empty diagnostic. */
	public function test_dump_cleanup_answers_an_error_for_a_logs_root_that_will_not_list(): void {
		$base = $this->arrange_base_dir();
		\mkdir( "{$base}/logs/stray-9147", 0755, true );
		\Newspack_Nodes\Topology_Registry::reset();

		$this->assertSame( "dir {$base}/logs will not list\n", $this->fire_unlistable( "{$base}/logs", 'dump_cleanup' ) );
	}

	/** The on-disk partition count answers TM_ERROR naming a logs root that will not list. */
	public function test_dump_graph_answers_an_error_for_a_logs_root_that_will_not_list(): void {
		$base = $this->arrange_base_dir();
		$this->seed_log_segment( $base, 'firehose', 0, 0 );

		$this->assertSame( "dir {$base}/logs will not list\n", $this->fire_unlistable( "{$base}/logs", 'dump_graph' ) );
	}

	/** A declared partition's segments answer TM_ERROR naming its dir, never an empty bar. */
	public function test_dump_graph_answers_an_error_for_segments_that_will_not_list(): void {
		$base = $this->arrange_base_dir();
		$this->declare_partitions( $base, 'demo-workers', [ 'firehose' ] );
		$this->seed_log_segment( $base, 'firehose', 0, 0, 311 );

		$dir = "{$base}/logs/firehose.p0";
		$this->assertSame( "dir {$dir} will not list\n", $this->fire_unlistable( $dir, 'dump_graph' ) );
		\Newspack_Nodes\Topology_Registry::reset();
	}

	/** A Log sink's dir answers TM_ERROR naming it, never a Log with no segments. */
	public function test_dump_graph_answers_an_error_for_a_log_sink_that_will_not_list(): void {
		$base = $this->arrange_base_dir();
		$path = "{$base}/logs/gate-4419/digest.md";
		\mkdir( \dirname( $path ), 0755, true );
		\file_put_contents( "{$path}.2", \str_repeat( 'a', 30 ) );
		$stock = "{$base}/topologies";
		\mkdir( $stock, 0755, true );
		\file_put_contents( "{$stock}/aggregator.tsl", "make_node Log digest:log {$path} 100 7\n" );
		\Newspack_Nodes\Topology_Registry::register_stock_dir( $stock );

		$dir = \dirname( $path );
		$this->assertSame( "dir {$dir} will not list\n", $this->fire_unlistable( $dir, 'dump_graph' ) );
		\Newspack_Nodes\Topology_Registry::reset();
	}

	/**
	 * A `workers` command's reply while `$dir` will not list (0311), the mode
	 * restored after.
	 *
	 * @param string $dir  The dir.
	 * @param string $verb The command.
	 * @return mixed The reply payload: a TM_ERROR answers its message and a newline.
	 */
	private function fire_unlistable( string $dir, string $verb ): mixed {
		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		\chmod( $dir, 0311 );
		try {
			return CommandHarness::fire( $interpreter, 'workers', $verb );
		} finally {
			\chmod( $dir, 0755 );
		}
	}

	// ── verb grammar: verb first ────────────────────────────────────────────

	public function test_dump_cleanup_answers_the_orphan_diagnostic(): void {
		$base = $this->arrange_base_dir();
		\mkdir( "{$base}/logs/stray-renamed-7d3a", 0755, true );
		\Newspack_Nodes\Topology_Registry::reset();

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result = CommandHarness::fire( $interpreter, 'workers', 'dump_cleanup' );

		$this->assertIsArray( $result );
		$this->assertSame( [ 'stray-renamed-7d3a' ], $result['orphans'] );
	}

	/** The verb is `dump_cleanup`; the noun-first name is refused, not aliased. */
	public function test_cleanup_status_is_refused_as_an_unknown_command(): void {
		$this->arrange_base_dir();
		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();

		$result = CommandHarness::fire( $interpreter, 'workers', 'cleanup_status' );

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'unknown command: cleanup_status', $result );
	}

	private function stub_cli(): object {
		return new class {
			public function ls_workers(): array { return []; }
			public function read_probe_frames(): array { return []; }
			public function live_position( array $index, string $type, int $partition ): ?array { return null; }
			public function restart_workers( array $workers, array $filter = [], int $partition = -1 ): int { return 0; }
		};
	}

	// -------------------------------------------------------------------------
	// dump_graph command — the operator-grade payload the Worker Status
	// dashboard (event-dashboards / WorkerStatus.js) consumes; .list stays
	// minimal for CLI / topology callers.
	// -------------------------------------------------------------------------

	public function test_dump_metadata_returns_every_top_level_key(): void {
		// Envelope shape: workers[], logs[], num_partitions,
		// max_segments, segment_size, timestamp. Even with no workers
		// configured + no disk state, every envelope key must be present so
		// the dashboard can fan out from a stable shape.
		$this->arrange_base_dir();
		$interpreter    = new Workers_CI_Node();
		$interpreter->cli   = $this->stub_cli();

		$result = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$this->assertIsArray( $result );
		foreach (
			[
				'workers',
				'logs',
				'num_partitions',
				'max_segments',
				'segment_size',
				'timestamp',
			] as $key
		) {
			$this->assertArrayHasKey( $key, $result, "Missing envelope key: $key" );
		}
		// Config seeded by arrange_base_dir().
		$this->assertSame( 1, $result['num_partitions'] );
		$this->assertSame( 8, $result['max_segments'] );
		$this->assertSame( 16 * 1024 * 1024, $result['segment_size'] );
	}

	public function test_dump_metadata_max_segments_envelope_sources_from_config(): void {
		// The storage-estimate envelope reports the TRUE ceiling — the hard cap,
		// derived when unset — read from config, not a default. num_segments=3 <
		// max_segments=5, so the explicit hard cap (5) is the ceiling.
		$this->tmp = (string) \realpath( \sys_get_temp_dir() ) . '/workers-ci-test-' . \uniqid();
		\mkdir( $this->tmp, 0755, true );
		$this->use_base_dir(
			$this->tmp,
			[
				'num_partitions' => 1,
				'num_segments'   => 3,
				'max_segments'   => 5,
				'segment_size'   => 16 * 1024 * 1024,
			]
		);
		\Newspack_Nodes\Config::reset();

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();

		$result = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$this->assertSame( 5, $result['max_segments'] );
	}

	public function test_dump_metadata_workers_carry_liveness_and_consumers_carry_state(): void {
		// workers[] is pure per-(type,partition) liveness; the per-reader cursor /
		// distance / msgs live in consumers[] (the probe snapshot), which the
		// dashboard joins onto the .tsl graph.
		$base = $this->arrange_base_dir();
		$this->seed_probe_record(
			$base,
			'firehose',
			0,
			[ 'source' => 'firehose.p0', 'segment' => 2, 'offset' => 50, 'distance' => 128, 'msgs' => 7 ]
		);
		$this->seed_heartbeat( $base, 'demo-workers', 0 );

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$workers = \array_values( \array_filter(
			$result['workers'],
			static fn ( $w ) => 'demo-workers' === ( $w['type'] ?? '' )
		) );
		$this->assertNotEmpty( $workers, 'expected a demo-workers liveness row' );
		foreach (
			[ 'type', 'partition', 'state', 'started_at', 'heartbeat_age', 'heartbeat_at', 'restart_pending' ] as $field
		) {
			$this->assertArrayHasKey( $field, $workers[0], "worker missing liveness field: $field" );
		}
		$this->assertSame( [ 'type', 'partition', 'state', 'started_at', 'heartbeat_age', 'heartbeat_at', 'restart_pending' ], \array_keys( $workers[0] ) );
		$this->assertSame( 'live', $workers[0]['state'] );

		$consumers = \array_values( \array_filter(
			$result['consumers'],
			static fn ( $c ) => 'firehose.p0' === ( $c['reader'] ?? '' )
		) );
		$this->assertNotEmpty( $consumers, 'expected a probe consumer row' );
		$this->assertSame( 'firehose.p0', $consumers[0]['source'] );
		$this->assertSame( 2, $consumers[0]['cursor_segment'] );
		$this->assertSame( 128, $consumers[0]['distance'] );
		$this->assertSame( 7, $consumers[0]['msgs'] );
	}

	/**
	 * Each one-partition slot's dashboard state, by type, from one dump_graph.
	 *
	 * @return array<string,string>
	 */
	private function dashboard_states(): array {
		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );
		return \array_column( $result['workers'], 'state', 'type' );
	}

	public function test_dump_graph_reads_a_lock_dir_with_no_heartbeat_past_the_orphan_grace_as_stale(): void {
		$base = $this->arrange_base_dir();
		\mkdir( "{$base}/locks/job-workers.p0.lock.d", 0755, true );
		\touch( "{$base}/locks/job-workers.p0.lock.d", \time() - ( \Newspack_Nodes\Lock_Node::ORPHAN_GRACE_S + 37 ) );

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$rows             = \array_column( CommandHarness::fire( $interpreter, 'workers', 'dump_graph' )['workers'], null, 'type' );

		$this->assertSame( 'stale', $rows['job-workers']['state'], 'as `wp nodes status` reads it' );
		$this->assertNull( $rows['job-workers']['heartbeat_age'] );
	}

	/**
	 * A dashboard poll walks the topology catalog once: the slots, their
	 * states, the readable graphs and the declared logs all come off one
	 * read, and the classifier stats only the lock dirs the poll asked for.
	 */
	public function test_a_dashboard_poll_applies_the_topologies_filter_once(): void {
		$base = $this->arrange_base_dir();
		$this->seed_heartbeat( $base, 'demo-workers', 0 );
		\mkdir( "{$base}/locks/kea-departed.p6.lock.d", 0755, true );
		$reads = new \ArrayObject();
		\add_filter(
			'newspack_nodes/topologies',
			static function ( array $t ) use ( $reads ): array {
				$reads->append( 1 );
				return $t;
			}
		);

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$workers          = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' )['workers'];

		$this->assertCount( 1, $reads );
		$this->assertNotContains( 'kea-departed', \array_column( $workers, 'type' ), 'a departed lock is not a dashboard slot' );
		$this->assertSame( 'live', \array_column( $workers, 'state', 'type' )['demo-workers'] );
	}

	public function test_dump_graph_reads_a_lockless_slot_as_held_under_the_fleet_hold(): void {
		$base = $this->arrange_base_dir();
		$this->seed_heartbeat( $base, 'demo-workers', 0 );
		\Newspack_Nodes\Spawn_Coordinator::set_hold( 1754504127 );
		try {
			$states = $this->dashboard_states();
			$this->assertSame( 'held', $states['job-workers'] );
			$this->assertSame( 'live', $states['demo-workers'], 'a lock outranks the hold' );
		} finally {
			\Newspack_Nodes\Spawn_Coordinator::clear_hold();
		}
	}

	public function test_dump_graph_reads_an_on_demand_topologys_lockless_slot_as_idle(): void {
		$this->arrange_base_dir();
		\add_filter(
			'newspack_nodes/topologies',
			static fn ( array $t ): array => $t + [
				'kea-ondemand' => [ 'topology' => 'kea-ondemand', 'num_partitions' => 1, 'stale_timeout' => 60, 'on_demand_idle' => 41 ],
			]
		);
		$GLOBALS['_wp_options']['newspack_nodes_topologies'][] = 'kea-ondemand';
		\Newspack_Nodes\Config::reset();

		$states = $this->dashboard_states();
		$this->assertSame( 'idle', $states['kea-ondemand'] );
		$this->assertSame( 'down', $states['job-workers'] );
	}

	public function test_collect_dump_metadata_reads_the_topologies_as_often_for_eight_slots_as_for_three(): void {
		$this->arrange_base_dir();
		$partitions = 3;
		\add_filter(
			'newspack_nodes/topologies',
			static function ( array $t ) use ( &$partitions ): array {
				return $t + [
					'kea-ondemand' => [ 'topology' => 'kea-ondemand', 'num_partitions' => $partitions, 'stale_timeout' => 60, 'on_demand_idle' => 41 ],
				];
			}
		);
		$GLOBALS['_wp_options']['newspack_nodes_topologies'][] = 'kea-ondemand';
		\Newspack_Nodes\Config::reset();
		$reads = 0;
		\add_filter(
			'newspack_nodes/topologies',
			static function ( array $t ) use ( &$reads ): array {
				++$reads;
				return $t;
			}
		);

		$three       = self::dump_metadata();
		$reads_three = $reads;
		$partitions  = 8;
		$reads       = 0;
		$eight       = self::dump_metadata();

		$idle = static fn ( array $meta ): int => \count( \array_filter( $meta['workers'], static fn ( $w ) => 'idle' === $w['state'] ) );
		$this->assertSame( [ 3, 8 ], [ $idle( $three ), $idle( $eight ) ] );
		$this->assertSame( $reads_three, $reads, 'classifying the slots costs no catalog read per slot' );
	}

	public function test_dump_graph_reports_the_unparseable_probe_lines_it_skipped(): void {
		$base = $this->arrange_base_dir();
		$this->seed_probe_record( $base, 'firehose', 0, [ 'source' => 'firehose.p0', 'distance' => 77 ] );
		\file_put_contents( "{$base}/logs/topicprobe.p0/0.log", "[1,\"torn-x\n[2,\"torn-y\n", \FILE_APPEND );

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$this->assertSame( 2, $result['unparseable_lines'] );
		$this->assertSame( [ 'firehose.p0' ], \array_column( $result['consumers'], 'reader' ) );
	}

	public function test_dump_graph_omits_a_departed_reader_of_an_inactive_topology(): void {
		$base = $this->arrange_base_dir();
		$this->seed_probe_record( $base, 'gone-topo.firehose', 0, [ 'source' => 'firehose.p0', 'msgs' => 23797, 'age_s' => 300 ] );
		$this->seed_probe_record( $base, 'demo-workers.firehose', 0, [ 'source' => 'firehose.p0', 'msgs' => 41, 'age_s' => 300 ] );

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$this->assertSame( [ 'demo-workers.firehose.p0' ], \array_column( $result['consumers'], 'reader' ) );
	}

	public function test_dump_metadata_consumers_carry_the_recorded_source_partition(): void {
		// A disambiguated reader (`firehose.job-router.p0`) reports the REAL source
		// partition it tails (`firehose.p0`) via SOURCE — not its offset-dir name.
		$base = $this->arrange_base_dir();
		$this->seed_probe_record( $base, 'firehose.job-router', 0, [ 'source' => 'firehose.p0' ] );

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$consumers = \array_values( \array_filter(
			$result['consumers'],
			static fn ( $c ) => 'firehose.job-router.p0' === ( $c['reader'] ?? '' )
		) );
		$this->assertNotEmpty( $consumers );
		$this->assertSame( 'firehose.p0', $consumers[0]['source'] );
	}

	public function test_dump_metadata_each_reader_carries_its_own_cursor(): void {
		// Two readers tail the same source under distinct reader ids; each keeps its
		// OWN cursor in consumers[], keyed by reader.
		$base = $this->arrange_base_dir();
		$this->seed_probe_record( $base, 'firehose.job-router', 0, [ 'source' => 'firehose.p0', 'segment' => 5, 'offset' => 100 ] );
		$this->seed_probe_record( $base, 'firehose', 0, [ 'source' => 'firehose.p0', 'segment' => 9, 'offset' => 999 ] );

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$by_reader = [];
		foreach ( $result['consumers'] as $c ) {
			$by_reader[ $c['reader'] ] = $c;
		}
		$this->assertSame( 5, $by_reader['firehose.job-router.p0']['cursor_segment'] );
		$this->assertSame( 100, $by_reader['firehose.job-router.p0']['cursor_offset'] );
		$this->assertSame( 9, $by_reader['firehose.p0']['cursor_segment'] );
	}

	public function test_dump_metadata_includes_logs_enumeration(): void {
		// `logs[]` is the resolver-driven concrete-dir scan: ONE flat entry per
		// concrete partition dir, NAMED by that dir (`firehose.p0`). Each entry
		// holds a single partition's segments. The 0..N-1 expansion enumerates
		// every partition dir whether or not it exists on disk.
		$base = $this->arrange_base_dir();
		$this->declare_partitions( $base, 'demo-workers', [ 'firehose', 'requests' ] );
		$this->seed_log_segment( $base, 'firehose', 0, 0, 128 );
		$this->seed_log_segment( $base, 'firehose', 0, 1, 256 );
		$this->seed_log_segment( $base, 'requests', 0, 0, 64 );

		$interpreter     = new Workers_CI_Node();
		$interpreter->cli   = $this->stub_cli();
		$result = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$this->assertIsArray( $result['logs'] );
		$names = \array_column( $result['logs'], 'name' );
		// Concrete per-partition entry names — no `.log` logical name, no nesting.
		$this->assertContains( 'firehose.p0', $names );
		$this->assertContains( 'requests.p0', $names );

		$firehose = null;
		foreach ( $result['logs'] as $log ) {
			if ( 'firehose.p0' === $log['name'] ) {
				$firehose = $log;
				break;
			}
		}
		$this->assertNotNull( $firehose );
		// One partition's worth of data — the concrete dir IS one partition.
		$this->assertCount( 1, $firehose['partitions'] );
		$this->assertSame( 0, $firehose['partitions'][0]['partition'] );
		$this->assertCount( 2, $firehose['partitions'][0]['segments'] );
		$this->assertSame( 128 + 256, $firehose['partitions'][0]['total_size'] );

		\Newspack_Nodes\Topology_Registry::reset();
	}

	/**
	 * A partition's row carries its newest fresh Partition record's growth
	 * window — the bytes the log grew over that prober's own interval — so a
	 * write rate divides ONE record. A partition that is not named by any
	 * record carries null.
	 */
	public function test_dump_graph_carries_each_partitions_growth_window(): void {
		$base = $this->arrange_base_dir();
		$this->declare_partitions( $base, 'demo-workers', [ 'firehose', 'requests' ] );
		$this->seed_log_segment( $base, 'firehose', 0, 0, 128 );
		$this->seed_log_segment( $base, 'requests', 0, 0, 64 );
		$this->seed_partition_record( $base, 'firehose.p0', 6871, 15_250 );

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$by_name = \array_column( $result['logs'], 'partitions', 'name' );
		$this->assertSame( [ 'grown' => 6871, 'elapsed_ms' => 15_250 ], $by_name['firehose.p0'][0]['probe'] );
		$this->assertNull( $by_name['requests.p0'][0]['probe'] );
	}

	/**
	 * A Log sink's catalog entry is named by its basename, but its Partition
	 * record by its path under the base; the join keys both the one way, so
	 * a probed sink carries its window too.
	 */
	public function test_dump_graph_carries_a_log_sinks_growth_window(): void {
		$base = $this->arrange_base_dir();
		$path = "{$base}/logs/gate/digest.md";
		\mkdir( \dirname( $path ), 0755, true );
		\file_put_contents( "{$path}.2", \str_repeat( 'a', 30 ) );
		$stock = "{$base}/topologies";
		\mkdir( $stock, 0755, true );
		\file_put_contents( "{$stock}/aggregator.tsl", "make_node Log digest:log {$path} 100 7\n" );
		\Newspack_Nodes\Topology_Registry::register_stock_dir( $stock );
		$this->seed_partition_record( $base, 'logs/gate/digest.md', 613, 14_900 );

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$by_name = \array_column( $result['logs'], 'partitions', 'name' );
		$this->assertSame( [ 'grown' => 613, 'elapsed_ms' => 14_900 ], $by_name['digest.md'][0]['probe'] );
		\Newspack_Nodes\Topology_Registry::reset();
	}

	/**
	 * A Log's segments are its own basename and one number: a sibling Log named
	 * after one of them, `digest.md.1`, keeps its segments to itself.
	 */
	public function test_dump_graph_leaves_a_dotted_siblings_segments_out_of_a_log_sink(): void {
		$base = $this->arrange_base_dir();
		$path = "{$base}/digest.md";
		\file_put_contents( "{$path}.3", \str_repeat( 'a', 31 ) );
		\file_put_contents( "{$path}.1.7", \str_repeat( 'b', 470 ) );
		$stock = "{$base}/topologies";
		\mkdir( $stock, 0755, true );
		\file_put_contents( "{$stock}/aggregator.tsl", "make_node Log digest:log {$path} 100 7\n" );
		\Newspack_Nodes\Topology_Registry::register_stock_dir( $stock );

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$partition = \array_column( $result['logs'], 'partitions', 'name' )['digest.md'][0];
		$this->assertSame( [ 3 ], \array_column( $partition['segments'], 'id' ) );
		$this->assertSame( 31, $partition['total_size'] );
		\Newspack_Nodes\Topology_Registry::reset();
	}

	/**
	 * A log that is not probed by any worker is rated from its live segments,
	 * and those are stamped with the moment after their stat, to the fraction
	 * of a second, so the span between two polls is the span between the two
	 * stats.
	 */
	public function test_dump_graph_stamps_the_live_segments_after_their_stat(): void {
		$this->arrange_base_dir();
		$before = \microtime( true );

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$this->assertIsFloat( $result['logs_at'] );
		$this->assertGreaterThanOrEqual( $before, $result['logs_at'] );
		$this->assertLessThanOrEqual( \microtime( true ), $result['logs_at'] );
	}

	/**
	 * The stamp is taken where the partition dirs were just stat'd — in the
	 * snapshot, beside their catalog — not after the graph build and the Log
	 * sinks, whose time would land between the stat and its clock.
	 */
	public function test_dump_graph_stamps_the_live_segments_before_the_graph_build(): void {
		$this->arrange_base_dir();
		$callers     = [];
		Core::$clock = static function () use ( &$callers ): float {
			$callers[] = \debug_backtrace( \DEBUG_BACKTRACE_IGNORE_ARGS, 3 )[2]['function'] ?? '';
			return 1_800_000_000.0 + \count( $callers ) / 8;
		};
		try {
			$interpreter      = new Workers_CI_Node();
			$interpreter->cli = $this->stub_cli();
			$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );
		} finally {
			Core::$clock = null;
		}

		$read = (int) \round( ( $result['logs_at'] - 1_800_000_000.0 ) * 8 ) - 1;
		$this->assertSame( 'dump_snapshot', $callers[ $read ] );
	}

	/**
	 * The growth windows the snapshot joins onto the logs stay inside it: the
	 * envelope Alerts reads and the `dump_graph` reply carry no copy of them.
	 */
	public function test_the_growth_windows_stay_out_of_the_envelope(): void {
		$base = $this->arrange_base_dir();
		$this->declare_partitions( $base, 'demo-workers', [ 'firehose' ] );
		$this->seed_partition_record( $base, 'firehose.p0', 6871, 15_250 );
		$topologies = Bootstrap::get_topologies();

		$envelope = Workers_CI_Node::collect_dump_metadata( $topologies, Bootstrap::split_readable( $topologies ) );

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$this->assertArrayNotHasKey( 'probed', $envelope );
		$this->assertArrayNotHasKey( 'probed', $result );
		$by_name = \array_column( $result['logs'], 'partitions', 'name' );
		$this->assertSame( 6871, $by_name['firehose.p0'][0]['probe']['grown'], 'still joined onto its log' );
	}

	/** Append a fresh Partition record naming `$source` and its growth window. */
	private function seed_partition_record( string $base_dir, string $source, int $grown, int $elapsed_ms ): void {
		$record                              = Probe_Record::BLANK;
		$record[ Probe_Record::SOURCE ]      = $source;
		$record[ Probe_Record::GROWN_BYTES ] = $grown;
		$record[ Probe_Record::ELAPSED_MS ]  = $elapsed_ms;
		$message                       = Message::new_message();
		$message[ Message::TYPE ]      = Message::TM_STRUCT;
		$message[ Message::TIMESTAMP ] = \Newspack_Nodes\Core::right_now();
		$message[ Message::VALUE ]     = $record;
		$dir                           = "{$base_dir}/logs/topicprobe.p0";
		if ( ! \is_dir( $dir ) ) {
			\mkdir( $dir, 0755, true );
		}
		\file_put_contents( "{$dir}/0.log", Message::packed( $message ) . "\n", \FILE_APPEND );
	}

	public function test_dump_metadata_includes_request_scope_producer_logs(): void {
		// The request-scope PRODUCER logs (firehose, jobintake — written by ELN's
		// Log_Manager / Job_Intake, not declared in ANY .tsl) get NO topology
		// catalog entry. They must still appear in the dump_graph `logs[]` so
		// the React `firehose.p{partition}` vertex resolves to a concrete match
		// instead of rendering the raw template. Sourced from the same
		// `registered_log_producers` filter the GC uses, × clamped config
		// num_partitions.
		$base = $this->arrange_base_dir();
		// Two partitions so the producer-dir expansion is observable per partition.
		$this->use_base_dir(
			$base,
			[
				'num_partitions' => 2,
				'max_segments'   => 8,
				'segment_size'   => 16 * 1024 * 1024,
			]
		);
		\add_filter(
			'newspack_nodes/registered_log_producers',
			static fn (): array => [ '<config:logs_dir>/firehose.p{partition}', '<config:logs_dir>/jobintake.p{partition}' ]
		);
		$this->seed_log_segment( $base, 'firehose',  0, 0, 128 );
		$this->seed_log_segment( $base, 'jobintake', 1, 0, 64 );

		$interpreter        = new Workers_CI_Node();
		$interpreter->cli   = $this->stub_cli();
		$result             = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$by_name = [];
		foreach ( $result['logs'] as $log ) {
			$by_name[ $log['name'] ] = $log;
		}
		foreach ( [ 'firehose.p0', 'firehose.p1', 'jobintake.p0', 'jobintake.p1' ] as $name ) {
			$this->assertArrayHasKey( $name, $by_name, "missing producer catalog entry: {$name}" );
		}
		// The seeded segments surface on their concrete dirs.
		$this->assertCount( 1, $by_name['firehose.p0']['partitions'][0]['segments'] );
		$this->assertSame( 128, $by_name['firehose.p0']['partitions'][0]['total_size'] );
		$this->assertCount( 1, $by_name['jobintake.p1']['partitions'][0]['segments'] );
		$this->assertSame( 64, $by_name['jobintake.p1']['partitions'][0]['total_size'] );
	}

	public function test_dump_graph_names_a_producer_declaring_no_log_dir_and_lists_the_rest(): void {
		// A producer template that does not land under any logs dir refuses the
		// sweep; the catalog deletes nothing, so it lists every other log and
		// names the refused template in its own row, apart from the topologies
		// alerts read.
		$base = $this->arrange_base_dir();
		$this->use_base_dir( $base, [ 'num_partitions' => 2 ] );
		\add_filter(
			'newspack_nodes/registered_log_producers',
			static fn (): array => [ 'firehose-4419.p{partition}', '<config:logs_dir>/jobintake.p{partition}' ]
		);

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$names = \array_column( $result['logs'], 'name' );
		$this->assertContains( 'jobintake.p0', $names );
		$this->assertContains( 'jobintake.p1', $names );
		$this->assertSame( [], $result['unreadable'], 'no topology failed' );
		$this->assertSame( [ 'firehose-4419.p{partition}' ], \array_keys( $result['refused_producers'] ) );
		$this->assertStringContainsString( 'log producer firehose-4419.p{partition}', $result['refused_producers']['firehose-4419.p{partition}'] );
	}

	public function test_dump_metadata_logs_carry_per_partition_segment_size_overrides(): void {
		// Workers dashboard surfaces a per-log "max segment size" indicator.
		// Topologies that hardcode an int as the Partition `segment_size`
		// positional arg (instead of the `<config:segment_size>` token) want
		// that override reflected — 1 MiB for completed.log / gyroscope.log
		// even when the global config default is much larger. Logs without
		// a literal override fall back to the global default.
		$base = $this->arrange_base_dir();

		// Drop a TSL file matching one of the topology names registered by
		// arrange_base_dir()'s filter, then point Topology_Registry at it.
		// `completed.log` gets a literal int; `requests.log` uses the
		// `<config:segment_size>` token (no override).
		$stock = "{$base}/topologies";
		\mkdir( $stock, 0755, true );
		\file_put_contents(
			"{$stock}/aggregator.tsl",
			"make_node Partition completed:partition <config:logs_dir>/completed.p{partition} 1048576 <config:min_segments> <config:num_segments> <config:min_lifetime> <config:lifetime>\n"
			. "make_node Partition requests:partition <config:logs_dir>/requests.p{partition} <config:segment_size> <config:min_segments> <config:num_segments> <config:min_lifetime> <config:lifetime>\n"
		);
		\Newspack_Nodes\Topology_Registry::register_stock_dir( $stock );

		$this->seed_log_segment( $base, 'completed', 0, 0, 32 );
		$this->seed_log_segment( $base, 'requests',  0, 0, 64 );

		$interpreter     = new Workers_CI_Node();
		$interpreter->cli   = $this->stub_cli();
		$result = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$by_name = [];
		foreach ( $result['logs'] as $log ) {
			$by_name[ $log['name'] ] = $log;
		}
		$this->assertArrayHasKey( 'completed.p0', $by_name );
		$this->assertArrayHasKey( 'requests.p0',  $by_name );
		$pollution_hint = 'If this fails in the full suite but passes in isolation '
			. '(--filter test_dump_metadata_logs_carry_per_partition_segment_size_overrides), '
			. 'a prior test almost certainly threw mid-run and left Core/Config static '
			. 'state polluted — fix the throwing test, not this assertion.';
		$this->assertSame( 1048576,           $by_name['completed.p0']['segment_size'], $pollution_hint );
		$this->assertSame( 16 * 1024 * 1024,  $by_name['requests.p0']['segment_size'],  $pollution_hint );

		\Newspack_Nodes\Topology_Registry::reset();
	}

	public function test_segment_size_override_respects_basename_word_boundary(): void {
		// An override basename that is a string-PREFIX of another concrete log
		// must not bleed onto it. `job` (override 2048) declared on a `job`
		// Partition + a sibling `jobs` Partition on the global default: `jobs.p0`
		// must keep the global default, not inherit `job`'s 2048.
		$base = $this->arrange_base_dir();

		$stock = "{$base}/topologies";
		\mkdir( $stock, 0755, true );
		\file_put_contents(
			"{$stock}/aggregator.tsl",
			"make_node Partition job:partition <config:logs_dir>/job.p{partition} 2048 <config:min_segments> <config:num_segments> <config:min_lifetime> <config:lifetime>\n"
			. "make_node Partition jobs:partition <config:logs_dir>/jobs.p{partition} <config:segment_size> <config:min_segments> <config:num_segments> <config:min_lifetime> <config:lifetime>\n"
		);
		\Newspack_Nodes\Topology_Registry::register_stock_dir( $stock );

		$this->seed_log_segment( $base, 'job',  0, 0, 32 );
		$this->seed_log_segment( $base, 'jobs', 0, 0, 64 );

		$interpreter        = new Workers_CI_Node();
		$interpreter->cli   = $this->stub_cli();
		$result             = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$by_name = [];
		foreach ( $result['logs'] as $log ) {
			$by_name[ $log['name'] ] = $log;
		}
		$this->assertArrayHasKey( 'job.p0',  $by_name );
		$this->assertArrayHasKey( 'jobs.p0', $by_name );
		// `job.p0` keeps its literal override; `jobs.p0` must NOT inherit it.
		$this->assertSame( 2048,             $by_name['job.p0']['segment_size'] );
		$this->assertSame( 16 * 1024 * 1024, $by_name['jobs.p0']['segment_size'] );

		\Newspack_Nodes\Topology_Registry::reset();
	}

	public function test_dump_metadata_logs_honor_per_topology_num_partitions(): void {
		// A log's partition-slot count must come from ITS owning topology's
		// `var num_partitions`, NOT the global config default. `scored.log`
		// lives in a topology declaring 1 partition; even when the global
		// default is 2, the dashboard must show only P0 — no phantom P1 slot.
		$base = $this->arrange_base_dir();
		// Raise the GLOBAL default to 2 — the count a phantom slot would pad to.
		$this->use_base_dir(
			$base,
			[
				'num_partitions' => 2,
				'max_segments'   => 8,
				'segment_size'   => 16 * 1024 * 1024,
			]
		);

		// `aggregator` is registered (catalog num_partitions=1) by arrange_base_dir().
		// Declare its `scored.log` Partition so resolved_resource_dirs() maps scored → aggregator.
		$stock = "{$base}/topologies";
		\mkdir( $stock, 0755, true );
		\file_put_contents(
			"{$stock}/aggregator.tsl",
			"var num_partitions = 1\n"
			. "make_node Partition scored:partition <config:logs_dir>/scored.p{partition} <config:segment_size> <config:min_segments> <config:num_segments> <config:min_lifetime> <config:lifetime>\n"
		);
		\Newspack_Nodes\Topology_Registry::register_stock_dir( $stock );

		$this->seed_log_segment( $base, 'scored', 0, 0, 64 );

		$interpreter        = new Workers_CI_Node();
		$interpreter->cli   = $this->stub_cli();
		$result             = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$names = \array_column( $result['logs'], 'name' );
		// num_partitions=1 → the resolver yields exactly the P0 concrete dir,
		// `scored.p0`. No phantom `scored.p1` from the global default of 2.
		$this->assertContains( 'scored.p0', $names );
		$this->assertNotContains( 'scored.p1', $names );
		$by_name = [];
		foreach ( $result['logs'] as $log ) {
			$by_name[ $log['name'] ] = $log;
		}
		$this->assertCount( 1, $by_name['scored.p0']['partitions'] );
		$this->assertSame( 0, $by_name['scored.p0']['partitions'][0]['partition'] );

		\Newspack_Nodes\Topology_Registry::reset();
	}

	public function test_dump_graph_logs_include_log_file_sinks(): void {
		// A `make_node Log` file-sink (kind 'log') in an active topology gets a
		// `logs` catalog entry so the dashboard renders it as a LOG entity:
		// segments stat'd from the flat `{file}.{seg}` monotonic segments, with
		// the highest-suffix segment current/newest, and segment_size set from
		// the Log's segment_size positional arg.
		$base = $this->arrange_base_dir();

		// A literal-path Log sink: flat monotonic segments, NO bare current file.
		$digest_path = "{$base}/digest.md";
		\file_put_contents( "{$digest_path}.0", \str_repeat( 'c', 10 ) );  // oldest
		\file_put_contents( "{$digest_path}.1", \str_repeat( 'b', 20 ) );
		\file_put_contents( "{$digest_path}.2", \str_repeat( 'a', 30 ) );  // newest / current

		$stock = "{$base}/topologies";
		\mkdir( $stock, 0755, true );
		\file_put_contents(
			"{$stock}/aggregator.tsl",
			"make_node Log digest:log {$digest_path} 100 7\n"
		);
		\Newspack_Nodes\Topology_Registry::register_stock_dir( $stock );

		$interpreter        = new Workers_CI_Node();
		$interpreter->cli   = $this->stub_cli();
		$result             = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$by_name = [];
		foreach ( $result['logs'] as $log ) {
			$by_name[ $log['name'] ] = $log;
		}
		$this->assertArrayHasKey( 'digest.md', $by_name );
		$entry = $by_name['digest.md'];
		$this->assertSame( 100, $entry['segment_size'] );
		$this->assertCount( 1, $entry['partitions'] );
		$segments = $entry['partitions'][0]['segments'];
		$this->assertCount( 3, $segments );
		$this->assertSame( 10 + 20 + 30, $entry['partitions'][0]['total_size'] );

		// Segment ids come from the numeric suffix; highest-suffix is newest.
		$by_id = [];
		foreach ( $segments as $segment ) {
			$by_id[ $segment['id'] ] = $segment['size'];
		}
		$this->assertSame( [ 0, 1, 2 ], \array_keys( $by_id ) );
		$this->assertSame( 10, $by_id[0] );
		$this->assertSame( 20, $by_id[1] );
		$this->assertSame( 30, $by_id[2] );
		$max_id = \max( \array_keys( $by_id ) );
		$this->assertSame( 30, $by_id[ $max_id ] );

		\Newspack_Nodes\Topology_Registry::reset();
	}

	public function test_dump_graph_counts_deadletter_segments_across_all_dirs(): void {
		// The DLQ-growth signal: dump_graph carries a `deadletter_segments` total
		// over every quarantine Log_Discovery lists under `deadletter`, beside
		// each reader's records still quarantined, which Alerts reads.
		$base = $this->arrange_base_dir();
		// Two consumers each quarantined poison; one rolled to a second segment.
		\mkdir( "{$base}/deadletter/jobs.job-worker.p0", 0755, true );
		\mkdir( "{$base}/deadletter/firehose.request-builder.p0", 0755, true );
		\file_put_contents( "{$base}/deadletter/jobs.job-worker.p0/0.log", "a\nb\nc\n" );
		\file_put_contents( "{$base}/deadletter/jobs.job-worker.p0/1.log", "d\ne\n" );
		\file_put_contents( "{$base}/deadletter/firehose.request-builder.p0/0.log", "f\n" );

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$this->assertArrayHasKey( 'deadletter_segments', $result );
		$this->assertSame( 3, $result['deadletter_segments'] );
		// Per-reader records: the Alerts evaluator names the owning queue.
		$this->assertSame(
			[
				'firehose.request-builder.p0' => 1,
				'jobs.job-worker.p0'          => 5,
			],
			$result['deadletter_by_reader']
		);
	}

	/** A broker reader's dir counts under its stamp's rest, apart from a namesake. */
	public function test_dump_graph_keys_a_broker_reader_quarantine_by_its_stamp(): void {
		$base = $this->arrange_base_dir();
		\mkdir( "{$base}/deadletter/firehose.p0", 0755, true );
		\mkdir( "{$base}/deadletter/hub.tw0/firehose.p0", 0755, true );
		\file_put_contents( "{$base}/deadletter/firehose.p0/0.log", "a\nb\nc\nd\ne\n" );
		\file_put_contents( "{$base}/deadletter/hub.tw0/firehose.p0/0.log", "f\ng\n" );
		\file_put_contents( "{$base}/deadletter/hub.tw0/firehose.p0/1.log", "h\n" );

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$this->assertSame( [ 'firehose.p0' => 5, 'hub.tw0:firehose.p0' => 3 ], $result['deadletter_by_reader'] );
		$this->assertSame( 3, $result['deadletter_segments'] );
	}

	/** A write quarantine named outside the stamp grammar counts under its dir name. */
	public function test_dump_graph_counts_a_quarantine_no_stamp_names(): void {
		$base = $this->arrange_base_dir();
		\mkdir( "{$base}/deadletter/firehose.p0", 0755, true );
		\mkdir( "{$base}/deadletter/hub.tw0/firehose.p0", 0755, true );
		\mkdir( "{$base}/deadletter/offsets.hub.TundraLedger.firehose.p3", 0755, true );
		\mkdir( "{$base}/deadletter/offsets.hub.coast-73.sources:php", 0755, true );
		\file_put_contents( "{$base}/deadletter/firehose.p0/0.log", "a\nb\nc\nd\ne\n" );
		\file_put_contents( "{$base}/deadletter/hub.tw0/firehose.p0/0.log", "f\n" );
		\file_put_contents( "{$base}/deadletter/offsets.hub.TundraLedger.firehose.p3/0.log", "g\nh\ni\n" );
		\file_put_contents( "{$base}/deadletter/offsets.hub.coast-73.sources:php/0.log", "j\nk\n" );

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$this->assertSame(
			[
				'firehose.p0'                          => 5,
				'hub.tw0:firehose.p0'                  => 1,
				'offsets.hub.TundraLedger.firehose.p3' => 3,
				'offsets.hub.coast-73.sources:php'     => 2,
			],
			$result['deadletter_by_reader']
		);
		$this->assertSame( 4, $result['deadletter_segments'] );
	}

	public function test_dump_graph_reports_zero_deadletter_when_dir_absent(): void {
		// No quarantine dir on disk → a clean zero, never a warning/glob error.
		$this->arrange_base_dir();

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$this->assertSame( 0, $result['deadletter_segments'] );
	}

	public function test_dump_metadata_logs_carry_segments_and_consumers_carry_cursor(): void {
		// Segment lists (the bar's raw data) come from logs[] — the live scandir.
		// The reader's cursor + distance come from consumers[] — the probe snapshot.
		// The topologies tab joins the two (trim live segments to the probe end).
		$base = $this->arrange_base_dir();
		$this->declare_partitions( $base, 'demo-workers', [ 'firehose' ] );
		$this->seed_log_segment( $base, 'firehose', 0, 0, 200 );
		$this->seed_probe_record(
			$base,
			'firehose',
			0,
			[ 'source' => 'firehose.p0', 'segment' => 0, 'offset' => 50, 'distance' => 150, 'end_segment' => 0, 'end_size' => 200 ]
		);

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$logs = [];
		foreach ( $result['logs'] as $l ) {
			$logs[ $l['name'] ] = $l;
		}
		$this->assertArrayHasKey( 'firehose.p0', $logs );
		$segments = $logs['firehose.p0']['partitions'][0]['segments'];
		$this->assertCount( 1, $segments );
		$this->assertSame( 200, $segments[0]['size'] );

		$consumers = \array_values( \array_filter(
			$result['consumers'],
			static fn ( $c ) => 'firehose.p0' === ( $c['reader'] ?? '' )
		) );
		$this->assertNotEmpty( $consumers );
		$this->assertSame( 0, $consumers[0]['cursor_segment'] );
		$this->assertSame( 50, $consumers[0]['cursor_offset'] );
		$this->assertSame( 150, $consumers[0]['distance'] );
		$this->assertSame( 0, $consumers[0]['end_segment'] );
		$this->assertSame( 200, $consumers[0]['end_size'] );
	}

	public function test_dump_metadata_emits_a_liveness_row_for_a_worker_with_no_consumers(): void {
		// A worker with no probe record yet still appears in workers[] (liveness),
		// and simply has no consumers[] row.
		$base = $this->arrange_base_dir();
		$this->seed_heartbeat( $base, 'request-workers', 0 );

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$rows = \array_values( \array_filter(
			$result['workers'],
			static fn ( $w ) => 'request-workers' === ( $w['type'] ?? '' )
		) );
		$this->assertNotEmpty( $rows, 'expected a liveness row for request-workers' );
		$this->assertSame( 'live', $rows[0]['state'] );
		$this->assertSame( [], \array_values( \array_filter(
			$result['consumers'],
			static fn ( $c ) => \str_starts_with( $c['reader'] ?? '', 'request' )
		) ) );
	}

	public function test_dump_metadata_rejects_unauthorized(): void {
		// The command is gated on manage_options.
		$this->arrange_base_dir();
		$GLOBALS['_wp_test_current_user_can'] = [];
		$interpreter     = new Workers_CI_Node();
		$interpreter->cli   = $this->stub_cli();
		$result = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$this->assertIsString( $result );
		$this->assertStringContainsString( 'permission denied', $result );
	}

	/**
	 * Tachikoma uniform-construction parity: the substrate `make_node`
	 * forwards no positional ctor args (it filters to scalar-only and
	 * calls `new $fqcn()` then `arguments()`). The
	 * programmatic dependency — Cli — must therefore reach the interpreter via
	 * public property assignment AFTER construction, not through the ctor.
	 *
	 * This pins that contract: a bare `new Workers_CI_Node()` succeeds, and
	 * `$interpreter->cli = ...` plus a command dispatch threads the assigned dep
	 * into the handler.
	 */
	public function test_constructible_via_no_arg_ctor_and_public_property_assignment(): void {
		$fake_cli = new class {
			public function ls_workers(): array {
				return [ [ 'type' => 'demo-workers', 'partition' => 0, 'live' => true ] ];
			}
			public function restart_workers( array $workers, array $filter = [], int $partition = -1 ): int { return 0; }
		};

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $fake_cli;

		$this->assertSame( $fake_cli, $interpreter->cli );

		// `list` is the Cli::ls_workers() liveness projection, threaded off $self->cli.
		$result = CommandHarness::fire( $interpreter, 'workers', 'list' );
		$this->assertSame( 'demo-workers', $result[0]['type'] );
		$this->assertTrue( $result[0]['live'] );
	}

	// The filter FILLS IN what the scan could not see. The two sources are
	// disjoint — whatever builds a partition sets its geometry — so a name the
	// scan did find is not for the filter to restate.
	public function test_a_declared_segment_size_is_not_restated_by_the_filter(): void {
		$base  = $this->arrange_base_dir();
		$stock = "{$base}/topologies";
		\is_dir( $stock ) || \mkdir( $stock, 0755, true );
		\file_put_contents(
			"{$stock}/demo-workers.tsl",
			"make_node Partition sized:partition <config:logs_dir>/sized.p{partition} 7311234\n"
		);
		\Newspack_Nodes\Topology_Registry::register_stock_dir( $stock );
		$GLOBALS['_wp_options']['newspack_nodes_topologies'] = [ 'demo-workers' ];
		\Newspack_Nodes\Config::reset();
		$this->seed_log_segment( $base, 'sized', 0, 0, 200 );

		\add_filter(
			'newspack_nodes/segment_size_overrides',
			static function ( array $o ): array {
				$o['sized'] = 999;
				return $o;
			}
		);

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$sized = \array_values( \array_filter(
			$result['logs'],
			static fn ( array $l ): bool => 'sized.p0' === $l['name']
		) );
		$this->assertNotEmpty( $sized );
		$this->assertSame( 7311234, $sized[0]['segment_size'] ?? null );

		\Newspack_Nodes\Topology_Registry::reset();
	}

	/**
	 * A partition BUILT IN CODE has no TSL statement to read a size off, so the
	 * static scan reported the fleet default and the Overview bar scaled every
	 * full 1 MiB jobfeed segment to ~1.6%. Job_Intake owns that geometry
	 * (FEED_SEGMENT_SIZE), so it has to be able to advertise it.
	 */
	public function test_a_code_declared_segment_size_reaches_the_log_catalog(): void {
		$base = $this->arrange_base_dir();
		// Declared with the `<config:segment_size>` TOKEN, so the static scan
		// finds no literal override — the same position jobfeed is in.
		$this->declare_partitions( $base, 'demo-workers', [ 'jobfeed' ] );
		$this->seed_log_segment( $base, 'jobfeed', 0, 0, 200 );

		\add_filter(
			'newspack_nodes/segment_size_overrides',
			static function ( array $o ): array {
				$o['jobfeed'] = 1048576;
				return $o;
			}
		);

		$interpreter      = new Workers_CI_Node();
		$interpreter->cli = $this->stub_cli();
		$result           = CommandHarness::fire( $interpreter, 'workers', 'dump_graph' );

		$feed = \array_values( \array_filter(
			$result['logs'],
			static fn ( array $l ): bool => 'jobfeed.p0' === $l['name']
		) );
		$this->assertNotEmpty( $feed, 'jobfeed.p0 should be enumerated' );
		$this->assertSame( 1048576, $feed[0]['segment_size'] ?? null );

		\Newspack_Nodes\Topology_Registry::reset();
	}
}
