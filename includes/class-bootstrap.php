<?php
/**
 * The substrate's WordPress boundary.
 *
 * The lifecycle hooks land here — activation and deactivation, `admin_init`,
 * `rest_api_init`, `cron_schedules`, the minute reconcile event, the
 * schedule-veto diagnostics and Site Health — and so does every question about
 * the ACTIVE topology set: which workers exist, how many partitions each
 * carries, which directories they read and write.
 *
 * @package Newspack_Nodes
 */

namespace Newspack_Nodes;

use Newspack_Nodes\Config_System\Restart_Planner;
use Newspack_Nodes\Rest\Auth_Controller;
use Newspack_Nodes\Rest\Oauth_Controller;
use Newspack_Nodes\Rest\Health_Runtime_Controller;
use Newspack_Nodes\Rest\HTTP_In_Node;
use Newspack_Nodes\Rest\SSE_Out_Node;
use Newspack_Nodes\Rest\Spawn_Controller;

\defined( 'ABSPATH' ) || exit;

/**
 * WordPress-facing entry points, plus the derivations every caller makes from
 * the active topology set.
 *
 * Every member is static because WordPress reaches all of them as callbacks —
 * an activation hook, a cron action, filters — with nowhere to hold an
 * instance.
 *
 * Wiring comes in two lazy, idempotent tiers. `ensure_diagnostics_wired()`
 * touches no runtime storage, so Site Health and the cache probe still answer
 * on a misconfigured base directory; `ensure_runtime_wired()` resolves that
 * base and throws when it is unusable. Cron, REST and admin entry points
 * report that refusal once and return rather than let it escape.
 *
 * @phpstan-import-type HealthResult from Health_Checks
 *
 * @phpstan-type Worker_Descriptor array{type: string, partition: int, topology: mixed, stale_timeout: int, on_demand_idle: int, max_runtime: int}
 * @phpstan-type Resolved_Table array{kind: 'table', namespace: string, ttl: int, backend: string}|array{kind: 'row', schema: string}
 */
class Bootstrap {

	/** Site Health test id (also the `test` field WP echoes back on the result). */
	public const SITE_HEALTH_TEST = 'newspack_nodes_fleet';

	/** The reconciliation pass's WP-Cron hook — one literal, many call sites. */
	public const CRON_EVENT = 'newspack_nodes/reconcile';

	/** Its recurrence, registered on `cron_schedules`. */
	public const CRON_SCHEDULE = 'newspack_nodes_minute';

	/** The one throttle key for a runtime base this request cannot use. */
	public const RUNTIME_UNAVAILABLE = 'runtime wiring unavailable: ';

	/**
	 * The substrate's service CIs, mount name => class, in mount order: what
	 * `newspack_nodes_mount_substrate_cis()` mounts on every request graph and
	 * what the substrate's MCP door derives its tools from.
	 *
	 * @var array<string,class-string<Service_CI_Node>>
	 */
	public const SUBSTRATE_CIS = [
		'classes'      => Rest\Classes_CI_Node::class,
		'layouts'      => Rest\Layouts_CI_Node::class,
		'compositions' => Rest\Compositions_CI_Node::class,
		'topologies'   => Rest\Topologies_CI_Node::class,
		'raw-logs'     => Rest\Raw_Logs_CI_Node::class,
		'vault'        => Rest\Vault_CI_Node::class,
		'aggregator'   => Rest\Aggregator_CI_Node::class,
		'settings'     => Rest\Settings_CI_Node::class,
		'status'       => Rest\Status_CI_Node::class,
		'sessions'     => Rest\Sessions_CI_Node::class,
		'workers'      => Rest\Workers_CI_Node::class,
	];

	/**
	 * Health-report seam. Lazily-defaulted to a closure calling
	 * `Health_Checks::evaluate()`. Tests reassign it to a fixed result list so
	 * the Site Health rendering — status roll-up, per-result markers, badge
	 * color — runs as real production code rather than being mocked away.
	 *
	 * Signature: `function (): list<HealthResult>`.
	 *
	 * @var (\Closure(): list<HealthResult>)|null
	 */
	public static ?\Closure $health_report_evaluator = null;

	/**
	 * `\Memcached`-construction seam. Lazily-defaulted to a closure that builds
	 * the real handle. Tests reassign it to an in-memory double so the
	 * `host:port` parsing and the empty-server-list null run as real production
	 * code rather than being mocked away.
	 *
	 * Signature: `function (): \Memcached`.
	 *
	 * @var (\Closure(): \Memcached)|null
	 */
	public static ?\Closure $memcached_factory = null;

	/**
	 * Fleet enable/disable test seam. Production leaves this null (enabled) —
	 * the fleet has no production off-switch (no config field, no caller).
	 * Tests set false to exercise the disabled path.
	 *
	 * @var bool|null
	 */
	public static ?bool $fleet_enabled_override = null;

	/**
	 * Spawn-coordinator construction seam. Lazily-defaulted to a closure
	 * building the real one against the configured base dir. Tests reassign to
	 * bind a coordinator to a temp dir without moving the whole runtime.
	 *
	 * Signature: `function (): Spawn_Coordinator`.
	 *
	 * @var (\Closure(): Spawn_Coordinator)|null
	 */
	public static ?\Closure $spawn_coordinator_factory = null;

	/** Guards ensure_runtime_wired() so repeat entry-point calls in one request are no-ops. */
	private static bool $runtime_wired = false;

	/** Guards ensure_diagnostics_wired() so repeat entry-point calls in one request are no-ops. */
	private static bool $diagnostics_wired = false;

	/** Tracks the event entering schedule_event so a late falsy veto still has context. */
	private static bool $schedule_event_context_is_reconcile = false;

	/** @var array{0: array<string,list<array<array-key,mixed>>>, 1: array<array-key,\Throwable>}|null Request-static half of the wake map, with its failures. */
	private static ?array $on_demand_wake_map = null;

	/**
	 * Each Table `node_tables()` resolved in this process, by name, until
	 * `forget_node_tables()` drops them with the parsed topologies.
	 *
	 * @var array<string,array<int,array{namespace: string, ttl: int, backend: string}>>
	 */
	private static array $node_tables = [];

	/**
	 * Each Row_Table `row_table()` resolved in this process, by schema, until
	 * `forget_node_tables()` drops them with the parsed topologies.
	 *
	 * @var array<string,array{name: string, files: array<int,string>}>
	 */
	private static array $row_tables = [];

	/**
	 * Every node a gated mount built in this request — a worker's input
	 * Partition by `register_worker_partition()`, a Table by `mount_table()` —
	 * by name: the one record `HTTP_In_Node` reads before it routes a
	 * message that is not a command for an interpreter. `door_mounted()`
	 * checks the node still stands under its name.
	 *
	 * @var array<string,Node>
	 */
	private static array $door_mounts = [];

	/** Wake-map key prefix; the active set's digest completes it and `Cache_Backend` scopes it. Rows carry offsetlog_dir. */
	private const ON_DEMAND_WAKE_KEY = 'on_demand_wake_v2:';

	/** Seconds a wake map survives an edited `.tsl`; a changed active set keys elsewhere. */
	private const ON_DEMAND_WAKE_TTL_S = 60;

	/** Row_Table key prefix; the schema word and its inputs' digest complete it. */
	private const ROW_TABLE_KEY = 'row_table:';

	/** Seconds a resolved Row_Table survives a change its key cannot see. */
	private const ROW_TABLE_TTL_S = 300;

	/**
	 * Substrate-version seam for `row_table()`'s cache key. Replaces the read
	 * of `NEWSPACK_NODES_VERSION`; tests answer another release to prove an
	 * upgrade misses the cache. Signature: `function (): string`.
	 *
	 * @var \Closure|null
	 */
	public static ?\Closure $substrate_version = null;

	/**
	 * `readable_wake_map()`'s map, strict: an active topology whose graph will
	 * not read throws, after every other was read.
	 *
	 * @api Called from consumer plugins (cross-repo, invisible here): a
	 *      newspack-nuclear-gyrobase before 1.19.0 builds every Perl render's
	 *      spawn environment from it.
	 *
	 * @return array<string,list<array<array-key,mixed>>>
	 * @throws \Throwable Every unreadable topology, combined.
	 */
	public static function on_demand_wake_map(): array {
		[ $map, $unreadable ] = self::readable_wake_map();
		Worker_Should_Stop::raise( $unreadable );
		return $map;
	}

	/**
	 * Resolved partition directory => the on-demand workers that TAIL it, over
	 * every READABLE on-demand topology, and what each unreadable on-demand
	 * one threw instead of answering. The answer to "did this write land
	 * somewhere an absent worker is waiting on", keyed by the concrete path so
	 * a writer needs no idea what it wrote. Which topologies read is
	 * `active_topologies()`'s answer; a resident one wakes nothing, so its
	 * failure is not for this map to report. Each caller acts on the readable
	 * map first and raises or reports the failures itself.
	 *
	 * Built by SUBSTITUTION, never by parsing: each Consumer source template is
	 * resolved through `Core::resolve_partition_template()` for that worker's
	 * partition — the one place `{partition}` is expanded — so a template that
	 * puts the token anywhere but a `.p<N>` suffix still resolves. A source
	 * that does not name a partition maps to the one worker `Core::owns()`
	 * gives it, p0, because every other worker's copy idles (ADR-33). A
	 * partition that is never tailed is simply absent from the map, which is
	 * why offsetlogs, deadletter dirs and scratch need no exclusion rule.
	 *
	 * Cached in APCu (`local_first`, memcached only as its fallback) because the
	 * derivation globs the user dir and every stock dir and parses every `.tsl`,
	 * while the askers sit on request paths. Host-LOCAL is the correct tier: the
	 * inputs are TSL files on disk, which differ per host. The key carries the
	 * active set, so activation cannot serve a stale answer. Every other input
	 * rides the TTL alone — an edited `.tsl`, the global `num_partitions`, the
	 * fleet-wide `on_demand_idle` — and a stale miss costs one cron-cadence wake.
	 * A map missing an unreadable topology is memoized for the request, failures
	 * and all, and never cached: a cached partial map would hide the failure.
	 *
	 * @api Called from consumer plugins (cross-repo, invisible here).
	 *
	 * @return array{0: array<string,list<array<array-key,mixed>>>, 1: array<array-key,\Throwable>} The map, then each unreadable on-demand topology's failure by name.
	 */
	public static function readable_wake_map(): array {
		if ( null !== self::$on_demand_wake_map ) {
			return self::$on_demand_wake_map;
		}
		// The raw CONFIG: building the key must not cost the walk it avoids.
		$cache = Cache_Backend::local_first();
		$key   = Cache_Backend::site_key( self::ON_DEMAND_WAKE_KEY . \md5( (string) \wp_json_encode( Config::value( 'topologies' ) ) ) );
		if ( null !== $cache ) {
			$hit = $cache->get( $key );
			if ( \is_array( $hit ) ) {
				return self::$on_demand_wake_map = [ self::sanitize_wake_map( $hit ), [] ];
			}
		}
		$entries                   = self::get_topologies();
		[ $readable, $unreadable ] = self::split_readable( $entries );
		$on_demand                 = \array_filter( $entries, static fn ( mixed $entry ): bool => 0 !== Worker_Base::window_of( Core::arr( $entry ), 'on_demand_idle' ) );
		$map                       = [];
		foreach ( \array_intersect_key( $readable, $on_demand ) as $topology => $entry ) {
			$positions = Topology_Analyzer::consumer_positions( $topology );
			foreach ( self::workers_of( $topology, $entry ) as $worker ) {
				foreach ( $positions as $position ) {
					if ( ! Core::owns( $position['source'], $worker['partition'] ) ) {
						continue;
					}
					$dir    = \rtrim( Core::resolve_partition_template( $position['source'], $worker['partition'], $topology ), '/' );
					$cursor = '' === $position['offsetlog']
						? ''
						: \rtrim( Core::resolve_partition_template( $position['offsetlog'], $worker['partition'], $topology ), '/' );
					// Paired so the backlog sweep never re-walks it.
					$map[ $dir ][] = $worker + [ 'offsetlog_dir' => $cursor ];
				}
			}
		}
		// Only an on-demand topology's failure can hide a reader.
		$unreadable = \array_intersect_key( $unreadable, $on_demand );
		if ( [] === $unreadable ) {
			$cache?->set( $key, $map, self::ON_DEMAND_WAKE_TTL_S );
		}
		return self::$on_demand_wake_map = [ $map, $unreadable ];
	}

	/**
	 * A cache entry is untrusted shape; keep only `dir => list<descriptor>`.
	 *
	 * @param array<array-key,mixed> $raw Decoded cache value.
	 * @return array<string,list<array<array-key,mixed>>>
	 */
	private static function sanitize_wake_map( array $raw ): array {
		$map = [];
		foreach ( $raw as $dir => $rows ) {
			if ( ! \is_string( $dir ) || ! \is_array( $rows ) ) {
				continue;
			}
			foreach ( $rows as $row ) {
				if ( \is_array( $row ) ) {
					$map[ $dir ][] = $row;
				}
			}
		}
		return $map;
	}

	/**
	 * Expand topologies to flat worker descriptors, one per partition (count clamped to MAX_PARTITIONS).
	 *
	 * @return array<int,Worker_Descriptor>
	 */
	public static function expand_workers(): array {
		$workers = [];
		foreach ( self::get_topologies() as $type => $entry ) {
			\array_push( $workers, ...self::workers_of( $type, Core::arr( $entry ) ) );
		}
		return $workers;
	}

	/**
	 * One topology's worker descriptors, one per partition.
	 *
	 * @param string                 $type  Topology name.
	 * @param array<array-key,mixed> $entry Its active entry.
	 * @return list<Worker_Descriptor>
	 */
	private static function workers_of( string $type, array $entry ): array {
		$workers = [];
		$count   = self::partitions_of( $entry );
		$stale   = Worker_Base::window_of( $entry, 'stale_timeout' );
		$idle    = Worker_Base::window_of( $entry, 'on_demand_idle' );
		$runtime = Worker_Base::window_of( $entry, 'max_runtime' );
		for ( $p = 0; $p < $count; ++$p ) {
			$workers[] = [
				'type'           => $type,
				'partition'      => $p,
				'topology'       => $entry['topology'] ?? '',
				'stale_timeout'  => $stale,
				'on_demand_idle' => $idle,
				'max_runtime'    => $runtime,
			];
		}
		return $workers;
	}

	/**
	 * The stale threshold one topology declares, or the default.
	 *
	 * A consumer that starts from one TYPE rather than a descriptor reads it
	 * here, as the render lease nuclear-gyrobase hands its Perl child does;
	 * `CLI` reads the same entry off its own one read of the active set for a
	 * whole scan. A consumer that judges staleness
	 * for itself falls back to the flat default, calling a worker on a topology
	 * that raised its threshold dead while the peer scan correctly leaves it
	 * running. One heartbeat, one threshold.
	 *
	 * @api Called from consumer plugins (cross-repo, invisible here).
	 *
	 * @param string $type The topology name.
	 * @return int Seconds.
	 * @throws \RuntimeException When the runtime base directory is unusable.
	 */
	public static function stale_timeout_for( string $type ): int {
		$topologies = self::get_topologies();
		if ( ! isset( $topologies[ $type ] ) ) {
			return Lock_Node::STALE_TIMEOUT;
		}
		return Worker_Base::window_of( Core::arr( $topologies[ $type ] ), 'stale_timeout' );
	}

	/**
	 * Re-arm (init, on a cron run) the reconcile event a run that
	 * loaded without the substrate dropped: WordPress cannot reschedule an
	 * event whose schedule was never registered. The scheduled check comes
	 * first, so a healthy run costs one lookup in the loaded cron option.
	 */
	public static function rearm_reconcile_cron(): void {
		if ( \wp_next_scheduled( self::CRON_EVENT ) || ! self::fleet_site() ) {
			return;
		}
		self::self_heal_reconcile_cron();
	}

	/** Self-heal (admin_init): re-arm the reconcile cron if it should run but isn't scheduled. */
	public static function self_heal_reconcile_cron(): void {
		if ( ! self::is_fleet_enabled() ) {
			return;
		}
		// @longform Ahead of the cron check: an install activated before the
		// salt existed is healthy, so `activate()` below never runs for it and
		// its cache scope stays computable. Memoized per process: one row read.
		Cache_Backend::ensure_salt();
		if ( ! self::runtime_base_is_available() ) {
			return;
		}
		if ( empty( self::get_topologies() ) ) {
			return;
		}
		if ( \wp_next_scheduled( self::CRON_EVENT ) ) {
			return;
		}
		self::activate();
	}

	/**
	 * Schedule the reconcile cron at minute cadence: the activation hook and
	 * the self-heal re-arm. The `true` fifth argument asks
	 * `wp_schedule_event()` for a WP_Error, so a refused schedule reports its
	 * own code and message rather than a bare false. The wpdb Tables' shared
	 * tables are a wpdb Table's to install, on its first use.
	 */
	public static function activate(): void {
		// An unsalted install has a computable cache scope.
		Cache_Backend::ensure_salt();
		// A row that always exists never sits in a stale notoptions list.
		\add_option( Spawn_Coordinator::HOLD_OPTION, 0, '', false );
		if ( ! \wp_next_scheduled( self::CRON_EVENT ) ) {
			$result = \wp_schedule_event( \time() + 5, self::CRON_SCHEDULE, self::CRON_EVENT, [], true );
			if ( \is_wp_error( $result ) ) {
				Core::print_less_often(
					'reconcile cron schedule failed: ',
					\sprintf(
						'code=%s message=%s schedule=' . self::CRON_SCHEDULE,
						$result->get_error_code(),
						$result->get_error_message()
					)
				);
			}
		}
	}

	/**
	 * Concrete dirs the Partition/Topic node `$node` writes across every ACTIVE
	 * topology, indexed by partition. The union: two topologies declaring the
	 * same node at different worker counts each contribute their own.
	 *
	 * This is how a READER finds a resource's partitions. The global
	 * `num_partitions` is not that number — a topology carries its own count,
	 * and a Topic re-partitions above it — so a reader that loops to the global
	 * silently sees only the low partitions.
	 *
	 * @api Called from consumer plugins (cross-repo, invisible here).
	 *
	 * @param string $node Node name as its topology declares it.
	 * @return array<int,string> Partition index => directory.
	 * @throws \Throwable When the base directory is unusable, or `$node` is not
	 *                    declared in any readable topology and an active `.tsl`
	 *                    will not read.
	 */
	public static function node_dirs( string $node ): array {
		$dirs = [];
		foreach ( self::declaring( $node, self::active_topologies() ) as $name => $entry ) {
			foreach ( Topology_Analyzer::resolved_node_dirs( $name, $node, self::partitions_of( $entry ) ) as $p => $dir ) {
				$dirs[ $p ] ??= $dir;
			}
		}
		\ksort( $dirs );
		return $dirs;
	}

	/**
	 * Worker indices running `$node`, across every ACTIVE topology that declares
	 * it. For per-partition state that never lands on disk — a memcache stats
	 * store keyed by the worker index — where node_dirs() has nothing to expand.
	 *
	 * @api Called from consumer plugins (cross-repo, invisible here).
	 *
	 * @param string $node Node name as its topology declares it.
	 * @return list<int> Partition indices, ascending.
	 * @throws \Throwable When the base directory is unusable, or `$node` is not
	 *                    declared in any readable topology and an active `.tsl`
	 *                    will not read.
	 */
	public static function node_partitions( string $node ): array {
		$seen = [];
		foreach ( self::declaring( $node, self::active_topologies() ) as $entry ) {
			$seen += \array_fill( 0, self::partitions_of( $entry ), true );
		}
		$out = \array_keys( $seen );
		\sort( $out );
		return $out;
	}

	/**
	 * Mount every partition of each named Table into this request's graph,
	 * each named `Table_Node::stem()`, sinking into `_command_interpreter` and
	 * serving reads only. A mount lives for the rest of the request, so a
	 * later call mounting the same Table keeps it and builds nothing. A kept
	 * mount is matched by stem alone: after an activation earlier in the same
	 * POST changed a Table's backend or TTL, it keeps the old spec. All or
	 * nothing: a throw unmounts what this call built. One read of the active
	 * set serves every name.
	 *
	 * @api Called from consumer plugins (cross-repo, invisible here).
	 *
	 * @param list<string> $names Table names as their topologies declare them.
	 * @return array<string,array<int,string>> Name => partition => mounted node
	 *         name; `[]` for a name that is not declared by any active
	 *         topology.
	 * @throws \InvalidArgumentException On a name that cannot name a file.
	 * @throws \RuntimeException With no request graph.
	 * @throws Table_Unavailable When a backend cannot open, raised as thrown;
	 *                           beside a teardown that also throws, both raise
	 *                           as `Failures`, whose previous is this one.
	 * @throws \Throwable As node_tables().
	 */
	public static function mount_table( array $names ): array {
		$built = [];
		$ci    = Core::node( Node_Names::COMMAND_INTERPRETER ) ?? throw new \RuntimeException( 'mount_table needs a request graph' );
		foreach ( $names as $name ) {
			try {
				Table_Node::stem( $name, 0 );
			} catch ( \InvalidArgumentException $e ) {
				throw new \InvalidArgumentException( \esc_html( $e->getMessage() ), 0, $e );
			}
		}
		$out = [];
		try {
			foreach ( self::node_tables( ...$names ) as $name => $partitions ) {
				$out[ $name ] = [];
				foreach ( $partitions as $p => $spec ) {
					$stem = Table_Node::stem( $name, $p );
					if ( ! Core::node( $stem ) instanceof Table_Node ) {
						self::$door_mounts[ $stem ] = Table_Node::mount( $name, $p, $spec, $ci );
						$built[]                    = $stem;
					}
					$out[ $name ][ $p ] = $stem;
				}
			}
		} catch ( \Throwable $e ) {
			throw Worker_Should_Stop::combine( [ $e, ...Worker_Should_Stop::attempt_each( $built, static fn ( string $stem ) => Core::node( $stem )?->remove_node() ) ] );
		}
		return $out;
	}

	/**
	 * Each named Table, partition by partition, across every ACTIVE topology
	 * declaring it: its namespace with its config tokens resolved, then
	 * `<topology>` substituted, as a worker's Shell resolves it, and
	 * `{partition}`, as the Table resolves it; its TTL and backend with their
	 * tokens resolved. Declared
	 * once in the `.tsl`, so the writer and every reader resolve the same
	 * Table. One read of the active set serves every name not yet resolved,
	 * and a name resolves once until `forget_node_tables()`, which every
	 * change to the active set, a saved `.tsl` or the config fires.
	 *
	 * @api Called from consumer plugins (cross-repo, invisible here).
	 *
	 * @param string ...$names Table names as their topologies declare them.
	 * @return array<string,array<int,array{namespace: string, ttl: int, backend: string}>>
	 *         Name => partition => the Table; `[]` for a name that is not
	 *         declared as a keyed Table by any active topology.
	 * @throws \Throwable When two active topologies declare one differently, a
	 *                    TTL is not a whole number of at least 1 second, a
	 *                    token that does not resolve, the base directory is
	 *                    unusable, or a name is not declared in any readable
	 *                    topology and an active `.tsl` will not read.
	 */
	public static function node_tables( string ...$names ): array {
		$unresolved = \array_diff( $names, \array_keys( self::$node_tables ) );
		if ( [] !== $unresolved ) {
			$active = self::active_topologies();
			foreach ( $unresolved as $name ) {
				self::$node_tables[ $name ] = self::keyed( self::resolve_table( $name, $active ) );
			}
		}
		$out = [];
		foreach ( $names as $name ) {
			$out[ $name ] = self::$node_tables[ $name ];
		}
		return $out;
	}

	/**
	 * A resolved Table's partitions as a keyed Table, its kind dropped; none
	 * for a Row_Table.
	 *
	 * @param array<int,Resolved_Table> $partitions resolve_table().
	 * @return array<int,array{namespace: string, ttl: int, backend: string}>
	 */
	private static function keyed( array $partitions ): array {
		$out = [];
		foreach ( $partitions as $p => $spec ) {
			if ( 'table' === $spec['kind'] ) {
				unset( $spec['kind'] );
				$out[ $p ] = $spec;
			}
		}
		return $out;
	}

	/**
	 * The one Row_Table the active topologies declare with `$schema`: its name
	 * and its SQLite file per partition, across every ACTIVE topology
	 * declaring it, each with `partitions_of()` its entry. A reader finds its
	 * table by schema, never by name. An active `.tsl` that will not read
	 * fails the lookup only when the readable topologies do not declare one
	 * (`may_declare()`). Whether each file exists is for the reader to find.
	 * One read of the active set serves the lookup, and a schema resolves
	 * once until `forget_node_tables()`.
	 *
	 * The answer's name and partition count are cached across processes in
	 * `shared_first()` for `ROW_TABLE_TTL_S`, under a key covering every
	 * input the resolution reads that the substrate owns: the schema, the
	 * substrate version, the `topologies` config, the global partition count
	 * and `Topology_Registry::stats()`, so a cold process parses no topology
	 * until one of them changes. A salt rotation moves the key with every
	 * other. The files are never cached, but derived from the base in force,
	 * and a refusal is never cached, so it is raised afresh each time.
	 *
	 * @api The row tables' read path, `Row_Table_Node::read()`.
	 *
	 * @param class-string<Row_Schema> $schema The schema the table holds.
	 * @return array{name: string, files: array<int,string>} Files by partition.
	 * @throws Table_Unavailable When the active topologies do not declare one.
	 * @throws \RuntimeException When the readable topologies do not declare one
	 *                           and an active `.tsl` will not read; when they
	 *                           declare several, naming each; when two
	 *                           declare its name differently; or when a
	 *                           registered topology dir will not list,
	 *                           naming it.
	 * @throws \InvalidArgumentException As row_tables_of().
	 */
	public static function row_table( string $schema ): array {
		if ( isset( self::$row_tables[ $schema ] ) ) {
			return self::$row_tables[ $schema ];
		}
		$word  = self::schema_word( $schema );
		$cache = Cache_Backend::shared_first();
		$key   = null === $cache ? '' : self::row_table_key( $schema, $word );
		$hit   = null === $cache ? null : $cache->get( $key );
		if ( \is_array( $hit ) && \is_string( $hit['name'] ?? null ) && '' !== $hit['name']
			&& \is_int( $hit['partitions'] ?? null ) && 0 < $hit['partitions']
			&& Spawn_Coordinator::MAX_PARTITIONS >= $hit['partitions'] ) {
			return self::$row_tables[ $schema ] = self::row_table_files( $hit['name'], $hit['partitions'] );
		}
		return self::resolved_row_table( $schema, $word, $cache, $key );
	}

	/**
	 * `row_table()` resolved from the active topologies, never from the
	 * shared cache or the process memo, for a path that writes or deletes the
	 * table's files and so must not act on an answer up to `ROW_TABLE_TTL_S`
	 * old. What it resolves replaces both, so a read after it agrees.
	 *
	 * @api The row tables' write paths: `Row_Table_Node::build()`, and
	 *      newspack-intelligence's `ontology reproject`, cross-repo.
	 *
	 * @param class-string<Row_Schema> $schema The schema the table holds.
	 * @return array{name: string, files: array<int,string>} Files by partition.
	 * @throws Table_Unavailable As `row_table()`.
	 * @throws \RuntimeException As `row_table()`.
	 * @throws \InvalidArgumentException As `row_table()`.
	 */
	public static function resolve_row_table( string $schema ): array {
		$word  = self::schema_word( $schema );
		$cache = Cache_Backend::shared_first();
		return self::resolved_row_table( $schema, $word, $cache, null === $cache ? '' : self::row_table_key( $schema, $word ) );
	}

	/**
	 * `row_table()`'s shared-cache key, built from what the resolution reads
	 * without reading a topology: the user dir it covers is registered first.
	 *
	 * @param string $schema The schema class.
	 * @param string $word   Its schema word.
	 */
	private static function row_table_key( string $schema, string $word ): string {
		self::ensure_runtime_wired();
		$version = self::$substrate_version ?? static fn (): string => NEWSPACK_NODES_VERSION;
		$inputs  = [ $schema, $version(), Config::value( 'topologies' ), self::global_num_partitions(), Topology_Registry::stats() ];
		return Cache_Backend::site_key( self::ROW_TABLE_KEY . $word . ':' . \md5( (string) \wp_json_encode( $inputs ) ) );
	}

	/**
	 * Resolve `$schema`'s Row_Table from the active topologies, then store it
	 * in the process memo and, under `$key`, the shared cache.
	 *
	 * @param class-string<Row_Schema> $schema The schema the table holds.
	 * @param string                   $word   Its schema word.
	 * @param Cache_Backend|null       $cache  The shared cache, or null.
	 * @param string                   $key    `row_table_key()`, or '' with no cache.
	 * @return array{name: string, files: array<int,string>}
	 * @throws Table_Unavailable When the active topologies do not declare one.
	 * @throws \RuntimeException As `row_table()`.
	 * @throws \InvalidArgumentException As row_tables_of().
	 */
	private static function resolved_row_table( string $schema, string $word, ?Cache_Backend $cache, string $key ): array {
		$active                    = self::active_topologies();
		[ $readable, $unreadable ] = $active;
		$names                     = self::row_tables_of( $schema, ...\array_map( 'strval', \array_keys( $readable ) ) );
		if ( [] === $names ) {
			Worker_Should_Stop::raise( self::may_declare( $unreadable ) );
			throw new Table_Unavailable( \esc_html( "no active topology declares a Row_Table of schema {$word}" ) );
		}
		if ( 1 < \count( $names ) ) {
			throw new \RuntimeException( \esc_html( 'the active topologies declare ' . \count( $names ) . " Row_Tables of schema {$word}: " . \implode( ', ', $names ) ) );
		}
		$partitions = \count( self::resolve_table( $names[0], $active ) );
		$cache?->set( $key, [ 'name' => $names[0], 'partitions' => $partitions ], self::ROW_TABLE_TTL_S );
		return self::$row_tables[ $schema ] = self::row_table_files( $names[0], $partitions );
	}

	/**
	 * A Row_Table's name and its file per partition.
	 *
	 * @param string $name       Table name.
	 * @param int    $partitions Partition count.
	 * @return array{name: string, files: array<int,string>}
	 */
	private static function row_table_files( string $name, int $partitions ): array {
		$files = [];
		for ( $p = 0; $p < $partitions; ++$p ) {
			$files[ $p ] = Table_Node::file( $name, $p );
		}
		return [
			'name'  => $name,
			'files' => $files,
		];
	}

	/**
	 * Every Row_Table the named topologies declare with `$schema`, each once,
	 * in the order they declare them, whether or not the topologies run.
	 *
	 * @api Uninstall's read of a plugin's topologies, cross-repo.
	 *
	 * @param class-string<Row_Schema> $schema        The schema the tables hold.
	 * @param string                   ...$topologies Topology names.
	 * @return list<string>
	 * @throws \InvalidArgumentException When `$schema` does not name a
	 *                                   `*_Row_Schema`.
	 * @throws \RuntimeException As `Topology_Analyzer::declared_tables()`.
	 */
	public static function row_tables_of( string $schema, string ...$topologies ): array {
		$word  = self::schema_word( $schema );
		$names = [];
		foreach ( $topologies as $topology ) {
			foreach ( Topology_Analyzer::declared_tables( $topology ) as $name => $declared ) {
				if ( 'row' === $declared['kind'] && $word === $declared['schema']
					&& $schema === Command_Interpreter_Node::resolve_named( $word, '_Row_Schema', Row_Schema::class ) ) {
					$names[ $name ] = true;
				}
			}
		}
		return \array_map( 'strval', \array_keys( $names ) );
	}

	/**
	 * The word a `.tsl` names `$schema` by: its short name less `_Row_Schema`.
	 *
	 * @param string $schema A Row_Schema class.
	 * @throws \InvalidArgumentException When it does not name a `*_Row_Schema`.
	 */
	private static function schema_word( string $schema ): string {
		$short = \substr( \strrchr( '\\' . $schema, '\\' ) ?: '', 1 );
		if ( ! \str_ends_with( $short, '_Row_Schema' ) || ! \is_a( $schema, Row_Schema::class, true ) ) {
			throw new \InvalidArgumentException( \esc_html( "{$schema} does not name a Row_Schema" ) );
		}
		return \substr( $short, 0, -\strlen( '_Row_Schema' ) );
	}

	/**
	 * Which active topologies READ, answered once for every caller that reads
	 * a graph: each readable name with its `get_topologies()` entry, and what
	 * each other active name threw instead, keyed by name. A name with no
	 * `.tsl` fails naming itself rather than dropping out in silence.
	 *
	 * Each consumer acts on the readable set and surfaces the failures its own
	 * way — a row per topology in a listing, a raise after the work is done —
	 * so one broken `.tsl` costs its own rows and nothing else. Readable means
	 * both the graph and the write set build, the latter reading every owned
	 * Table off its owner's line; the graph walk memoizes success and failure
	 * alike, and the write set its success, so asking again costs no parse.
	 *
	 * @return array{0: array<array-key,array<array-key,mixed>>, 1: array<array-key,\Throwable>} Readable name => entry, then name => what it threw, in configured order.
	 * @throws \RuntimeException When the runtime base directory is unusable.
	 */
	public static function active_topologies(): array {
		return self::split_readable( self::get_topologies() );
	}

	/**
	 * Active topology set: the `newspack_nodes/topologies` catalog narrowed to
	 * the names the `topologies` config key selects.
	 *
	 * Anything but a list of names — the empty default included — activates
	 * nothing, so an install spawns no workers until an operator opts one in. A
	 * selected name the catalog does not carry is synthesized from its `.tsl`
	 * frontmatter, and left out only when the name does not resolve to any
	 * `.tsl`, so a topology registered after the catalog is published still
	 * spawns.
	 *
	 * This is the CONFIGURED set: what spawns, what holds lock dirs, how many
	 * partitions each carries. None of that reads a graph, so an entry whose
	 * graph will not read is here too. A caller that reads graphs takes
	 * `active_topologies()`, which also names every name left out here.
	 *
	 * @return array<array-key,mixed> Topology name => entry; PHP holds a digit-only name as an int key.
	 */
	public static function get_topologies(): array {
		$catalog      = self::get_topology_catalog();
		$default_np   = self::global_num_partitions();
		$default_idle = self::config_on_demand_idle();
		$active       = [];
		foreach ( self::active_names() as $name ) {
			$entry = $catalog[ $name ] ?? Topology_Registry::synthesize_entry( $name, $default_np, Lock_Node::STALE_TIMEOUT, $default_idle );
			if ( null !== $entry ) {
				$active[ $name ] = $entry;
			}
		}
		return $active;
	}

	/**
	 * `active_topologies()` over entries the caller already built, so a caller
	 * that needs the configured entries too walks the catalog once.
	 *
	 * @param array<array-key,mixed> $entries `get_topologies()`.
	 * @return array{0: array<array-key,array<array-key,mixed>>, 1: array<array-key,\Throwable>}
	 */
	public static function split_readable( array $entries ): array {
		$names   = self::active_names();
		$offered = \array_combine( $names, $names );
		$listed  = Config::value( 'topologies' );
		foreach ( \is_array( $listed ) ? $listed : [] as $one ) {
			if ( ! \is_string( $one ) ) {
				$offered[ (string) \wp_json_encode( $one ) ] ??= $one;
			}
		}
		$failures = Worker_Should_Stop::attempt_each(
			$offered,
			static function ( mixed $name, int|string $key ) use ( $entries ): void {
				if ( ! \is_string( $name ) ) {
					throw new Topology_Missing( \esc_html( "active topology entry {$key} is not a string, so it is not active" ) );
				}
				if ( ! isset( $entries[ $name ] ) ) {
					throw new Topology_Missing( \esc_html( "unknown topology '$name': it does not resolve to a .tsl file" ) );
				}
				Topology_Analyzer::graph_for( $name );
				// Only the write set reads each owner's line, not the graph.
				Topology_Analyzer::write_set( $name );
			}
		);
		return [ \array_map( Core::arr( ... ), \array_diff_key( $entries, $failures ) ), $failures ];
	}

	/**
	 * The Tables `$names` resolve to across the given readable topologies
	 * alone, uncached, by kind: the answer for topologies outside the active
	 * set, whose Tables `node_tables()` does not see.
	 *
	 * @param array<array-key,array<array-key,mixed>> $readable Topology name => entry.
	 * @param string                                  ...$names Table names as their topologies declare them.
	 * @return array<array-key,array<int,Resolved_Table>> Name => partition => the Table; `[]` for an undeclared name.
	 * @throws \Throwable When those topologies declare one differently, or a TTL is not a whole number of at least 1 second.
	 */
	public static function tables_of( array $readable, string ...$names ): array {
		$out = [];
		foreach ( $names as $name ) {
			$out[ $name ] = self::resolve_table( $name, [ $readable, [] ] );
		}
		return $out;
	}

	/**
	 * One Table resolved across `$active`, partition by partition: a keyed
	 * Table's tokens resolved and its namespace per partition, or a
	 * Row_Table's schema word. Declarations that resolve alike union their
	 * partitions, the way node_dirs() does, however each is spelled; one
	 * resolving differently, a keyed Table beside a Row_Table included, is a
	 * second Table under one name.
	 *
	 * @param string                                                                             $name   Table name.
	 * @param array{0: array<array-key,array<array-key,mixed>>, 1: array<array-key,\Throwable>} $active active_topologies().
	 * @return array<int,Resolved_Table> Partition => the Table.
	 * @throws \Throwable As node_tables().
	 */
	private static function resolve_table( string $name, array $active ): array {
		$first      = null;
		$partitions = 0;
		foreach ( self::declaring( $name, $active ) as $topology => $entry ) {
			$declared = Topology_Analyzer::declared_tables( $topology )[ $name ] ?? null;
			if ( null === $declared ) {
				continue;
			}
			$spec = 'row' === $declared['kind'] ? $declared : [
				'kind'      => 'table',
				'namespace' => \str_replace( [ '<topology>', '{topology}' ], $topology, Core::resolve_config_tokens( $declared['namespace'], true ) ),
				'ttl'       => Core::canonical_decimal( Core::resolve_config_tokens( $declared['ttl'], true ), false )
					?? throw new \RuntimeException( \esc_html( "Table {$name} declares a TTL that is not a whole number of at least 1 second: {$declared['ttl']}" ) ),
				'backend'   => Core::resolve_config_tokens( $declared['backend'], true ),
			];
			if ( null !== $first && $first[0] !== $spec ) {
				throw new \RuntimeException( \esc_html( "Table {$name} is declared differently by {$first[1]} and {$topology}" ) );
			}
			$first    ??= [ $spec, $topology ];
			$partitions = \max( $partitions, self::partitions_of( $entry ) );
		}
		$out = [];
		for ( $p = 0; null !== $first && $p < $partitions; ++$p ) {
			$out[ $p ] = 'table' === $first[0]['kind'] ? \array_replace( $first[0], [ 'namespace' => Core::resolve_partition_template( $first[0]['namespace'], $p ) ] ) : $first[0];
		}
		return $out;
	}

	/**
	 * The readable active topologies declaring `$node`, name => entry. One
	 * that will not read costs only its own share of the answer; when the
	 * readable ones do not declare the node, every `.tsl` that will not read
	 * raises (`may_declare()`), because the node may be exactly what it
	 * declares.
	 *
	 * @param string                                                                             $node   Node name as its topology declares it.
	 * @param array{0: array<array-key,array<array-key,mixed>>, 1: array<array-key,\Throwable>} $active active_topologies(), read once by the caller.
	 * @return array<array-key,array<array-key,mixed>>
	 * @throws \Throwable Every active `.tsl` that will not read, combined, when
	 *                    the readable ones do not declare `$node`.
	 */
	private static function declaring( string $node, array $active ): array {
		[ $readable, $unreadable ] = $active;
		$declaring                 = \array_filter(
			$readable,
			static fn ( string $name ): bool => Topology_Analyzer::declares_node( $name, $node ),
			\ARRAY_FILTER_USE_KEY
		);
		if ( [] === $declaring ) {
			Worker_Should_Stop::raise( self::may_declare( $unreadable ) );
		}
		return $declaring;
	}

	/**
	 * The unreadable topologies a lookup answers for: each whose `.tsl` will
	 * not read, which may declare what is asked. A name that does not
	 * resolve to any `.tsl` (`Topology_Missing`) declares nothing, so a lookup
	 * never raises it.
	 *
	 * @param array<array-key,\Throwable> $unreadable What each unreadable active name threw.
	 * @return array<array-key,\Throwable>
	 */
	private static function may_declare( array $unreadable ): array {
		return \array_filter( $unreadable, static fn ( \Throwable $e ): bool => ! $e instanceof Topology_Missing );
	}

	/**
	 * Whether the `topologies` config key selects `$name`: the configured set,
	 * read without walking the catalog.
	 *
	 * @param string $name Topology name.
	 */
	public static function is_active( string $name ): bool {
		return \in_array( $name, self::active_names(), true );
	}

	/**
	 * The names the `topologies` config key selects, deduplicated, in order,
	 * whether or not a `.tsl` resolves for each: the answer reads no graph.
	 *
	 * @return list<non-empty-string>
	 */
	public static function active_names(): array {
		$names = Config::value( 'topologies' );
		return \array_values( \array_unique( \array_filter(
			\is_array( $names ) ? $names : [],
			static fn ( mixed $name ): bool => \is_string( $name ) && '' !== $name
		) ) );
	}

	/**
	 * A Vault mutation re-credentials the spokes, so every worker holding a
	 * vault-consuming node must RE-READ them rather than serve stale credentials
	 * for the rest of its ~10-minute lifetime. The reload channel, never the
	 * restart one: a credential change must not cost a process recycle. A
	 * `Vault_Group` also reconciles its members on this same RELOAD, building
	 * new children and retracting departed ones.
	 *
	 * Which topologies those are is DERIVED from each active topology's parsed
	 * graph, never a topology name — names are deployment config (renamable,
	 * user-dir-shadowable) and a name-keyed signal drifts silently into a no-op.
	 * The consumers are named as classes, matched by ancestry, so every broker
	 * counts through its base `Remote_Broker_Node` and a new one needs no
	 * entry here. `Vault_Group` is its own entry rather than relying on its
	 * children's class: a group whose last member just left derives no
	 * broker at all, and its own type is what still counts it as a consumer.
	 * The reset below does not decide that match — a cold read already sees
	 * the current Vault — it exists so a reader LATER in this same process
	 * (the flattened statements, the graph, the write set) sees the Vault as
	 * just written rather than whatever an earlier read in this process
	 * cached.
	 *
	 * `Restart_Planner::request_reloads()` signals every readable consumer
	 * whatever another topology or lock dir refused, then raises the refusals,
	 * so the Vault write that fired this action reports them.
	 *
	 * @throws \Throwable An unusable lock tree; every unreadable topology and refused signal, after the rest were signalled.
	 */
	public static function reload_vault_consumers(): void {
		if ( ! self::fleet_site() ) {
			return; // Subsite: the fleet is network-global and runs on the main site.
		}
		Topology_Analyzer::reset_caches();
		Restart_Planner::request_reloads( Config::get_base_directory_with_locks(), [ Remote_Broker_Node::class, Vault_Group_Node::class ] );
	}

	/**
	 * Canonical partition count for a topology, as the fleet SPAWNS it: a name
	 * the catalog carries takes `partitions_of()` of that entry, exactly as
	 * `expand_workers()` does, and only a name the catalog lacks is synthesized
	 * from its TSL frontmatter. It serves names that may be inactive, since the
	 * admin localizer and the `topologies.dump` command list every registered
	 * topology; a caller holding an active entry reads `partitions_of()`.
	 *
	 * A caller looping names passes the catalog in, built once for the loop.
	 *
	 * @param string                      $name    Topology name.
	 * @param array<array-key,mixed>|null $catalog `get_topology_catalog()`, when the caller already built it.
	 * @return int Partition count in [1, MAX_PARTITIONS].
	 */
	public static function num_partitions_for( string $name, ?array $catalog = null ): int {
		$catalog ??= self::get_topology_catalog();
		$entry     = $catalog[ $name ] ?? Topology_Registry::synthesize_entry(
			$name,
			self::global_num_partitions(),
			Lock_Node::STALE_TIMEOUT,
			self::config_on_demand_idle()
		);
		return self::partitions_of( Core::arr( $entry ) );
	}

	/**
	 * One topology entry's partition count: its own `num_partitions`, else the
	 * global default. THE per-topology derivation — `expand_workers()` (what the
	 * fleet spawns), `num_partitions_for()` (what every reader asks) and every
	 * caller already holding an active entry route through it, so a catalog
	 * entry that omits the key cannot spawn 1 while a reader sees N.
	 *
	 * @param array<array-key,mixed> $entry Topology catalog entry or worker descriptor.
	 * @return int Partition count in [1, MAX_PARTITIONS].
	 */
	public static function partitions_of( array $entry ): int {
		return self::clamp_partitions( $entry['num_partitions'] ?? null, self::global_num_partitions() );
	}

	/**
	 * The global `num_partitions` option, clamped to the range a worker will
	 * consume: `[1, Spawn_Coordinator::MAX_PARTITIONS]`.
	 *
	 * THE accessor for that option, so a producer can never spell the clamp its
	 * own way or omit the upper bound. Unbounded, an option above the cap has
	 * `Job_Intake` / `Log_Manager` writing `firehose.p16`+ that is not
	 * consumed by any worker and `Log_Cleaner` sweeping as orphans — live-data
	 * deletion past both of the GC's fail-closed gates. Writing beyond the cap
	 * is never right: `partitions_of()` bounds the workers by the same
	 * constant, so a partition past it has no reader.
	 *
	 * @return int The clamped partition count.
	 */
	public static function global_num_partitions(): int {
		return self::clamp_partitions( Config::value( 'num_partitions' ) );
	}

	/**
	 * Clamp a raw partition count into `[1, Spawn_Coordinator::MAX_PARTITIONS]`.
	 * Validated numeric read, so junk (`'9abc'`, `true`, `''`) takes $default
	 * rather than the lenient cast's leading digits.
	 *
	 * @param mixed $raw     Declared count, from an option or TSL frontmatter.
	 * @param int   $default Count to use when $raw declares nothing numeric.
	 */
	private static function clamp_partitions( mixed $raw, int $default = 1 ): int {
		return \min( Spawn_Coordinator::MAX_PARTITIONS, \max( 1, Core::num_int( $raw, $default ) ) );
	}

	/** The operator's fleet-wide idle window; every synthesize_entry caller injects it. */
	public static function config_on_demand_idle(): int {
		return Worker_Base::window_of( [ 'on_demand_idle' => Config::value( 'on_demand_idle' ) ], 'on_demand_idle' );
	}

	/**
	 * Full topology catalog as the `newspack_nodes/topologies` filter publishes
	 * it, before the `topologies` config key narrows it to the active set.
	 *
	 * Wires the runtime first because `ensure_runtime_wired()` is where the user
	 * topology dir is registered, and a catalog built ahead of it misses every
	 * user `.tsl`.
	 *
	 * @return array<array-key,mixed> Topology name => entry.
	 * @throws \RuntimeException When the runtime base directory is unusable.
	 */
	public static function get_topology_catalog(): array {
		self::ensure_runtime_wired();
		return (array) \apply_filters( 'newspack_nodes/topologies', [] );
	}

	/**
	 * The minute-cadence reconciliation pass: revive whatever is down, then keep
	 * house. This is the cold-start tier of ADR-9 — every live worker runs the
	 * same peer scan on its own timer, so the spawn step decides anything only
	 * when every live worker is gone, which is why this holds no lock and
	 * enters no loop of its own.
	 *
	 * The four housekeeping chores tolerate minutes of latency (`Log_Cleaner`'s
	 * delete grace alone is an hour), and running them here rather than as a job
	 * on the `job-worker` pool is the point: retention and orphan reaping run
	 * even when the fleet is down, which is when disk most needs reclaiming.
	 *
	 * `$_SERVER['NEWSPACK_NODES_WORKER_TYPE']` labels this pass `reconcile` — the
	 * dimension newspack-event-logger-nodes files its stats under. Nothing compares
	 * against the literal; it is a label, not a worker type.
	 *
	 * A top-level boundary: it reports each step's failures, then fires
	 * `after_reconcile`, whose subscriber closes the context the lines log under.
	 */
	public static function reconcile_fleet(): void {
		if ( ! self::fleet_site() ) {
			return; // Subsite: the fleet is network-global and runs on the main site.
		}
		// @longform Wiring resolves the base and throws when it is unusable.
		// This is a cron callback and the last revival path once every worker
		// is dead, so it reports once and returns, as the REST and self-heal
		// entry points do.
		if ( ! self::runtime_base_is_available() ) {
			return;
		}
		self::ensure_runtime_wired();
		if ( ! self::is_fleet_enabled() ) {
			self::unschedule_reconcile();
			return;
		}
		// phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized
		$_SERVER['NEWSPACK_NODES_WORKER_TYPE']      = 'reconcile';
		$_SERVER['NEWSPACK_NODES_WORKER_PARTITION'] = '0';
		Worker_Should_Stop::report(
			'',
			Worker_Should_Stop::attempt_each( self::reconcile_steps(), static fn ( \Closure $step ) => $step() )
		);
		try {
			\do_action( 'newspack_nodes/after_reconcile' );
		} catch ( \Throwable $e ) {
			Worker_Should_Stop::report( '', [ 'after' => $e ] );
		}
	}

	/**
	 * The pass's steps by name, in order. Spawn runs ahead of the janitorial
	 * steps — it is the revival path and the only time-critical one. Every
	 * step runs whatever an earlier one threw, because each one runs code a
	 * failure elsewhere must not starve: `expand_workers()` fires the
	 * `topologies` filter, and `periodic` is whatever subscribed. Alert
	 * emission and the delayed-jobs sweep are steps of their own for the same
	 * reason. The steps share one coordinator, built by the first to need it,
	 * so backlog-wake sees the spawns this pass already posted.
	 *
	 * @return array<string,\Closure(): mixed>
	 */
	private static function reconcile_steps(): array {
		$coordinator = null;
		$shared      = static function () use ( &$coordinator ): Spawn_Coordinator {
			return $coordinator ??= self::spawn_coordinator();
		};
		return [
			// Third-party surface, so it runs as a step of its own.
			'before'       => static fn () => \do_action( 'newspack_nodes/before_reconcile' ),
			'spawn'        => static fn () => $shared()->spawn_due_workers( Core::right_now() ),
			// Revival: the one pass noticing an external producer's write.
			'backlog-wake' => static fn () => $shared()->wake_readers_with_backlog( Core::right_now() ),
			'lock-dirs'    => static fn () => $shared()->reconcile_lock_dirs(),
			'retention'    => static fn () => Log_Cleaner::cleanup_orphan_partitions( self::base_dir() ),
			'orphan-ipc'   => static fn () => $shared()->cleanup_orphan_ipc(),
			'alerts'       => static fn () => Alerts::emit(),
			'job-delay'    => static fn () => Job_Delay::sweep(),
			'periodic'     => static fn () => \do_action( 'newspack_nodes/periodic' ),
		];
	}

	/** Unschedule the reconcile cron event. */
	public static function unschedule_reconcile(): void {
		if ( ! \function_exists( 'wp_next_scheduled' ) || ! \function_exists( 'wp_unschedule_event' ) ) {
			return;
		}
		$next = \wp_next_scheduled( self::CRON_EVENT );
		if ( $next ) {
			\wp_unschedule_event( $next, self::CRON_EVENT );
		}
	}

	/** Fleet enable gate (default true); false unschedules the cron, blocks the self-heal re-arm and stops the peer scan. */
	public static function is_fleet_enabled(): bool {
		return self::$fleet_enabled_override ?? true;
	}

	/**
	 * Veto-time diagnostic for the reconcile cron, registered on
	 * `pre_schedule_event` AND `pre_reschedule_event` at PHP_INT_MAX - 2. When an
	 * earlier callback short-circuits OUR event with false or a WP_Error, log the
	 * active filter chain — the culprit is in it by definition. These filters run
	 * inside `wp_schedule_event()` and `wp_reschedule_event()`, which every cron
	 * runner calls, unlike `cron_reschedule_event_error` and
	 * `cron_unschedule_event_error`, which only `wp-cron.php` fires.
	 *
	 * @param mixed $pre   Short-circuit value accumulated by earlier callbacks.
	 * @param mixed $event Event object (hook, timestamp, schedule, args, interval).
	 * @return mixed $pre, unchanged.
	 */
	public static function log_reconcile_schedule_veto( $pre, $event ) {
		$hook = self::event_hook( $event );
		if ( self::CRON_EVENT !== $hook ) {
			return $pre;
		}
		// null = nobody intervened; truthy non-error = another runner took it.
		if ( false !== $pre && ! \is_wp_error( $pre ) ) {
			return $pre;
		}

		$filter = (string) \current_filter();
		$reason = \is_wp_error( $pre ) ? $pre->get_error_code() . ': ' . $pre->get_error_message() : 'false';
		Core::print_less_often(
			'reconcile cron vetoed: ',
			\sprintf(
				'filter=%s value=%s callbacks=[%s]',
				$filter,
				$reason,
				self::describe_hook_callbacks( $filter )
			)
		);
		return $pre;
	}

	/**
	 * Late `schedule_event` diagnostic for reconcile cron vetoes. A veto here
	 * replaces the event object with a falsy value, taking the hook name with it,
	 * so the identity comes from the context `remember_schedule_event_context()`
	 * stored at the head of the same filter.
	 *
	 * @param mixed $event Event object, or the falsy veto earlier callbacks left.
	 * @return mixed $event, unchanged.
	 */
	public static function log_reconcile_schedule_event_veto( $event ) {
		if ( $event ) {
			self::$schedule_event_context_is_reconcile = false;
			return $event;
		}
		if ( ! self::$schedule_event_context_is_reconcile ) {
			return $event;
		}
		self::$schedule_event_context_is_reconcile = false;

		$filter = (string) \current_filter();
		Core::print_less_often(
			'reconcile cron vetoed: ',
			\sprintf(
				'filter=%s value=falsy callbacks=[%s]',
				$filter,
				self::describe_hook_callbacks( $filter )
			)
		);
		return $event;
	}

	/** Describe callbacks registered on a WordPress hook without dumping payload data. */
	private static function describe_hook_callbacks( string $hook_name ): string {
		global $wp_filter;

		if ( ! \is_array( $wp_filter ) || empty( $wp_filter[ $hook_name ] ) ) {
			return 'none';
		}

		$hook_obj = $wp_filter[ $hook_name ];
		if ( ! \is_object( $hook_obj ) || ! isset( $hook_obj->callbacks ) || ! \is_array( $hook_obj->callbacks ) ) {
			return 'uninspectable';
		}
		$callbacks = $hook_obj->callbacks;

		$names = [];
		foreach ( $callbacks as $priority => $priority_callbacks ) {
			if ( ! \is_array( $priority_callbacks ) ) {
				continue;
			}
			foreach ( $priority_callbacks as $callback ) {
				$function = \is_array( $callback ) && isset( $callback['function'] ) ? $callback['function'] : $callback;
				$names[]  = "{$priority} " . self::describe_callback( $function );
			}
		}

		return empty( $names ) ? 'none' : \implode( ', ', $names );
	}

	/** Return a compact callback name suitable for error logs. */
	private static function describe_callback( mixed $function ): string {
		if ( \is_string( $function ) ) {
			return $function;
		}
		if ( \is_array( $function ) && 2 === \count( $function ) ) {
			$class  = \is_object( $function[0] ) ? self::describe_class_name( \get_class( $function[0] ) ) : ( \is_string( $function[0] ) ? self::describe_class_name( $function[0] ) : '{unknown}' );
			$method = Core::str( $function[1], '{unknown}' );
			return "{$class}::{$method}";
		}
		if ( $function instanceof \Closure ) {
			$ref  = new \ReflectionFunction( $function );
			$file = $ref->getFileName();
			$line = $ref->getStartLine();
			return $file ? '{closure}:' . \basename( $file ) . ":{$line}" : '{closure}';
		}
		if ( \is_object( $function ) ) {
			return self::describe_class_name( \get_class( $function ) ) . '::__invoke';
		}
		return '{unknown}';
	}

	/** Collapse anonymous class names because PHP includes source file metadata in them. */
	private static function describe_class_name( string $class ): string {
		return \str_contains( $class, 'class@anonymous' ) ? '{anonymous}' : $class;
	}

	/** Register substrate REST routes — wired to `rest_api_init`. */
	public static function register_rest_routes(): void {
		// The runtime probe first: REST init must complete on a refused base.
		( new Health_Runtime_Controller( \wp_salt( 'nonce' ) ) )->register_routes();
		self::ensure_diagnostics_wired();
		if ( ! self::runtime_base_is_available() ) {
			return;
		}
		self::ensure_runtime_wired();

		// Slot-pool seams here, not ensure_runtime_wired: SSE_Out is REST-only.
		SSE_Slot_Pool::wire();
		( new Spawn_Controller( self::spawn_coordinator() ) )->register_routes();
		( new Auth_Controller() )->register_routes();
		( new Oauth_Controller() )->register_routes();
		( new SSE_Out_Node() )->register_routes();
		( new HTTP_In_Node() )->register_routes();
	}

	/**
	 * Wire the substrate runtime: the `<config:…>` token namespace, the user
	 * topology directory,
	 * the substrate's own log-producer and segment-size filters, its
	 * `newspack_nodes/vault/changed` subscribers, and the self-respawn token
	 * provider.
	 *
	 * Idempotent and lazy — the first `Core::memd()` wires the non-storage tier,
	 * while node-graph/storage entry points call this method and still fail
	 * loudly on an unusable base. A plain frontend page view never reaches it.
	 *
	 * The flag is set LAST, as in ensure_diagnostics_wired(): base_dir() throws
	 * on an unusable base and Fleet_Node swallows that, so flagging first would
	 * leave a worker half-wired for its whole life with no second chance. Every
	 * step is idempotent, which is what makes the retry safe.
	 *
	 * @throws \RuntimeException When the runtime base directory is unusable.
	 */
	public static function ensure_runtime_wired(): void {
		self::ensure_diagnostics_wired();
		if ( self::$runtime_wired ) {
			return;
		}
		Config::register_token_namespace();
		Topology_Registry::register_user_dir( Bootstrap::base_dir() . '/topologies' );
		\add_filter( 'newspack_nodes/registered_log_producers', [ self::class, 'register_log_producers' ] );
		// Geometry the static TSL scan cannot see (Job_Intake builds its own).
		\add_filter( 'newspack_nodes/segment_size_overrides', [ self::class, 'register_segment_sizes' ] );
		// Self-respawn tokens must be minted at POST time, not worker boot.
		Worker_Base::$token_provider ??= static fn (): string => self::spawn_coordinator()->generate_spawn_token( \time() );
		// A re-credentialed or removed spoke invalidates its command session.
		\add_action( 'newspack_nodes/vault/changed', [ self::class, 'forget_command_session' ] );
		// ...and the workers holding its credentials must re-read them.
		\add_action( 'newspack_nodes/vault/changed', [ self::class, 'reload_vault_consumers' ] );
		// Footgun: don't wire SSE_Slot_Pool here; it autoloads SSE_Out_Node.
		self::$runtime_wired = true;
	}

	/**
	 * The request-scope spawn coordinator (factory seam for tests).
	 *
	 * @throws \RuntimeException When the default factory cannot resolve the base directory.
	 */
	public static function spawn_coordinator(): Spawn_Coordinator {
		$factory = self::$spawn_coordinator_factory ?? static fn (): Spawn_Coordinator => new Spawn_Coordinator( self::base_dir() );
		return $factory();
	}

	/**
	 * Wire what must remain available when runtime storage is misconfigured:
	 * the spawn TLS flag and the shared `\Memcached` handle the cache probe
	 * reports on. This path may read non-storage config, but must not resolve
	 * the base directory. The plugin file calls it on admin and WP-CLI
	 * requests; anywhere else `Core::memd()` or `Core::verify_spawn_tls()`
	 * calls it on first use, so a page view that needs either holds what a
	 * worker does.
	 */
	public static function ensure_diagnostics_wired(): void {
		if ( self::$diagnostics_wired ) {
			return;
		}
		// A null or non-boolean throws; a cast would turn it into OFF.
		Core::$verify_spawn_tls = Config::bool( 'spawn_verify_ssl' );
		if ( \function_exists( 'get_option' ) ) {
			self::init_memcached();
		}
		self::$diagnostics_wired = true;
	}

	/**
	 * Build the one shared `\Memcached` handle on `Core::$memd` from the
	 * substrate's own `memcache_servers` config. The substrate owns this —
	 * `Cache_Backend` selects that handle for every substrate surface that needs
	 * shared state (the command-auth nonce, the SSE slot pool, the spawn
	 * throttle) and must not depend on an application plugin to populate it.
	 *
	 * Empty/invalid server list sets `Core::$memd = null` — deliberately NOT a
	 * fallback handle. Null withdraws the memcached tier, leaving `Cache_Backend`
	 * on APCu; only when neither answers do the consumers reach their own fail
	 * paths, command-auth refusing an unverifiable single-use nonce and the SSE
	 * pool refusing a slot. A non-null but unreachable handle is worse than none:
	 * `shared_first()` prefers memcached, so every operation fails against a
	 * dead server rather than falling through to APCu. The options bound that
	 * cost: a server that never answers takes one 500ms connect, then fails
	 * every operation at once for 30s, then takes one probe — libmemcached's
	 * own four-second connect timeout would be paid on every operation. The
	 * server is never ejected: with `OPT_DEAD_TIMEOUT` at its default, auto-eject
	 * marks it dead for the handle's life, and a worker would outlive a
	 * memcached restart blind. No-op when the PECL `\Memcached` class is absent.
	 */
	public static function init_memcached(): void {
		if ( ! \class_exists( '\Memcached' ) ) {
			return;
		}
		$servers = Config::value( 'memcache_servers' );
		if ( ! \is_array( $servers ) || empty( $servers ) ) {
			Core::$memd = null;
			return;
		}
		$factory = self::$memcached_factory ?? static fn (): \Memcached => new \Memcached();
		$memd    = $factory();
		// ms, ms, s. A local: a constant naming \Memcached fatals without it.
		$options = [
			\Memcached::OPT_CONNECT_TIMEOUT => 500,
			\Memcached::OPT_POLL_TIMEOUT    => 500,
			\Memcached::OPT_RETRY_TIMEOUT   => 30,
		];
		if ( ! $memd->setOptions( $options ) ) {
			Core::print_less_often( 'ERROR: memcached rejected an option; the handle keeps libmemcached defaults' );
		}
		/** @var int|float|string|bool|null $server */
		foreach ( $servers as $server ) {
			$parts = \explode( ':', (string) $server );
			$memd->addServer( $parts[0], (int) ( $parts[1] ?? 11211 ) );
		}
		Core::$memd = empty( $memd->getServerList() ) ? null : $memd;
	}

	/**
	 * Whether the configured runtime base can be resolved at a diagnostic
	 * lifecycle boundary. Only that expected refusal is converted; failures
	 * from the runtime wiring that follows still surface.
	 */
	private static function runtime_base_is_available(): bool {
		try {
			self::base_dir();
			return true;
		} catch ( \RuntimeException $e ) {
			Core::print_less_often( self::RUNTIME_UNAVAILABLE, $e->getMessage() );
			return false;
		}
	}

	/**
	 * Configured base directory for runtime state (locks/, ipc/, logs/,
	 * offsets/, topologies/).
	 *
	 * @return string Canonical, validated base path.
	 * @throws \RuntimeException When `base_directory` is empty or non-scalar, or the directory cannot be created, is a symlink, resolves outside its parent, or belongs to another uid.
	 */
	public static function base_dir(): string {
		return Config::get_base_directory();
	}

	/**
	 * REST gate for the routes that front the fleet: null to proceed, a 403
	 * WP_Error on a multisite subsite. One guard, so a new route cannot quietly
	 * omit the check.
	 *
	 * @return \WP_Error|null Null when this site runs the fleet.
	 */
	public static function fleet_gate(): ?\WP_Error {
		if ( self::fleet_site() ) {
			return null;
		}
		return new \WP_Error(
			'newspack_nodes_not_fleet_site',
			'multisite subsite: the fleet runs on the main site only',
			[ 'status' => 403 ]
		);
	}

	/**
	 * The fleet is network-global (locks/IPC/logs carry no blog namespace),
	 * so exactly one site runs it: single-site always, multisite main only.
	 */
	public static function fleet_site(): bool {
		return ! \function_exists( 'is_multisite' ) || ! \is_multisite() || \is_main_site();
	}

	/**
	 * Remember the schedule_event context before later callbacks can replace the
	 * event object with a falsy veto value.
	 *
	 * @param mixed $event Event object being filtered.
	 * @return mixed $event, unchanged.
	 */
	public static function remember_schedule_event_context( $event ) {
		self::$schedule_event_context_is_reconcile = self::CRON_EVENT === self::event_hook( $event );
		return $event;
	}

	/** Extract an event object's hook field, if present. */
	private static function event_hook( mixed $event ): string {
		return \is_object( $event ) && isset( $event->hook ) && \is_string( $event->hook ) ? $event->hook : '';
	}

	/**
	 * Build (idempotently) the request-scope graph EVERY command entry point
	 * needs — `_router` and `_command_interpreter` — and fire
	 * `newspack_nodes/request_graph_ready` so applications mount their service
	 * CIs onto it.
	 *
	 * Shared because `/command` is not the only door: an MCP request reaches the
	 * same commands by another route, and a second copy of this construction
	 * sequence drifts until one door silently has no service CIs behind it.
	 *
	 * @return Command_Interpreter_Node The request-scope `_command_interpreter`.
	 */
	public static function mount_request_graph(): Command_Interpreter_Node {
		[ , $interpreter ] = self::request_graph();
		\do_action( 'newspack_nodes/request_graph_ready', $interpreter );
		return $interpreter;
	}

	/**
	 * The request-scope `_router` and `_command_interpreter`, each taken where
	 * it stands and built where it does not, and the nodes built here, for a
	 * caller that removes them again. Fires nothing: `mount_request_graph()`
	 * announces the graph, and `CLI::ask_workers()` rides it.
	 *
	 * @return array{0:Router_Node,1:Command_Interpreter_Node,2:list<Node>} The Router, the interpreter, and what was built.
	 */
	public static function request_graph(): array {
		$built  = [];
		$router = Core::node( Node_Names::ROUTER );
		if ( ! $router instanceof Router_Node ) {
			$router  = new Router_Node();
			$built[] = $router;
			$router->name( Node_Names::ROUTER );
		}
		$interpreter = Core::node( Node_Names::COMMAND_INTERPRETER );
		if ( ! $interpreter instanceof Command_Interpreter_Node ) {
			$interpreter = new Command_Interpreter_Node();
			$built[]     = $interpreter;
			$interpreter->name( Node_Names::COMMAND_INTERPRETER );
			$interpreter->sink( $router );
		}
		return [ $router, $interpreter, $built ];
	}

	/**
	 * Drop every Table `node_tables()` and Row_Table `row_table()` resolved.
	 * `Topology_Registry::reset_basename_cache()` calls it beside the parsed
	 * topologies it drops, since a resolution reads the active set, the
	 * `.tsl` files and the config tokens they name.
	 */
	public static function forget_node_tables(): void {
		self::$node_tables = [];
		self::$row_tables  = [];
	}

	/**
	 * Mount one worker's input Partition by reader id (format-validated,
	 * idempotent). A sleeping on-demand worker skips the input-dir check,
	 * because it creates that directory only once it runs, and is woken once
	 * the mount stands, so a refused wake raises with what the batch writes
	 * next still landing in its input.
	 *
	 * @param string $worker_id Reader id; `CLI::parse_worker_id()` refuses any other shape.
	 * @param string $base_dir  Runtime base holding `locks/` and `ipc/`.
	 * @return bool True iff the partition is now mounted.
	 * @throws \Throwable The endpoint's refusal of the wake, after the mount.
	 */
	public static function register_worker_partition( string $worker_id, string $base_dir ): bool {
		// Parsed first, so only a worker id can pass the idempotency test.
		if ( null === CLI::parse_worker_id( $worker_id ) ) {
			return false;
		}
		if ( Core::node( $worker_id ) instanceof Partition_Node ) {
			return true;
		}
		$channel = Spawn_Coordinator::worker_channel( $base_dir, $worker_id );
		if ( null === $channel || ( ! $channel['sleeping'] && ! \is_dir( $channel['input'] ) ) ) {
			return false;
		}
		$part = new Partition_Node();
		$ci = Core::node( Node_Names::COMMAND_INTERPRETER );
		if ( null !== $ci ) {
			$part->patron( $ci );
		}
		// Lives one POST: nothing configures it.
		$part->without_config();
		// Named between the two: sink() announces READY with the name.
		$part->name( $worker_id );
		if ( null !== $ci ) {
			$part->sink( $ci );
		}
		$part->arguments( Worker_Base::ipc_partition_args( $channel['input'] ) );
		self::$door_mounts[ $worker_id ] = $part;
		Spawn_Coordinator::wake_channel( $base_dir, $channel, Core::right_now() );
		return true;
	}

	/**
	 * Whether `$name` is a node a gated mount built in this request and that
	 * still stands under that name, so the `/command` door may route to it
	 * a message that an interpreter does not verify (ADR-23). A node merely registered
	 * by name, such as a request-scope producer's own Topic, is not.
	 *
	 * @param string $name A node name, a TO's first segment.
	 */
	public static function door_mounted( string $name ): bool {
		return isset( self::$door_mounts[ $name ] ) && Core::node( $name ) === self::$door_mounts[ $name ];
	}

	/** Drop the request-static half of the wake map; `Topology_Registry::invalidate_config_cache()` calls it. */
	public static function forget_on_demand_readers(): void {
		self::$on_demand_wake_map = null;
	}

	/**
	 * A re-credentialed or removed spoke invalidates its command session; drop it
	 * so the next command re-auths instead of signing under a key the far side
	 * has forgotten.
	 *
	 * @param string $id Vault server id, from `newspack_nodes/vault/changed`.
	 */
	public static function forget_command_session( string $id ): void {
		Command_Auth::forget_session( $id );
	}

	/**
	 * Boot-time version handshake for consumer plugins. `Requires Plugins`
	 * guarantees the substrate is ACTIVE but says nothing about its version;
	 * without this a consumer built against a newer substrate fatals on a
	 * missing API mid-request. True when the loaded substrate satisfies $min;
	 * otherwise registers an admin notice naming the dependent plugin and both
	 * versions, and returns false so the consumer can stay dormant.
	 *
	 * @api Called from consumer plugins' deferred loaders (cross-repo, invisible here).
	 *
	 * @param string $min       Minimum substrate version the consumer needs.
	 * @param string $dependent Human-readable consumer plugin name for the notice.
	 */
	public static function version_at_least( string $min, string $dependent ): bool {
		if ( \version_compare( NEWSPACK_NODES_VERSION, $min, '>=' ) ) {
			return true;
		}
		\add_action( 'admin_notices', static function () use ( $min, $dependent ): void {
			\printf(
				'<div class="notice notice-error"><p>%s</p></div>',
				\esc_html( \sprintf(
					/* translators: 1: consumer plugin name, 2: required version, 3: installed version. */
					\__( '%1$s requires Newspack Nodes %2$s or newer (found %3$s) and is dormant until Newspack Nodes is updated.', 'newspack-nodes' ),
					$dependent,
					$min,
					NEWSPACK_NODES_VERSION
				) )
			);
		} );
		return false;
	}

	/**
	 * Register the substrate's ONE `direct` Site Health test. Direct (not async):
	 * the evaluator performs local cache/filesystem probes and fleet snapshot
	 * reads, not a loopback HTTP request.
	 *
	 * @param array<string,mixed> $tests WP Site Health tests (`direct`/`async` buckets).
	 * @return array<string,mixed>
	 */
	public static function register_site_health_tests( array $tests ): array {
		if ( ! \is_array( $tests['direct'] ?? null ) ) {
			$tests['direct'] = [];
		}
		$tests['direct'][ self::SITE_HEALTH_TEST ] = [
			'label' => \__( 'Newspack Nodes health', 'newspack-nodes' ),
			'test'  => [ self::class, 'run_workers_health_test' ],
		];
		return $tests;
	}

	/**
	 * Run the canonical health report once and render every result.
	 *
	 * @return array<string,mixed> WP Site Health result.
	 */
	public static function run_workers_health_test(): array {
		$evaluate = self::$health_report_evaluator ?? static fn (): array => Health_Checks::evaluate();
		$results  = $evaluate();
		$status   = Health_Checks::worst_status( $results );
		$items    = '';

		foreach ( $results as $result ) {
			$marker = match ( $result['status'] ) {
				Health_Checks::STATUS_GOOD => 'OK',
				Health_Checks::STATUS_RECOMMENDED => 'WARN',
				Health_Checks::STATUS_CRITICAL => 'FAIL',
			};
			$messages = '';
			foreach ( $result['messages'] as $message ) {
				$messages .= '<div>' . \esc_html( $message ) . '</div>';
			}
			$items .= '<li><strong>'
				. \esc_html( "{$marker} {$result['label']}" )
				. '</strong>'
				. $messages
				. '</li>';
		}

		return [
			'label'       => Health_Checks::STATUS_GOOD === $status
				? \__( 'Newspack Nodes is healthy', 'newspack-nodes' )
				: \__( 'Newspack Nodes has health alerts', 'newspack-nodes' ),
			'status'      => $status,
			'badge'       => [
				'label' => \__( 'Newspack Nodes', 'newspack-nodes' ),
				'color' => match ( $status ) {
					Health_Checks::STATUS_GOOD => 'blue',
					Health_Checks::STATUS_RECOMMENDED => 'orange',
					Health_Checks::STATUS_CRITICAL => 'red',
				},
			],
			'description' => '<ul>' . $items . '</ul>',
			'test'        => self::SITE_HEALTH_TEST,
		];
	}

	/**
	 * Declare the substrate's own non-topology log producers (Job_Intake's
	 * jobintake.p<N> + jobfeed.p<N> + jobdelay.p0, the Alerts journal's
	 * alerts.p0) so Log_Cleaner never sweeps them on ELN-less installs. Each
	 * producer states its own layout as a path template; the substrate does not
	 * spell one for it.
	 *
	 * @param array<int,string> $producers Producers from prior contributors.
	 * @return array<int,string>
	 */
	public static function register_log_producers( array $producers ): array {
		return \array_values( \array_unique( \array_merge(
			$producers,
			\array_values( Job_Intake::log_dir_templates() ),
			[ Alerts::log_dir_template() ]
		) ) );
	}

	/**
	 * Advertise the segment geometry of partitions built in PHP, which are not
	 * declared by any TSL statement and the static scan therefore cannot see.
	 * Job_Intake's feed runs at FEED_SEGMENT_SIZE against Partition's 64 MiB
	 * default, so without the override a dashboard draws a full segment as a
	 * sliver.
	 *
	 * @param array<string,int> $overrides basename => segment size in bytes.
	 * @return array<string,int>
	 */
	public static function register_segment_sizes( array $overrides ): array {
		$overrides[ Job_Intake::FEED_BASENAME ] = Job_Intake::FEED_SEGMENT_SIZE;
		return $overrides;
	}

	/**
	 * Register a 60-second cron interval for the reconcile tick.
	 * Wired to the `cron_schedules` filter from the plugin file.
	 *
	 * @param array<string,mixed> $schedules Existing cron schedules.
	 * @return array<string,mixed>
	 */
	public static function register_cron_schedules( array $schedules ): array {
		if ( ! isset( $schedules[ self::CRON_SCHEDULE ] ) ) {
			$schedules[ self::CRON_SCHEDULE ] = [
				'interval' => 60,
				'display'  => 'Every Minute (Newspack Nodes)',
			];
		}
		return $schedules;
	}

	/** Deactivation hook: clear the reconcile cron. */
	public static function deactivate(): void {
		\wp_clear_scheduled_hook( self::CRON_EVENT );
	}
}
