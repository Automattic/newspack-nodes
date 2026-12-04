<?php
/**
 * CLI: worker discovery, consumer position, restart flags and attached-cli IPC
 * paths for the `wp nodes` subcommands and the dashboard that mirrors them.
 *
 * Every instance method works one runtime tree on disk — lock dirs for worker
 * liveness, the topicprobe log for consumer position, offsetlogs and segment
 * sizes when that log has gone stale. The measurements live here rather than in
 * the command classes so `Workers_CI` serves the dashboard the same rows
 * `wp nodes status` prints, because two independent readers of one tree drift
 * apart.
 *
 * @package Newspack_Nodes
 */

namespace Newspack_Nodes;

\defined( 'ABSPATH' ) || exit;

/**
 * An instance is scoped to ONE base directory, and every path it builds hangs
 * off that. The public statics — the uid seam, the root refusal, worker-id
 * spelling and parsing, flag parsing, byte and duration formatting — need no
 * tree and are callable from request scope.
 */
class CLI {

	/** Every word `worker_states()` answers for a slot of an active topology, the order a roll-up reports them in. */
	public const WORKER_STATES = [ 'live', 'stale', 'held', 'idle', 'down' ];

	/**
	 * Bytes of the newest topicprobe segment `read_probe_frames()` scans: 512
	 * KiB, which at the ~18 KB an 8-worker fleet's sweep writes is about seven
	 * minutes of sweeps, against a staleness bound of 30 seconds.
	 */
	public const PROBE_TAIL_BYTES = 524288;

	/**
	 * The shortest growth window a log's write rate divides: a prober's first
	 * sweep covers none, and a clean stop's last covers whatever was left, too
	 * little time to tell a burst from a rate.
	 */
	public const PROBE_MIN_WINDOW_MS = 1000;

	/**
	 * uid-source seam replacing the one `posix_geteuid()` call. Every uid
	 * question in the substrate resolves through `uid()`: the root refusal on
	 * `wp nodes cli` and `run`, `Config`'s base-directory ownership assertion
	 * and root-write denial, and the ownership check behind `wp nodes doctor`
	 * and Site Health. Lazily defaulted to the real call — EFFECTIVE, for the
	 * reason `uid()` states — answering -1 when the extension is absent; tests
	 * reassign it to simulate a uid the runner does not hold.
	 * Signature: `function (): int`.
	 *
	 * @var \Closure|null
	 */
	public static ?\Closure $uid_provider = null;

	/** Runtime tree every path this instance builds hangs off, without its trailing slash. */
	private string $base_dir;

	/**
	 * Bind the instance to one runtime tree.
	 *
	 * @param string $base_dir Base directory; the trailing slash comes off so every path below concatenates cleanly.
	 */
	public function __construct( string $base_dir ) {
		$this->base_dir = \rtrim( $base_dir, '/' );
	}

	/**
	 * One row per reader in the topicprobe tail — the lean per-reader position
	 * and rate that `wp nodes status` and the Workers dashboard both render.
	 *
	 * A row whose snapshot has aged past `Topic_Probe_Node::stale_after_s()` is
	 * re-measured off disk by `relag_from_disk()`, because the reader that wrote
	 * it may be gone and its last record keeps reporting whatever was true when
	 * it left. A stale row survives only while its reader exists: its offsetlog
	 * dir is on disk, or its topology is active (the reader id opens with the
	 * topology name, as the stock offsetlog paths spell it). Otherwise `gc`
	 * removed the reader and the row is dropped, its last rate with it. A reader
	 * whose id carries no `.p{N}` partition is skipped.
	 *
	 * Topology attribution — which topology or targets a reader belongs to — is
	 * NOT here: the dashboard joins these rows onto the `.tsl` graph by
	 * `reader`/`source`, and `wp nodes status` renders them unattributed.
	 *
	 * `msgs` and `bytes_read` are what the reader sent and read over
	 * `elapsed_ms`, all three summed over its newest records until they cover
	 * a sweep interval: every count a row shows comes from that one window, a
	 * read rate divides the reader's own windows rather than a difference of
	 * two positions, and a clean stop's short last window joins the sweep
	 * before it rather than zeroing or spiking the rate. The cadence that
	 * judges staleness is read only once there is a record to judge, so an
	 * empty probe log needs no readable `topic-probe` topology.
	 *
	 * `partitions` carries each log's newest fresh Partition record covering
	 * at least `PROBE_MIN_WINDOW_MS`: the bytes it grew and the window that
	 * covers, keyed by the log's SOURCE, so a write rate divides ONE record.
	 * Each prober measures the whole log, so the newest stands for them all.
	 * A stale record, from a log that is no longer swept, is left out rather
	 * than read as a log that stopped growing.
	 *
	 * The rows come out in the order the tail window first names each reader, so
	 * a caller rendering a table sorts them. `unparseable_lines` is how many
	 * tail lines `read_probe_frames()` skipped, which every renderer shows.
	 *
	 * @return array{rows: list<array{reader:string,source:string,partition:int,cursor_segment:int|null,cursor_offset:int,end_segment:int|null,end_size:int|null,distance:int|null,msgs:int,bytes_read:int,elapsed_ms:int}>, partitions: array<string,array{grown:int,elapsed_ms:int}>, unparseable_lines: int} The rows, `reader` the id, each fresh growth window, and the skipped-line count.
	 */
	public function consumer_rows(): array {
		$rows   = [];
		$now    = Core::right_now();
		$stale  = null;
		$tail   = $this->read_probe_frames();
		$active = null;
		foreach ( $tail['records'] as $reader => $frame ) {
			// An offsetlog basename, spelled as a worker id is.
			$parsed = self::parse_worker_id( $reader );
			if ( null === $parsed ) {
				continue;
			}
			$record = $frame['value'];
			$window = $frame['window'];
			$row    = [
				'reader'         => $reader,
				'source'         => Core::as_string( $record[ Probe_Record::SOURCE ] ?? '' ),
				'partition'      => $parsed[1],
				'cursor_segment' => self::known_or_null( $record[ Probe_Record::CURSOR_SEGMENT ] ?? null ),
				'cursor_offset'  => Core::as_int( $record[ Probe_Record::CURSOR_OFF ] ?? 0 ),
				'end_segment'    => self::known_or_null( $record[ Probe_Record::END_SEGMENT ] ?? null ),
				'end_size'       => self::known_or_null( $record[ Probe_Record::END_SIZE ] ?? null ),
				'distance'       => self::known_or_null( $record[ Probe_Record::DISTANCE ] ?? null ),
				'msgs'           => \array_sum( \array_column( $window, 3 ) ),
				'bytes_read'     => \array_sum( \array_column( $window, 1 ) ),
				'elapsed_ms'     => \array_sum( \array_column( $window, 2 ) ),
			];
			$stale ??= Topic_Probe_Node::stale_after_s();
			if ( $now - $frame['timestamp'] > $stale ) {
				$active ??= Bootstrap::get_topologies();
				if ( ! \is_dir( Log_Discovery::root( $this->base_dir, 'offsets' ) . "/{$reader}" ) && ! self::reader_of_active( $reader, $active ) ) {
					continue;
				}
				$row = $this->relag_from_disk( $row );
			}
			$rows[] = $row;
		}
		$partitions = [];
		foreach ( $tail['partitions'] as $source => $frame ) {
			$stale ??= Topic_Probe_Node::stale_after_s();
			if ( $now - $frame['timestamp'] <= $stale ) {
				$partitions[ $source ] = [
					'grown'      => Core::as_int( $frame['value'][ Probe_Record::GROWN_BYTES ] ?? 0 ),
					'elapsed_ms' => Core::as_int( $frame['value'][ Probe_Record::ELAPSED_MS ] ?? 0 ),
				];
			}
		}
		return [ 'rows' => $rows, 'partitions' => $partitions, 'unparseable_lines' => $tail['unparseable_lines'] ];
	}

	/**
	 * Replace a stale row's position with one measured off disk.
	 *
	 * A probe record is only ever as fresh as the worker that wrote it, so a
	 * departed reader's last snapshot says whatever was true when it left —
	 * usually `caught up`, which is how an externally-fed partition reports 0B
	 * while its backlog grows. Cursor and end are BOTH re-read, never mixed with
	 * the record's values: pairing a stale cursor against a fresh stat would overstate
	 * every live reader by an interval of throughput, which is why the live path
	 * measures them together.
	 *
	 * Rebuilding a dir from the record's basename assumes the flat layout the
	 * probe's own SOURCE/READER basenames already assume. Every step must
	 * resolve — a SOURCE to rebuild from, both dirs on disk, a committed cursor —
	 * or the row is left alone, and a partition that will not read fails the
	 * table rather than reporting a guess: this row exists
	 * because a reader reported it, so that reader HAS a cursor, and an
	 * offsetlog we cannot find means the basename did not rebuild the path, not
	 * that there is no cursor. Reading it as absent would call the whole
	 * partition backlog, a worse lie than the stale record it replaces.
	 *
	 * Paths come off `$this->base_dir`, as `read_probe_frames()`'s do, NOT the
	 * `<config:logs_dir>` token: that resolves against the global base, and this
	 * class is instance-scoped, so the two disagree for any CLI built on another
	 * tree — recomputing one base's rows against another's partitions.
	 *
	 * @param array{reader:string,source:string,partition:int,cursor_segment:int|null,cursor_offset:int,end_segment:int|null,end_size:int|null,distance:int|null,msgs:int,bytes_read:int,elapsed_ms:int} $row Stale row.
	 * @return array{reader:string,source:string,partition:int,cursor_segment:int|null,cursor_offset:int,end_segment:int|null,end_size:int|null,distance:int|null,msgs:int,bytes_read:int,elapsed_ms:int}
	 * @throws \Throwable What reading the partition or its cursor off disk threw.
	 */
	private function relag_from_disk( array $row ): array {
		if ( '' === $row['source'] ) {
			return $row;
		}
		$source_dir    = Log_Discovery::root( $this->base_dir, 'logs' ) . "/{$row['source']}";
		$offsetlog_dir = Log_Discovery::root( $this->base_dir, 'offsets' ) . "/{$row['reader']}";
		// Both, or neither: a missing offsetlog means the path didn't rebuild.
		if ( ! \is_dir( $source_dir ) || ! \is_dir( $offsetlog_dir ) ) {
			return $row;
		}
		$lag = Consumer_Node::lag_from_disk( $source_dir, $offsetlog_dir );
		if ( ! $lag['cursor_known'] ) {
			return $row;
		}

		$row['cursor_segment'] = $lag['cursor_segment'];
		$row['cursor_offset']  = $lag['cursor_offset'];
		$row['end_segment']    = $lag['end_segment'];
		$row['end_size']       = $lag['end_size'];
		$row['distance']       = $lag['bytes_behind'];
		// Nobody is reading: the rate is 0, not the last one seen.
		$row['msgs']       = 0;
		$row['bytes_read'] = 0;
		return $row;
	}

	/**
	 * Whether a reader id belongs to an active topology: it opens with the
	 * topology name and a dot, as `<topology>.<log>.p<N>` spells it.
	 *
	 * @param string                 $reader Reader id.
	 * @param array<array-key,mixed> $active The active set, `Bootstrap::get_topologies()`.
	 * @return bool
	 */
	private static function reader_of_active( string $reader, array $active ): bool {
		foreach ( \array_keys( $active ) as $type ) {
			if ( \str_starts_with( $reader, "{$type}." ) ) {
				return true;
			}
		}
		return false;
	}

	/**
	 * A record's slot that a reader may not know: null where it does not —
	 * a broker's reader writes its segment so before the spoke names the
	 * generation, and its end and distance so always — rather than the 0 that
	 * names a real segment or a caught-up reader.
	 *
	 * @param mixed $slot The slot as the record carries it.
	 */
	private static function known_or_null( mixed $slot ): ?int {
		return null === $slot ? null : Core::as_int( $slot );
	}

	/**
	 * The latest stats record in the shared topicprobe log for each reader in
	 * its tail, keyed by reader id — the basename of that consumer's offsetlog
	 * dir, which is what tells two readers of one partition apart — and for
	 * each log a Partition record names, keyed by its SOURCE; each with the
	 * snapshot time it was written at.
	 *
	 * The sole live-position source behind the dashboard and `wp nodes status`.
	 * `Topic_Probe` appends one Consumer record per READY reader, and one
	 * Partition record per log, every
	 * `Topic_Probe_Node::declared_interval_s()` seconds, 15 by default, and a
	 * record exists only while a worker is running to write one. A Partition
	 * record does not name a reader, which is what files it under `partitions`.
	 * The timestamp is therefore the only thing separating a reporting reader
	 * from a departed one, and departed is what `consumer_rows()` falls back
	 * on.
	 *
	 * Every worker appends to that one log, so "latest" means the newest sweep
	 * instant, not the last line. A reader also keeps its `window`: the
	 * `[ instant, bytes read, elapsed ms, messages ]` of its newest records
	 * until they cover a sweep interval, oldest first. A log keeps only its
	 * newest record covering `PROBE_MIN_WINDOW_MS`. The index builds as the
	 * scan goes, in one pass, so a poll holds what each key needs, never every
	 * record in the tail. The cadence the window covers is read at the first
	 * Consumer record, never for a log holding none.
	 *
	 * `Partition_Node::fold_tail_frames()` scans the newest segment's last
	 * `PROBE_TAIL_BYTES`, so a reader with no record inside that window is absent from the
	 * map rather than stale: it drops out of the status table instead of being
	 * re-measured off disk. Every Topic_Probe in the fleet appends to that one
	 * log, so a line a short write tore is expected; it is skipped and counted.
	 *
	 * @return array{records: array<string,array{value:array<mixed>,timestamp:float,window:list<array{0:float,1:int,2:int,3:int}>}>, partitions: array<string,array{value:array<mixed>,timestamp:float}>, unparseable_lines: int} Reader id → its latest record and read window, log → its latest whole-window Partition record, each with its snapshot time, and the skipped-line count.
	 */
	public function read_probe_frames(): array {
		$cover   = null;
		$readers = [];
		$index   = [ 'records' => [], 'partitions' => [], 'unparseable_lines' => 0 ];
		$index['unparseable_lines'] = Partition_Node::fold_tail_frames(
			Log_Discovery::root( $this->base_dir, 'logs' ) . '/' . Topic_Probe_Node::LOG_DIR,
			self::PROBE_TAIL_BYTES,
			static function ( array $value, float $timestamp ) use ( &$index, &$readers, &$cover ): void {
				$reader = $value[ Probe_Record::READER ] ?? '';
				if ( \is_string( $reader ) && '' !== $reader ) {
					$cover ??= Topic_Probe_Node::declared_interval_s() * 1000;
					$readers[ $reader ] ??= [ 'value' => $value, 'timestamp' => $timestamp, 'window' => [], 'head' => 0, 'covered' => 0 ];
					self::fold_reader_frame( $readers[ $reader ], $value, $timestamp, $cover );
					return;
				}
				$source = $value[ Probe_Record::SOURCE ] ?? '';
				if (
					\is_string( $source ) && '' !== $source
					&& Core::as_int( $value[ Probe_Record::ELAPSED_MS ] ?? 0 ) >= self::PROBE_MIN_WINDOW_MS
					&& $timestamp >= ( $index['partitions'][ $source ]['timestamp'] ?? -\INF )
				) {
					$index['partitions'][ $source ] = [ 'value' => $value, 'timestamp' => $timestamp ];
				}
			}
		);
		foreach ( $readers as $reader => $entry ) {
			$index['records'][ $reader ] = [
				'value'     => $entry['value'],
				'timestamp' => $entry['timestamp'],
				'window'    => \array_slice( $entry['window'], $entry['head'] ),
			];
		}
		return $index;
	}

	/**
	 * Fold one Consumer record into its reader's entry, in place: the newer
	 * record by sweep instant stays in the entry, and the record's window joins
	 * the reader's windows, of which the reader keeps the newest covering `$cover`, oldest
	 * first from `head`. Records arrive almost in sweep order, so a window
	 * appends, its covered sum runs alongside, a record older than a window
	 * already covering is skipped, and the dropped head compacts away once it
	 * outgrows the rest: one pass over the tail, not a sort per record.
	 *
	 * @param array{value:array<mixed>,timestamp:float,window:list<array{0:float,1:int,2:int,3:int}>,head:int,covered:int} $entry     The reader's entry so far.
	 * @param array<mixed>                                                                                                 $value     The record.
	 * @param float                                                                                                        $timestamp Its sweep instant.
	 * @param int                                                                                                          $cover     Milliseconds the window must cover, one sweep interval.
	 */
	private static function fold_reader_frame( array &$entry, array $value, float $timestamp, int $cover ): void {
		if ( $timestamp >= $entry['timestamp'] ) {
			$entry['value']     = $value;
			$entry['timestamp'] = $timestamp;
		}
		$head = $entry['head'];
		if ( $entry['covered'] >= $cover && $timestamp < ( $entry['window'][ $head ][0] ?? -\INF ) ) {
			return;
		}
		$span = [
			$timestamp,
			Core::as_int( $value[ Probe_Record::BYTES_READ_DELTA ] ?? 0 ),
			Core::as_int( $value[ Probe_Record::ELAPSED_MS ] ?? 0 ),
			Core::as_int( $value[ Probe_Record::MSGS_DELTA ] ?? 0 ),
		];
		$at = \count( $entry['window'] );
		while ( $at > $head && $entry['window'][ $at - 1 ][0] > $timestamp ) {
			--$at;
		}
		if ( \count( $entry['window'] ) === $at ) {
			$entry['window'][] = $span;
		} else {
			\array_splice( $entry['window'], $at, 0, [ $span ] );
		}
		$entry['covered'] += $span[2];
		$last              = \count( $entry['window'] ) - 1;
		while ( $head < $last && $entry['covered'] - $entry['window'][ $head ][2] >= $cover ) {
			$entry['covered'] -= $entry['window'][ $head ][2];
			++$head;
		}
		if ( $head > $last / 2 ) {
			$entry['window'] = \array_slice( $entry['window'], $head );
			$head            = 0;
		}
		$entry['head'] = $head;
	}

	/**
	 * Every worker lock dir under this tree, sorted by type then partition, each
	 * with its heartbeat time, start time and staleness, as `lock_rows()`
	 * reads them against one read of the active topologies.
	 *
	 * @return list<array{id:string,type:string,partition:int,heartbeat_at:int,started_at:int,stale:bool}>
	 */
	public function ls_workers(): array {
		return $this->lock_rows( Bootstrap::get_topologies() );
	}

	/**
	 * Every slot the active set declares, one per partition of each topology,
	 * keyed by worker id: the slots `worker_states()` classifies.
	 *
	 * @param array<array-key,mixed> $topologies The active set, `Bootstrap::get_topologies()`.
	 * @return array<string,array{0:string,1:int}> Worker id => type and partition.
	 */
	public static function slot_ids( array $topologies ): array {
		$slots = [];
		foreach ( $topologies as $type => $entry ) {
			for ( $p = 0, $n = Bootstrap::partitions_of( Core::arr( $entry ) ); $p < $n; ++$p ) {
				$slots[ self::worker_id( $type, $p ) ] = [ $type, $p ];
			}
		}
		return $slots;
	}

	/**
	 * Spell the worker id `{type}.p{N}`, the inverse of `parse_worker_id()`.
	 *
	 * The id names a worker everywhere it is addressed: its lock dir, its IPC
	 * tree, its REPL partition, its stop label and the fleet's liveness keys.
	 *
	 * @param string $type      Worker type, a topology name.
	 * @param int    $partition Partition index.
	 * @return string The worker id.
	 */
	public static function worker_id( string $type, int $partition ): string {
		return "{$type}.p{$partition}";
	}

	/**
	 * Each slot's state, the one word every surface reports: `wp nodes
	 * status`, `wp nodes tables`, the Workers dashboard through `dump_graph`,
	 * and `Alerts`. A slot holding a lock is `live` or `stale` by its heartbeat,
	 * as `Lock_Node::heartbeat_is_stale()` judges it: a lock dir with no
	 * heartbeat file is live inside the orphan grace, a worker acquiring, and
	 * stale past it. A slot holding none is
	 * `held` while the fleet is held, `idle` where its topology declares an
	 * on-demand idle window, and `down` otherwise. One whose topology is
	 * outside the active set and holds no lock is `inactive`: nothing spawns it.
	 *
	 * One pass judges every lock's stale timeout and every lockless slot's
	 * idle window off the active set the caller already read, and reads the
	 * hold once, so a caller classifies its whole fleet here rather than slot
	 * by slot. `$leftovers` adds every other lock dir after the slots, as
	 * `wp nodes status` lists a worker winding down; without it a lock dir
	 * outside `$worker_ids` is never read.
	 *
	 * @param list<string>           $worker_ids The slots the caller expects, as `worker_id()` spells them.
	 * @param array<array-key,mixed> $topologies The active set, `Bootstrap::get_topologies()`.
	 * @param bool                   $leftovers  Whether every other lock dir follows the slots.
	 * @return array<string,array{lock:array{id:string,type:string,partition:int,heartbeat_at:int,started_at:int,stale:bool}|null,state:string}> Each expected slot in order, then any leftover lock dir, keyed by worker id; the state is one of `WORKER_STATES`.
	 */
	public function worker_states( array $worker_ids, array $topologies, bool $leftovers ): array {
		$locks = [];
		foreach ( $this->lock_rows( $topologies, $leftovers ? null : \array_flip( $worker_ids ) ) as $lock ) {
			$locks[ $lock['id'] ] = $lock;
		}
		$held   = Spawn_Coordinator::hold() > 0;
		$states = [];
		foreach ( $worker_ids as $id ) {
			$type          = self::parse_worker_id( $id )[0] ?? '';
			$states[ $id ] = self::slot_state( $locks[ $id ] ?? null, $held, isset( $topologies[ $type ] ) ? Core::arr( $topologies[ $type ] ) : null );
			unset( $locks[ $id ] );
		}
		foreach ( $locks as $id => $lock ) {
			$states[ $id ] = self::slot_state( $lock, $held, null );
		}
		return $states;
	}

	/**
	 * One slot's lock row beside its state.
	 *
	 * @param array{id:string,type:string,partition:int,heartbeat_at:int,started_at:int,stale:bool}|null $lock  Its lock row; null for no lock.
	 * @param bool                                                                                         $held  Whether the fleet is held.
	 * @param array<array-key,mixed>|null                                                                  $entry Its topology's active entry; null when the topology is not active.
	 * @return array{lock:array{id:string,type:string,partition:int,heartbeat_at:int,started_at:int,stale:bool}|null,state:string}
	 */
	private static function slot_state( ?array $lock, bool $held, ?array $entry ): array {
		if ( null !== $lock ) {
			$state = $lock['stale'] ? 'stale' : 'live';
		} elseif ( null === $entry ) {
			$state = 'inactive';
		} elseif ( $held ) {
			$state = 'held';
		} else {
			$state = Worker_Base::window_of( $entry, 'on_demand_idle' ) > 0 ? 'idle' : 'down';
		}
		return [
			'lock'  => $lock,
			'state' => $state,
		];
	}

	/**
	 * Every lock dir's row, judged against the stale threshold its OWN
	 * topology declares in `$topologies`, never a flat one: a topology that
	 * lifts its threshold because its work is legitimately slow would
	 * otherwise read as down here while the peer scan correctly leaves it up.
	 * The dirs are the ones `Spawn_Coordinator::worker_lock_dirs()` reads, so
	 * status lists exactly the set the fleet reconciles, and one `time()`
	 * judges every worker against the same clock.
	 *
	 * @param array<array-key,mixed>   $topologies The active set, `Bootstrap::get_topologies()`.
	 * @param array<string,mixed>|null $only       Worker ids to read, as keys; null reads every lock dir.
	 * @return list<array{id:string,type:string,partition:int,heartbeat_at:int,started_at:int,stale:bool}>
	 */
	private function lock_rows( array $topologies, ?array $only = null ): array {
		$now     = \time();
		$workers = [];
		foreach ( Spawn_Coordinator::worker_lock_dirs( $this->base_dir ) as $dir => $lock ) {
			if ( null !== $only && ! isset( $only[ $lock['id'] ] ) ) {
				continue;
			}
			$workers[] = $lock + self::lock_liveness(
				$dir,
				$now,
				Worker_Base::window_of( Core::arr( $topologies[ $lock['type'] ] ?? [] ), 'stale_timeout' )
			);
		}
		\usort( $workers, fn ( $a, $b ) =>
			[ $a['type'], $a['partition'] ] <=> [ $b['type'], $b['partition'] ]
		);
		return $workers;
	}

	/**
	 * Heartbeat/started/staleness triple for one worker lock dir.
	 *
	 * A lock dir carrying neither file reports 0 for both times rather than
	 * null, so the status table selects its dash off a plain `> 0`. The
	 * staleness verdict comes from `Lock_Node`, which reads a missing heartbeat as
	 * stale once the lock dir is past the orphan grace.
	 *
	 * @param string $dir           The `.lock.d` directory.
	 * @param int    $now           Clock, so one scan judges every worker alike.
	 * @param int    $stale_timeout Seconds without a heartbeat before stale.
	 * @return array{heartbeat_at:int,started_at:int,stale:bool}
	 */
	private static function lock_liveness( string $dir, int $now, int $stale_timeout = Lock_Node::STALE_TIMEOUT ): array {
		$mtime = @\filemtime( "{$dir}/heartbeat" );
		return [
			'heartbeat_at' => $mtime ?: 0,
			'started_at'   => Lock_Node::get_started_time( $dir ) ?? 0,
			'stale'        => Lock_Node::heartbeat_is_stale( $dir, $now, $stale_timeout ),
		];
	}

	/**
	 * `WP_CLI::error` (exits) when this process is root.
	 *
	 * A root-run subcommand seeds `ipc/` and `locks/` root-owned, and the workers run
	 * as the web user, so they are the ones left unable to append to their own
	 * IPC directories.
	 *
	 * @param string $verb Subcommand name, for the message.
	 */
	public static function refuse_root( string $verb ): void {
		$uid = self::uid();
		if ( 0 === $uid ) {
			\WP_CLI::error( "wp nodes {$verb} must run as the same user as the workers, not root." );
		}
	}

	/**
	 * The EFFECTIVE uid through the seam; -1 when posix is absent.
	 *
	 * Effective, not real: every caller asks "who will own the files I create
	 * here", and that follows the effective uid (Linux fsuid, which tracks it).
	 * The two differ under a setuid wrapper, or a process that dropped only its
	 * effective uid — where the real uid would answer the wrong question.
	 */
	public static function uid(): int {
		$provider = self::$uid_provider
			?? static fn (): int => \function_exists( 'posix_geteuid' ) ? \posix_geteuid() : -1;
		return Core::as_int( $provider(), -1 );
	}

	/**
	 * Send each ask its command over its worker's command channel, signed as
	 * the attached REPL signs, and wait up to `$timeout_s` seconds for the
	 * replies: the one round trip `wp nodes tables` and `workers inspect` make.
	 * Every command goes FROM `_output/_cli:{pid}-{nonce}/{receiver}/{key}`,
	 * the nonce twelve random hex digits minted per call, so the channel's
	 * gate keeps only this call's
	 * replies, never a late one to an earlier call the same php-fpm process
	 * served, and each reaches the one receiver with its key as the TO left
	 * behind. An ask's `to` is the path inside its worker, '' for the
	 * worker's own interpreter.
	 *
	 * One channel opens per distinct worker, through `attach_to_worker()`,
	 * which wakes a sleeping on-demand one. A request graph's `_router` and
	 * `_command_interpreter` are ridden where they stand and built where they
	 * do not, through `Bootstrap::request_graph()`, and so is the worker's
	 * input Partition a `topologies connect_worker_input` earlier in the same
	 * POST mounted. Every node built here is recorded as it is made and
	 * removed in a `finally`, so a throw midway leaves none behind.
	 *
	 * @param string                                                                         $receiver  The node every reply is addressed to.
	 * @param array<string,array{worker:string,to:string,name:string,arguments:list<string>}> $asks      Reply key => the worker, the path inside it, and the command.
	 * @param int                                                                            $timeout_s Seconds to wait.
	 * @return array<string,array<int,mixed>> Reply key => the reply; a key whose
	 *                                        worker did not answer is absent.
	 * @throws \InvalidArgumentException As `attach_to_worker()`, for an id naming no worker.
	 * @throws \Throwable What tearing the channels down threw.
	 */
	public function ask_workers( string $receiver, array $asks, int $timeout_s ): array {
		if ( [] === $asks ) {
			return [];
		}
		$session = \getmypid() . '-' . \bin2hex( \random_bytes( 6 ) );
		/** @var array<string,array<int,mixed>> $replies */
		$replies = [];
		$built   = [];
		try {
			[ $router, $interpreter, $built ] = Bootstrap::request_graph();
			$callback = new Callback_Node(
				static function ( array $reply ) use ( &$replies ): void {
					/** @var array<int,mixed> $reply */
					$replies[ Core::as_string( $reply[ Message::TO ] ) ] = $reply;
				}
			);
			$built[]  = $callback;
			$callback->name( $receiver );
			$opened = [];
			foreach ( $asks as $key => $ask ) {
				if ( ! isset( $opened[ $ask['worker'] ] ) ) {
					$opened[ $ask['worker'] ] = true;
					$ipc                      = $this->attach_to_worker( $ask['worker'] );
					if ( ! Core::node( $ipc['id'] ) instanceof Partition_Node ) {
						self::input_partition( $ipc, $interpreter, $built );
					}
					self::reply_leg( $ipc, $router, $session, $built );
				}
				$command                   = Message::new_message();
				$command[ Message::TYPE ]  = Message::TM_COMMAND;
				$command[ Message::FROM ]  = self::reply_head( $session ) . "/{$receiver}/{$key}";
				$command[ Message::TO ]    = Message::join_path( $ask['worker'], $ask['to'] );
				$command[ Message::VALUE ] = [
					'name'      => $ask['name'],
					'arguments' => $ask['arguments'],
				];
				Command_Auth::sign( $command );
				$interpreter->fill( $command );
			}
			$deadline = Core::right_now() + $timeout_s;
			// By reference: an arrow fn holds the empty map it was born with.
			Event_Framework::instance()->drain(
				static function () use ( &$replies, $asks, $deadline ): bool {
					return \count( $replies ) < \count( $asks ) && Core::$now < $deadline;
				}
			);
		} finally {
			Worker_Should_Stop::raise( Worker_Should_Stop::attempt_each( \array_reverse( $built ), static fn ( Node $node ) => $node->remove_node() ) );
		}
		return $replies;
	}

	/**
	 * Resolve the IPC channel of a `{type}.p{N}` reader id through
	 * `Spawn_Coordinator::worker_channel()`, and wake an on-demand worker that
	 * is asleep.
	 *
	 * @param string $worker_id Worker id in `{type}.p{N}` form.
	 * @return array{id:string,type:string,partition:int,input:string,output:string,sleeping:bool}
	 * @throws \InvalidArgumentException When the id will not parse, or does not
	 *                                   name a running or wakeable worker.
	 * @throws \Throwable The endpoint's refusal of the wake.
	 */
	public function attach_to_worker( string $worker_id ): array {
		$channel = Spawn_Coordinator::worker_channel( $this->base_dir, $worker_id );
		if ( null !== $channel ) {
			Spawn_Coordinator::wake_channel( $this->base_dir, $channel, Core::right_now() );
			return $channel;
		}
		// phpcs:ignore WordPress.Security.EscapeOutput.ExceptionNotEscaped -- terminal message, not HTML; terminal_safe() renders control chars, and esc_html() would mangle the text.
		throw new \InvalidArgumentException(
			null === self::parse_worker_id( $worker_id )
				? 'invalid reader id: ' . Core::terminal_safe( $worker_id ) . ' (expected {type}.p{N})'
				: "no worker '" . Core::terminal_safe( $worker_id ) . "' (run `wp nodes status` to list active workers)"
		);
	}

	/**
	 * Parse `{type}.p{N}` into [type, partition], the inverse of `worker_id()`.
	 *
	 * The type match is greedy, so a dotted topology name keeps its dots and
	 * only the FINAL `.p{N}` reads as the partition: `foo.bar.p3` is partition 3
	 * of `foo.bar`, never partition 3 of `foo` inside something called `bar`.
	 *
	 * Only a spelling `worker_id()` can write parses. The type carries no `/`
	 * and no NUL, because the id is one path segment of the lock and IPC trees
	 * and one segment of a node path; the partition carries no leading zero,
	 * because `x.p03` would resolve to the lock `x.p3` holds while naming an
	 * IPC tree that is never read.
	 *
	 * @param string $worker_id Worker id.
	 * @return array{0:string,1:int}|null Type and partition; null when the id
	 *                                    does not spell a worker id.
	 */
	public static function parse_worker_id( string $worker_id ): ?array {
		if ( ! \preg_match( '/^([^\/\x00]+)\.p(0|[1-9][0-9]*)$/D', $worker_id, $m ) ) {
			return null;
		}
		return [ $m[1], (int) $m[2] ];
	}

	/**
	 * Open a command channel to a worker: a Partition named for the worker,
	 * appending to its input and sinking into `$commands`, and a Consumer
	 * reading its output from the end onward into this session's gate,
	 * stamping the worker's id at the head of each reply's FROM. The attached
	 * REPL and `ask_workers()` each talk to a worker through one.
	 *
	 * Every process attached to a worker tails the same output partition, so
	 * the gate, an `HTTP_Filter_Node` named `<worker-id>:replies`, keeps only
	 * the replies addressed `reply_head( $session )`, stripped of that head.
	 * An unaddressed message, a worker's broadcast, passes only to a target
	 * the caller sets on the gate: the REPL renders them, and a caller routing
	 * replies by address sets none.
	 *
	 * @param array{id:string,input:string,output:string} $ipc        From attach_to_worker().
	 * @param Node                                        $commands   Where the input Partition sinks.
	 * @param Node                                        $replies    Where the gate sends this session's replies.
	 * @param string                                      $session    This process's session id, its pid.
	 * @return array{0:Partition_Node,1:Consumer_Node,2:HTTP_Filter_Node} The Partition, the Consumer and the gate, for a caller to tear down.
	 */
	public static function open_channel( array $ipc, Node $commands, Node $replies, string $session ): array {
		$built = [];
		$input = self::input_partition( $ipc, $commands, $built );
		[ $output, $gate ] = self::reply_leg( $ipc, $replies, $session, $built );
		return [ $input, $output, $gate ];
	}

	/**
	 * A channel's reply leg: a Consumer reading the worker's output from the
	 * end onward into this session's gate, each recorded in `$built` as it is
	 * made.
	 *
	 * @param array{id:string,input:string,output:string} $ipc     From attach_to_worker().
	 * @param Node                                        $replies Where the gate sends this session's replies.
	 * @param string                                      $session The session the gate keeps replies for.
	 * @param list<Node>                                  $built   Every node built so far; these two are appended.
	 * @return array{0:Consumer_Node,1:HTTP_Filter_Node} The Consumer and the gate.
	 */
	private static function reply_leg( array $ipc, Node $replies, string $session, array &$built ): array {
		$gate    = new HTTP_Filter_Node( self::reply_head( $session ) );
		$built[] = $gate;
		$gate->name( "{$ipc['id']}:replies" );
		$gate->sink( $replies );
		// The reply leg is ephemeral: no offsetlog_dir, no cursor.
		$output  = new Consumer_Node();
		$built[] = $output;
		$output->arguments( [ $ipc['output'] ] );
		$output->next_offset( 'end' );
		// The stamp heads FROM; the worker's own path becomes the tail.
		$output->set_stamp_as( $ipc['id'] );
		$output->sink( $gate );
		return [ $output, $gate ];
	}

	/**
	 * The prefix a cli session's reply address carries,
	 * `_output/_cli:<session>`: the `_output` boundary every attached reply
	 * shares on a worker's output Partition, then the session head.
	 *
	 * @param string $session The session id: a cli process's pid, or an `ask_workers()` call's `<pid>-<hex>`.
	 * @return string The prefix the Shell and `ask_workers()` mint FROM under.
	 */
	public static function reply_head( string $session ): string {
		return Message::join_path( Node_Names::OUTPUT, HTTP_Filter_Node::head( Node_Names::CLI, $session ) );
	}

	/**
	 * A channel's command leg: a Partition named for the worker, appending to
	 * its input and sinking into `$commands`, recorded in `$built` as it is
	 * made.
	 *
	 * @param array{id:string,input:string,output:string} $ipc      From attach_to_worker().
	 * @param Node                                        $commands Where the Partition sinks.
	 * @param list<Node>                                  $built    Every node built so far; this one is appended.
	 */
	private static function input_partition( array $ipc, Node $commands, array &$built ): Partition_Node {
		// No allow_large_writes: several sessions append here at once.
		$input   = new Partition_Node();
		$built[] = $input;
		$input->arguments( Worker_Base::ipc_partition_args( $ipc['input'] ) );
		$input->name( $ipc['id'] );
		$input->sink( $commands );
		return $input;
	}

	/**
	 * Why a reply `ask_workers()` returned refused, or null when it is not a
	 * TM_ERROR: an interpreter carries the refusal as its VALUE's `payload`,
	 * and the Router's `NOT_AVAILABLE` bounce as the bare VALUE.
	 *
	 * @param array<int,mixed> $reply The reply.
	 */
	public static function refusal( array $reply ): ?string {
		if ( 0 === ( Core::int( $reply[ Message::TYPE ] ) & Message::TM_ERROR ) ) {
			return null;
		}
		$value = $reply[ Message::VALUE ];
		$why   = \trim( Core::as_string( \is_array( $value ) ? $value['payload'] ?? null : $value ) );
		return '' === $why ? 'refused' : $why;
	}

	/**
	 * Read an operator-supplied `--flag=<n>`: absent takes the fallback, a
	 * malformed one is a WP_CLI::error (which exits non-zero).
	 *
	 * A cast would answer 0 for `--partition=abc` and 2 for `--timeout=2m`, so
	 * the typo selects a different fleet — or a different deadline — and the
	 * command reports success on it.
	 *
	 * @param array<string,mixed> $assoc_args WP-CLI associative args.
	 * @param string              $key        Flag name.
	 * @param int|null            $fallback   Value when the flag is absent.
	 * @param bool                $allow_zero Whether 0 is acceptable.
	 * @return ($fallback is null ? int|null : int)
	 * @throws \RuntimeException When a stubbed WP_CLI::error returns instead of exiting.
	 */
	public static function require_flag_int( array $assoc_args, string $key, ?int $fallback = null, bool $allow_zero = true ): ?int {
		if ( ! isset( $assoc_args[ $key ] ) ) {
			return $fallback;
		}
		$value = Command_Args::option_int( $assoc_args, $key, $fallback, $allow_zero );
		if ( null === $value ) {
			$bound = $allow_zero ? 'non-negative' : 'positive';
			\WP_CLI::error( "--{$key} must be a {$bound} integer; got: " . Core::terminal_safe( Core::as_string( $assoc_args[ $key ] ) ) );
			// The real error() exits; a stub returning must not fall through.
			throw new \RuntimeException( \esc_html( "invalid --{$key}" ) );
		}
		return $value;
	}

	/**
	 * Request restart for one or more worker groups by dropping a `restart` flag
	 * in each matching lock dir; the worker notices on its next continue check.
	 *
	 * Returns 0 without touching anything on a multisite subsite. The fleet is
	 * network-global — locks, IPC and logs carry no blog namespace — so it runs
	 * on the main site only, and a subsite flagging those dirs would restart
	 * another site's workers.
	 *
	 * @param array<int,array<string,mixed>> $workers   List of `[type=>str, partition=>int]`.
	 * @param array<string,bool>             $filter    Optional `[type => bool]`; empty or an `all` key = wildcard.
	 * @param int                            $partition Only this partition if >= 0; -1 = any.
	 * @return int Number of restart-flag files written.
	 * @throws \Throwable Every flag write refused or failed, raised after each worker was offered its flag.
	 */
	public function restart_workers( array $workers, array $filter = [], int $partition = -1 ): int {
		if ( ! Bootstrap::fleet_site() ) {
			return 0;
		}
		$wildcard = empty( $filter ) || isset( $filter['all'] );
		$targets  = [];
		foreach ( $workers as $w ) {
			$type = Core::as_string( $w['type'] ?? '' );
			$p    = Core::num_int( $w['partition'] ?? 0 );
			if ( '' === $type ) {
				continue;
			}
			if ( ! $wildcard && empty( $filter[ $type ] ) ) {
				continue;
			}
			if ( $partition >= 0 && $p !== $partition ) {
				continue;
			}
			$targets[] = [ $type, $p ];
		}
		return Spawn_Coordinator::signal_workers( $this->base_dir, $targets, Lock_Node::request_restart_at( ... ) );
	}

	/**
	 * Print a subcommand's rows as its `--format` flag asks: JSON as they stand, a
	 * table through `$readable`, which shapes one row for reading.
	 *
	 * @param array<string,mixed>                                  $assoc_args The subcommand's flags; `format` is read.
	 * @param list<array<string,mixed>>                            $rows       Rows.
	 * @param list<string>                                         $columns    Column order.
	 * @param \Closure(array<string,mixed>): array<string,mixed> $readable   One row as a table prints it.
	 */
	public static function print_rows( array $assoc_args, array $rows, array $columns, \Closure $readable ): void {
		$json = 'json' === ( $assoc_args['format'] ?? 'table' );
		\WP_CLI\Utils\format_items( $json ? 'json' : 'table', $json ? $rows : \array_map( $readable, $rows ), $columns );
	}

	/**
	 * Format byte counts compactly for the Behind column of `wp nodes status`.
	 *
	 * GB is the top of the ladder, so a terabyte reads `1024GB`.
	 *
	 * @param int $bytes Byte count.
	 * @return string A single unit, e.g. `938B`, `1.4KB`, `2.1MB`.
	 */
	public static function format_bytes( int $bytes ): string {
		if ( $bytes < 1024 ) {
			return $bytes . 'B';
		}
		if ( $bytes < 1024 * 1024 ) {
			return \round( $bytes / 1024, 1 ) . 'KB';
		}
		if ( $bytes < 1024 * 1024 * 1024 ) {
			return \round( $bytes / ( 1024 * 1024 ), 1 ) . 'MB';
		}
		return \round( $bytes / ( 1024 * 1024 * 1024 ), 1 ) . 'GB';
	}

	/**
	 * Compact elapsed-time rendering: the two largest NON-ZERO units, so an hour
	 * and a second reads `1h 1s` rather than spending half the width on `0m`.
	 *
	 * @param int $seconds Elapsed seconds.
	 * @return string E.g. `3h 12m`, `45s`; `0s` for zero and for anything below it.
	 */
	public static function format_duration( int $seconds ): string {
		$seconds = \max( 0, $seconds ); // clock skew must not render '-3s'
		$units   = [ 'd' => 86400, 'h' => 3600, 'm' => 60, 's' => 1 ];
		$parts = [];
		foreach ( $units as $suffix => $size ) {
			if ( $seconds >= $size || ( 's' === $suffix && empty( $parts ) ) ) {
				$parts[]  = \intdiv( $seconds, $size ) . $suffix;
				$seconds %= $size;
				if ( 2 === \count( $parts ) ) {
					break;
				}
			}
		}
		return \implode( ' ', $parts );
	}

}
