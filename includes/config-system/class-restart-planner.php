<?php
/**
 * Restart_Planner — resolves a Field's restart classification to the ACTIVE
 * topology names a settings save must recycle, and signals their workers.
 *
 * Classification is by CONSUMER NODE TYPE, never by topology name: topology
 * names are deployment config (renamable, user-dir-shadowable) and any
 * name-keyed classification drifts silently — a signal lands on a nonexistent
 * lock dir and no-ops. A node CLASS is a stable code-level identifier. A
 * topology consumes a field iff its parsed graph instantiates a node whose
 * class matches (by ancestry) one of the field's declared consumer types, so
 * `Log` matches a `Partition` declaration and `Tap` matches `Tee`.
 *
 * Substrate-coupled on purpose: the hermetic `Config_System` subset a sibling
 * loads without the runtime excludes this file, so reaching Bootstrap, Config
 * and Lock_Node here is legitimate.
 *
 * @package Newspack_Nodes
 */

namespace Newspack_Nodes\Config_System;

use Newspack_Nodes\Bootstrap;
use Newspack_Nodes\Command_Interpreter_Node;
use Newspack_Nodes\Config;
use Newspack_Nodes\Core;
use Newspack_Nodes\Lock_Node;
use Newspack_Nodes\Node;
use Newspack_Nodes\Spawn_Coordinator;
use Newspack_Nodes\Topology_Analyzer;
use Newspack_Nodes\Topology_Registry;
use Newspack_Nodes\Worker_Should_Stop;

\defined( 'ABSPATH' ) || exit;

class Restart_Planner {

	/** User meta holding a user's failed-signal notices until they are shown. */
	private const NOTICE_META = 'newspack_nodes_restart_notice';

	/**
	 * Settings this request changed, by full option name, each with its
	 * unprefixed key and restart classification; `flush()` signals them once.
	 *
	 * @var array<string,array{0:string,1:array<int,string>|string}>
	 */
	private static array $changed = [];

	/**
	 * Run one `plan()` over every setting this request changed: `'all'` if any
	 * of them restarts all, else the union of their node types. A failure is
	 * reported, never raised, since the save has already happened.
	 */
	public static function flush(): void {
		$changed       = self::$changed;
		self::$changed = [];
		if ( [] === $changed ) {
			return;
		}
		$restarts = \array_column( $changed, 1 );
		$fields   = \implode( ', ', \array_column( $changed, 0 ) );
		try {
			self::plan(
				\in_array( 'all', $restarts, true )
					? 'all'
					: \array_values( \array_unique( \array_merge( ...\array_filter( $restarts, 'is_array' ) ) ) )
			);
		} catch ( \Throwable $e ) {
			Worker_Should_Stop::report( 'settings', [ $fields => $e ] );
			$user = \get_current_user_id();
			if ( 0 < $user ) {
				$notices = Core::arr( \get_user_meta( $user, self::NOTICE_META, true ) );
				foreach ( Worker_Should_Stop::causes_of( $e ) as $cause ) {
					/* translators: 1: comma-separated setting keys, 2: why the running workers were not told. */
					$notices[] = \sprintf( \__( 'Changed %1$s, but the running workers were not told: %2$s', 'newspack-nodes' ), $fields, Core::caller_message( $cause, 'settings' ) );
				}
				\update_user_meta( $user, self::NOTICE_META, $notices );
			}
		}
	}

	/**
	 * The whole settings-save recipe, for every door a setting comes through:
	 * recycle the workers the classification names, then tell every live worker
	 * to re-read the config cache it froze at boot.
	 *
	 * Every caller runs this after the option row is written, so a failure
	 * here — an unusable base directory or lock tree, an unreadable topology
	 * file, a flag that would not land — propagates to the writer: the save
	 * stands, and the error says the live fleet never heard of it.
	 *
	 * @param array<int,string>|string $restart Restart classification (see topologies_for()).
	 * @return array<int,string> Topology names a restart was requested of; empty off the fleet site.
	 * @throws \Throwable When the base directory, its lock tree, the active set or a flag write fails.
	 */
	public static function plan( array|string $restart ): array {
		$base_dir  = Config::get_base_directory_with_locks();
		$restarted = self::request_restarts( $restart, $base_dir );
		self::request_reloads( $base_dir );
		return $restarted;
	}

	/**
	 * Write the reload watermark into every partition lock dir of every ACTIVE
	 * topology; return the topology names addressed.
	 *
	 * Unclassified by design, and the counterpart to `request_restarts()`: a
	 * restart classification says which workers must RECYCLE, while every worker
	 * alive holds a Config cache frozen at boot and so must re-read whatever
	 * changed. Without this, a field classified `[]` waits out a whole ~595s
	 * worker lifetime instead of landing on the next 15s `_fleet` scan. A reload
	 * costs no process recycle, so the broad fan-out is cheap. A Vault write
	 * narrows it to the topologies running a credential consumer, through the
	 * same classification a restart takes.
	 *
	 * @param string                   $base_dir  Runtime state root holding the per-partition lock dirs.
	 * @param array<int,string>|string $consumers Classification of who re-reads (see topologies_for()); Node class-strings pass as they are.
	 * @return array<int,string> Topology names addressed; empty off the fleet site.
	 * @throws \Throwable Every unreadable topology and failed flag write, after every dir was offered its flag.
	 */
	public static function request_reloads( string $base_dir, array|string $consumers = 'all' ): array {
		return self::fan_out( $consumers, $base_dir, Lock_Node::request_reload_at( ... ) );
	}

	/**
	 * Write the restart flag into every partition lock dir of each topology a
	 * save of $restart must recycle; return the topology names addressed.
	 *
	 * @param array<int,string>|string $restart  Restart classification (see topologies_for()).
	 * @param string                   $base_dir Runtime state root holding the per-partition lock dirs.
	 * @return array<int,string> Topology names addressed; empty off the fleet site.
	 * @throws \Throwable Every unreadable topology and failed flag write, after every dir was offered its flag.
	 */
	public static function request_restarts( array|string $restart, string $base_dir ): array {
		return self::fan_out( $restart, $base_dir, Lock_Node::request_restart_at( ... ) );
	}

	/**
	 * Signal every partition lock dir of the topologies $restart classifies;
	 * return the names addressed. A lock dir that does not exist holds no
	 * worker and takes no flag, so the return names what was ADDRESSED, never
	 * what a running worker received. Every readable topology's every dir is
	 * offered its flag before anything escapes, so neither an unreadable
	 * topology nor a dir that refuses the write costs the others their signal.
	 *
	 * Off the fleet site nothing is touched — the fleet is network-global, so a
	 * subsite must never reach the main site's lock dirs.
	 *
	 * @param array<int,string>|string $restart  Classification (see topologies_for()).
	 * @param string                   $base_dir Runtime state root.
	 * @param callable(string):bool    $signal   Per-lock-dir signal.
	 * @return array<int,string>
	 * @throws \Throwable Every unreadable topology and failed signal, combined.
	 */
	private static function fan_out( array|string $restart, string $base_dir, callable $signal ): array {
		if ( ! Bootstrap::fleet_site() ) {
			return [];
		}
		[ $topologies, $unreadable ] = self::classify( $restart );
		$workers                     = [];
		foreach ( $topologies as $name => $entry ) {
			$count = Bootstrap::partitions_of( Core::arr( $entry ) );
			for ( $p = 0; $p < $count; $p++ ) {
				$workers[] = [ $name, $p ];
			}
		}
		Worker_Should_Stop::raise( [
			...$unreadable,
			...Worker_Should_Stop::attempt( static fn () => Spawn_Coordinator::signal_workers( $base_dir, $workers, $signal ) ),
		] );
		return \array_map( 'strval', \array_keys( $topologies ) );
	}

	/**
	 * Active topologies a save of a field with this classification restarts,
	 * keyed by name, each carrying the entry `Bootstrap::get_topologies()`
	 * resolved so a caller counts its partitions without rebuilding the catalog.
	 *
	 * Three inputs: `[]` restarts nothing, `'all'` restarts every active
	 * topology, and a list of node-type tokens or Node class-strings restarts
	 * the active topologies whose graph instantiates a matching node; a
	 * class-string passes as it is, abstract or not. Anything else resolves to
	 * nothing. Every answer is drawn from the ACTIVE set, so an inactive
	 * topology is never signalled.
	 *
	 * @param array<int,string>|string $restart [] | 'all' | node-type tokens or Node class-strings.
	 * @return array<array-key,mixed> Active topology name => entry.
	 * @throws \Throwable Every active topology whose graph would not read.
	 */
	public static function topologies_for( array|string $restart ): array {
		[ $readable, $unreadable ] = self::classify( $restart );
		Worker_Should_Stop::raise( $unreadable );
		return $readable;
	}

	/**
	 * `topologies_for()`'s answer, and what each active topology that will not
	 * read threw instead, by name — `Bootstrap::active_topologies()`'s answer,
	 * so one broken `.tsl` leaves the rest classified. `'all'` reads no graph,
	 * so it signals every configured topology and raises nothing.
	 *
	 * @param array<int,string>|string $restart [] | 'all' | node-type tokens or Node class-strings.
	 * @return array{0: array<array-key,mixed>, 1: array<array-key,\Throwable>} Classified name => entry, then the failures.
	 */
	private static function classify( array|string $restart ): array {
		if ( [] === $restart ) {
			return [ [], [] ];
		}
		if ( 'all' === $restart ) {
			return [ Bootstrap::get_topologies(), [] ];
		}
		if ( ! \is_array( $restart ) ) {
			return [ [], [] ];
		}
		$want = self::resolve_types( $restart );
		if ( [] === $want ) {
			return [ [], [] ];
		}
		[ $readable, $unreadable ] = Bootstrap::active_topologies();
		$consumers                 = \array_filter(
			$readable,
			static fn ( string $name ): bool => self::topology_has_consumer( $name, $want ),
			\ARRAY_FILTER_USE_KEY
		);
		return [ $consumers, $unreadable ];
	}

	/**
	 * True when the parsed graph of $name instantiates a node of one of $want.
	 *
	 * The match is ancestry-DIRECTIONAL: a graph node matches when it IS-A a
	 * declared type (so a declared `Partition` catches a `Log` node), NOT the
	 * reverse — declaring a subclass will not catch a parent node.
	 *
	 * @param string                   $name Topology name.
	 * @param list<class-string<Node>> $want FQCNs.
	 * @return bool
	 */
	private static function topology_has_consumer( string $name, array $want ): bool {
		return [] !== Topology_Analyzer::nodes_of_type( $name, ...$want );
	}

	/**
	 * Resolve each entry to a Node FQCN, dropping every one that names none. A
	 * Node class-string passes as it is, abstract or not, so code can name a
	 * base class; a node-type token, the surface a Field's `restart:` writes,
	 * resolves through the registered namespaces. An unknown token contributes
	 * nothing rather than matching everything, so a typo in a classification
	 * recycles no topology instead of the whole fleet.
	 *
	 * @param array<int,string> $types Node class-strings or node-type tokens.
	 * @return list<class-string<Node>> FQCNs (unknowns dropped).
	 */
	private static function resolve_types( array $types ): array {
		$out = [];
		foreach ( $types as $type ) {
			$fqcn = \is_a( $type, Node::class, true ) ? $type : Command_Interpreter_Node::resolve_class( $type );
			if ( null !== $fqcn ) {
				$out[] = $fqcn;
			}
		}
		return $out;
	}

	/**
	 * The wp-admin door: hear every write of an option under the schema's
	 * prefix — a first save, a later one, a reset — and signal the fleet once
	 * when the request ends, for every setting it changed. options.php and a
	 * Reset All handler both redirect and exit, and `shutdown` still runs.
	 *
	 * The flush runs at `shutdown` priority 0, before `wp_ob_end_flush_all()`
	 * at 1 sends the redirect, so the page it lands on can show the notice a
	 * failed signal leaves its user.
	 *
	 * A worker sees its flag at its next continue check: between messages, and
	 * inside a long unit of work wherever `Event_Framework::pump()` asks.
	 *
	 * @param Schema $schema The schema whose prefix and Fields name each key.
	 */
	public static function listen( Schema $schema ): void {
		$heard = static function ( string $option ) use ( $schema ): void {
			$short = $schema->short_of( $option );
			if ( null === $short ) {
				return;
			}
			Config::reset();
			self::$changed[ $option ] = [ $short, $schema->restart_for( $short ) ];
		};
		foreach ( [ 'added_option', 'updated_option', 'deleted_option' ] as $hook ) {
			\add_action( $hook, $heard, 10, 1 );
		}
		\add_action( 'shutdown', [ self::class, 'flush' ], 0 );
		\add_action( 'admin_notices', [ self::class, 'render_notice' ] );
	}

	/**
	 * Show the current user the notices their failed signals left, once.
	 */
	public static function render_notice(): void {
		$user    = \get_current_user_id();
		$notices = 0 < $user ? Core::arr( \get_user_meta( $user, self::NOTICE_META, true ) ) : [];
		if ( [] === $notices ) {
			return;
		}
		\delete_user_meta( $user, self::NOTICE_META );
		foreach ( $notices as $notice ) {
			\printf( '<div class="notice notice-error"><p>%s</p></div>', \esc_html( Core::as_string( $notice ) ) );
		}
	}
}
