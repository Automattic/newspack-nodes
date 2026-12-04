<?php
/**
 * Log_Cleaner: the GC for undeclared dirs under `logs/` and `offsets/`, and
 * for undeclared Table files under `tables/`.
 *
 * Sweeps the first level of both against a config-declared set (topology .tsl
 * declarations + PHP-registered producers, both stating their own layout as a
 * path template). The declared set is built by substituting the partition
 * token — `{partition}`, wherever it sits in a declared path —
 * over 0..N-1, so there is no `.p{N}` regex and no layout this class spells
 * itself. A Table partition's SQLite files go with their database when the
 * declared sets do not name its stem; `Table_Node` names the files.
 *
 * Liveness-free: it reads no worker lock, lock dir, ipc dir or live-worker
 * descriptor. A dir survives because config declares it, never because a
 * process holds it. Worker lifecycle belongs elsewhere: `Fleet_Node` revives
 * peers, and `Spawn_Coordinator` reconciles lock dirs and reaps orphan ipc.
 *
 * @package Newspack_Nodes
 */

namespace Newspack_Nodes;

\defined( 'ABSPATH' ) || exit;

/**
 * Builds the declared set, then deletes the first-level data dirs and the
 * Table files missing from it. `Bootstrap::reconcile_fleet()` sweeps on the
 * minute WP-Cron pass and `wp nodes gc` sweeps on demand, while `Workers_CI_Node` builds both the
 * dashboard log catalog and its `dump_cleanup` diagnostic from the same
 * declared set — so what the dashboard lists and what the GC spares cannot
 * drift.
 *
 * Deletion is irreversible and a skipped sweep costs only disk, so every
 * degraded input fails CLOSED: a declared set that cannot be built completely
 * skips its sweep, rather than being swept against a partial set in which
 * live dirs read as orphans. An active topology that will not read, and a
 * producer template declaring no dir, refuse the sweep out loud, raising
 * their failures before any delete.
 */
class Log_Cleaner {

	/** Seconds of quiet (newest inner mtime) that spare an undeclared dir or Table. */
	public const DELETE_GRACE_S = 3600;

	/**
	 * Remove first-level `logs/*` + `offsets/*` dirs, and `tables/*` SQLite
	 * files, not in the config-declared set.
	 *
	 * `null` is `declared_dirs()`'s fail-closed sentinel for a set it could not
	 * build completely, and sweeping against a partial set deletes live dirs, so
	 * neither dir bucket is swept on it. Every degraded input returns it, which is
	 * what makes EMPTY mean something different: the set built cleanly and
	 * nothing declared anything.
	 *
	 * The offset sweep therefore runs on an empty set. Offsetlogs are declared by
	 * topologies alone, so empty means every topology is inactive, so every
	 * consumer has stopped — the one moment a cursor is certainly reclaimable.
	 * Skipping it left a fleet with everything deactivated unable to reclaim an
	 * offset at all, however long it sat. The Table sweep runs on an empty set
	 * for the same reason: only a topology declares a SQLite Table, beside this
	 * install's command-session store.
	 *
	 * The log sweep does not, and the asymmetry is the point: log dirs are also
	 * declared from PHP through `newspack_nodes/registered_log_producers`, and an
	 * empty log set can mean that filter has not run yet rather than that nothing
	 * writes. Sweeping then would delete a live firehose, and `settings.p0` with
	 * it — it is seeded onto a non-empty set only.
	 *
	 * @param string $base_dir Base data directory.
	 * @param int    $grace    Seconds of quiet an undeclared dir or Table needs
	 *                         before it is swept; 0 sweeps it however recently
	 *                         it was written.
	 * @return array<int,string> Paths of the dirs and Table databases removed; a
	 *                           delete that leaves one standing is omitted.
	 * @throws \Throwable Before any delete, when the config or the topology
	 *                    catalog will not load, an active topology will not read,
	 *                    or a producer template declares no dir; and at the
	 *                    first dir that will not list, sparing it and every
	 *                    dir the sweep has not reached.
	 */
	public static function cleanup_orphan_partitions( string $base_dir, int $grace = self::DELETE_GRACE_S ): array {
		$base_dir = \rtrim( $base_dir, '/' );
		$deleted  = [];

		$declared = self::sweep_set();

		// Each bucket's KEYS are the declared dir names to keep (membership).
		if ( null !== $declared['logs'] && ! empty( $declared['logs'] ) ) {
			self::sweep( Log_Discovery::root( $base_dir, 'logs' ), $declared['logs'], $base_dir, $deleted, $grace );
		}

		if ( null !== $declared['offsets'] ) {
			self::sweep( Log_Discovery::root( $base_dir, 'offsets' ), $declared['offsets'], $base_dir, $deleted, $grace );
		}

		self::sweep_tables( $base_dir, $declared['tables'], $deleted, $grace );

		return $deleted;
	}

	/**
	 * Delete every Table partition's SQLite files under `$base_dir` whose stem
	 * is not in `$declared`, once the newest of them has been quiet `$grace`
	 * seconds: its `-wal` and `-shm` first and the database last, so a failed
	 * unlink never strands a journal a later database of that name would replay.
	 * The first failure stops that database's delete, with a rate-limited line.
	 *
	 * @param string            $base_dir Base data directory.
	 * @param array<string,int> $declared Declared stem => partition.
	 * @param array<int,string> $deleted  Accumulator, appended a database once it is gone.
	 * @param int               $grace    Required seconds of quiet; 0 disables the wait.
	 * @throws \RuntimeException As `Table_Node::files_in()`.
	 */
	private static function sweep_tables( string $base_dir, array $declared, array &$deleted, int $grace ): void {
		foreach ( Table_Node::files_in( $base_dir ) as $db ) {
			if ( isset( $declared[ \basename( $db, '.sqlite' ) ] ) ) {
				continue;
			}
			$files = Sqlite_Arm::file_sizes( $db );
			if ( $grace > 0 && \time() - \max( [ 0, ...\array_column( $files, 'mtime' ) ] ) < $grace ) {
				continue;
			}
			foreach ( \array_reverse( \array_keys( $files ) ) as $file ) {
				// phpcs:ignore WordPressVIPMinimum.Functions.RestrictedFunctions.file_ops_unlink
				if ( ! @\unlink( $file ) && \file_exists( $file ) ) {
					Core::print_less_often( "WARNING: Log_Cleaner: could not delete {$file}; its Table stays" );
					continue 2;
				}
			}
			$deleted[] = $db;
		}
	}

	/**
	 * Delete every first-level dir under `$dir` whose basename is not in `$declared`.
	 *
	 * Keeping is set-membership on the concrete dir names the resolver produced,
	 * so this method spells no layout of its own. `GLOB_ONLYDIR` skips files,
	 * which is what spares a Log's flat `{file}.{seg}` segments — they sit at the
	 * first level as files, not dirs.
	 *
	 * @param string             $dir      Directory to sweep (e.g. `{base}/logs`).
	 * @param array<string,int>  $declared `name => partition` map; membership is by KEY.
	 * @param string             $base_dir Jail root for delete_directory_recursive.
	 * @param array<int,string>  $deleted  Accumulator, appended in place when a dir is gone.
	 * @param int                $grace    Required seconds of quiet; 0 disables the wait.
	 * @throws \RuntimeException As `Core::dir_entries()`, when `$dir` or an undeclared dir under it will not list.
	 */
	private static function sweep( string $dir, array $declared, string $base_dir, array &$deleted, int $grace ): void {
		foreach ( Core::dir_entries( $dir, '*', only_dirs: true ) as $path ) {
			if ( isset( $declared[ \basename( $path ) ] ) ) {
				continue;
			}
			// Grace: a recently-written dir is never a true orphan (deploys).
			if ( $grace > 0 && \time() - self::newest_mtime( $path ) < $grace ) {
				continue;
			}
			Spawn_Coordinator::delete_directory_recursive( $path, $base_dir );
			if ( ! \is_dir( $path ) ) {
				$deleted[] = $path;
			}
		}
	}

	/**
	 * Newest mtime across a dir and its first-level entries. Appends touch
	 * segment FILES (not the dir), so the dir mtime alone under-reports life.
	 * The walk stops at the first level, so a nested layout appending below it
	 * reads as quiet and its grace can expire while it is still being written.
	 *
	 * @param string $path Directory to stat.
	 * @return int Unix timestamp; 0 when neither the dir nor an entry stats.
	 * @throws \RuntimeException As `Core::dir_entries()`, when `$path` will not list.
	 */
	private static function newest_mtime( string $path ): int {
		$newest = (int) @\filemtime( $path );
		foreach ( Core::dir_entries( $path, '*' ) as $entry ) {
			$newest = \max( $newest, (int) @\filemtime( $entry ) );
		}
		return $newest;
	}

	/**
	 * The names the log sweep keeps, as a plain list: every ACTIVE topology's
	 * resolved first-level log dirs (`Topology_Analyzer::resolved_resource_dirs`)
	 * expanded over that topology's SPAWN-aligned partition count
	 * (`Bootstrap::partitions_of`), unioned with each PHP-registered producer
	 * template (`newspack_nodes/registered_log_producers`) expanded the same way
	 * over the global config num_partitions, plus the settings log. The
	 * `dump_cleanup` diagnostic diffs it against what is on disk to name the
	 * orphans, so it raises what refuses the sweep, and a degraded declared set
	 * yields `[]` — nothing declared rather than a partial truth.
	 *
	 * @return array<int,string>
	 * @throws \Throwable When the config or the topology catalog will not load, an active topology will not read, or a producer template declares no dir.
	 */
	public static function declared_log_dirs(): array {
		return \array_keys( self::sweep_set()['logs'] ?? [] );
	}

	/**
	 * `declared_dirs()` for a caller acting on the set as the sweep does: every
	 * unreadable topology and refused producer raises, combined, because each
	 * leaves live dirs out of it.
	 *
	 * @return array{logs: array<string,int>|null, offsets: array<string,int>|null, tables: array<string,int>, unreadable: array<array-key,\Throwable>, refused: array<string,\RuntimeException>}
	 * @throws \Throwable When the config or the topology catalog will not load, an active topology will not read, or a producer template declares no dir.
	 */
	private static function sweep_set(): array {
		$declared = self::declared_dirs( ...Bootstrap::active_topologies() );
		Worker_Should_Stop::raise( [ ...\array_values( $declared['unreadable'] ), ...\array_values( $declared['refused'] ) ] );
		return $declared;
	}

	/**
	 * The declared LOG set of every READABLE active topology, as the `concrete
	 * dir name => enumerated partition index` map — the partition comes from the
	 * resolver's enumeration loop, never parsed out of a name. The dashboard
	 * catalog stamps each log entry with this real partition so it joins `logs[]`
	 * to `consumers[]` on `${name}#${partition}`; a hardcoded 0 there would meet
	 * the consumer rows on partition 0 alone. It deletes nothing, so an
	 * unreadable topology costs only its own logs, which `dump_graph` names in
	 * its `unreadable` row, and a producer template declaring no dir costs only
	 * its own, coming back beside the map for `dump_graph` to name. A degraded
	 * declared set yields `[]`.
	 *
	 * @param array<array-key,array<array-key,mixed>> $readable The readable active topologies, `Bootstrap::active_topologies()[0]`.
	 * @return array{0: array<string,int>, 1: array<string,\RuntimeException>} The map, then producer template => refusal.
	 * @throws \RuntimeException When the config will not load.
	 */
	public static function declared_log_partitions( array $readable ): array {
		$declared = self::declared_dirs( $readable, [] );
		return [ $declared['logs'] ?? [], $declared['refused'] ];
	}

	/**
	 * Single-pass declared-set collector. Resolves each config ROOT once and loops
	 * the operator's READABLE active topologies (`Bootstrap::active_topologies()`
	 * — the set the fleet spawns from, less what will not read, which the
	 * caller read and hands in) once, filling
	 * every bucket UNIFORMLY. Driving
	 * retention off the active set rather than the on-disk `.tsl` glob means a
	 * superseded-but-shipped topology's logs, offsetlogs and SQLite Tables are reclaimed once it's
	 * deactivated — down to the last one, since the offset sweep runs on an empty
	 * set too; every live worker's dirs are safe, because anything spawning is
	 * by definition in the active set. The log bucket additionally unions the
	 * PHP-registered producer templates (firehose / jobintake / … × clamped config
	 * num_partitions) and the settings log — dirs written from PHP rather than
	 * from a worker's node graph, which a topology need not declare.
	 *
	 * A `null` bucket is the fail-closed sentinel the caller MUST skip its sweep
	 * on. An unresolvable config root nulls its own bucket, which a path never
	 * resolves under and which therefore comes back empty anyway. `unreadable`
	 * names each active topology that neither resolves nor reads, and `refused`
	 * each producer template declaring no dir under the logs root: their dirs
	 * are missing from the buckets, the shape that deletes data, so a sweeping
	 * caller MUST raise both before any delete.
	 *
	 * Each non-null dir bucket is a `concrete dir name => enumerated partition
	 * index` map (the partition comes from the resolver's enumeration loop, never
	 * parsed out of a name); the whitelisted settings log is partition 0. The
	 * `tables` bucket maps each declared SQLite Table partition's file stem the
	 * same way, with this install's command-session store's whatever
	 * `sessions_backend` reads, and is never null.
	 *
	 * @param array<array-key,array<array-key,mixed>> $readable   Readable active topology => its entry.
	 * @param array<array-key,\Throwable>             $unreadable Active topology => what it threw.
	 * @return array{logs: array<string,int>|null, offsets: array<string,int>|null, tables: array<string,int>, unreadable: array<array-key,\Throwable>, refused: array<string,\RuntimeException>}
	 * @throws \RuntimeException When `Config::value()` rejects a key, or the
	 *                           install cannot be identified.
	 */
	private static function declared_dirs( array $readable, array $unreadable ): array {
		$logs_root    = Core::resolve_config_token( 'config', 'logs_dir' );
		$offsets_root = Core::resolve_config_token( 'config', 'offsets_dir' );

		$logs    = [];
		$offsets = [];
		$tables  = [];
		$refused = [];

		foreach ( $readable as $name => $entry ) {
			$resolved = Topology_Analyzer::resolved_resource_dirs( $name, Bootstrap::partitions_of( $entry ) );
			foreach ( $resolved['logs'] as $dir => $partition ) {
				$logs[ $dir ] ??= $partition;
			}
			foreach ( $resolved['offsets'] as $dir => $partition ) {
				$offsets[ $dir ] ??= $partition;
			}
			foreach ( $resolved['tables'] as $stem => $partition ) {
				$tables[ $stem ] ??= $partition;
			}
		}
		// Kept whatever the backend reads: an idle store costs a few pages.
		$tables[ Table_Node::stem( Command_Auth::session_store(), 0 ) ] ??= 0;

		if ( '' !== $logs_root ) {
			[ $producers, $refused ] = self::producer_log_dirs();
			foreach ( $producers as $dir => $partition ) {
				$logs[ $dir ] ??= $partition;
			}
			// settings.p0 has no write_set entry; never seed an empty bucket.
			if ( ! empty( $logs ) ) {
				$logs[ Settings_Event_Writer::SETTINGS_LOG_DIR ] ??= 0;
			}
		}

		return [
			'logs'       => '' === $logs_root ? null : $logs,
			'offsets'    => '' === $offsets_root ? null : $offsets,
			'tables'     => $tables,
			'unreadable' => $unreadable,
			'refused'    => $refused,
		];
	}

	/**
	 * Concrete log dir names for the PHP producers, feeding the log bucket of
	 * `declared_dirs()`. Each registered value is a PATH TEMPLATE in the same
	 * vocabulary a `.tsl` write_set entry uses
	 * (`<config:logs_dir>/firehose.p{partition}`), expanded over the clamped
	 * global config num_partitions through the one shared resolver and reduced to
	 * its first-level dir — so a producer owns its own layout and the token may
	 * sit anywhere, exactly as `Topology_Analyzer::resolved_resource_dirs` treats
	 * a declared topology. A template carrying no partition token collapses to one
	 * dir: `alerts.p0` is pinned across the fleet on purpose.
	 *
	 * A registered template that does not land under a logs dir anywhere across
	 * the whole partition range declares nothing, so that producer's live dirs
	 * are NOT in any declared set while a topology keeps the set non-empty — and the
	 * sweep would delete them. It comes back refused, keyed by template, for
	 * the sweep to raise and the catalog to name.
	 *
	 * @return array{0: array<string,int>, 1: array<string,\RuntimeException>} `concrete dir name => enumerated partition index`, then template => refusal.
	 * @throws \RuntimeException When the `num_partitions` config read fails.
	 */
	private static function producer_log_dirs(): array {
		$root    = Core::resolve_config_token( 'config', 'logs_dir' );
		$cfg_np  = self::config_num_partitions();
		$dirs    = [];
		$refused = [];
		foreach ( self::registered_producers() as $template ) {
			$produced = false;
			for ( $p = 0; $p < $cfg_np; $p++ ) {
				$first = Core::first_level_dir( Core::resolve_partition_template( $template, $p ), $root );
				if ( '' === $first ) {
					continue;
				}
				$produced       = true;
				$dirs[ $first ] ??= $p;
			}
			if ( ! $produced ) {
				$refused[ $template ] = new \RuntimeException( \esc_html( "log producer {$template} declares no dir under the logs root {$root}" ) );
			}
		}
		return [ $dirs, $refused ];
	}

	/**
	 * Non-empty string producer path templates from the registration filter,
	 * deduplicated: two plugins registering one template declare one dir.
	 *
	 * @return array<int,string>
	 */
	private static function registered_producers(): array {
		$producers = \apply_filters( 'newspack_nodes/registered_log_producers', [] );
		if ( ! \is_array( $producers ) ) {
			return [];
		}
		$out = [];
		foreach ( $producers as $producer ) {
			if ( \is_string( $producer ) && '' !== $producer ) {
				$out[ $producer ] = true;
			}
		}
		return \array_keys( $out );
	}

	/** Bootstrap's clamped global num_partitions, so every producer expands the same range. */
	private static function config_num_partitions(): int {
		return Bootstrap::global_num_partitions();
	}
}
