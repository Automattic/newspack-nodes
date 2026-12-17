<?php
/**
 * Workers_CI: command-dispatch for worker-lifecycle commands.
 *
 * Commands:
 *   list           — one row per worker lock dir (`CLI::ls_workers()`): type,
 *                    partition and heartbeat liveness, nothing else.
 *   dump_graph     — the operator-grade envelope `collect_dump_metadata()`
 *                    builds, plus a `graph` map of active-topology-name =>
 *                    `{nodes, edges}` and a catalog entry for every `Log`
 *                    file-sink. The Worker Status dashboard polls it; it stats
 *                    the whole log tree, so it is the expensive command here.
 *   dump_cleanup — what sits on disk under `logs/`, the set `Log_Cleaner`
 *                    declares, and the orphans between them.
 *   restart        — request a graceful restart of matching worker types.
 *   heartbeat      — refresh the caller's own SSE slot lease.
 *   inspect        — run one read-only interpreter command inside a live
 *                    worker, over its command channel, and answer its reply.
 *
 * The substrate `CLI` is a public property the bootstrap assigns after
 * `make_node` returns, never a constructor argument — see `$cli`. Nothing else
 * is injected: `SSE_Slot_Pool` selects its tier through
 * `Cache_Backend::shared_first()` at the point of use, so there is no cache
 * handle to hold.
 *
 * @package Newspack_Nodes
 */

namespace Newspack_Nodes\Rest;

use Newspack_Nodes\Bootstrap;
use Newspack_Nodes\Cache_Backend;
use Newspack_Nodes\CLI;
use Newspack_Nodes\Capabilities;
use Newspack_Nodes\Command_Interpreter_Node;
use Newspack_Nodes\Config as RuntimeConfig;
use Newspack_Nodes\Core;
use Newspack_Nodes\Lock_Node;
use Newspack_Nodes\Message;
use Newspack_Nodes\Node;
use Newspack_Nodes\SSE_Slot_Pool;
use Newspack_Nodes\Spawn_Coordinator;
use Newspack_Nodes\Log_Cleaner;
use Newspack_Nodes\Log_Discovery;
use Newspack_Nodes\Partition_Node;
use Newspack_Nodes\Service_CI_Node;
use Newspack_Nodes\Topology_Analyzer;
use Newspack_Nodes\Worker_Base;

\defined( 'ABSPATH' ) || exit;

/**
 * The `workers` service interpreter: fleet liveness, the dashboard envelope,
 * the orphan diagnostic, restart, and SSE slot heartbeats.
 *
 * Every collector is static and reads state fresh, because a caller never
 * shares a process with the workers it reports on — a REST request,
 * `Alerts::evaluate()` on the WP-Cron tick and a REPL session each start from
 * disk and cache.
 */
class Workers_CI_Node extends Service_CI_Node {

	/** Seconds `inspect` waits for the worker's reply, short enough for a web request. */
	public const INSPECT_TIMEOUT_S = 5;

	/** The node an `inspect` reply is addressed to. */
	private const INSPECT_RECEIVER = 'workers-inspect';

	/**
	 * The substrate CLI the `list`, `restart` and `inspect` handlers reach
	 * through `cli()`.
	 *
	 * Public because a programmatic dependency arrives as a property
	 * assignment after construction: `make_node` calls a no-arg constructor
	 * and `arguments()` carries scalar tokens only, so an object cannot ride
	 * in as a constructor argument (ADR-11). `node_schema()` is static and
	 * cannot close over an instance field, so its handlers read this off the
	 * `$self` they are handed at dispatch time.
	 *
	 * Nullable with a null default, so an interpreter the bootstrap has not
	 * wired yet holds a defined value and `cli()` throws a named refusal
	 * instead of tripping over an uninitialized typed property.
	 *
	 * The native type stays `object` — a duck-typed seam a test fills with a
	 * fake — while the `@var` names the production class, so static analysis
	 * still sees the worker-control methods the handlers call.
	 *
	 * @var \Newspack_Nodes\CLI|null
	 */
	public ?object $cli = null;

	/**
	 * `dump_graph` command handler — the fleet snapshot the Worker Status
	 * dashboard renders.
	 *
	 * Three reads compose into ONE reply because the browser joins them:
	 * `collect_dump_metadata()` for live state, `collect_topology_graphs()`
	 * for the declared `.tsl` structure, and `append_log_sinks()` for the Log
	 * file-sinks the partitioned catalog does not cover. Separately timed commands
	 * would let a slow poll join a worker list against a graph and a segment
	 * list captured at other instants. A topology that will not load draws no
	 * graph and answers its `unreadable` row; a catalog that will not load
	 * throws, and the interpreter answers the poll with that TM_ERROR.
	 *
	 * The Log sinks join the growth windows the snapshot read beside its
	 * envelope, so the windows reach the reply only on their logs.
	 *
	 * @return array<int|string,mixed>
	 * @throws \RuntimeException When the topology catalog will not load.
	 */
	public static function cmd_dump_graph(): array {
		$topologies             = Bootstrap::get_topologies();
		$active                 = Bootstrap::split_readable( $topologies );
		[ $payload, $probed ]   = self::dump_snapshot( $topologies, $active );
		$payload['graph']       = self::collect_topology_graphs( $active[0] );
		$payload['logs']        = self::append_log_sinks( (array) $payload['logs'], $payload['graph'], $probed );
		return $payload;
	}

	/**
	 * Build the operator-grade envelope.
	 *
	 * Public so `Alerts::evaluate()` reads the SAME `workers[]`, `consumers[]`
	 * and `deadletter_by_reader` snapshot the dashboard does. The alternative
	 * is a second implementation of the lock-dir, heartbeat and probe reads —
	 * two copies that drift, until an alert names a fleet the dashboard does
	 * not show.
	 *
	 * A fleet it cannot expand throws: an alert computed off an empty fleet
	 * would report every worker healthy. An active topology that will not read
	 * costs its own row instead — `unreadable` names it and why, from
	 * `Bootstrap::active_topologies()`, and every other read goes on. A log
	 * producer template declaring no dir costs only its own catalog entries,
	 * and `refused_producers` names it and why.
	 *
	 * `logs_at` is the instant right after `enumerate_logs()` stats the
	 * partition dirs, to the fraction of a second: the clock a log is rated
	 * against when it is not probed by any worker, so the span between two
	 * polls is the span between their stats.
	 *
	 * Every read runs off the one active set the caller hands in, and its
	 * readable split: the slots, their states and the declared logs, so a
	 * poll walks the catalog and splits it once, and classifies no lock dir
	 * outside its slots.
	 *
	 * @param array<array-key,mixed>                                                                $topologies The active set, `Bootstrap::get_topologies()`.
	 * @param array{0: array<array-key,array<array-key,mixed>>, 1: array<array-key,\Throwable>} $active     Its readable split, `Bootstrap::split_readable( $topologies )`.
	 * @return array<string,mixed> Envelope ready for wp_json_encode.
	 * @throws \RuntimeException When the runtime base directory will not resolve,
	 *                           or a log dir it reads will not list.
	 */
	public static function collect_dump_metadata( array $topologies, array $active ): array {
		return self::dump_snapshot( $topologies, $active )[0];
	}

	/**
	 * The envelope `collect_dump_metadata()` describes, beside each log's
	 * growth window keyed by its records' SOURCE: `enumerate_logs()` has
	 * joined those onto the partition dirs, and `cmd_dump_graph()` joins them
	 * onto the Log sinks, so the windows never ride the envelope itself.
	 *
	 * @param array<array-key,mixed>                                                                $topologies The active set, `Bootstrap::get_topologies()`.
	 * @param array{0: array<array-key,array<array-key,mixed>>, 1: array<array-key,\Throwable>} $active     Its readable split, `Bootstrap::split_readable( $topologies )`.
	 * @return array{0: array<string,mixed>, 1: array<string,array{grown:int,elapsed_ms:int}>} The envelope, and the growth windows.
	 * @throws \RuntimeException When the runtime base directory will not resolve.
	 */
	private static function dump_snapshot( array $topologies, array $active ): array {
		$now            = \time();
		$num_partitions = self::to_int( RuntimeConfig::value( 'num_partitions' ) );
		// TRUE disk ceiling: the hard cap (or its 2x num_segments default).
		$max_segments   = \Newspack_Nodes\Partition_Node::derive_max_segments(
			self::to_int( RuntimeConfig::value( 'num_segments' ) ),
			self::to_int( RuntimeConfig::value( 'max_segments' ) )
		);
		$segment_size   = self::to_int( RuntimeConfig::value( 'segment_size' ) );
		$base_dir       = RuntimeConfig::get_base_directory();
		$log_base       = Log_Discovery::root( $base_dir, 'logs' );

		// workers[] is pure per-(type,partition) liveness; no per-consumer.
		$slots   = CLI::slot_ids( $topologies );
		$states  = ( new CLI( $base_dir ) )->worker_states( \array_keys( $slots ), $topologies, false );
		$workers = [];
		foreach ( $slots as $id => [ $type, $partition ] ) {
			$workers[] = self::build_worker_status(
				$type,
				$partition,
				$states[ $id ],
				Spawn_Coordinator::lock_path( $base_dir, $type, $partition ),
				$now
			);
		}

		// Per-reader probe STATE, keyed by reader, and each partition's size.
		$probe = self::enumerate_offsetlog_rows( $base_dir );

		// Per-log catalog, resolver-driven; segment_size honors TSL overrides.
		[ $readable, $unreadable ] = $active;
		$segment_size_overrides    = self::collect_segment_size_overrides( $readable );
		[ $declared, $refused ]    = Log_Cleaner::declared_log_partitions( $readable );
		$logs                      = self::enumerate_logs( $log_base, $segment_size, $segment_size_overrides, $declared, $probe['partitions'] );
		$logs_at                   = Core::right_now();

		// On-disk log partitions: glob .pN dirs fresh (layout-agnostic).
		$log_partitions = \count( Core::dir_entries( $log_base, '*', only_dirs: true ) );

		[ $deadletter_segments, $deadletter_by_reader ] = self::deadletter_census( $base_dir );

		$envelope = [
			'workers'        => $workers,
			'unreadable'     => Core::caller_messages( $unreadable ),
			'refused_producers' => Core::caller_messages( $refused ),
			'consumers'      => $probe['rows'],
			'unparseable_lines' => $probe['unparseable_lines'],
			'logs'           => $logs,
			'logs_at'        => $logs_at,
			'log_partitions' => $log_partitions,
			'deadletter_segments'  => $deadletter_segments,
			'deadletter_by_reader' => $deadletter_by_reader,
			'num_partitions' => $num_partitions,
			'max_segments'   => $max_segments,
			'segment_size'   => $segment_size,
			'timestamp'      => $now,
			'heartbeat_interval_s' => Worker_Base::HEARTBEAT_INTERVAL_S,
		];
		return [ $envelope, $probe['partitions'] ];
	}

	/**
	 * Every quarantine `Log_Discovery::groups()` lists under `deadletter`: its
	 * segments, and per reader the records still quarantined — the DLQ-growth
	 * signal. A dir a stamp names is keyed by the stamp's rest
	 * (`performance.firehose.p0`, a broker reader's `hub.tw0:firehose.p0`), so
	 * an alert names the queue the Log Viewer opens; any other, a Partition's
	 * write quarantine named for a path outside the grammar among them, by its
	 * dir name as listed, so it still alerts. Each count is the trait's
	 * `quarantined_records()`, so a requeued or removed record does not count.
	 * A dir holding no segment is omitted.
	 *
	 * @param string $base_dir Substrate base directory.
	 * @return array{0:int,1:array<string,int>} Segments, then reader => records still quarantined.
	 */
	private static function deadletter_census( string $base_dir ): array {
		$group     = RuntimeConfig::DEADLETTER_SUBDIR;
		$root      = Log_Discovery::root( $base_dir, $group );
		$segments  = 0;
		$by_reader = [];
		foreach ( Log_Discovery::groups()[ $group ] as $name ) {
			$quarantine = new Partition_Node();
			$quarantine->without_config();
			try {
				$quarantine->arguments( [ "{$root}/{$name}" ] );
				$held = \count( $quarantine->get_segments() );
				if ( $held > 0 ) {
					$segments                                    += $held;
					$by_reader[ self::deadletter_reader( $name ) ] = Partition_Node::quarantined_records( $quarantine );
				}
			} finally {
				$quarantine->remove_node();
			}
		}
		\ksort( $by_reader );
		return [ $segments, $by_reader ];
	}

	/**
	 * The reader a quarantine dir is counted under: its stamp's rest where
	 * `stamp_for()` and `is_stamp()` admit one, else the dir name as listed.
	 *
	 * @param string $name A `deadletter` entry from `Log_Discovery::groups()`.
	 * @return string The reader key.
	 */
	private static function deadletter_reader( string $name ): string {
		try {
			$stamp = Log_Discovery::stamp_for( RuntimeConfig::DEADLETTER_SUBDIR, $name );
		} catch ( \InvalidArgumentException ) {
			return $name;
		}
		return Log_Discovery::is_stamp( $stamp ) ? Log_Discovery::split( $stamp )[1] : $name;
	}

	/**
	 * One slot's dashboard row: its `CLI::worker_states()` word, the heartbeat
	 * and start times its lock row carries, and whether a restart is queued on
	 * its lock dir.
	 *
	 * @param string                                                                     $type      Worker type: the fleet name its lock dir is keyed by.
	 * @param int                                                                        $partition Partition index this worker owns.
	 * @param array{lock:array{heartbeat_at:int,started_at:int}|null,state:string} $slot      Its `CLI::worker_states()` entry.
	 * @param string                                                                     $lock_dir  Absolute path of the worker's lock dir.
	 * @param int                                                                        $now       Wall clock the heartbeat age is measured against.
	 * @return array{type:string,partition:int,state:string,started_at:int|null,heartbeat_age:int|null,heartbeat_at:int,restart_pending:bool}
	 */
	private static function build_worker_status( string $type, int $partition, array $slot, string $lock_dir, int $now ): array {
		$heartbeat_at = $slot['lock']['heartbeat_at'] ?? 0;
		$started_at   = $slot['lock']['started_at'] ?? 0;
		return [
			'type'            => $type,
			'partition'       => $partition,
			'state'           => $slot['state'],
			'started_at'      => $started_at > 0 ? $started_at : null,
			'heartbeat_age'   => $heartbeat_at > 0 ? $now - $heartbeat_at : null,
			'heartbeat_at'    => $heartbeat_at,
			'restart_pending' => Lock_Node::is_restart_pending( $lock_dir ),
		];
	}

	/**
	 * Add a `logs` catalog entry for every active topology's `Log` file-sink
	 * (kind `log` in `graph_for`).
	 *
	 * A Log writes flat `{file}.{seg}` rotations rather than a partitioned
	 * segment dir, so `enumerate_logs()` never sees one and its entry is
	 * synthesized here. `segment_size` carries the Log's own positional
	 * `segment_size` argument, so the dashboard's segment bar scales to that
	 * Log instead of to the fleet default.
	 *
	 * A sink whose path resolves to nothing is skipped, and a basename already
	 * in the catalog is left alone — a real segmented-log entry outranks a
	 * synthesized one. The entry is named by its basename, but its Partition
	 * records by `Partition_Node::probe_source_of()` its path, so its `probe`
	 * is looked up that way.
	 *
	 * @param array<array-key,mixed>                                        $logs   Existing catalog (each entry `{name,partitions,segment_size}`).
	 * @param array<array-key,array{nodes: list<array<string,int|string|list<string>|list<array{source:string,target:string}>>>}> $graphs `collect_topology_graphs()`.
	 * @param array<string,array{grown:int,elapsed_ms:int}>                $probed Record SOURCE => its growth window.
	 * @return array<array-key,mixed> $logs plus one entry per Log sink.
	 */
	private static function append_log_sinks( array $logs, array $graphs, array $probed ): array {
		$existing = [];
		foreach ( $logs as $log ) {
			if ( \is_array( $log ) && isset( $log['name'] ) && \is_scalar( $log['name'] ) ) {
				$existing[ (string) $log['name'] ] = true;
			}
		}
		foreach ( $graphs as $graph ) {
			foreach ( $graph['nodes'] as $node ) {
				if ( 'log' !== ( $node['kind'] ?? '' ) || ! isset( $node['path'] ) || ! \is_scalar( $node['path'] ) ) {
					continue;
				}
				$path = self::resolve_path_token( (string) $node['path'] );
				if ( '' === $path ) {
					continue;
				}
				$name = \basename( $path );
				if ( isset( $existing[ $name ] ) ) {
					continue;
				}
				$existing[ $name ] = true;
				$logs[]            = self::build_log_sink_entry(
					$path,
					$name,
					self::to_int( $node['segment_size'] ?? 0 ),
					$probed[ Partition_Node::probe_source_of( $path ) ] ?? null
				);
			}
		}
		return $logs;
	}

	/**
	 * The structural graph of every READABLE active topology: name =>
	 * `Topology_Analyzer::graph_for( name )` (`{nodes, edges}`). The dashboard
	 * renders the `.tsl` wiring alongside the live fleet, so an operator reads
	 * node structure next to worker status; one that will not read is the
	 * envelope's `unreadable` row instead.
	 *
	 * @param array<array-key,array<array-key,mixed>> $readable The readable active topologies.
	 * @return array<array-key,array{nodes: list<array<string,int|string|list<string>|list<array{source:string,target:string}>>>,edges: list<array{0:string,1:string}>}>
	 */
	private static function collect_topology_graphs( array $readable ): array {
		$names = \array_keys( $readable );
		return \array_map( Topology_Analyzer::graph_for( ... ), \array_combine( $names, $names ) );
	}

	/**
	 * Synthesize the one-partition catalog entry for a Log sink by stat'ing its
	 * flat `{file}.{seg}` segments, taking each id from the numeric suffix
	 * (highest id = newest). A Log is one rotated file rather than a
	 * per-partition fan-out, so partition 0 is the whole of it.
	 *
	 * The suffix rule restates `Log_Node::segment_pattern()`, the rule the
	 * WRITER matches its own segments with; keep the two in step. Borrowing it
	 * through an ephemeral Log_Node, as `Log_Sources::writer_footprint()` does,
	 * would drop `mtime` — `Partition_Node::get_segments()` collects id and
	 * size only, and the dashboard needs the mtime.
	 *
	 * @param string                               $path         Resolved path of the Log, with no segment suffix.
	 * @param string                               $name         Catalog name; the path's basename.
	 * @param int                                  $segment_size Rotation size the Log declares, in bytes.
	 * @param array{grown:int,elapsed_ms:int}|null $probe        Its growth
	 *        window, or null where it is not swept by any worker.
	 * @return array{name:string,partitions:array<int,mixed>,segment_size:int}
	 * @throws \RuntimeException As `Core::dir_entries()`, when the Log's dir will not list.
	 */
	private static function build_log_sink_entry( string $path, string $name, int $segment_size, ?array $probe ): array {
		$files   = Core::dir_entries( \dirname( $path ), "{$name}.[0-9]*" );
		$pattern = '/^' . \preg_quote( $name, '/' ) . '\.(\d+)$/D';

		$segments   = [];
		$total_size = 0;
		foreach ( $files as $file ) {
			if ( ! \preg_match( $pattern, \basename( $file ), $m ) ) {
				continue;
			}
			$size       = @\filesize( $file );
			$mtime      = @\filemtime( $file );
			$size       = false !== $size ? $size : 0;
			$segments[] = [
				'id'    => (int) $m[1],
				'size'  => $size,
				'mtime' => false !== $mtime ? $mtime : 0,
			];
			$total_size += $size;
		}
		\usort( $segments, static fn ( array $a, array $b ): int => $a['id'] <=> $b['id'] );

		return [
			'name'         => $name,
			'partitions'   => [
				[
					'partition'  => 0,
					'segments'   => $segments,
					'total_size' => $total_size,
					'probe'      => $probe,
				],
			],
			'segment_size' => $segment_size,
		];
	}

	/**
	 * Resolve the `<config:KEY>` tokens in a Log's declared path.
	 *
	 * Non-strict: an unresolvable token becomes '', so a path that is nothing
	 * but a token resolves to '' and `append_log_sinks()` skips that sink.
	 *
	 * @param string $path Raw path token from the topology graph.
	 * @return string The resolved path.
	 */
	private static function resolve_path_token( string $path ): string {
		return Core::resolve_config_tokens( $path );
	}

	/**
	 * Union the per-Partition `segment_size` overrides across every active
	 * topology (last write wins on a dir collision), then let the partitions
	 * built in PHP fill the gaps through the filter.
	 *
	 * @param array<array-key,array<array-key,mixed>> $readable Readable active topology name => entry.
	 * @return array<string,int> Concrete first-level log dir, or the filter's bare basename, => bytes.
	 */
	private static function collect_segment_size_overrides( array $readable ): array {
		$out = [];
		foreach ( $readable as $name => $entry ) {
			$overrides = Topology_Analyzer::segment_size_overrides_for( $name, Bootstrap::partitions_of( $entry ) );
			foreach ( $overrides as $basename => $size ) {
				$out[ $basename ] = $size;
			}
		}
		/**
		 * Segment sizes for partitions that are not declared by any topology. A
		 * Partition built in PHP — Job_Intake's `jobfeed`, at
		 * FEED_SEGMENT_SIZE — has no
		 * `make_node Partition|Topic|Log … <literal size>` statement to read a
		 * size off, so without this the catalog reports the fleet default and
		 * the segment bar draws a full 1 MiB segment against an assumed 64 MiB.
		 * The two sources are disjoint by construction: whatever builds a
		 * partition sets its geometry, and only one thing builds each.
		 *
		 * @param array<string,int> $out Basename => segment size in bytes.
		 */
		// Union keeps the LEFT side: the filter fills gaps, never restates.
		return $out + \apply_filters( 'newspack_nodes/segment_size_overrides', $out );
	}

	/**
	 * Enumerate the flat partition-in-name log layout: ONE entry per concrete
	 * dir, named by that dir (`requests.p0`), carrying that single partition's
	 * segments and stamped with its REAL enumerated partition.
	 *
	 * The dir list is the GC's declared set, which the caller reads from
	 * `Log_Cleaner::declared_log_partitions()` — one source of truth with the
	 * retention sweep. That set covers every on-disk topology's resolved
	 * per-partition log dirs PLUS the logs that are not declared by any `.tsl`:
	 * the PHP producers' firehose and jobintake, and the settings log. Sourcing
	 * the catalog from the set the GC retains is what makes a log a topology
	 * only CONSUMES resolve to a concrete entry showing its segments, rather
	 * than to "No segments". A dir that does not exist stats to empty segments.
	 *
	 * The partition is the resolver's enumeration index, never parsed back out
	 * of a name: the dashboard joins `logs[]` to `consumers[]` on
	 * `${name}#${partition}`, and a hardcoded 0 would meet the consumer rows on
	 * partition 0 alone.
	 *
	 * Each partition carries its `probe`: the growth window of its newest
	 * fresh Partition record, `{ grown, elapsed_ms }`, or null where it is not
	 * swept by any worker. The dashboard's write rate divides that ONE record,
	 * so it runs on the prober's clock and never on this poll's.
	 *
	 * @param string                                          $log_base               Absolute `{base}/logs` dir.
	 * @param int                                             $default_segment_size   Fleet-wide segment size in bytes.
	 * @param array<string,int>                               $segment_size_overrides `{basename => int}` map.
	 * @param array<string,int>                               $declared               Concrete log dir => enumerated partition.
	 * @param array<string,array{grown:int,elapsed_ms:int}> $probed                 Record SOURCE => its growth window, `CLI::consumer_rows()`'s `partitions`.
	 * @return array<int,array{name:string,partitions:array<int,mixed>,segment_size:int}>
	 */
	private static function enumerate_logs(
		string $log_base,
		int $default_segment_size,
		array $segment_size_overrides,
		array $declared,
		array $probed
	): array {
		$logs = [];
		$seen = [];
		$add  = function ( string $concrete, int $partition ) use ( &$logs, &$seen, $log_base, $segment_size_overrides, $default_segment_size, $probed ): void {
			if ( isset( $seen[ $concrete ] ) ) {
				return;
			}
			$seen[ $concrete ] = true;
			$status            = self::build_log_status_entry( $concrete, $partition, null, null, $log_base );
			$logs[]            = [
				'name'         => $concrete,
				'partitions'   => [
					[
						'partition'  => $partition,
						'segments'   => $status['segments'] ?? [],
						'total_size' => $status['total_size'] ?? 0,
						'probe'      => $probed[ Partition_Node::probe_source_of( "{$log_base}/{$concrete}" ) ] ?? null,
					],
				],
				'segment_size' => self::segment_size_for( $concrete, $segment_size_overrides, $default_segment_size ),
			];
		};
		// Stamp each entry with the REAL enumerated partition, not 0.
		foreach ( $declared as $concrete => $partition ) {
			$add( $concrete, $partition );
		}
		return $logs;
	}

	/**
	 * One row per active Consumer, via the canonical per-Consumer enumeration
	 * (`CLI::consumer_rows()`, sourced from the Topic_Probe log) — shared with
	 * `wp nodes status`, so the dashboard and the cli read positions exactly
	 * one way, with each fresh partition size and the count of probe lines
	 * that would not unpack.
	 *
	 * @param string $base_dir Substrate base directory.
	 * @return array{rows: list<array<string,mixed>>, partitions: array<string,array{grown:int,elapsed_ms:int}>, unparseable_lines: int}
	 */
	private static function enumerate_offsetlog_rows( string $base_dir ): array {
		return ( new CLI( $base_dir ) )->consumer_rows();
	}

	/**
	 * Coerce a mixed value to int the way PHP's `(int)` cast does: null and an
	 * empty array to 0, a scalar to its int form, an object or a non-empty
	 * array to 1.
	 *
	 * Written out branch by branch because static analysis refuses a cast from
	 * `mixed` at this level. The trailing 0 covers the one type that is not
	 * named by any branch, a resource, which has no meaningful int as a config
	 * value.
	 *
	 * @param mixed $v Raw value.
	 * @return int
	 */
	private static function to_int( $v ): int {
		if ( null === $v ) {
			return 0;
		}
		if ( \is_array( $v ) ) {
			return empty( $v ) ? 0 : 1;
		}
		if ( \is_object( $v ) ) {
			return 1;
		}
		if ( \is_scalar( $v ) ) {
			return (int) $v;
		}
		return 0;
	}

	/**
	 * Pick the per-log `segment_size`: a TSL literal override applies to a concrete
	 * partition dir when the dir name starts with the override basename AND a word
	 * boundary follows it (the override is keyed by basename; the concrete name
	 * carries the partition token inline as `{basename}.p{N}`). The word-boundary
	 * test stops a prefix override from bleeding onto a sibling — `job` matches
	 * `job.p0` (next char `.`) but not `jobs.p0` (next char `s`). Falls back to the
	 * global default.
	 *
	 * @param string            $concrete               Concrete log dir name.
	 * @param array<string,int> $segment_size_overrides `{basename => int}` map.
	 * @param int               $default_segment_size   Fleet-wide size in bytes.
	 * @return int Segment size in bytes for this dir.
	 */
	private static function segment_size_for( string $concrete, array $segment_size_overrides, int $default_segment_size ): int {
		foreach ( $segment_size_overrides as $basename => $size ) {
			if ( '' === $basename || 0 !== \strpos( $concrete, $basename ) ) {
				continue;
			}
			$next = $concrete[ \strlen( $basename ) ] ?? '';
			if ( '' === $next || 1 !== \preg_match( '/[A-Za-z0-9_-]/', $next ) ) {
				return $size;
			}
		}
		return $default_segment_size;
	}

	/**
	 * Stat one flat concrete log dir into its `{name, partition, segments,
	 * total_size}` block. A symlinked entry is skipped, so a link dropped into
	 * a log dir cannot report a file outside it as a segment.
	 *
	 * The cursor fields ride along only when both `$cursor_segment` and
	 * `$cursor_offset` are given. The browser joins each reader's cursor from
	 * `consumers[]` when it rebuilds `inputs_status`, so `enumerate_logs()`
	 * passes neither.
	 *
	 * @param string   $log_name       Concrete dir name, e.g. `requests.p0`.
	 * @param int      $partition      Enumerated partition the dir belongs to.
	 * @param int|null $cursor_segment Reader's segment id, or null to omit both fields.
	 * @param int|null $cursor_offset  Reader's byte offset, or null to omit both fields.
	 * @param string   $log_base       Absolute `{base}/logs` dir.
	 * @return array<string,mixed>
	 * @throws \RuntimeException As `Core::dir_entries()`, when the log dir will not list.
	 */
	private static function build_log_status_entry(
		string $log_name,
		int $partition,
		?int $cursor_segment,
		?int $cursor_offset,
		string $log_base
	): array {
		$segment_dir = "{$log_base}/{$log_name}";
		$segments    = [];
		$total_size  = 0;
		foreach ( Core::dir_entries( $segment_dir, '*.log' ) as $path ) {
			if ( ! \preg_match( '/^(\d+)\.log$/D', \basename( $path ), $m ) || \is_link( $path ) ) {
				continue;
			}
			$size       = @\filesize( $path );
			$mtime      = @\filemtime( $path );
			$segments[] = [
				'id'    => (int) $m[1],
				'size'  => false !== $size ? $size : 0,
				'mtime' => false !== $mtime ? $mtime : 0,
			];
			$total_size += false !== $size ? $size : 0;
		}
		\usort( $segments, static fn ( $a, $b ) => $a['id'] <=> $b['id'] );
		$entry = [
			'name'       => $log_name,
			'partition'  => $partition,
			'segments'   => $segments,
			'total_size' => $total_size,
		];
		if ( null !== $cursor_segment && null !== $cursor_offset ) {
			$entry['cursor_segment']    = $cursor_segment;
			$entry['cursor_offset'] = $cursor_offset;
		}
		return $entry;
	}

	/**
	 * `heartbeat` command handler — refresh the caller's own SSE slot lease.
	 *
	 * Both arguments are declared `int`, so the binder reads them through
	 * `Core::canonical_decimal()`, which refuses anything but a canonical
	 * decimal. Every other coercion family resolves a typo to a number, and a
	 * slot invented that way names someone else's lease. `$slot` may be 0;
	 * `$owner` may not, because 0 is the pointer's release tombstone.
	 *
	 * `$owner` is the lease token `SSE_Slot_Pool::acquire()` handed this
	 * stream, not a user id, so a refusal here means the lease is gone — never
	 * that the caller lacks a capability. `SSE_Slot_Pool::inspect()` names
	 * which of its six states caused it, and that name rides out in the throw.
	 *
	 * @param array<array-key,mixed> $args Bound command arguments: slot, owner.
	 * @return array<string,mixed>
	 * @throws \RuntimeException On a zero owner, an unreachable cache backend, or a lease this owner no longer holds.
	 */
	public static function cmd_heartbeat( array $args ): array {
		$slot  = Core::as_int( $args['slot'] );
		$owner = Core::as_int( $args['owner'] );
		if ( 0 === $owner ) {
			throw new \RuntimeException( 'invalid heartbeat owner' );
		}
		if ( null === Cache_Backend::shared_first() ) {
			throw new \RuntimeException( 'cache not configured' );
		}
		if ( ! SSE_Slot_Pool::touch( SSE_Slot_Pool::namespace_key(), $slot, $owner, SSE_Slot_Pool::ttl() ) ) {
			// Six states share this refusal; inspect() names which.
			$diagnosis = SSE_Slot_Pool::inspect( SSE_Slot_Pool::namespace_key(), $slot, $owner );
			throw new \RuntimeException( \esc_html( 'SSE slot lease not owned: ' . $diagnosis['lease_state'] ) );
		}
		return [ 'success' => true, 'slot' => $slot ];
	}

	/**
	 * The injected CLI, materialized non-null. Fails loud when the bootstrap
	 * did not assign `$cli` before a worker-control command dispatched.
	 *
	 * @return \Newspack_Nodes\CLI
	 * @throws \RuntimeException When `$cli` was never assigned.
	 */
	public function cli(): object {
		if ( null === $this->cli ) {
			throw new \RuntimeException( 'Workers_CI_Node requires an injected cli; bootstrap must assign $cli first' );
		}
		return $this->cli;
	}
	/**
	 * `list` command handler — one row per worker lock dir, through the injected
	 * CLI, carrying type, partition and heartbeat liveness.
	 *
	 * @param Workers_CI_Node $self The dispatching node, carrying `$cli`.
	 * @return array<int|string,mixed>
	 */
	public static function cmd_list( Workers_CI_Node $self ): array {
		return $self->cli()->ls_workers();
	}

	/**
	 * `dump_cleanup` command handler — the orphan-log diagnostic.
	 *
	 * Reports the first-level dirs on disk under `logs/`, the set
	 * `Log_Cleaner` declares, and the difference. Both halves come from the
	 * calls the sweep itself makes, so this names the dirs the sweep deletes
	 * rather than offering a second opinion about them. `orphans` are
	 * candidates, not casualties: the sweep spares any dir written inside its
	 * `DELETE_GRACE_S` window, and this diagnostic applies no such grace.
	 *
	 * @return array<string,mixed>
	 */
	public static function cmd_dump_cleanup(): array {
		// Diagnostic: what Log_Cleaner reads deciding which dirs to delete.
		$base_dir = RuntimeConfig::get_base_directory();
		$logs_dir = Log_Discovery::root( $base_dir, 'logs' );
		$on_disk  = [];
		// Mirror Log_Cleaner::sweep(): first-level dirs (layout-agnostic).
		foreach ( Core::dir_entries( $logs_dir, '*', only_dirs: true ) as $dir ) {
			$on_disk[] = \basename( $dir );
		}
		\sort( $on_disk );
		// Same path Log_Cleaner's sweep uses (topology + producers filter).
		$expected = Log_Cleaner::declared_log_dirs();
		\sort( $expected );
		$orphans = \array_values( \array_diff( $on_disk, $expected ) );
		return [
			'logs_dir'           => $logs_dir,
			'on_disk_basenames'  => $on_disk,
			'expected_basenames' => $expected,
			'orphans'            => $orphans,
		];
	}

	/**
	 * `restart` command handler — request a graceful restart of matching workers.
	 *
	 * Leaving out the type — or naming the literal `all` — matches every
	 * worker, and an absent `partition` binds null, which asks the CLI for
	 * every partition (-1). It declares no default, because the console
	 * pre-fills one and `-1` is not a whole number. It is declared `int`, so
	 * `--partition=abc` refuses rather than collapsing to p0, restarting the
	 * wrong fleet and reporting success.
	 *
	 * @param Workers_CI_Node        $self The dispatching node, carrying `$cli`.
	 * @param array<array-key,mixed> $args Bound command arguments: the types list, and partition.
	 * @return array<string,mixed>
	 */
	public static function cmd_restart( Workers_CI_Node $self, array $args ): array {
		$filter    = \array_fill_keys( \array_map( Core::as_string( ... ), Core::arr( $args['types'] ) ), true );
		$cli       = $self->cli();
		$restarted = $cli->restart_workers( $cli->ls_workers(), $filter, Core::as_int( $args['partition'], -1 ) );
		return [ 'restarted' => $restarted ];
	}

	/**
	 * `inspect` command handler — run one read-only interpreter command inside
	 * a live worker and answer its reply's payload.
	 *
	 * The verb must be one `Command_Interpreter_Node::base_role()` answers
	 * READ for, and `path` '' or a `<node>:config` with no `/`, both refused
	 * before any channel opens: a worker's Router delivers a site-signed
	 * command to whatever node a path names, so a Partition would append it
	 * and a Tee fan it out, and only an interpreter answers it. A `:config`
	 * command named for a read base command declares READ too, so a `read`
	 * caller reaches nothing a higher role guards; `ReadVerbRolesTest` holds
	 * that, and `Node::check_name_availability()` lets only a config
	 * interpreter take a `:config` name. The command goes TO the
	 * worker, or TO `path` inside it, through `CLI::ask_workers()`, which
	 * wakes a sleeping on-demand worker.
	 *
	 * @param Workers_CI_Node        $self The dispatching node, carrying `$cli`.
	 * @param array<array-key,mixed> $args Bound command arguments: worker, verb, args, path.
	 * @return mixed The reply's payload, a string or a struct.
	 * @throws \RuntimeException For a verb whose base role is not READ, a path
	 *                           naming anything but a `:config`, a worker that
	 *                           does not answer in time, or the worker's refusal.
	 * @throws \InvalidArgumentException For an id that names no worker.
	 */
	public static function cmd_inspect( Workers_CI_Node $self, array $args ): mixed {
		$worker = Core::as_string( $args['worker'] );
		$verb   = Core::as_string( $args['verb'] );
		$path   = Core::as_string( $args['path'] );
		if ( Capabilities::READ !== Command_Interpreter_Node::base_role( $verb ) ) {
			throw new \RuntimeException( \esc_html( "inspect sends only read commands; {$verb} is not one" ) );
		}
		$suffix = Node::sibling_name_of( '', Node::CONFIG_KIND );
		if ( '' !== $path && ( $path === $suffix || ! \str_ends_with( $path, $suffix ) || \str_contains( $path, '/' ) ) ) {
			throw new \RuntimeException( \esc_html( "inspect addresses only the worker interpreter or a {$suffix} interpreter inside it; {$path} is neither" ) );
		}
		$ask     = [
			'worker'    => $worker,
			'to'        => $path,
			'name'      => $verb,
			'arguments' => \array_map( Core::as_string( ... ), \array_values( Core::arr( $args['args'] ) ) ),
		];
		$replies = $self->cli()->ask_workers( self::INSPECT_RECEIVER, [ 'reply' => $ask ], self::INSPECT_TIMEOUT_S );
		if ( ! isset( $replies['reply'] ) ) {
			throw new \RuntimeException( \esc_html( "{$worker} did not answer {$verb} within " . self::INSPECT_TIMEOUT_S . ' s; a command whose answer is empty sends none' ) );
		}
		$refusal = CLI::refusal( $replies['reply'] );
		if ( null !== $refusal ) {
			// phpcs:ignore WordPress.Security.EscapeOutput.ExceptionNotEscaped -- the worker escaped its own refusal where it threw; escaping again would mangle it.
			throw new \RuntimeException( $refusal );
		}
		return Core::arr( $replies['reply'][ Message::VALUE ] )['payload'] ?? null;
	}

	/**
	 * Declare the command surface once: `Service_CI_Node` derives the dispatch
	 * table, the capability gate, `help` and the console palette entry from
	 * this array.
	 *
	 * `restart` declares no `capability` and so gates at MANAGE, the strictest
	 * role — it stops processes. The other five declare READ so a dashboard
	 * can poll them. `inspect` sends a worker only a read command, and
	 * `heartbeat` refreshes a lease the caller
	 * already holds and can reach no other.
	 *
	 * `category` replaces the `Hidden` inherited from the interpreter, which
	 * files this class under `Service` beside the other service CIs; the
	 * palette leaves both categories out, and the Inspector reads its commands.
	 * `arguments` is empty: `make_node` hands this node nothing, and the
	 * CLI arrives as a property assignment instead.
	 *
	 * @api Used by substrate.
	 * @return array<string,mixed> This class's schema merged over the interpreter's.
	 */
	public static function node_schema(): array {
		return \array_merge( parent::node_schema(), [
			'category'    => 'Service',
			'description' => 'Worker fleet control: list workers, dump operator metadata, audit/cleanup orphans, restart, and refresh SSE slot heartbeats.',
			'arguments'   => [],
			'commands'    => [
				[
					'name'        => 'list',
					'capability'  => Capabilities::READ,
					'description' => 'List workers with heartbeat liveness.',
					'args'        => [],
					// $self is the Workers_CI_Node; reads its injected cli.
					'handler'     => static fn ( Workers_CI_Node $self, array $args, array $envelope = [] ): array => self::cmd_list( $self ),
				],
				[
					'name'        => 'dump_graph',
					'capability'  => Capabilities::READ,
					'description' => 'Full operator-grade fleet/log metadata + per-topology .tsl graph.',
					'args'        => [],
					'handler'     => static fn ( Workers_CI_Node $self, array $args, array $envelope = [] ): array => self::cmd_dump_graph(),
				],
				[
					'name'        => 'dump_cleanup',
					'capability'  => Capabilities::READ,
					'description' => 'Report orphaned worker artifacts vs the expected fleet.',
					'args'        => [],
					'handler'     => static fn ( Command_Interpreter_Node $self, array $args, array $envelope = [] ): array => self::cmd_dump_cleanup(),
				],
				[
					'name'        => 'restart',
					'description' => 'Restart matching workers: `restart <type>… [--partition=<n>]`.',
					'args'        => [
						[ 'name' => 'types', 'type' => 'string', 'required' => false, 'variadic' => true, 'description' => 'The worker types to restart, or `all`; none restarts every worker.' ],
						[ 'name' => 'partition', 'type' => 'int', 'required' => false, 'description' => 'One partition to restart; none restarts every partition.' ],
					],
					'handler'     => static fn ( Workers_CI_Node $self, array $args, array $envelope = [] ): array => self::cmd_restart( $self, $args ),
				],
				[
					'name'        => 'heartbeat',
					'capability'  => Capabilities::READ,
					'description' => "Refresh this session's SSE slot TTL.",
					'args'        => [
						[ 'name' => 'slot', 'type' => 'int', 'required' => true ],
						[ 'name' => 'owner', 'type' => 'int', 'required' => true ],
					],
					'handler'     => static fn ( Command_Interpreter_Node $self, array $args ): array => self::cmd_heartbeat( $args ),
				],
				[
					'name'        => 'inspect',
					'capability'  => Capabilities::READ,
					'description' => 'Run one read-only interpreter command inside a live worker and answer its reply: `inspect <worker> <verb> [<arg>…] [--path=<node>]`.',
					'args'        => [
						[ 'name' => 'worker', 'type' => 'string', 'required' => true, 'description' => 'The worker, `<type>.p<n>`, as `wp nodes status` names it.' ],
						[ 'name' => 'verb', 'type' => 'string', 'required' => true, 'description' => 'The read-only base command to send, such as `ls`, `dump_node`, `stats`, `dmesg` or `uptime`.' ],
						[ 'name' => 'args', 'type' => 'string', 'required' => false, 'variadic' => true, 'description' => "That command's arguments." ],
						[ 'name' => 'path', 'type' => 'string', 'required' => false, 'description' => "A `<node>:config` inside the worker to address; none addresses the worker's interpreter." ],
					],
					'handler'     => static fn ( Workers_CI_Node $self, array $args, array $envelope = [] ): mixed => self::cmd_inspect( $self, $args ),
				],
			],
		] );
	}

}
