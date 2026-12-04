<?php
/**
 * Spawn Coordinator: lock paths, staleness, the shared spawn throttle, the HMAC
 * spawn token, the POST that carries it, and the reconcile of lock/ipc dirs the
 * active fleet no longer accounts for.
 *
 * Request-scope only. Nothing here takes a lock or runs a loop, which is what
 * lets the cold-start cron pass, the peer scan inside every worker, and the
 * topology-activation commands all share one coordinator.
 *
 * Some members answer to the name only obliquely, and stay by measure. The
 * spawn/stop pair is one unit: `kill_readers()` is `spawn_fleet()`'s inverse,
 * called from the same request scope over the same `base_dir` lock tree, and
 * splitting it would put half a lifecycle in each of two classes. The janitorial
 * pair (`reconcile_lock_dirs()`, `cleanup_orphan_ipc()`) is the same tree read
 * the other way — which dirs the active fleet no longer accounts for — and both
 * consume the staleness rules and the contained delete right here. Of the
 * directory utilities only `delete_directory_recursive` has callers outside this
 * class (`Log_Cleaner`, uninstall); `remove_stale_directory` and `is_within` are
 * its neighbours. A home of their own is defensible, but they are the jail guard
 * `uninstall-cleanup.php` pulls in by an explicit `require_once`, so moving them
 * buys a new file and a new dependency for the same code.
 *
 * @package Newspack_Nodes
 */

namespace Newspack_Nodes;

\defined( 'ABSPATH' ) || exit;

/**
 * An instance is scoped to one `base_dir`, and its only state is the in-memory
 * record of the POSTs this process fired — which is why
 * `Bootstrap::spawn_coordinator()` can hand out a fresh one per call.
 *
 * The static half needs no spawn key: the lock and IPC layout under a base
 * dir it is handed, the deploy hold, the spawn-token key, the conflict
 * description, and the contained delete.
 */
class Spawn_Coordinator {

	/**
	 * Recursion cap on the contained delete, so a pathological tree cannot
	 * exhaust the stack. Symlinks are a separate refusal, made at every node.
	 */
	public const MAX_DEPTH = 5;

	/** Partitions a topology may run: a row reader attaches each partition's file, and SQLite attaches at most 10. */
	public const MAX_PARTITIONS = 8;

	/** Min interval between spawns of one worker. */
	public const MIN_SPAWN_INTERVAL_S = 15;

	/** Logical name for the spawn-throttle window; Cache_Backend scopes it. */
	public const SPAWN_TS_CACHE_KEY = 'last_spawn:';

	/**
	 * Deploy hold: while set, every spawn path is refused so a plugin update can
	 * swap `includes/` with no worker running against the half-old directory.
	 * `Spawn_Controller::spawn()` is where the refusal lands, because it is the
	 * one gate every spawn crosses — a worker's own respawn included, and that
	 * one never consults this class. `spawn_each()` refuses before posting as
	 * well.
	 *
	 * An OPTION, not a file under base_dir: the point of the hold is to survive
	 * deactivate/remove/reinstall, and base_dir is operator storage a reinstall
	 * may well wipe (`/tmp/newspack-nodes` by default). A hold that evaporates
	 * halfway through the thing it protects is worse than no hold.
	 */
	public const HOLD_OPTION = 'newspack_nodes_hold';

	/**
	 * Seam over the `rmdir()` that ends each level of the contained delete.
	 * Tests reassign it to append a segment between the marker unlink and the
	 * `rmdir()`, the race a writer runs against a sweep, and so drive the
	 * marker restore with the real walk around it.
	 *
	 * Signature: `function ( string $dir ): bool`.
	 *
	 * @var (\Closure(string): bool)|null
	 */
	public static ?\Closure $rmdir = null;

	/** Runtime state root holding locks/ and ipc/, trailing slash trimmed. */
	protected string $base_dir;
	/** @var array<string,float> Key: "{type}|{partition}", value: timestamp. */
	protected array $last_spawn_time = [];

	/** HMAC key for the spawn token. Never a node argument — `dump_config` serializes those. */
	private string $nonce_salt;

	/**
	 * @param string      $base_dir   Runtime state root holding locks/ and ipc/.
	 * @param string|null $nonce_salt Spawn-HMAC key; omitted resolves the one production key.
	 */
	public function __construct( string $base_dir, ?string $nonce_salt = null ) {
		$this->base_dir   = \rtrim( $base_dir, '/' );
		$this->nonce_salt = $nonce_salt ?? self::spawn_key();
	}

	/**
	 * Reconcile every on-disk `*.lock.d` against the active fleet: a partition
	 * past its topology's count is removed if stale, then flagged to retire.
	 *
	 * Order matters — remove_stale_directory must run BEFORE request_restart_at,
	 * or the flag's fresh mtime blocks the removal. Nothing here is urgent: a
	 * surplus worker retires within one lifetime on its own, through
	 * `Spawn_Controller::validate_partition()`. Every surplus dir is offered its
	 * flag, and every refused write raises together after the last.
	 *
	 * @throws \Throwable Every flag write that failed, combined.
	 */
	public function reconcile_lock_dirs(): void {
		$active = [];
		foreach ( Bootstrap::expand_workers() as $worker ) {
			$active[ $worker['type'] ] = \max( $active[ $worker['type'] ] ?? 0, $worker['partition'] + 1 );
		}
		if ( empty( $active ) ) {
			return; // No known fleet: every dir would read as an orphan.
		}
		$this->reap_steal_scratch_dirs( self::locks_dir( $this->base_dir ) );
		$surplus = \array_filter(
			self::worker_lock_dirs( $this->base_dir ),
			static fn ( array $lock ): bool => $lock['partition'] >= ( $active[ $lock['type'] ] ?? 0 )
		);
		Worker_Should_Stop::raise(
			Worker_Should_Stop::attempt_each(
				\array_keys( $surplus ),
				function ( string $path ): void {
					$this->remove_stale_directory( $path, Lock_Node::STALE_TIMEOUT );
					if ( \is_dir( $path ) && ! \file_exists( $path . '/' . Lock_Node::RESTART_FLAG ) ) {
						Lock_Node::request_restart_at( $path );
					}
				}
			)
		);
	}

	/**
	 * Remove `$dir` when its newest child is older than `$stale_age_s`, symlink-safe
	 * and contained under base_dir.
	 *
	 * A directory yielding no readable child mtime survives, because without
	 * one its age is unknown — an empty lock dir is a mid-acquire one. A
	 * symlink or a plain file at `$dir` is unlinked outright rather than
	 * walked, so the recursion can never follow a link out of base_dir.
	 *
	 * @param string $dir          Candidate stale directory.
	 * @param int    $stale_age_s  Threshold in seconds.
	 * @throws \RuntimeException As `Core::dir_entries()`, when `$dir` will not list.
	 */
	public function remove_stale_directory( string $dir, int $stale_age_s ): void {
		// Symlink: unlink rather than recurse, so we can't escape base_dir.
		if ( \is_link( $dir ) ) {
			// phpcs:ignore WordPressVIPMinimum.Functions.RestrictedFunctions.file_ops_unlink -- substrate manages its own base_dir tree (default /tmp/newspack-nodes/); the VIP hosted-filesystem rule doesn't apply to a runtime's reserved directory.
			@\unlink( $dir );
			return;
		}
		if ( ! \is_dir( $dir ) ) {
			// phpcs:ignore WordPressVIPMinimum.Functions.RestrictedFunctions.file_ops_unlink -- see above.
			@\unlink( $dir );
			return;
		}

		$newest_mtime = 0;
		foreach ( Core::dir_entries( $dir ) as $child ) {
			if ( \is_link( $child ) ) {
				continue;
			}
			$mtime = @\filemtime( $child );
			if ( false !== $mtime && $mtime > $newest_mtime ) {
				$newest_mtime = $mtime;
			}
		}

		if ( $newest_mtime > 0 && ( \time() - $newest_mtime ) > $stale_age_s ) {
			self::delete_directory_recursive( $dir, $this->base_dir );
		}
	}

	/**
	 * Every worker lock dir under `{base}/locks/`, as
	 * `path => {id, type, partition}`.
	 *
	 * The `{type}.p{N}.lock.d` layout, read ONCE here beside the `lock_path()`
	 * that writes it. A second hand-written walk drifts to a narrower glob or a
	 * weaker regex, and then one pass retires a dir another pass never sees.
	 * Static, because listing locks needs no spawn key.
	 *
	 * @param string $base_dir Runtime state root holding `locks/`.
	 * @return array<string,array{id:string,type:string,partition:int}>
	 * @throws \RuntimeException As `Core::dir_entries()`, when `locks/` will not list.
	 */
	public static function worker_lock_dirs( string $base_dir ): array {
		$out = [];
		foreach ( Core::dir_entries( self::locks_dir( $base_dir ), '*.lock.d', only_dirs: true ) as $path ) {
			$id     = \basename( $path, '.lock.d' );
			$worker = CLI::parse_worker_id( $id );
			if ( null === $worker ) {
				continue; // No worker id — not a worker's lock.
			}
			$out[ $path ] = [ 'id' => $id, 'type' => $worker[0], 'partition' => $worker[1] ];
		}
		return $out;
	}

	/**
	 * Reap leaked `*.lock.d.stealing.*` scratch dirs from Lock_Node's atomic
	 * steal. A normal steal removes its scratch in two syscalls; a process killed
	 * in that window leaks one and nothing else reaps it. Only sweep dirs older
	 * than STALE_TIMEOUT — far beyond any in-flight steal — so a live takeover is
	 * never reaped out from under itself.
	 *
	 * @param string $locks_dir Absolute path to locks/.
	 * @throws \RuntimeException As `Core::dir_entries()`, when `locks/` will not list.
	 */
	private function reap_steal_scratch_dirs( string $locks_dir ): void {
		$cutoff = \time() - Lock_Node::STALE_TIMEOUT;
		foreach ( Core::dir_entries( $locks_dir, '*.lock.d.stealing.*', only_dirs: true ) as $path ) {
			\clearstatcache( true, $path );
			$mtime = @\filemtime( $path );
			if ( false === $mtime || $mtime > $cutoff ) {
				continue; // Unreadable or an in-flight steal — leave it.
			}
			self::delete_directory_recursive( $path, $this->base_dir );
		}
	}

	/**
	 * Spawn every active-fleet worker whose lock is missing or whose heartbeat
	 * has gone stale. The COLD-START pass: `Fleet_Node` runs the same scan from
	 * inside every live worker, so this only ever matters when every live worker is gone —
	 * which is exactly why it may not depend on one.
	 *
	 * @param float $now Pass clock.
	 * @return int Spawn POSTs fired.
	 */
	public function spawn_due_workers( float $now ): int {
		$workers = Bootstrap::expand_workers();
		$due     = \array_filter( $workers, fn ( array $worker ): bool => $this->worker_needs_spawn( $worker, $now ) );
		return $this->spawn_each( $due, 'spawn failed', $now );
	}

	/**
	 * True when `$worker` is due a spawn: no lock dir at all, or a lock whose
	 * heartbeat has aged past the descriptor's own stale timeout.
	 *
	 * The one exception is a cleanly ABSENT on-demand worker, which is asleep by
	 * design and reads as not due; the wake paths own its revival. A STALE lock
	 * spawns whatever the worker's kind, because a worker that died holding one
	 * crashed, and crash recovery is this scan's job.
	 *
	 * @param array<string,mixed> $worker Worker descriptor (type, partition, …).
	 * @param float               $now    Pass clock.
	 * @return bool True when this worker warrants a spawn POST.
	 */
	public function worker_needs_spawn( array $worker, float $now ): bool {
		$type      = Core::as_string( $worker['type'] );
		$partition = Core::as_int( $worker['partition'] );
		$stale     = Worker_Base::window_of( $worker, 'stale_timeout' );

		$dir = self::lock_path( $this->base_dir, $type, $partition );
		if ( ! \is_dir( $dir ) ) {
			// Clean absence is normal on-demand; a producer wakes it, not us.
			return 0 === Worker_Base::window_of( $worker, 'on_demand_idle' );
		}
		// A stale lock is a worker that died holding it — a crash either way.
		return Lock_Node::heartbeat_is_stale( $dir, (int) $now, $stale );
	}

	/**
	 * Wake every absent on-demand reader whose partition holds unread bytes.
	 *
	 * `wake_on_demand()` is driven by a write this process performed, so it only
	 * ever sees producers that went through `Partition_Node::fill()`. A producer
	 * outside the substrate — gyrobase appending to a segment in Perl — marks
	 * nothing, and `worker_needs_spawn()` deliberately declines to resurrect a
	 * cleanly-absent on-demand worker, so without this pass nothing brings that
	 * reader back at all. This is the fallback tier `wake_on_demand()` names.
	 *
	 * Backlog, not presence: a partition that exists but is drained must not wake
	 * anyone, or the minute pass quietly restores the resident fleet on-demand
	 * replaced. A live reader is skipped before its partition is ever read, and
	 * so is an ephemeral one, which keeps no cursor and so has no backlog to
	 * measure. A durable reader that has never checkpointed is behind by the
	 * whole partition, because it starts at the oldest segment: a topology
	 * activated for the first time has nothing else to wake it, and once woken
	 * it checkpoints, so the next pass measures it like any other.
	 *
	 * Spawns the SPECIFIC backlogged worker rather than delegating to
	 * `wake_on_demand()`, which wakes every absent reader of the directory: two
	 * ELN topologies tail the firehose, so a behind job-router would otherwise
	 * drag a drained request-builder up with it, every minute.
	 *
	 * A topology whose graph will not read tails nothing the sweep can name:
	 * every readable reader is woken first, and the failure raises after.
	 *
	 * @param float $now Clock, so one pass judges every worker alike.
	 * @return int Spawns posted.
	 * @throws \Throwable Every unreadable topology and spawn-loop failure, combined.
	 */
	public function wake_readers_with_backlog( float $now ): int {
		[ $map, $unreadable ] = Bootstrap::readable_wake_map();
		$behind               = [];
		foreach ( $map as $dir => $readers ) {
			foreach ( $readers as $worker ) {
				if ( ! $this->is_absent( $worker ) ) {
					continue;
				}
				// No durable cursor: no opinion, not "all of it is behind".
				$cursor = Core::as_string( $worker['offsetlog_dir'] ?? '' );
				if ( '' === $cursor ) {
					continue;
				}
				if ( 0 === Consumer_Node::lag_from_disk( $dir, $cursor )['bytes_behind'] ) {
					continue;
				}
				$behind[] = $worker;
			}
		}
		return $this->spawn_then_raise( $behind, 'backlog wake failed', $now, $unreadable );
	}

	/**
	 * The IPC channel of the worker `$worker_id` names; null when the id will
	 * not parse, or does not name a running or wakeable worker.
	 *
	 * THE resolution every door into a worker's IPC takes — an attached cli and
	 * a request-scope Partition mount — so none re-derives the lock test or the
	 * legs. `sleeping` says the worker holds no lock and is an on-demand worker
	 * `wake_channel()` brings up, so its IPC tree may not exist yet. Static, so
	 * resolving costs no spawn key; only a wake builds a coordinator.
	 *
	 * @param string $base_dir  Runtime state root holding `locks/` and `ipc/`.
	 * @param string $worker_id `{type}.p{N}`.
	 * @return array{id:string,type:string,partition:int,input:string,output:string,sleeping:bool}|null
	 */
	public static function worker_channel( string $base_dir, string $worker_id ): ?array {
		$worker = CLI::parse_worker_id( $worker_id );
		if ( null === $worker ) {
			return null;
		}
		[ $type, $partition ] = $worker;
		$sleeping             = ! \is_dir( self::lock_path( $base_dir, $type, $partition ) );
		if ( $sleeping && null === self::on_demand_worker( $type, $partition ) ) {
			return null;
		}
		return [
			'id'        => $worker_id,
			'type'      => $type,
			'partition' => $partition,
			'input'     => Worker_Base::ipc_dir( $base_dir, $type, $partition, Worker_Base::IPC_INPUT ),
			'output'    => Worker_Base::ipc_dir( $base_dir, $type, $partition, Worker_Base::IPC_OUTPUT ),
			'sleeping'  => $sleeping,
		];
	}

	/**
	 * Wake every absent on-demand worker owning $partition. Fire-and-forget.
	 *
	 * The counterpart to `worker_needs_spawn()` refusing to resurrect a cleanly
	 * absent on-demand worker: something has to bring it back, and WP-Cron at
	 * minute cadence is the fallback tier rather than the mechanism. A producer
	 * that just wrote work calls this.
	 *
	 * Only workers that TAIL `$dir` are woken — `Bootstrap::readable_wake_map()`
	 * resolves that off the TSL and caches it — so queueing a job cannot boot a
	 * firehose reader. The 15s throttle means a burst costs one spawn.
	 *
	 * A STALE lock is left alone: that worker crashed, and the ordinary spawn
	 * scan already owns crash recovery.
	 *
	 * An active topology whose graph will not read may tail `$dir` too, so its
	 * failure raises after the readable readers are woken.
	 *
	 * @param string $dir Resolved partition directory just written to.
	 * @param float  $now Clock, so one enqueue judges every worker alike.
	 * @return int Spawns posted.
	 * @throws \Throwable Every unreadable topology and spawn-loop failure, combined.
	 */
	public function wake_on_demand( string $dir, float $now ): int {
		$dir        = \rtrim( $dir, '/' );
		$unreadable = [];
		$readers    = $this->ipc_reader_of( $dir );
		if ( null === $readers ) {
			[ $map, $unreadable ] = Bootstrap::readable_wake_map();
			$readers              = $map[ $dir ] ?? [];
		}
		$absent = \array_filter( $readers, fn ( array $worker ): bool => $this->is_absent( $worker ) );
		return $this->spawn_then_raise( $absent, 'wake failed', $now, $unreadable );
	}

	/**
	 * `spawn_each()`, then raise what the caller could not read, combined with
	 * anything the spawn loop threw, so a failure never costs a readable
	 * worker its spawn.
	 *
	 * @param array<array-key,array<array-key,mixed>> $workers    Descriptors to spawn.
	 * @param string                                  $label      Failure-report verb.
	 * @param float                                   $now        Pass clock.
	 * @param array<array-key,\Throwable>             $unreadable What resolving the readers threw, by topology.
	 * @return int Spawn POSTs fired.
	 * @throws \Throwable The spawn loop's failure and $unreadable, combined.
	 */
	private function spawn_then_raise( array $workers, string $label, float $now, array $unreadable ): int {
		try {
			$posted = $this->spawn_each( $workers, $label, $now );
		} catch ( \Throwable $e ) {
			$posted     = 0;
			$unreadable = [ $e, ...$unreadable ];
		}
		Worker_Should_Stop::raise( $unreadable );
		return $posted;
	}

	/**
	 * `post_due()`, raising every configured topology that will not read once
	 * the POSTs are out.
	 *
	 * @param array<array-key,array<array-key,mixed>> $workers Descriptors to spawn (fleet or wake-map shape).
	 * @param string                                  $label   Failure-report verb, e.g. 'wake failed'.
	 * @param float                                   $now     Pass clock.
	 * @return int Spawn POSTs fired.
	 * @throws \Throwable Every configured topology that will not read, after the POSTs.
	 */
	public function spawn_each( array $workers, string $label, float $now ): int {
		[ $posted, $unreadable, $refused ] = $this->post_due( $workers, $now );
		self::report_refused( $label, $refused );
		Worker_Should_Stop::raise( $unreadable );
		return $posted;
	}

	/**
	 * True when `$worker` has no lock dir — absent, not merely stale. A
	 * STALE lock is a crash, and the ordinary spawn scan owns crash recovery.
	 *
	 * @param array<array-key,mixed> $worker Worker descriptor.
	 * @return bool True when the worker holds no lock dir.
	 */
	private function is_absent( array $worker ): bool {
		return ! \is_dir( self::lock_path(
			$this->base_dir,
			Core::as_string( $worker['type'] ),
			Core::as_int( $worker['partition'] )
		) );
	}

	/**
	 * The on-demand worker whose IPC tree `$dir` sits in, or null when it isn't
	 * one — the same rule as any other partition, resolved a shorter way.
	 *
	 * IPC needs no map entry because the PATH names its worker: this layout is
	 * the substrate's own (`Worker_Base::ipc_dir()` builds it), not a
	 * user-authored template, so reading an identity out of it assumes nothing
	 * about where a `{partition}` token sits in someone's TSL.
	 *
	 * @param string $dir Resolved partition directory.
	 * @return list<array<array-key,mixed>>|null Null when $dir is not under ipc/.
	 */
	private function ipc_reader_of( string $dir ): ?array {
		$prefix = $this->base_dir . '/ipc/';
		if ( ! \str_starts_with( $dir, $prefix ) ) {
			return null;
		}
		$worker = CLI::parse_worker_id( \explode( '/', \substr( $dir, \strlen( $prefix ) ) )[0] );
		$reader = null === $worker ? null : self::on_demand_worker( ...$worker );
		return null === $reader ? [] : [ $reader ];
	}

	/**
	 * The fleet's descriptor for on-demand worker `{type}.p{partition}`, or null
	 * when the active fleet runs no such on-demand worker.
	 *
	 * @param string $type      Worker type.
	 * @param int    $partition Partition number.
	 * @return array<array-key,mixed>|null Worker descriptor.
	 */
	private static function on_demand_worker( string $type, int $partition ): ?array {
		foreach ( Bootstrap::expand_workers() as $worker ) {
			if ( 0 !== Worker_Base::window_of( $worker, 'on_demand_idle' )
				&& $type === Core::as_string( $worker['type'] )
				&& $partition === Core::as_int( $worker['partition'] ) ) {
				return $worker;
			}
		}
		return null;
	}

	/**
	 * Reap ipc dirs for workers no longer in the fleet. A live worker's lock dir
	 * defers its own removal, so a worker mid-recycle keeps its IPC, and a dir
	 * whose name `CLI::parse_worker_id()` refuses does not belong to a worker
	 * and stays.
	 *
	 * @throws \RuntimeException As `Core::dir_entries()`, when `ipc/` will not list.
	 */
	public function cleanup_orphan_ipc(): void {
		$active = [];
		foreach ( Bootstrap::expand_workers() as $worker ) {
			$active[ CLI::worker_id( $worker['type'], $worker['partition'] ) ] = true;
		}
		foreach ( Core::dir_entries( "{$this->base_dir}/ipc", '*', only_dirs: true ) as $dir ) {
			$name   = \basename( $dir );
			$worker = CLI::parse_worker_id( $name );
			if ( isset( $active[ $name ] ) || null === $worker ) {
				continue;
			}
			if ( \is_dir( self::lock_path( $this->base_dir, ...$worker ) ) ) {
				continue; // A live worker still holds it.
			}
			self::delete_directory_recursive( $dir, $this->base_dir );
		}
	}

	/**
	 * Recursively delete a directory, depth-bounded and containment-checked under $base_path.
	 *
	 * @param string $path      Directory to delete.
	 * @param string $base_path Containment root (top-level call only).
	 * @param int    $max_depth Optional override of MAX_DEPTH for tests.
	 */
	public static function delete_directory_recursive( string $path, string $base_path, int $max_depth = self::MAX_DEPTH ): void {
		if ( ! self::is_within( $path, $base_path ) ) {
			return;
		}
		// Strict-proper-subpath: refuse equality so `$base/..` can't wipe base.
		$real_path = \realpath( $path );
		$real_base = \realpath( $base_path );
		if ( false === $real_path || false === $real_base
			|| \rtrim( $real_path, '/' ) === \rtrim( $real_base, '/' ) ) {
			return;
		}
		self::delete_directory_recursive_inner( $path, $max_depth, 0 );
	}

	/**
	 * The recursion itself: depth bound, plus a symlink refusal at every node.
	 * Containment is checked once by the public entry point, so this helper is
	 * private — reached with an already-vetted root and never from outside.
	 * Each read marker goes after every other entry, and stays while any of
	 * them stays; a marker unlinked is read first, and put back as it was when
	 * the dir still will not go, a writer having filled it in between, so a
	 * record left behind is never left ungated (ADR-39). A dir that will not
	 * list stays, with one rate-limited line naming it, because a caller as
	 * close to the lock as `Lock_Node`'s steal must not abort on it.
	 *
	 * @param string $path      Directory to walk.
	 * @param int    $max_depth Depth ceiling; a deeper node is left standing.
	 * @param int    $depth     Depth of $path, 0 at the vetted root.
	 * @return bool True when $path is gone.
	 */
	private static function delete_directory_recursive_inner( string $path, int $max_depth, int $depth ): bool {
		if ( $depth > $max_depth || \is_link( $path ) ) {
			return false;
		}
		if ( ! \is_dir( $path ) ) {
			return true;
		}
		try {
			$children = Core::dir_entries( $path );
		} catch ( \RuntimeException $e ) {
			Core::print_less_often( 'WARNING: Spawn_Coordinator: ' . Core::message_of( $e ) . '; it stays' );
			return false;
		}
		$markers = [];
		$stayed  = false;
		foreach ( $children as $child ) {
			if ( Log_Discovery::is_read_marker( \basename( $child ) ) ) {
				$markers[] = $child;
			} elseif ( \is_dir( $child ) && ! \is_link( $child ) ) {
				$stayed = ! self::delete_directory_recursive_inner( $child, $max_depth, $depth + 1 ) || $stayed;
			} elseif ( ! @\unlink( $child ) ) { // phpcs:ignore WordPressVIPMinimum.Functions.RestrictedFunctions.file_ops_unlink
				\clearstatcache( true, $child );
				$stayed = $stayed || \file_exists( $child );
			}
		}
		if ( $stayed ) {
			return false;
		}
		$held = [];
		foreach ( $markers as $marker ) {
			// phpcs:ignore WordPressVIPMinimum.Performance.FetchingRemoteData.FileGetContentsUnknown -- a marker on local disk.
			$text            = @\file_get_contents( $marker );
			$held[ $marker ] = \is_string( $text ) ? $text : Log_Discovery::UNREADABLE_GATE . "\n";
			// phpcs:ignore WordPressVIPMinimum.Functions.RestrictedFunctions.file_ops_unlink
			@\unlink( $marker );
		}
		// phpcs:ignore WordPressVIPMinimum.Functions.RestrictedFunctions.directory_rmdir
		$rmdir = self::$rmdir ?? static fn ( string $dir ): bool => @\rmdir( $dir );
		if ( $rmdir( $path ) ) {
			return true;
		}
		foreach ( $held as $marker => $text ) {
			Log_Discovery::write_marker( $marker, $text );
		}
		return false;
	}

	/**
	 * True if $path equals or is under $base_path after realpath; false if either won't resolve.
	 *
	 * @param string $path      Candidate path.
	 * @param string $base_path Containment root.
	 * @return bool True if $path is within $base_path.
	 */
	public static function is_within( string $path, string $base_path ): bool {
		$real_path = \realpath( $path );
		$real_base = \realpath( $base_path );
		if ( false === $real_path || false === $real_base ) {
			return false;
		}
		// Accept equality: containment predicate; callers reject it if needed.
		$real_base_trim = \rtrim( $real_base, '/' );
		if ( $real_path === $real_base_trim ) {
			return true;
		}
		return \strpos( $real_path, $real_base_trim . '/' ) === 0;
	}

	/**
	 * Spawn every partition of one fleet NOW, without waiting for a scan.
	 * Symmetric with kill_readers(); called from request scope on topology
	 * activation. The caller must already have added $name to the active set,
	 * or each worker's self-respawn is refused by Spawn_Controller.
	 *
	 * It raises only `$name`'s own read failure: a peer that will not read
	 * boots no worker to collide with, and doctor and status report it.
	 *
	 * @param string $name Topology / worker type.
	 * @return int Spawn POSTs requested — never a count of workers started.
	 * @throws \Throwable What reading `$name` itself threw, after the POSTs.
	 */
	public function spawn_fleet( string $name ): int {
		$fleet = \array_filter(
			Bootstrap::expand_workers(),
			static fn ( array $worker ): bool => $name === $worker['type']
		);
		[ $posted, $unreadable, $refused ] = $this->post_due( $fleet, (float) \time() );
		self::report_refused( 'fleet spawn failed', $refused );
		Worker_Should_Stop::raise( \array_intersect_key( $unreadable, [ $name => true ] ) );
		return $posted;
	}

	/**
	 * Report each spawn the endpoint refused, rate-limited per worker.
	 *
	 * @param string               $label   Failure-report verb, e.g. 'wake failed'.
	 * @param array<string,string> $refused What `post_due()` handed back, by worker id.
	 */
	private static function report_refused( string $label, array $refused ): void {
		foreach ( $refused as $id => $message ) {
			Core::print_less_often( "{$label} for {$id}: ", Core::terminal_safe( $message ) );
		}
	}

	/**
	 * The ONE spawn loop: drop what the shared throttle suppresses, refuse a
	 * subsite, a held fleet and a write-conflicting active set, resolve the
	 * endpoint and mint one token for the pass, then POST each survivor and
	 * record it locally.
	 *
	 * Every entry point differs only in the worker list it computes, which is its
	 * actual job. A hand-copied second loop drops the local record and re-posts
	 * what it just spawned, or swallows the transport error and reports a fleet
	 * that never came up.
	 *
	 * The refusal is a property of the SET, so it is judged over the configured
	 * active topologies rather than the workers handed in — a single fleet cannot
	 * see the peer it would collide with. Copied per caller it goes missing from
	 * the wake paths, which are the only ones that revive an on-demand worker at
	 * all.
	 *
	 * The throttle runs FIRST because the refusal reads the active set — the
	 * catalog and every configured `.tsl` — and `wake_on_demand()` is driven by
	 * a write: judged the other way round, every request that writes pays that
	 * read for the whole window.
	 *
	 * The throttle here is a cheap read that saves a POST; two processes can
	 * both pass it, and the endpoint's `admit_spawn()` lets one of them in.
	 *
	 * A configured topology that will not read — an unknown name, a broken
	 * include — is judged out of the set and handed back rather than raised: it
	 * cannot load, so it boots no worker to collide with, the readable fleets
	 * still come up, and each caller raises what concerns it — `spawn_each()`
	 * all of it, `spawn_fleet()` its own fleet's.
	 *
	 * Counts POSTS REQUESTED, not workers started: the endpoint records an accepted
	 * spawn only after control has returned here, which is why the local
	 * record cannot wait. A spawn the endpoint refused is handed back for the
	 * caller to report or raise; a throttled one is another process's.
	 *
	 * @param array<array-key,array<array-key,mixed>> $workers Descriptors to spawn (fleet or wake-map shape).
	 * @param float                                   $now     Pass clock.
	 * @return array{0: int, 1: array<array-key,\Throwable>, 2: array<string,string>} Spawn POSTs sent, each configured topology that will not read, and each refused spawn's message by worker id.
	 */
	private function post_due( array $workers, float $now ): array {
		$due = [];
		foreach ( $workers as $worker ) {
			$type      = Core::as_string( $worker['type'] );
			$partition = Core::as_int( $worker['partition'] );
			if ( ! $this->is_recently_spawned( $type, $partition, $now ) ) {
				$due[] = [ $type, $partition ];
			}
		}
		if ( [] === $due ) {
			return [ 0, [], [] ]; // Nothing to POST: don't pay for the conflict walk.
		}
		// The endpoint records neither refusal, so these pass every throttle.
		if ( ! Bootstrap::fleet_site() || self::hold() > 0 ) {
			return [ 0, [], [] ];
		}
		[ $readable, $unreadable ] = Bootstrap::active_topologies();
		$conflict                  = self::conflict_description( \array_keys( $readable ) );
		$spawn_url                 = \function_exists( 'rest_url' ) ? \rest_url( 'newspack-nodes/v1/workers/spawn' ) : '';
		$posted                    = 0;
		$refused                   = [];
		if ( '' !== $conflict ) {
			Core::print_less_often( 'refusing to spawn — topology write-conflict: ', $conflict );
		} elseif ( '' !== $spawn_url ) {
			$token = $this->generate_spawn_token( (int) $now );
			foreach ( $due as [ $type, $partition ] ) {
				$outcome = $this->post_spawn( $spawn_url, $type, $partition, $token );
				if ( Core::POST_FAILED === $outcome['outcome'] ) {
					$refused[ CLI::worker_id( $type, $partition ) ] = $outcome['message'];
				}
				$this->record_spawn_local( $type, $partition, $now );
			}
			$posted = \count( $due );
		}
		return [ $posted, $unreadable, $refused ];
	}

	/**
	 * Record a spawn POST in-memory only. The tick loop uses this: persisting
	 * here would take the slot `admit_spawn()` takes, and the endpoint would
	 * refuse the very POST this record announces.
	 *
	 * @param string $type      Worker type.
	 * @param int    $partition Partition number.
	 * @param float  $when      Pass clock.
	 */
	private function record_spawn_local( string $type, int $partition, float $when ): void {
		$this->last_spawn_time[ "{$type}|{$partition}" ] = $when;
	}

	/**
	 * Fire-and-forget spawn POST. Returns the outcome rather than reporting
	 * it, so the caller names the pass a refusal belongs to.
	 *
	 * @param string $spawn_url Fully-qualified spawn endpoint URL.
	 * @param string $type      Worker type.
	 * @param int    $partition Partition number.
	 * @param string $token     Current HMAC spawn token.
	 * @return array{outcome:string,message:string} What `Core::fire_and_forget_post()` answered.
	 */
	private function post_spawn( string $spawn_url, string $type, int $partition, string $token ): array {
		return Core::fire_and_forget_post( $spawn_url, [
			'type'      => $type,
			'partition' => $partition,
			'nonce'     => $token,
		], 'coordinator' );
	}

	/**
	 * HMAC spawn token for $now's 10s window. Per-site, never logged.
	 *
	 * @param int $now Unix time selecting the window.
	 * @return string Token the spawn endpoint accepts as its `nonce`.
	 */
	public function generate_spawn_token( int $now ): string {
		return Internal_Request_Token::generate( Internal_Request_Token::PURPOSE_SPAWN, $now, $this->nonce_salt );
	}

	/**
	 * Describe the write-conflicts in a topology set, or '' when it is safe to
	 * spawn. Two topologies writing one partition log corrupt it, so the spawn
	 * loop refuses the whole set — better no workers than two fleets. Activation
	 * consults the same analyzer to refuse persisting one in the first place.
	 *
	 * @param list<string> $types Topology names.
	 * @return string Human-readable conflict list, or '' when there is none.
	 */
	public static function conflict_description( array $types ): string {
		$conflicts = Topology_Analyzer::find_conflicts( $types );
		return empty( $conflicts ) ? '' : Topology_Analyzer::describe_conflicts( $conflicts );
	}

	/** Unix time the deploy hold was placed, or 0 when the fleet is free to spawn. */
	public static function hold(): int {
		return \function_exists( 'get_option' ) ? Core::as_int( \get_option( self::HOLD_OPTION, 0 ) ) : 0;
	}

	/**
	 * Admit a spawn of `{type}.p{partition}`, or refuse one inside the throttle
	 * window. The spawn endpoint calls this — the one gate every spawn crosses —
	 * so self-respawns, peer scans and the cron pass share one cross-process
	 * window. In the shared tier the admission is one atomic `add()` of the
	 * slot's key, so of concurrent spawns exactly one is admitted; a tier that
	 * can neither add nor say who holds the slot admits, and with no shared
	 * tier the transient is checked, then set.
	 *
	 * The key lives a second past the window, because memcached expires in
	 * whole seconds and a key stored for exactly the window can lapse early.
	 *
	 * @param string $type      Worker type.
	 * @param int    $partition Partition number.
	 * @param float  $now       Time the endpoint judges the spawn at.
	 * @return bool True when this spawn may run.
	 */
	public function admit_spawn( string $type, int $partition, float $now ): bool {
		$key       = "{$type}|{$partition}";
		$cache_key = Cache_Backend::site_key( self::SPAWN_TS_CACHE_KEY . $key );
		$ttl       = self::MIN_SPAWN_INTERVAL_S + 1;
		$backend   = Cache_Backend::shared_first();
		if ( null !== $backend ) {
			$admitted = $backend->add( $cache_key, (int) $now, $ttl )
				|| Cache_Backend::READ_HIT !== $backend->read( $cache_key )['status'];
		} else {
			$admitted = ! $this->is_recently_spawned( $type, $partition, $now );
			if ( $admitted && \function_exists( 'set_transient' ) ) {
				\set_transient( $cache_key, (int) $now, $ttl );
			}
		}
		if ( $admitted ) {
			$this->last_spawn_time[ $key ] = $now;
		}
		return $admitted;
	}

	/**
	 * True while `{type}.p{partition}` sits inside the shared throttle window.
	 *
	 * @param string $type      Worker type.
	 * @param int    $partition Partition number.
	 * @param float  $now       Pass clock.
	 * @return bool True while another spawn is still suppressed.
	 */
	public function is_recently_spawned( string $type, int $partition, float $now ): bool {
		$key  = "{$type}|{$partition}";
		// In-memory has priority (current process owns the truth).
		if ( isset( $this->last_spawn_time[ $key ] ) ) {
			return ( $now - $this->last_spawn_time[ $key ] ) < self::MIN_SPAWN_INTERVAL_S;
		}
		// Else consult cross-process state: cron-backstop + self-respawn.
		$persisted = $this->load_spawn_ts( $key );
		if ( null !== $persisted ) {
			$this->last_spawn_time[ $key ] = $persisted;
			return ( $now - $persisted ) < self::MIN_SPAWN_INTERVAL_S;
		}
		return false;
	}

	/**
	 * Load a persisted spawn timestamp; null if absent. Reads the same single
	 * tier admit_spawn wrote — a throttle window must never straddle tiers.
	 *
	 * @param string $key `{type}|{partition}`.
	 * @return float|null Recorded timestamp, or null when the tiers do not hold
	 *                    one.
	 */
	protected function load_spawn_ts( string $key ): ?float {
		$cache_key = Cache_Backend::site_key( self::SPAWN_TS_CACHE_KEY . $key );

		$backend = Cache_Backend::shared_first();
		if ( null !== $backend ) {
			$value = $backend->get( $cache_key );
			return \is_scalar( $value ) && false !== $value ? (float) $value : null;
		}
		if ( \function_exists( 'get_transient' ) ) {
			$value = \get_transient( $cache_key );
			if ( false !== $value && \is_scalar( $value ) ) {
				return (float) $value;
			}
		}
		return null;
	}

	/**
	 * Raise a restart flag on every live partition of each named group; plugins
	 * call this on deactivation. It spawns nothing and takes no lock — each
	 * worker reads its own flag on the next drain iteration and exits.
	 *
	 * A type no longer in the fleet has no partition count to consult, so it is
	 * swept across the full MAX_PARTITIONS range.
	 *
	 * Every live partition is offered its flag, and every refused write raises
	 * together after the last.
	 *
	 * @param string[] $groups Group names to kill.
	 * @throws \Throwable Every flag write that failed, combined.
	 */
	public function kill_readers( array $groups ): void {
		$counts = [];
		foreach ( Bootstrap::expand_workers() as $w ) {
			$counts[ $w['type'] ] = \max( $counts[ $w['type'] ] ?? 0, $w['partition'] + 1 );
		}
		$workers = [];
		foreach ( $groups as $name ) {
			$count = \min( self::MAX_PARTITIONS, \max( 1, $counts[ $name ] ?? self::MAX_PARTITIONS ) );
			for ( $p = 0; $p < $count; $p++ ) {
				$workers[] = [ $name, $p ];
			}
		}
		// Restart channel; force_release would read as a steal.
		self::signal_workers( $this->base_dir, $workers, Lock_Node::request_restart_at( ... ) );
	}

	/**
	 * Offer each worker's lock dir a signal, whatever an earlier dir refused,
	 * then raise every refusal together. THE fan-out behind `kill_readers()`,
	 * `CLI::restart_workers()` and `Restart_Planner`'s restart and reload
	 * signals: a lock dir that does not exist holds no worker and takes none.
	 *
	 * @param string                      $base_dir Runtime state root holding `locks/`.
	 * @param list<array{0:string,1:int}> $workers  `[ type, partition ]` pairs.
	 * @param callable(string):bool       $signal   Per-lock-dir write, e.g. `Lock_Node::request_restart_at()`.
	 * @return int Flags written.
	 * @throws \Throwable Every refused or failed write, combined.
	 */
	public static function signal_workers( string $base_dir, array $workers, callable $signal ): int {
		$written = 0;
		Worker_Should_Stop::raise(
			Worker_Should_Stop::attempt_each(
				$workers,
				static function ( array $worker ) use ( $base_dir, $signal, &$written ): void {
					$written += (int) $signal( self::lock_path( $base_dir, ...$worker ) );
				}
			)
		);
		return $written;
	}

	/**
	 * The lock directory one worker acquires. THE writer of the
	 * `{base}/locks/{type}.p{N}.lock.d` layout `worker_lock_dirs()` reads back.
	 *
	 * @param string $base_dir  Runtime state root, as `Worker_Base::ipc_dir()` takes it.
	 * @param string $type      Worker type.
	 * @param int    $partition Partition number.
	 * @return string Absolute path, which need not exist.
	 */
	public static function lock_path( string $base_dir, string $type, int $partition ): string {
		return self::locks_dir( $base_dir ) . '/' . CLI::worker_id( $type, $partition ) . '.lock.d';
	}

	/**
	 * The `locks/` directory of a runtime tree. THE writer of that name, so a
	 * caller never joins it by hand.
	 *
	 * @param string $base_dir Runtime state root.
	 * @return string Absolute path, which need not exist.
	 */
	public static function locks_dir( string $base_dir ): string {
		return \rtrim( $base_dir, '/' ) . '/locks';
	}

	/**
	 * Wake the worker a `worker_channel()` names when it sleeps; a live one
	 * costs nothing. A door calls it once whatever it mounts is in place, so
	 * a refused wake raises with what the door wrote still standing.
	 *
	 * A spawn the endpoint refuses raises its refusal, so the door that asked —
	 * a `/command` request, an attached cli — answers it; a throttled one is
	 * another process starting the worker, and raises nothing.
	 *
	 * @param string                                                                       $base_dir Runtime state root.
	 * @param array{id:string,type:string,partition:int,input:string,output:string,sleeping:bool} $channel  What `worker_channel()` resolved.
	 * @param float                                                                        $now      Clock the wake judges the throttle by.
	 * @throws \Throwable The endpoint's refusal, and any unreadable topology, combined.
	 */
	public static function wake_channel( string $base_dir, array $channel, float $now ): void {
		if ( ! $channel['sleeping'] ) {
			return;
		}
		[ , $unreadable, $refused ] = ( new self( $base_dir ) )->post_due( [ $channel ], $now );
		$raised                     = [];
		foreach ( $refused as $id => $message ) {
			$raised[] = new \RuntimeException( \esc_html( "wake failed for {$id}: {$message}" ) );
		}
		Worker_Should_Stop::raise( [ ...$raised, ...\array_values( $unreadable ) ] );
	}

	/**
	 * The spawn-token HMAC key: `wp_salt('nonce')` run through one purpose-bound
	 * derivation rather than used raw.
	 *
	 * The raw nonce salt forges every WordPress nonce on the site. This key
	 * forges spawn tokens and nothing else, which is what makes it safe to hand
	 * to a process outside PHP — nuclear-gyrobase exports it to the Perl engine
	 * so a render can ring the doorbell for a job it just queued.
	 *
	 * @return string Purpose-bound HMAC key, stable for the life of the salt.
	 */
	public static function spawn_key(): string {
		return \hash_hmac( 'sha256', 'newspack_nodes_spawn_key', \wp_salt( 'nonce' ) );
	}

	/**
	 * Place the deploy hold, stamped so `doctor` can report how long it has stood.
	 *
	 * @param int $when Unix time the hold begins.
	 */
	public static function set_hold( int $when ): void {
		\update_option( self::HOLD_OPTION, $when, false );
	}

	/**
	 * Lift the deploy hold; `wp nodes start` calls it, then spawns the fleet.
	 *
	 * The row is kept at 0 rather than deleted, because a worker's stale
	 * `notoptions` written back to a shared cache would otherwise hide the next hold.
	 */
	public static function clear_hold(): void {
		\update_option( self::HOLD_OPTION, 0, false );
	}

	/**
	 * Validate against the current AND previous window — don't tighten, that
	 * straddle is deliberate.
	 *
	 * @param string $token Token carried by the spawn request.
	 * @param int    $now   Unix time selecting the current window.
	 * @return bool True when the token matches either window.
	 */
	public function validate_spawn_token( string $token, int $now ): bool {
		return Internal_Request_Token::validate( Internal_Request_Token::PURPOSE_SPAWN, $token, $now, $this->nonce_salt );
	}
}
