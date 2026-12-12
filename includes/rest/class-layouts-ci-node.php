<?php
/**
 * Layouts_CI: command-dispatch for the substrate's saved canvas positions.
 *
 * A layout is the arrangement of a topology's nodes on the console canvas,
 * stored apart from the graph it describes: one JSON file per name at
 * `<base_directory>/layouts/<name>.layout`, holding
 * `{ positions: { node_id: [x, y] } }`. A missing file reads as "auto", a
 * layout the console lays out afresh each time it loads one. The console asks
 * for the layout under the topology name it is viewing, but the positions
 * never enter that .tsl — writing them there would route every drag through
 * `topologies save`, which restarts the matching active fleet.
 *
 * Commands:
 *   get  — args `{name}`. Returns `{name, positions: object|"auto"}`. A
 *          missing, unreadable or malformed file answers "auto", as does one
 *          placing no node; the saved file's other top-level keys stay
 *          hidden.
 *   save — args `{name, positions: {node_id: [x,y]} | "auto"}`. Returns
 *          `{name, path, positions}`, the positions being "auto" or what
 *          survived sanitizing — an entry that fails validation is dropped
 *          rather than refusing the write. Saving "auto", or a map that places
 *          no node, removes the file at `path`.
 *
 * Each command names its role in `node_schema()`, `get` READ and `save` TUNE, and
 * `dispatch()` refuses a caller below it (ADR-26). A refusal throws
 * \RuntimeException, which `Command_Interpreter_Node::interpret()`
 * catches and returns as TM_COMMAND|TM_ERROR.
 *
 * @package Newspack_Nodes
 */

namespace Newspack_Nodes\Rest;

use Newspack_Nodes\Capabilities;
use Newspack_Nodes\Command_Interpreter_Node;
use Newspack_Nodes\Config;
use Newspack_Nodes\Core;
use Newspack_Nodes\Message;
use Newspack_Nodes\Service_CI_Node;

\defined( 'ABSPATH' ) || exit;

/**
 * Read and write canvas node positions by layout name.
 */
class Layouts_CI_Node extends Service_CI_Node {

	/**
	 * The one `positions` value that is not a map: the layout is a fresh
	 * autolayout of whatever graph the canvas draws. Matched exactly, and
	 * never stored: a missing file reads as it.
	 */
	public const AUTO = 'auto';

	/**
	 * Node ids a layout may carry a position for. Deliberately wider than the
	 * layout NAME, which becomes a file name: an id is only ever a JSON key, and
	 * node names carry punctuation a file name should not — the `:` of an owned
	 * sibling (`jobs:consumer`), plus `.` and `-`. An id that does not match is
	 * dropped, so the pattern also bounds what reaches the console.
	 */
	private const ID_PATTERN = '/^[a-zA-Z0-9_:.-]+$/D';

	/**
	 * `get` command — the saved positions for one layout name.
	 *
	 * A missing file is an answer, not an error: it reads as AUTO, so the
	 * canvas lays itself out. An unreadable or malformed file reads the same
	 * way, so a truncated write costs the arrangement rather than the canvas;
	 * a `positions` that is not a map is malformed, and an empty map places
	 * no node. Only the `positions` key of the file is returned.
	 *
	 * @param array<array-key,mixed> $args Bound command arguments: name.
	 *
	 * @return array{name: string, positions: \stdClass|string} `{name, positions}`, positions a map or AUTO.
	 * @throws \RuntimeException When the name is not file-name safe.
	 */
	public static function cmd_get( array $args ): array {
		$name = self::require_valid_name( Core::as_string( $args['name'] ) );
		$path = self::layout_path( $name );

		$positions = self::AUTO;
		if ( \is_file( $path ) ) {
			// phpcs:ignore WordPressVIPMinimum.Functions.RestrictedFunctions.file_ops_file_get_contents,WordPressVIPMinimum.Performance.FetchingRemoteData.FileGetContentsUnknown -- Path is always a local .layout file under base_directory.
			$body = @\file_get_contents( $path );
			if ( false !== $body ) {
				$parsed = \json_decode( $body );
				$saved  = $parsed instanceof \stdClass ? ( $parsed->positions ?? null ) : null;
				if ( self::is_map( $saved ) && [] !== \get_object_vars( $saved ) ) {
					$positions = $saved;
				}
			}
		}

		return [
			'name'      => $name,
			'positions' => $positions,
		];
	}

	/**
	 * `save` command — persist a layout's node positions, creating the layouts
	 * directory on the first write, or remove the file for AUTO or for a map
	 * placing no node, which reads as AUTO.
	 *
	 * The cap measures the packed envelope before anything is decoded, so an
	 * oversized blob is refused without parsing it. Measuring the envelope
	 * rather than the positions JSON counts what the transport actually carried,
	 * arguments and all. `array_is_list()` is what narrows the envelope to the
	 * positional message array `Message::packed_size()` takes; every real
	 * envelope is one, so the cap always applies.
	 *
	 * @param array<array-key,mixed>  $args     Bound command arguments: name, and positions as one JSON token or the bare word AUTO.
	 * @param array<int|string,mixed> $envelope The inbound TM_COMMAND message, or [] for an inline dispatch.
	 *
	 * @return array{name: string, path: string, positions: \stdClass|string} `{name, path, positions}`, positions being AUTO, the file at `path` removed, or what survived sanitizing.
	 * @throws \RuntimeException When the envelope exceeds the cap, the name is
	 *                           invalid, the positions are neither an object nor
	 *                           AUTO, the directory cannot be created, or the
	 *                           write or the removal fails.
	 */
	public static function cmd_save( array $args, array $envelope = [] ): array {
		if ( \array_is_list( $envelope ) && Message::packed_size( $envelope ) > self::MAX_BODY_BYTES ) {
			throw new \RuntimeException(
				\esc_html( 'body too large: layout arguments exceed 1 MiB' )
			);
		}
		$name      = self::require_valid_name( Core::as_string( $args['name'] ) );
		$token     = Core::as_string( $args['positions'] );
		$positions = self::AUTO === $token ? self::AUTO : \json_decode( $token );
		if ( self::AUTO !== $positions && ! self::is_map( $positions ) ) {
			throw new \RuntimeException( 'invalid arguments: positions must be an object or "auto"' );
		}

		$clean = self::is_map( $positions ) ? self::sanitize_positions( \get_object_vars( $positions ) ) : [];
		$path  = self::layout_path( $name );
		if ( [] === $clean ) {
			// phpcs:ignore WordPressVIPMinimum.Functions.RestrictedFunctions.file_ops_unlink
			if ( \is_file( $path ) && ! @\unlink( $path ) ) {
				throw new \RuntimeException( \esc_html( "failed to remove layout file: $path" ) );
			}
			return [
				'name'      => $name,
				'path'      => $path,
				'positions' => self::AUTO,
			];
		}

		$dir = self::layouts_dir();
		if ( ! \is_dir( $dir ) ) {
			// phpcs:ignore WordPressVIPMinimum.Functions.RestrictedFunctions.directory_mkdir
			$made = @\mkdir( $dir, 0700, true );
			if ( ! $made && ! \is_dir( $dir ) ) {
				throw new \RuntimeException(
					\esc_html( "failed to create layouts directory: $dir" )
				);
			}
		}

		// An object, or ids 0..n-1 would encode as a list the reader refuses.
		$map   = (object) $clean;
		$json  = (string) \wp_json_encode( [ 'positions' => $map ] );
		// phpcs:ignore WordPressVIPMinimum.Functions.RestrictedFunctions.file_ops_file_put_contents
		$bytes = @\file_put_contents( $path, $json );
		if ( false === $bytes ) {
			throw new \RuntimeException(
				\esc_html( "failed to write layout file: $path" )
			);
		}

		return [
			'name'      => $name,
			'path'      => $path,
			'positions' => $map,
		];
	}

	/**
	 * Whether a `positions` value, decoded with objects kept, is a map. Only a
	 * JSON object decodes to one; a list decodes to an array, whatever node ids
	 * an object's keys spell, `"0"` included.
	 *
	 * @param mixed $positions The decoded `positions` value.
	 *
	 * @phpstan-assert-if-true \stdClass $positions
	 * @return bool True for a map.
	 */
	private static function is_map( mixed $positions ): bool {
		return $positions instanceof \stdClass;
	}

	/**
	 * Path of one layout file. Callers pass a name `require_valid_name()` has
	 * already accepted — that check is the only thing keeping a `..` segment or
	 * a slash out of this concatenation.
	 *
	 * @param string $name Validated layout name.
	 *
	 * @return string Absolute path to `<base_directory>/layouts/<name>.layout`.
	 */
	private static function layout_path( string $name ): string {
		return self::layouts_dir() . '/' . $name . '.layout';
	}

	/**
	 * The layouts directory, derived from the substrate base directory so
	 * layouts follow the rest of the runtime's storage when an operator moves
	 * it.
	 *
	 * @return string Absolute path, no trailing slash.
	 */
	private static function layouts_dir(): string {
		$base = Config::get_base_directory();
		return \rtrim( $base, '/' ) . '/layouts';
	}

	/**
	 * Keep the entries that describe a node position and drop the rest.
	 *
	 * An entry survives when its id matches ID_PATTERN and its value is an
	 * array of at least two members whose first two are scalar or null and
	 * cast to finite floats. Dropped, therefore: a punctuated id, a value that
	 * is not an array, a single coordinate, and `1e500` overflowing to INF. A
	 * digit-only id is kept: PHP holds it as an integer key, as `7319`.
	 *
	 * The cast normalizes what JSON decoding produced — an int for a whole
	 * number, a string for `"12"` — so every stored coordinate is a float.
	 *
	 * @param array<array-key,mixed> $positions Node id => raw position, from the args.
	 *
	 * @return array<array-key,array{0:float,1:float}> Node id => [x, y].
	 */
	private static function sanitize_positions( array $positions ): array {
		$clean = [];
		foreach ( $positions as $id => $pos ) {
			if ( ! \is_array( $pos ) || \count( $pos ) < 2 ) {
				continue;
			}
			if ( ! \preg_match( self::ID_PATTERN, (string) $id ) ) {
				continue;
			}
			$raw_x = $pos[0];
			$raw_y = $pos[1];
			if ( ! \is_scalar( $raw_x ) && null !== $raw_x ) {
				continue;
			}
			if ( ! \is_scalar( $raw_y ) && null !== $raw_y ) {
				continue;
			}
			$x = (float) $raw_x;
			$y = (float) $raw_y;
			if ( ! \is_finite( $x ) || ! \is_finite( $y ) ) {
				continue;
			}
			$clean[ $id ] = [ $x, $y ];
		}
		return $clean;
	}

	/**
	 * The console manifest and the command table in one declaration.
	 * `Service_CI_Node` builds the dispatch table from `commands[]` here, so a
	 * command is named once and the `capability` beside it is the role below which
	 * `dispatch()` refuses it (ADR-26).
	 *
	 * @api Used by the substrate to provide UI etc.
	 *
	 * @return array<string,mixed>
	 */
	public static function node_schema(): array {
		return \array_merge( parent::node_schema(), [
			'category'    => 'Service',
			'description' => 'Per-topology canvas layout: get / save node positions.',
			'arguments'   => [],
			'commands'    => [
				[
					'name'        => 'get',
					'capability'  => Capabilities::READ,
					'description' => 'Read saved node positions for a layout name.',
					'args'        => [ [ 'name' => 'name', 'type' => 'string', 'required' => true, 'description' => 'The layout name, the topology name the console views it under.' ] ],
					'handler'     => static fn ( Command_Interpreter_Node $self, array $args ): array => self::cmd_get( $args ),
				],
				[
					'name'        => 'save',
					'capability'  => Capabilities::TUNE,
					'description' => 'Persist node positions for a layout: `save <name> <positions-json>`, the JSON an object, or "auto" to remove the saved layout. 1 MiB cap.',
					'args'        => [
						[ 'name' => 'name', 'type' => 'string', 'required' => true, 'description' => 'The layout name, the topology name the console views it under.' ],
						[ 'name' => 'positions', 'type' => 'json', 'required' => true, 'description' => 'A JSON object of node name to `[x, y]`, or "auto" to remove the saved layout.' ],
					],
					'handler'     => static fn ( Command_Interpreter_Node $self, array $args, array $envelope = [] ): array => self::cmd_save( $args, $envelope ),
				],
			],
		] );
	}

}
