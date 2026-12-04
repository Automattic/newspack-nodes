<?php
/**
 * The command surface of a process: it builds the node graph and dispatches the
 * shell vocabulary.
 *
 * @package Newspack_Nodes
 */

namespace Newspack_Nodes;

\defined( 'ABSPATH' ) || exit;

/**
 * Interprets TM_COMMAND messages and constructs the nodes they ask for.
 *
 * A process runs several of these — the main `_command_interpreter`, plus the
 * `{name}:config` interpreter every config-bearing node auto-wires — so code
 * must never assume it is the only one. `make_node` sinks each node it builds
 * into the interpreter that built it, which is what makes a bare `list_nodes`
 * mean "the nodes I made".
 *
 * Two policies stand in front of the command table and answer different questions.
 * `Core::$secure_level` is a per-process ratchet over what may still be DEFINED;
 * `Capabilities` asks who the caller is. Both are enforced in `dispatch()`
 * before the table lookup, so a subclass that installs its own commands through
 * `commands()` inherits them without wiring anything.
 */
class Command_Interpreter_Node extends Node {

	/**
	 * Process-wide default command-authorization policy. A verifier process — a
	 * worker, a `/command` request, an SSE stream — sets this once as it builds
	 * its graph, so EVERY interpreter in the process (the main
	 * `_command_interpreter` plus the patron interpreters embedded in Partitions
	 * and other config-bearing nodes) inherits it without per-instance wiring.
	 * Null → the built-in LOCAL-provenance check (client tier).
	 * Signature: `function ( Command_Interpreter_Node $ci, array $message ): bool`
	 * (true = allow). The interpreter comes first so a refusal is logged through
	 * the node that handled the command — the reason and the generic
	 * "unauthorized" suppression must land on ONE object, or every refusal logs
	 * twice under two different node names.
	 *
	 * @var \Closure|null
	 */
	public static ?\Closure $default_authorize = null;

	/**
	 * Wraps each command's handler once the command is known to exist, so a caller can
	 * never coin a verb name the wrapper sees; see docs/architecture-guide.md.
	 *
	 * The declared-role refusal (ADR-26), the secure-level refusal, the
	 * unknown-verb throw and the argument binding all run first, so a wrapper
	 * sees only a command its caller may run.
	 *
	 * One slot serves every plugin, so an assigner composes rather than
	 * replaces: it reads the current value and calls it from its own wrapper,
	 * or calls `$run` when it was null. Wrappers then nest in assignment order,
	 * the last assigned outermost.
	 *
	 * `$command` renders, on demand, the command as the REPL echoes it,
	 * `/<name>> <verb> <args>`, each token quoted, and only the shape of a
	 * command whose schema declares any argument `secret` — see
	 * `masked_command()` — so a wrapper that records it cannot leak a
	 * credential by forgetting to mask, and one that records nothing pays
	 * nothing. The raw tokens never cross the hook. A wrapper composing over
	 * an earlier one hands it `$command` unchanged.
	 *
	 * Signature: `function ( Command_Interpreter_Node $ci, string $verb, \Closure $run, \Closure $command ): mixed`,
	 * where `$command` is `\Closure(): string`.
	 *
	 * @var \Closure|null
	 */
	public static ?\Closure $around_dispatch = null;

	/**
	 * Verb classes disabled at each secure level, modeled on Tachikoma's
	 * %DISABLED. DECLARED per level — each entry says only what that level
	 * ADDS, which is how Tachikoma's Ruleset and Scheduler declare only their
	 * own level-3 commands. ENFORCED cumulatively: `refuse_at_secure_level()`
	 * refuses a class declared at ANY level at or below the current one, which
	 * is the union Tachikoma's `CommandInterpreter::disabled()` setter
	 * materializes by folding 1 into 2 and 2 into 3 when the map is assigned.
	 * Enforcing the levels one at a time instead would let a climb re-enable
	 * what a lower level disabled, and `secure` refuses to descend, so the
	 * refusal could never be put back.
	 *
	 * The ladder freezes definitions and never disables the machine: reads
	 * still read, wired flow still flows, defined commands still run.
	 *
	 * @var array<int,list<string>>
	 */
	private const DISABLED_CLASSES = [
		1 => [ 'make_node' ],
		2 => [ 'command_node' ],
		3 => [ 'connect_node' ],
	];

	/**
	 * Verb name => class, for the substrate's own commands. A node classifies its
	 * own commands through `node_schema()['verb_classes']`, so a consumer plugin
	 * joins a class without editing this file.
	 *
	 * @var array<string,string>
	 */
	private const VERB_CLASSES = [
		'make_node'       => 'make_node',
		'make'            => 'make_node',
		'move_node'       => 'make_node',
		'move'            => 'make_node',
		'mv'              => 'make_node',
		'remove_node'     => 'make_node',
		'remove'          => 'make_node',
		'rm'              => 'make_node',
		'connect_node'    => 'connect_node',
		'connect'         => 'connect_node',
		'disconnect_node' => 'connect_node',
		'disconnect'      => 'connect_node',
		'set_sink'        => 'connect_node',
		'register'        => 'connect_node',
		'unregister'      => 'connect_node',
		'reply_to'        => 'command_node',
	];

	/**
	 * Registered class namespace prefixes. `make_node('Tee')` resolves the first
	 * `{$prefix}Tee_Node` that exists, subclasses Node and is concrete. The
	 * catalog (Classes_CI) scans the composer classmap for FQCNs under these
	 * prefixes.
	 *
	 * @var array<string,bool> Prefix → true (set semantics).
	 */
	protected static array $namespaces = [];

	/**
	 * Shared default command table the bare `_command_interpreter` starts from.
	 *
	 * @var array<string,\Closure(Command_Interpreter_Node,list<string>,array<int,mixed>): mixed>|null Verb → handler. Initialized lazily.
	 */
	private static ?array $C = null;

	/**
	 * Per-command help text shown by `help`, keyed by canonical verb.
	 *
	 * @var array<string,string>|null
	 */
	private static ?array $H = null;

	/**
	 * Memoized `resolve_named()` SUCCESSES: base, then name and suffix →
	 * resolved FQCN. Misses are never stored, so a type that only becomes
	 * resolvable after a later `register_namespace()` still resolves — and
	 * the value is never null.
	 *
	 * @var array<string,class-string>
	 */
	private static array $resolve_cache = [];

	/**
	 * `declared_commands()`'s memo: each class's schema lists, keyed by class,
	 * then list, then verb name.
	 *
	 * @var array<string,array<string,array<string,array<array-key,mixed>>>>
	 */
	private static array $declarations = [];

	/**
	 * Per-instance override of $default_authorize (tests / special cases). Null →
	 * fall back to the static default. Same signature.
	 *
	 * @var \Closure|null
	 */
	public ?\Closure $authorize = null;

	/**
	 * Base commands that only READ, and so answer READ where every other command that
	 * is not declared by any schema demands MANAGE (ADR-26). Every dashboard on
	 * the site drives some of these — the debug overlay polls `dump_metadata`
	 * every tick — so the read surface stays open to a read-only caller the
	 * `/command` door admits. `base_role()` is the one reader.
	 *
	 * @var list<string>
	 */
	private const READ_VERBS = [
		'pwd',
		'list_nodes',
		'ls',
		'list_timers',
		'list_handles',
		'list_profiles',
		'dmesg',
		'dump_node',
		'dump',
		'dump_config',
		'dump_metadata',
		'stats',
		'uptime',
		'help',
	];

	/**
	 * Ceiling on a command body, in bytes — 1 MiB, the one cap every door reads.
	 * An MCP door refuses a request body past it in its `rest_pre_dispatch`
	 * filter, before WordPress decodes the body, and the
	 * `topologies` and `layouts` saves refuse a packed envelope past it, so the
	 * cap refuses a runaway blob without bounding any real topology or layout.
	 */
	public const MAX_BODY_BYTES = 1048576;

	/**
	 * Per-instance command table; defaults to self::$C. Patron nodes and
	 * `Service_CI_Node` subclasses install their own through `commands()`.
	 *
	 * @var array<string,callable>|null
	 */
	protected ?array $commands = null;

	/**
	 * Bounce a drain marker, interpret a local command, or forward everything else.
	 *
	 * Only a TM_COMMAND with an EMPTY TO and no TM_RESPONSE bit belongs to this
	 * interpreter; a non-empty TO means the command is still in transit toward
	 * another node, so it goes to the sink. Dispatching on a non-empty TO would
	 * make every interpreter along a path eat the commands meant for its
	 * downstream peers. The response bit is the other half of the guard: a command's
	 * reply is minted TM_COMMAND|TM_RESPONSE, so one arriving with its TO already
	 * peeled empty passes through instead of re-entering the command table. TM_PING
	 * and TM_EOF with an empty TO bounce back along FROM: the cli emits that
	 * TM_EOF when stdin closes and leaves its drain loop running until the bounce
	 * arrives, so replies still in flight reach the terminal first.
	 *
	 * @param array<int,mixed> $message Inbound message.
	 */
	public function fill( array $message ): void {
		$sink = $this->require_sink();
		++$this->counter;

		$type_raw = $message[ Message::TYPE ];
		$type     = Core::num_int( $type_raw );

		if ( ( $type & ( Message::TM_PING | Message::TM_EOF ) ) && '' === $message[ Message::TO ] ) {
			$message[ Message::TO ] = $message[ Message::FROM ];
			$sink->fill( $message );
			return;
		}

		if ( Message::is_request_command( $type ) && '' === $message[ Message::TO ] ) {
			$this->interpret( $message );
			return;
		}
		$sink->fill( $message );
	}

	/**
	 * Authorize one command, dispatch it, and route the reply.
	 *
	 * A handler refuses by throwing, and the catch here is that contract — which
	 * is why a command never carries its own try/catch. `Worker_Should_Stop` is
	 * control flow rather than a command error, so it re-throws (ADR-14). The
	 * reply goes TO=FROM carrying the inbound ID and KEY, because the address
	 * the caller minted IS the correlation (ADR-7); an empty string result
	 * sends nothing.
	 *
	 * A TM_NOREPLY command — every line a topology load sends — asked for no
	 * reply, so a TM_ERROR can never carry its failure: the refusal, or the
	 * throwable the command raised, propagates to whatever filled the command,
	 * and a broken line fails the load instead of booting half a graph.
	 *
	 * A VALUE that is not an array, or that carries no `name` key, is dropped
	 * instead — `drop_message()` leaves one rate-limited audit line, and the
	 * caller gets no reply at all.
	 *
	 * @param array<int,mixed> $message Incoming command Message to interpret.
	 * @throws \Throwable A stop from the command; any failure of a TM_NOREPLY command.
	 */
	private function interpret( array $message ): void {
		$cmd = $message[ Message::VALUE ];
		if ( ! \is_array( $cmd ) || ! isset( $cmd['name'] ) ) {
			$this->drop_message( $message, 'invalid command struct' );
			return;
		}
		$name_raw  = $cmd['name'];
		$args_raw  = $cmd['arguments'] ?? [];
		$cmd_name  = Core::as_string( $name_raw );
		$cmd_args  = \is_array( $args_raw ) ? \array_values( \array_map( static fn ( $v ): string => Core::as_string( $v ), $args_raw ) ) : [];

		// Authorize every command (LOCAL taint client-side, HMAC on verifiers).
		$authorize = $this->authorize ?? self::$default_authorize
			?? static fn ( self $ci, array $m ): bool => isset( $m[ Message::LOCAL ] );
		// @longform A scoped session's ceiling belongs to ONE
		// command: authorize installs it, dispatch runs under it,
		// and this restores whatever stood before. Without the
		// restore the last verified scope outlives its command —
		// harmless in a request handling one, and a worker stuck
		// at the first caller's ceiling for its whole ~595s life.
		$prior_scope = Capabilities::$session_scope;
		$prior_label = Capabilities::$session_label;
		$noreply     = 0 !== ( Core::int( $message[ Message::TYPE ] ) & Message::TM_NOREPLY );
		try {
			if ( ! $authorize( $this, $message ) ) {
				if ( $noreply ) {
					throw new \RuntimeException( \esc_html( "unauthorized: {$cmd_name}" ) );
				}
				$result    = 'unauthorized: ' . $cmd_name;
				$resp_type = Message::TM_COMMAND | Message::TM_ERROR;
				// authorize may have logged the reason; skip the generic one.
			} else {
				// Handlers throw freely; wrapped as TM_COMMAND|TM_ERROR.
				try {
					$result = $this->dispatch(
						$cmd_name,
						$cmd_args,
						$message
					);
					$resp_type = Message::TM_COMMAND | Message::TM_RESPONSE;
				} catch ( \Throwable $e ) {
					// A stop (ADR-14), or a failure that a reply cannot carry.
					if ( $noreply || $e instanceof Worker_Should_Stop ) {
						throw $e;
					}
					// An engine error's own words go to a MANAGE caller alone.
					$result    = Core::caller_message( $e, $cmd_name ) . "\n";
					$resp_type = Message::TM_COMMAND | Message::TM_ERROR;
				}
			}
		} finally {
			Capabilities::$session_scope = $prior_scope;
			Capabilities::$session_label = $prior_label;
		}

		// One terminator per string reply; structs pass through untouched.
		if ( \is_string( $result ) && '' !== $result && ! \str_ends_with( $result, "\n" ) ) {
			$result .= "\n";
		}

		// Fail loud on a missing sink, a no-reply command included.
		$this->require_sink();

		if ( $noreply ) {
			return;
		}

		if ( '' !== $result ) {
			$response                   = Message::new_message();
			$response[ Message::TYPE ]  = $resp_type;
			$response[ Message::ID ]    = $message[ Message::ID ];
			$response[ Message::VALUE ] = [
				'name'      => $cmd_name,
				'arguments' => $cmd_args,
				'payload'   => $result,
			];
			$this->answer( $message, $response );
		}
	}

	/**
	 * Send a reply to a command, addressed as every reply is (ADR-7): FROM this
	 * interpreter, TO the command's FROM, which walks its breadcrumb back, and
	 * the command's KEY echoed for the client. The reply's own ID stands.
	 *
	 * @param array<int|string,mixed> $command The command answered.
	 * @param array<int,mixed>        $reply   The reply, TYPE, ID and VALUE set.
	 */
	public function answer( array $command, array $reply ): void {
		$reply[ Message::FROM ] = $this->name;
		$reply[ Message::TO ]   = $command[ Message::FROM ] ?? '';
		$reply[ Message::KEY ]  = $command[ Message::KEY ] ?? '';
		$this->require_sink()->fill( $reply );
	}

	/**
	 * Dispatch a command by name. The result rides the Message VALUE unencoded (never
	 * JSON here).
	 *
	 * The role the command's schema declares is checked first, through
	 * `Capabilities::require_command()`, so a caller lacking it learns nothing
	 * the command would say — not whether it exists, not the args it binds — and
	 * a handler never checks a role of its own (ADR-26). The secure-level
	 * refusal follows, then the unknown-verb throw; all three sit BEFORE the
	 * command table, so they cover a subclass's own table as well as the shared
	 * one.
	 *
	 * A command whose schema declares `args` — a service CI's own schema, or for a
	 * `:config` interpreter its patron's schema — has its tokens bound by `Command_Args::bind()`
	 * before `$around_dispatch`, as an unknown verb is refused before it, so the
	 * handler receives the values by NAME, a binding refusal is the command's own
	 * TM_ERROR, and a wrapper never renders a command that does not fit — a
	 * secret given by position among them (ADR-25). A command declaring no `args`
	 * receives its tokens as they came.
	 *
	 * @param string           $name     Verb name.
	 * @param list<string>     $args     Pre-split argument tokens.
	 * @param array<int,mixed> $envelope Inbound TM_COMMAND message, or [] for inline calls.
	 * @return mixed The handler's return value, a string or a struct, unencoded.
	 */
	public function dispatch( string $name, array $args = [], array $envelope = [] ): mixed {
		Capabilities::require_command( $this->capability_for( $name ) );
		$refusal = $this->refuse_at_secure_level( $name );
		if ( null !== $refusal ) {
			throw new \RuntimeException( \esc_html( $refusal ) );
		}
		$commands = $this->commands();
		if ( ! isset( $commands[ $name ] ) ) {
			throw new \InvalidArgumentException( \esc_html( "unknown command: {$name}" ) );
		}
		$specs = $this->declared_args( $name );
		$bound = null === $specs ? $args : Command_Args::bind( $specs, self::arg_strings( $args ) );
		$run   = fn (): mixed => $commands[ $name ]( $this, $bound, $envelope );
		if ( null === self::$around_dispatch ) {
			return $run();
		}
		$command = fn (): string => $this->masked_command( $name, $args );
		return ( self::$around_dispatch )( $this, $name, $run, $command );
	}

	/**
	 * The command as the REPL echoes it, `/<name>> <verb> <args>`, each token
	 * quoted by `serialize_args()`.
	 *
	 * An arg the command's schema declares `secret` renders as
	 * `--<name>=<redacted>`; `Command_Args::bind()` refuses one given by
	 * position, so a secret is always named. Every other token renders
	 * verbatim.
	 *
	 * It is total over whatever `dispatch()` accepts, so logging can never
	 * change whether a command runs: the array is reindexed, and a non-string
	 * token renders through `Core::as_string()`, as `command_summary()` renders
	 * a dropped message's arguments.
	 *
	 * @param string                 $verb Verb name.
	 * @param array<array-key,mixed> $args Arguments as handed to `dispatch()`.
	 */
	private function masked_command( string $verb, array $args ): string {
		$specs  = $this->declared_args( $verb ) ?? [];
		$secret = [];
		foreach ( $specs as $spec ) {
			if ( true === ( $spec['secret'] ?? false ) ) {
				$secret[ Core::as_string( $spec['name'] ?? '' ) ] = true;
			}
		}
		$tokens = [];
		foreach ( self::arg_strings( $args ) as $token ) {
			$eq       = \strpos( $token, '=' );
			$tokens[] = false !== $eq && \str_starts_with( $token, '--' ) && isset( $secret[ \substr( $token, 2, $eq - 2 ) ] )
				? \substr( $token, 0, $eq + 1 ) . self::REDACTED
				: $token;
		}
		return "/{$this->name}> " . self::serialize_args( [ $verb, ...$tokens ] );
	}

	/**
	 * The `args` $verb's schema entry declares, or null when it declares no
	 * `args` key.
	 *
	 * @param string $verb Verb name.
	 * @return list<array<array-key,mixed>>|null
	 */
	private function declared_args( string $verb ): ?array {
		$args = $this->declaration( $verb )['args'] ?? null;
		return \is_array( $args ) ? \array_values( \array_filter( $args, '\is_array' ) ) : null;
	}

	/**
	 * The role $verb demands here: the `capability` its schema entry declares,
	 * MANAGE when the entry declares none; for a command that is not named in any
	 * schema, what `base_role()` answers (ADR-26). A schema may declare a
	 * WordPress capability as `wp:<capability>`, which
	 * `Capabilities::require_command()` asks the signed-in user for.
	 *
	 * @param string $verb Verb name.
	 * @return string One of Capabilities::READ|TUNE|MANAGE, or whatever a schema declares.
	 */
	private function capability_for( string $verb ): string {
		$declared = $this->declaration( $verb );
		if ( null !== $declared ) {
			return Core::as_string( $declared['capability'] ?? Capabilities::MANAGE, Capabilities::MANAGE );
		}
		return self::base_role( $verb );
	}

	/**
	 * The role a base command demands where it is undeclared: READ for
	 * one of the read-only `READ_VERBS`, matched exactly, MANAGE for any other
	 * (ADR-26). `workers inspect` sends a worker only a command this answers
	 * READ for.
	 *
	 * @param string $verb Verb name.
	 * @return string Capabilities::READ or Capabilities::MANAGE.
	 */
	public static function base_role( string $verb ): string {
		return \in_array( $verb, self::READ_VERBS, true ) ? Capabilities::READ : Capabilities::MANAGE;
	}

	/**
	 * $verb's `commands` entry in the schema declaring this interpreter's
	 * commands — the patron's for a `:config` interpreter, this class's own
	 * otherwise. Null when the schema does not name the verb.
	 *
	 * @param string $verb Verb name.
	 * @return array<array-key,mixed>|null
	 */
	private function declaration( string $verb ): ?array {
		return self::declared_commands( ( $this->patron() ?? $this )::class )[ $verb ] ?? null;
	}

	/**
	 * $class's `node_schema()[ $list ]` — `commands` or `requests` — keyed by
	 * verb name: the one reader of either list, which every dispatch table,
	 * dump, forwarder, request answer and catalog filters in its own terms. An
	 * entry is a declaration when it carries a non-empty name, so a non-array entry,
	 * which carries none, is not one. A class's schema is static, so each list
	 * is read once per process.
	 *
	 * @param class-string<Node>     $class Class whose schema declares the list.
	 * @param 'commands'|'requests' $list  Schema list to read.
	 * @return array<string,array<array-key,mixed>>
	 */
	public static function declared_commands( string $class, string $list = 'commands' ): array {
		if ( ! isset( self::$declarations[ $class ][ $list ] ) ) {
			$by_verb = [];
			foreach ( Core::arr( $class::node_schema()[ $list ] ?? [] ) as $declared ) {
				$entry = Core::arr( $declared );
				$name  = Core::as_string( $entry['name'] ?? '' );
				if ( '' !== $name ) {
					$by_verb[ $name ] = $entry;
				}
			}
			self::$declarations[ $class ][ $list ] = $by_verb;
		}
		return self::$declarations[ $class ][ $list ];
	}

	/**
	 * Construct a registered Node subclass, name it, sink it into this interpreter,
	 * and return it.
	 *
	 * The constructor is called with NO arguments (ADR-11): the tokens reach the
	 * node through `arguments()`, and a subclass reads them in
	 * `parse_schema_args()`. A non-scalar argument is dropped with a warning
	 * naming the node, because `arguments()` has to stay a flat token list for
	 * `dump_config()` to round-trip. Redeclaring a name with the same class and
	 * the same tokens returns the node already registered, so reloading a topology
	 * is idempotent while a genuine collision throws. A node born under a traced
	 * interpreter inherits its `debug_state`, so `trace` covers what comes next.
	 * A node that refuses its arguments is torn down again, and a teardown that
	 * throws too escapes beside the refusal.
	 *
	 * @param string $type    Shell name (resolved as `{$prefix}{$type}_Node`, or the bare base `Node`).
	 * @param string $name    Unique name for the new node (registered with Core).
	 * @param mixed  ...$args Positional argument tokens, stringified into `arguments()`.
	 * @return Node|null Null when the registered namespaces do not yield a
	 *                   concrete Node.
	 */
	public function make_node( string $type, string $name, ...$args ): ?Node {
		$fqcn = self::resolve_class( $type );
		if ( null === $fqcn ) {
			return null;
		}
		$ref = new \ReflectionClass( $fqcn );
		// Defensive: resolve_class() already skips abstract classes.
		if ( $ref->isAbstract() ) {
			return null;
		}
		$scalar_args = \array_filter( $args, '\is_scalar' );
		if ( \count( $scalar_args ) !== \count( $args ) ) {
			Core::stderr( "make_node {$type} {$name}: non-scalar positional arg filtered (assign object deps as public properties)" );
		}
		$arg_tokens = \array_map( static fn ( $a ): string => (string) $a, \array_values( $scalar_args ) );

		// Identical redeclaration collapses; a conflict throws.
		$existing = Core::node( $name );
		if ( null !== $existing ) {
			if ( $existing::class === $fqcn && $existing->arguments() === $arg_tokens ) {
				return $existing;
			}
			$prior = \implode( ' ', $existing->arguments() );
			$next  = \implode( ' ', $arg_tokens );
			throw new \RuntimeException(
				\esc_html( "make_node conflict: '$name' already declared as " . $existing::class . " '$prior', redeclared as $type '$next'" )
			);
		}

		// Tachikoma sequence; object deps public props set post-construction.
		$node = new $fqcn();
		try {
			$node->name( $name );
			$node->arguments( $arg_tokens );
			$node->sink( $this );
			if ( $this->debug_state() > 0 ) {
				$node->debug_state( $this->debug_state() );
			}
		} catch ( \Throwable $e ) {
			// name() registers first, so a reject orphans. Tachikoma CI:2701.
			Worker_Should_Stop::raise( [ $e, ...Worker_Should_Stop::attempt( $node->remove_node( ... ) ) ] );
		}
		return $node;
	}

	/**
	 * Default `help` for an interpreter with a custom command table: its verb names, sorted,
	 * one per line (includes `help` itself). The base table's own `help` command in self::$C
	 * displaces this with the tabulated topic list and the per-topic text.
	 *
	 * @return string Newline-separated sorted verb names.
	 */
	protected function default_help(): string {
		$names = \array_keys( $this->commands() );
		\sort( $names );
		return \implode( "\n", $names ) . "\n";
	}

	/**
	 * Per-instance command-table accessor; falls back to self::$C.
	 *
	 * A table passed here REPLACES the instance table. The JS port's `commands()`
	 * merges instead, so a caller cannot carry one port's assumption to the other.
	 *
	 * @param array<string,callable>|null $table Replacement command table.
	 * @return array<string,callable>
	 */
	public function commands( ?array $table = null ): array {
		if ( null !== $table ) {
			$this->commands = $table;
		}
		if ( null === $this->commands ) {
			self::init_C();
			$this->commands = self::$C ?? [];
		}
		// Every interpreter answers `help`; base's richer one never overridden.
		if ( ! isset( $this->commands['help'] ) ) {
			$this->commands['help'] = static fn ( Command_Interpreter_Node $self, array $args = [], array $envelope = [] ): string => $self->default_help();
		}
		return $this->commands;
	}

	/**
	 * Build the shared help and dispatch tables, once per process.
	 *
	 * A closure is not a constant expression, so neither table can be a class
	 * constant; the null guard makes the build idempotent and every interpreter
	 * falling back to the shared table pays for it once.
	 */
	private static function init_C(): void {
		if ( null !== self::$C ) {
			return;
		}
		self::$H = [
			// interpreter-dispatched commands.
			'secure'   => "secure [<level>]\n    note: climbs 1..3 and never descends; each level removes management commands.\n",
			'insecure' => "insecure\n    note: declares this process deliberately unratcheted; refused once secured.\n",
			'make_node' => "make_node <type> <name> [<arguments>]\n    alias: make\n",
			'set_sink'  => "set_sink <node> <target>\n",
			'connect_node' => "connect_node <node> [<target>]\n    alias: connect\n    note: <target> defaults to the issuing message's FROM — tails\n          the node's flow back to your own cli/SSE session.\n",
			'disconnect_node' => "disconnect_node <node> [<target>]\n    alias: disconnect\n    note: for a Tee, <target> defaults to the issuing message's FROM\n          — undoes a default `connect_node <tee>` for this session.\n",
			'register' => "register <source name> <target name> <event>\n",
			'unregister' => "unregister <source name> <target name> <event>\n",
			'remove_node' => "remove_node <node name> [<more names>...]\nremove_node -a <anchored regex glob>\n    aliases: remove, rm\n",
			'move_node' => "move_node <node name> <new name>\n    aliases: move, mv\n",
			'list_nodes' => "list_nodes [ -clst ] [ <node name> ]\n"
				. "list_nodes -a [ -clst ] [ <regex glob> ]\n"
				. "    -c show message counters\n"
				. "    -l show counters and targets\n"
				. "    -s show sinks\n"
				. "    -t show targets\n"
				. "    -a show all nodes matching regex glob\n"
				. "       show all nodes if regex glob is omitted\n"
				. "    note: Without -a, the argument specifies a node;\n"
				. "          all nodes sinking into the specified node are displayed.\n"
				. "    alias: ls\n",
			'list_timers' => "list_timers [-s]\n    note: all timers (ID, ACTIVE, INTERVAL ms, MODE, NEXT ms,\n          ONESHOT, FIRES, TYPE, NAME). NEXT <= 0 with a climbing\n          FIRES = a spinner.\n    -s: the same rows as a struct, for a view that wants to sort them.\n",
			'list_handles' => "list_handles [-s]\n    note: registered cURL multi handles the drain loop selects on\n          (ID, COUNT msgs, TYPE, NAME).\n    -s: the same rows as a struct, for a view that wants to sort them.\n",
			'profile' => "profile [ on | off ]\n"
				. "    no args: toggle _router dispatch profiling (per-node self time).\n"
				. "    on|off:  idempotent set — the form scripts and UI use, since\n"
				. "             a known desired state never races a stale toggle.\n"
				. "    note: while on, _router times each dispatch; read the table\n"
				. "          with list_profiles.\n",
			'list_profiles' => "list_profiles [-s] [ <regex glob> ]\n    note: per-node self-time table, slowest average first; `total`\n          shows only the --total-- row.\n    -s: the same rows as a struct, --total-- included, for a view\n        that wants to sort them.\n",
			'dump_node' => "dump_node <node name> [<keys>]\n    alias: dump\n",
			'dump_config' => "dump_config [ <regex glob> ]\n",
			'dump_metadata' => "dump_metadata [<node> | -o <node>... | -s]\n    note: a JSON object keyed by node name, carrying `class`,\n          `counter`, `sink`, `target`, `debug_state` and `arguments`.\n          One round-trip gives a GUI everything it needs to render\n          the graph.\n    -o: each node named, then each sidecar it lists.\n    -s: the whole graph, then every sidecar at any depth.\n",
			'trace' => "trace [ <node name> [ <level> ] ]\n"
				. "    no args:      toggle this CommandInterpreter's debug_state.\n"
				. "    name only:    toggle that node's debug_state.\n"
				. "    name <n>:     set that node's debug_state to <n>.\n"
				. "    note: when set, the node emits a TM_STRUCT trace to _repl\n"
				. "          on every set_state() call.\n"
				. "          cli sessions and the SSE controller see the trace in real time.\n"
				. "          New nodes created by `make_node` inherit this interpreter's level.\n",
			'pwd' => "pwd\n",
			'log' => "log <message>\n    note: prints <message> to stderr (server-side debug log).\n",
			'dmesg' => "dmesg\n    note: print the recent server-side stderr tail (last 100 lines).\n",
			'uptime' => "uptime\n    note: clock-time, plus days+HH:MM:SS since Core::reset() (worker spawn).\n",
			'shutdown' => "shutdown\n    note: stops this process as SIGTERM does; the worker leaves as any stop does.\n",
			'stats' => "stats [-a] [<regex>]\n    columns: NAME COUNT LGST_MSG READ WRITTEN.\n    default: sibling nodes of this interpreter; -a: all nodes.\n",
			'help' => "help [ <topic> ]\n",

			// Shell-handled commands, listed only so `help` covers them too.
			'cd' => "cd [ <path> ]\n    alias: chdir\n    note: empty path resets cwd to the local interpreter.\n",
			'include' => "include <file>\n    note: shell builtin — reads <file> and evals each line through\n          THIS shell, as though piped into the REPL (cwd and vars\n          apply). Never a wire command.\n",
			'debug_level' => "debug_level [0|1|2]\n    note: sets the local Dumper verbosity level.\n",
			'tell_node' => "tell_node <path> <info>\n    alias: tell\n    note: emits TM_INFO at prefix(<path>); fire-and-forget broadcast.\n",
			'send_node' => "send_node <path> <bytes>\n    alias: send\n    note: emits TM_BYTESTREAM at prefix(<path>).\n",
			'send_struct' => "send_struct <path> <json>\n    note: emits TM_STRUCT at prefix(<path>).\n",
			'request_struct' => "request_struct <path> <json>\n    alias: request_struct_node\n    note: emits TM_REQUEST|TM_STRUCT at prefix(<path>); VALUE is the\n          decoded JSON as given, e.g. {\"ADD\":{\"k\":[\"v\",60]}}.\n",
			'send_eof' => "send_eof <path>\n    note: emits TM_EOF at prefix(<path>).\n",
			'command_node' => "command_node <path> <verb> [<arguments>]\n    aliases: command, cmd\n    note: dispatches a TM_COMMAND at prefix(<path>) without changing cwd.\n",
			'request_node' => "request_node <path> [<value>]\n    alias: request\n    note: emits TM_REQUEST at prefix(<path>); receiver replies via TO=FROM.\n",
			'reply_to' => "reply_to <node path> <command>\n    note: runs <command> HERE but routes its reply to <node path>\n          (inverse of command_node). Lets a worker drive a remote\n          interpreter's output to one session.\n",
			'ping' => "ping <path>\n    note: round-trips a TM_PING; receiver bounces TO=FROM. Output shows RTT.\n",
			'show_parse' => "show_parse\n   note: toggles parsed command dump for every command.\n",
			'status' => "status\n    note: local cli mode summary (no command sent).\n",
		];
		self::$C = [
			'secure'          => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_secure( self::arg_strings( $args ) ),
			'insecure'        => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_insecure(),
			'make_node'       => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_make_node( $self, self::arg_strings( $args ) ),
			'make'            => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_make_node( $self, self::arg_strings( $args ) ),
			'pwd'             => fn ( Command_Interpreter_Node $self, array $args, array $message ): string => self::cmd_pwd( self::arg_strings( $args ), $message ),
			'set_sink'        => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_set_sink( self::arg_strings( $args ) ),
			'connect_node'    => fn ( Command_Interpreter_Node $self, array $args, array $envelope = [] ): string => self::cmd_connect_node( self::arg_strings( $args ), $envelope ),
			'connect'         => fn ( Command_Interpreter_Node $self, array $args, array $envelope = [] ): string => self::cmd_connect_node( self::arg_strings( $args ), $envelope ),
			'disconnect_node' => fn ( Command_Interpreter_Node $self, array $args, array $envelope = [] ): string => self::cmd_disconnect_node( self::arg_strings( $args ), $envelope ),
			'disconnect'      => fn ( Command_Interpreter_Node $self, array $args, array $envelope = [] ): string => self::cmd_disconnect_node( self::arg_strings( $args ), $envelope ),
			'register'        => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_register( self::arg_strings( $args ) ),
			'unregister'      => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_unregister( self::arg_strings( $args ) ),
			'move_node'       => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_move_node( self::arg_strings( $args ) ),
			'move'            => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_move_node( self::arg_strings( $args ) ),
			'mv'              => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_move_node( self::arg_strings( $args ) ),
			'remove_node'     => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_remove_node( $self, self::arg_strings( $args ) ),
			'remove'          => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_remove_node( $self, self::arg_strings( $args ) ),
			'rm'              => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_remove_node( $self, self::arg_strings( $args ) ),
			'list_nodes'      => fn ( Command_Interpreter_Node $self, array $args, array $envelope = [] ): string => self::cmd_list_nodes( $self, self::arg_strings( $args ), $envelope ),
			'ls'              => fn ( Command_Interpreter_Node $self, array $args, array $envelope = [] ): string => self::cmd_list_nodes( $self, self::arg_strings( $args ), $envelope ),
			'list_timers'     => fn ( Command_Interpreter_Node $self, array $args ): string|array => self::cmd_list_timers( \in_array( '-s', $args, true ) ),
			'list_handles'    => fn ( Command_Interpreter_Node $self, array $args ): string|array => self::cmd_list_handles( \in_array( '-s', $args, true ) ),
			'profile'         => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_profile( Core::as_string( $args[0] ?? '' ) ),
			'list_profiles'   => fn ( Command_Interpreter_Node $self, array $args ): string|array => self::cmd_list_profiles(
				Core::as_string( \current( \array_filter( $args, static fn ( $a ): bool => '-s' !== $a ) ) ?: '' ),
				\in_array( '-s', $args, true )
			),
			'log'             => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_log( $self, self::arg_strings( $args ) ),
			'dmesg'           => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_dmesg(),
			'dump_node'       => fn ( Command_Interpreter_Node $self, array $args ): mixed => self::cmd_dump_node( self::arg_strings( $args ) ),
			'dump'            => fn ( Command_Interpreter_Node $self, array $args ): mixed => self::cmd_dump_node( self::arg_strings( $args ) ),
			'dump_config'     => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_dump_config( Core::as_string( $args[0] ?? '' ) ),
			'dump_metadata'   => fn ( Command_Interpreter_Node $self, array $args, array $envelope = [] ): mixed => self::cmd_dump_metadata( \array_values( \array_map( Core::as_string( ... ), $args ) ), \is_string( $envelope[ Message::FROM ] ?? null ) ? $envelope[ Message::FROM ] : '' ),
			'stats'           => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_stats( $self, self::arg_strings( $args ) ),
			'uptime'          => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_uptime(),
			'shutdown'        => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_shutdown(),
			'trace'           => fn ( Command_Interpreter_Node $self, array $args ): string => self::cmd_trace( $self, self::arg_strings( $args ) ),
			'help'            => fn ( Command_Interpreter_Node $self, array $args, array $envelope = [] ): string => self::cmd_help( self::arg_strings( $args ), $envelope ),
			'reply_to'        => fn ( Command_Interpreter_Node $self, array $args, array $envelope = [] ): string => self::cmd_reply_to( $self, self::arg_strings( $args ) ),
		];
	}

	/**
	 * Refuse a command whose class is disabled at the current secure level, or
	 * null to proceed. VERB_CLASSES answers first; a verb it does not name falls
	 * through to the patron's `node_schema()['verb_classes']`.
	 *
	 * The caller RAISES this: a denial is not a result, and Tachikoma treats a
	 * disabled command as an authorization failure rather than a reply.
	 */
	private function refuse_at_secure_level( string $verb ): ?string {
		$level = Core::$secure_level ?? 0;
		$class = self::VERB_CLASSES[ $verb ] ?? $this->schema_verb_class( $verb );
		if ( '' === $class ) {
			return null;
		}
		foreach ( self::DISABLED_CLASSES as $at => $classes ) {
			if ( $at <= $level && \in_array( $class, $classes, true ) ) {
				return "{$verb} is disabled at secure level {$level}";
			}
		}
		return null;
	}

	/** The patron's class for a verb, or this node's own; '' when unclassified. */
	private function schema_verb_class( string $verb ): string {
		$schema = $this->command_schema();
		$map    = \is_array( $schema['verb_classes'] ?? null ) ? $schema['verb_classes'] : [];
		return Core::as_string( $map[ $verb ] ?? '' );
	}

	/**
	 * The schema declaring this interpreter's commands: its patron's schema, or its own.
	 *
	 * @return array<string,mixed>
	 */
	private function command_schema(): array {
		$patron = $this->patron();
		return null !== $patron ? $patron::node_schema() : static::node_schema();
	}

	/**
	 * `list_nodes` (alias `ls`): default=siblings, `-a [glob]`=all, `<name>`=that sink's children.
	 *
	 * Flags: `-c` count, `-s` sink, `-t` target, `-l` = -ct.
	 *
	 * @param list<string>            $args     Command arguments.
	 * @param array<array-key,mixed> $envelope The command Message.
	 */
	private static function cmd_list_nodes( Command_Interpreter_Node $self, array $args, array $envelope = [] ): string {
		$is_completion = 'completion' === ( $envelope[ Message::KEY ] ?? '' );
		$list_matches  = false;
		$show_count    = false;
		$show_sink     = false;
		$show_target   = false;
		$argv          = [];

		foreach ( $args as $tok ) {
			if ( '' === $tok ) {
				continue;
			}
			if ( \preg_match( '/^-([aclst]+)$/D', $tok, $m ) ) {
				$length = \strlen( $m[1] );
				for ( $i = 0; $i < $length; ++$i ) {
					$opt = $m[1][ $i ];
					if ( 'a' === $opt ) { $list_matches = true; }
					if ( 'c' === $opt ) { $show_count   = true; }
					if ( 'l' === $opt ) { $show_count   = true; $show_target = true; }
					if ( 's' === $opt ) { $show_sink    = true; }
					if ( 't' === $opt ) { $show_target  = true; }
				}
				continue;
			}
			$argv[] = $tok;
		}

		// Completion: bare names, every node (like -a), for `cd <tab>`.
		if ( $is_completion ) {
			$show_count   = false;
			$show_sink    = false;
			$show_target  = false;
			$list_matches = true;
		}

		$dirs   = [];
		$header = [];
		$any_extra = $show_count || $show_sink || $show_target;
		if ( $show_count ) { $dirs[] = 'right'; $header[] = 'COUNT'; }
		$dirs[]   = 'left';
		$header[] = 'NAME';
		if ( $show_sink )   { $dirs[] = 'left'; $header[] = 'SINK';   }
		if ( $show_target ) { $dirs[] = 'left'; $header[] = 'TARGET'; }

		$rows = [];

		if ( ! $list_matches && ! empty( $argv ) ) {
			foreach ( $argv as $name ) {
				if ( Core::node( $name ) === null ) {
					throw new \RuntimeException( \esc_html( "can't find node \"$name\"" ) );
				}
			}
		}

		$globs = empty( $argv ) ? [ null ] : $argv;

		$all_names = \array_keys( Core::$nodes_by_name );
		\sort( $all_names );

		foreach ( $globs as $glob ) {
			$matched = false;
			foreach ( $all_names as $name ) {
				/** @var \Newspack_Nodes\Node|null $node Node from the registry. */
				$node = Core::node( $name );
				if ( null === $node ) {
					continue;
				}
				$sink_name  = $node->sink() ? $node->sink()->name() : '';
				$target_str = \implode( ', ', $node->display_targets() );

				if ( $list_matches ) {
					if ( null !== $glob && ! @\preg_match( "/$glob/", $name ) ) {
						continue;
					}
				} else {
					if ( null === $glob ) {
						// Default: siblings — sink IS this interpreter.
						if ( $self->name() !== $sink_name ) {
							continue;
						}
					} else {
						if ( $glob !== $sink_name ) {
							continue;
						}
					}
				}

				$matched = true;
				$row     = [];
				if ( $show_count ) { $row[] = (string) $node->counter(); }
				$row[] = $name;
				if ( $show_sink )   { $row[] = '' !== $sink_name ? "> $sink_name"    : '- '; }
				if ( $show_target ) { $row[] = '' !== $target_str ? "-> $target_str" : '- '; }
				$rows[] = $row;
			}

			if ( $list_matches && null !== $glob && ! $matched ) {
				$rows[] = [ 'no matches' ];
			}
		}

		// Render: with column flags, include header. Otherwise plain names.
		if ( ! $any_extra ) {
			$names = [];
			foreach ( $rows as $r ) {
				$names[] = $r[0];
			}
			return \implode( "\n", $names ) . "\n";
		}
		return self::tabulate( $dirs, $header, $rows );
	}

	/**
	 * `dump_metadata [<node> | -o <node>... | -s]` — the per-node snapshot the
	 * GUI canvas renders.
	 *
	 * Naming a node returns that node alone, or an empty map once it is gone or
	 * its schema is `hidden`, so a refresh after one mutation costs a one-node
	 * round-trip. `-o` returns each node named and then each of its
	 * `sidecars()`, so the console asks for an owner's sidecars, which the
	 * schematic never draws, by the owner's name alone however many it owns.
	 * With no argument the whole map comes back, carrying a `_header` row and
	 * leaving out every `owned()` node, then every `hidden` one, so an owned
	 * node's schema is built once, by its owner's `sidecars()`. A node another
	 * published names that publisher under `owner`, because `remove_node` and
	 * `move_node` refuse it, and an owner's row lists its `sidecars()`.
	 * `-s` takes no node and adds to the whole map the row of every node
	 * reachable from it through `sidecars()`, breadth first and each once, so
	 * one ask covers a graph and its sidecars at every depth.
	 *
	 * @param list<string> $args The tokens: `-o` and nodes, `-s`, one node, or none.
	 * @param string       $pwd  Requesting session's reverse_cwd (inbound FROM); stamped into `_header` on a full snapshot.
	 * @return array<array-key,array<string,mixed>>
	 * @throws \RuntimeException When `-s` comes with anything else.
	 */
	private static function cmd_dump_metadata( array $args, string $pwd ): array {
		$names         = \array_values( \array_diff( $args, [ '', '-s' ] ) );
		$with_sidecars = \in_array( '-s', $args, true );
		if ( $with_sidecars && [] !== $names ) {
			throw new \RuntimeException( 'dump_metadata -s takes no node' );
		}
		if ( \in_array( '-o', $names, true ) ) {
			return self::owned_metadata( \array_values( \array_diff( $names, [ '-o' ] ) ) );
		}
		if ( [] !== $names ) {
			$node = Core::node( $names[0] );
			if ( null === $node ) {
				return [];
			}
			$schema = $node::node_schema();
			return Node::hidden( $schema ) ? [] : [ $names[0] => self::metadata_row( $names[0], $node, $schema ) ];
		}
		$out   = [];
		$nodes = [];
		/** @var \Newspack_Nodes\Node $node Each registered node. */
		foreach ( Core::$nodes_by_name as $name => $node ) {
			if ( $node->owned() ) {
				continue;
			}
			$schema = $node::node_schema();
			if ( ! Node::hidden( $schema ) ) {
				$out[ $name ] = self::metadata_row( $name, $node, $schema );
				$nodes[]      = $node;
			}
		}
		if ( $with_sidecars ) {
			// The walk appends what it finds, so it goes breadth first.
			for ( $i = 0; isset( $nodes[ $i ] ); ++$i ) {
				\array_push( $nodes, ...self::add_sidecar_rows( $out, $nodes[ $i ] ) );
			}
		}
		// Full-snapshot header: Profiling-toggle truth + reverse_cwd for GUIs.
		$out['_header'] = [ 'profiling' => null !== Router_Node::profiles() ];
		if ( '' !== $pwd ) {
			$out['_header']['pwd'] = $pwd;
		}
		return $out;
	}

	/**
	 * Each owner's `dump_metadata -o` rows: its own unless gone or `hidden`,
	 * then each of its `sidecars()`.
	 *
	 * @param list<string> $owners The nodes named.
	 * @return array<array-key,array<string,mixed>>
	 */
	private static function owned_metadata( array $owners ): array {
		$out = [];
		foreach ( $owners as $name ) {
			$node = Core::node( $name );
			if ( null === $node ) {
				continue;
			}
			$schema = $node::node_schema();
			if ( Node::hidden( $schema ) ) {
				continue;
			}
			$out[ $name ] = self::metadata_row( $name, $node, $schema );
			self::add_sidecar_rows( $out, $node );
		}
		return $out;
	}

	/**
	 * Add the row of each sidecar a node lists, but one whose row is there.
	 *
	 * @param array<array-key,array<string,mixed>> $out   The rows so far, added to in place.
	 * @param Node                                 $owner The node whose `sidecars()` to add.
	 * @return list<Node> The nodes added.
	 */
	private static function add_sidecar_rows( array &$out, Node $owner ): array {
		$added = [];
		foreach ( $owner->sidecars() as [ 'name' => $name ] ) {
			$node = Core::node( $name );
			if ( null !== $node && ! isset( $out[ $name ] ) ) {
				$out[ $name ] = self::metadata_row( $name, $node, $node::node_schema() );
				$added[]      = $node;
			}
		}
		return $added;
	}

	/**
	 * One node's `dump_metadata` row.
	 *
	 * @param string              $name   The node's registered name.
	 * @param Node                $node   The node.
	 * @param array<string,mixed> $schema What its `node_schema()` answered.
	 * @return array<string,mixed>
	 */
	private static function metadata_row( string $name, Node $node, array $schema ): array {
		$sink = $node->sink();
		$row  = [
			// SHELL name (GUI key), not class short-name (Echo_Node -> 'Echo').
			'class'         => self::shell_name_for( $node ),
			'counter'       => $node->counter(),
			'sink'          => $sink instanceof Node ? $sink->name() : '',
			'target'        => $node->target(),
			'targets'       => $node->display_targets(),
			'debug_state'   => $node->debug_state(),
			'arguments'     => $node->arguments(),
			'lgst_msg'      => $node->largest_msg_sent(),
			'bytes_read'    => $node->bytes_read(),
			'bytes_written' => $node->bytes_written(),
			'accepts_fill'  => $schema['accepts_fill'] ?? true,
			'has_target'    => $schema['has_target'] ?? true,
			// Has a `:config` interpreter; GUI must not synthesize it.
			'has_config'    => isset( Core::$nodes_by_name[ "{$name}:config" ] ),
		];
		// The console withholds delete and rename from an owned node.
		$owner = $node->publisher();
		if ( null !== $owner ) {
			$row['owner'] = $owner->name();
		}
		$sidecars = $node->sidecars();
		if ( [] !== $sidecars ) {
			$row['sidecars'] = $sidecars;
		}
		// Emit when non-empty, matching JS producer (PHP [] vs JS {}).
		$registrations = $node->registered_listeners();
		if ( [] !== $registrations ) {
			$row['registrations'] = $registrations;
		}
		// `+=` so the hook can only add, never clobber a fixed key.
		return $row + $node->dump_metadata();
	}

	/**
	 * Registered shell name for a node instance or class.
	 *
	 * `make_node`/topology lines use the shell name (e.g. `Log`, `Tee`), which
	 * is the class short name minus the `_Node` suffix (`Tee_Node` → `Tee`,
	 * `Flame_Builder_Node` → `Flame_Builder`). A short name without `_Node`
	 * (ad-hoc test classes) is returned unchanged.
	 *
	 * @param object|class-string $node A node, or its class.
	 */
	public static function shell_name_for( object|string $node ): string {
		$short = ( new \ReflectionClass( $node ) )->getShortName();
		if ( \str_ends_with( $short, '_Node' ) ) {
			return \substr( $short, 0, -\strlen( '_Node' ) );
		}
		return $short;
	}

	/**
	 * `stats [-a] [<regex>]` — tabular per-node counters (NAME, COUNT, LGST_MSG, READ, WRITTEN).
	 *
	 * Scope matches `cmd_list_nodes`: default=siblings, `-a`=all, `<name>`=that sink's children.
	 *
	 * @param list<string> $args
	 */
	private static function cmd_stats( Command_Interpreter_Node $self, array $args ): string {
		$list_matches = false;
		$argv         = [];
		foreach ( $args as $tok ) {
			if ( '' === $tok ) {
				continue;
			}
			if ( '-a' === $tok ) {
				$list_matches = true;
				continue;
			}
			$argv[] = $tok;
		}
		$glob      = $argv[0] ?? null;
		$header    = [ 'NAME', 'COUNT', 'LGST_MSG', 'READ', 'WRITTEN' ];
		$dirs      = [ 'left', 'right', 'right', 'right', 'right' ];
		$rows      = [];
		$all_names = \array_keys( Core::$nodes_by_name );
		\sort( $all_names );
		foreach ( $all_names as $name ) {
			// $name from Core::$nodes_by_name keys; lookup always present.
			/** @var \Newspack_Nodes\Node $node Node from the registry. */
			$node      = Core::node( $name );
			$sink_name = $node->sink() ? $node->sink()->name() : '';
			if ( $list_matches ) {
				if ( null !== $glob && ! @\preg_match( "/$glob/", $name ) ) {
					continue;
				}
			} else {
				$expected = $glob ?? $self->name();
				if ( $expected !== $sink_name ) {
					continue;
				}
			}
			$rows[] = [
				$name,
				(string) $node->counter(),
				(string) $node->largest_msg_sent(),
				(string) $node->bytes_read(),
				(string) $node->bytes_written(),
			];
		}
		return self::tabulate( $dirs, $header, $rows );
	}

	/**
	 * `list_timers` — tabulate the Event_Framework's registered timers. NEXT is ms
	 * until the next fire (<=0 = due every tick, i.e. a spinner); INTERVAL is the
	 * re-arm period; MODE is the scheduling mode ('event_framework' own slot vs
	 * 'router' hitchhike). Modeled on Tachikoma CommandInterpreter's list_ids/list_timers.
	 *
	 * @param  bool $structured Return timer_rows() instead of the text table.
	 * @return string|list<array{id:int,active:bool,interval_ms:int,mode:string,next_ms:int|null,oneshot:bool,fires:int,type:string,name:string}>
	 */
	private static function cmd_list_timers( bool $structured = false ): string|array {
		if ( $structured ) {
			return self::timer_rows();
		}
		$rows = [];
		foreach ( self::timer_rows() as $r ) {
			$rows[] = [
				(string) $r['id'],
				$r['active'] ? 'yes' : 'no',
				(string) $r['interval_ms'],
				$r['mode'],
				null === $r['next_ms'] ? '-' : (string) $r['next_ms'], // inactive/hitchhike -> no own next_fire
				$r['oneshot'] ? 'yes' : 'no',
				(string) $r['fires'],
				$r['type'],
				$r['name'],
			];
		}
		\usort( $rows, static fn ( array $a, array $b ): int => $a[8] <=> $b[8] );
		return self::tabulate(
			[ 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'left' ],
			[ 'ID', 'ACTIVE', 'INTERVAL', 'MODE', 'NEXT', 'ONESHOT', 'FIRES', 'TYPE', 'NAME' ],
			$rows
		);
	}

	/**
	 * `list_handles` — tabulate the nodes holding a cURL easy handle in the
	 * Event_Framework's shared multi, which is what the drain loop selects on:
	 * `SSE_In_Node`'s inbound pull and `HTTP_Out_Node`'s outbound batch.
	 * Analogous to Tachikoma CommandInterpreter's list_fds.
	 *
	 * @param  bool $structured Return handle_rows() instead of the text table.
	 * @return string|list<array{id:int,count:int,type:string,name:string}>
	 */
	private static function cmd_list_handles( bool $structured = false ): string|array {
		if ( $structured ) {
			return self::handle_rows();
		}
		$rows = [];
		foreach ( self::handle_rows() as $r ) {
			$rows[] = [ (string) $r['id'], (string) $r['count'], $r['type'], $r['name'] ];
		}
		\usort( $rows, static fn ( array $a, array $b ): int => $a[3] <=> $b[3] );
		return self::tabulate(
			[ 'right', 'right', 'right', 'left' ],
			[ 'ID', 'COUNT', 'TYPE', 'NAME' ],
			$rows
		);
	}

	/**
	 * Structured rows for every registered Timer_Node — the one loop the
	 * list_timers table and its `-s` form both build from. `next_ms` is ms until
	 * the next fire, or null when there's no own next_fire (inactive/hitchhike).
	 *
	 * @return list<array{id:int,active:bool,interval_ms:int,mode:string,next_ms:int|null,oneshot:bool,fires:int,type:string,name:string}>
	 */
	private static function timer_rows(): array {
		$rows = [];
		foreach ( Core::$nodes_by_name as $name => $node ) {
			if ( ! $node instanceof Timer_Node ) {
				continue;
			}
			$active  = $node->timer_is_active();
			$next_ms = ( $active && $node->next_fire > 0.0 )
				? (int) \round( ( $node->next_fire - Core::$now ) * 1000 )
				: null;
			$rows[] = [
				'id'          => \spl_object_id( $node ),
				'active'      => $active,
				'interval_ms' => $node->interval_ms,
				'mode'        => $node->timer_mode(),
				'next_ms'     => $next_ms,
				'oneshot'     => $node->oneshot,
				'fires'       => $node->get_fire_count(),
				'type'        => ( new \ReflectionClass( $node ) )->getShortName(),
				'name'        => (string) $name,
			];
		}
		return $rows;
	}

	/**
	 * Structured rows for every node holding a cURL handle — the one loop the
	 * list_handles table and its `-s` form both build from. `curl_handles()`
	 * collapses a node's handles to one row, so `id` is the NODE's object id and
	 * `count` the messages it has filled, as the browser twin reports it.
	 *
	 * @return list<array{id:int,count:int,type:string,name:string}>
	 */
	private static function handle_rows(): array {
		$rows = [];
		foreach ( Event_Framework::instance()->curl_handles() as $id => $node ) {
			$rows[] = [
				'id'    => $id,
				'count' => $node->counter(),
				'type'  => ( new \ReflectionClass( $node ) )->getShortName(),
				'name'  => Core::as_string( $node->name() ),
			];
		}
		return $rows;
	}

	/**
	 * `list_profiles [glob]` — per-node self-time, slowest average first, with a
	 * --total-- row (Tachikoma CommandInterpreter.pm list_profiles).
	 *
	 * @param  string $glob       Regex filter; `total` shows only --total--.
	 * @param  bool   $structured Return the same rows instead of the text table.
	 * @return string|list<array{avg:float,time:float,count:int,window:float,rate:float,age:int,what:string}>
	 */
	private static function cmd_list_profiles( string $glob, bool $structured = false ): string|array {
		if ( null === Core::node( Node_Names::ROUTER ) ) {
			throw new \RuntimeException( "can't find _router" );
		}
		$start    = Core::right_now();
		$profiles = Router_Node::profiles() ?? [];
		\uasort( $profiles, static fn ( array $a, array $b ): int => $b['avg'] <=> $a['avg'] );

		$matched = [];
		foreach ( $profiles as $key => $info ) {
			if ( '' !== $glob && 'total' !== $glob && 1 !== @\preg_match( '{' . $glob . '}', $key ) ) {
				continue;
			}
			$matched[ $key ] = $info;
		}
		$totals = self::profile_stats( self::profile_total( $matched ), $start );
		$listed = 'total' === $glob ? [] : $matched;

		if ( $structured ) {
			$out = [];
			foreach ( $listed as $key => $info ) {
				$out[] = self::profile_stats( $info, $start ) + [ 'what' => $key ];
			}
			$out[] = $totals + [ 'what' => '--total--' ];
			return $out;
		}

		$rows = [];
		foreach ( $listed as $key => $info ) {
			$rows[] = self::profile_row( self::profile_stats( $info, $start ), $key );
		}
		$rows[] = self::profile_row( $totals, '--total--' );

		return self::tabulate(
			[ 'right', 'right', 'right', 'right', 'right', 'right', 'left' ],
			[ 'AVERAGE', 'TIME', 'COUNT', 'WINDOW', 'RATE', 'AGE', 'WHAT' ],
			$rows
		) . \sprintf( "\nreturned %d profiles in %.4f seconds\n", \count( $listed ), Core::right_now() - $start );
	}

	/**
	 * The six facts list_profiles derives from one raw record. Both the text table
	 * and `-s` render THIS derivation, so the two can never disagree.
	 *
	 * @param  array{avg:float,time:float,count:int,timestamp:float,oldest:float} $info Raw record.
	 * @param  float                                                             $now  Read time, against which `age` is measured.
	 * @return array{avg:float,time:float,count:int,window:float,rate:float,age:int}
	 */
	private static function profile_stats( array $info, float $now ): array {
		$window = $info['timestamp'] - $info['oldest'];
		return [
			'avg'    => $info['avg'],
			'time'   => $info['time'],
			'count'  => $info['count'],
			'window' => $window,
			'rate'   => ( $window > 0.0 && $info['count'] > 1 ) ? $info['count'] / $window : 1.0,
			'age'    => (int) ( $info['timestamp'] > 0.0 ? \max( 0.0, $now - $info['timestamp'] ) : 0 ),
		];
	}

	/**
	 * --total--: summed time/count, widest timestamp..oldest span.
	 *
	 * @param  array<string,array{avg:float,time:float,count:int,timestamp:float,oldest:float}> $infos Raw records.
	 * @return array{avg:float,time:float,count:int,timestamp:float,oldest:float}
	 */
	private static function profile_total( array $infos ): array {
		$time      = 0.0;
		$count     = 0;
		$timestamp = 0.0;
		$oldest    = 0.0;
		foreach ( $infos as $info ) {
			$time      += $info['time'];
			$count     += $info['count'];
			$timestamp  = \max( $timestamp, $info['timestamp'] );
			$oldest     = 0.0 === $oldest ? $info['oldest'] : \min( $oldest, $info['oldest'] );
		}
		return [
			'avg'       => $count > 0 ? $time / $count : 0.0,
			'time'      => $time,
			'count'     => $count,
			'timestamp' => $timestamp,
			'oldest'    => $oldest,
		];
	}

	/**
	 * One list_profiles table row: the shared stats struct, formatted.
	 *
	 * @param  array{avg:float,time:float,count:int,window:float,rate:float,age:int} $r    Stats.
	 * @param  string                                                                $what The WHAT column: a node name, or `--total--`.
	 * @return list<string>
	 */
	private static function profile_row( array $r, string $what ): array {
		return [
			\sprintf( '%.6f', $r['avg'] ),
			\sprintf( '%.2f', $r['time'] ),
			(string) $r['count'],
			\sprintf( '%.2f', $r['window'] ),
			\sprintf( '%.2f', $r['rate'] ),
			(string) $r['age'],
			$what,
		];
	}

	/**
	 * `shutdown` — Tachikoma's: raise the flag SIGTERM raises, so the drain loop
	 * ends this tick and the worker leaves the way a stop always does, its
	 * successor spawned unless the stop's reason declines one.
	 */
	private static function cmd_shutdown(): string {
		Core::$shutting_down = true;
		return "shutting down\n";
	}

	/**
	 * `uptime` — UTC clock-time, plus elapsed-since-Core::reset() scaled by magnitude.
	 */
	private static function cmd_uptime(): string {
		$uptime = (int) ( Core::$now - Core::$init_time );
		// gmdate over date: one clock whatever a worker's timezone is.
		$clock   = \gmdate( 'H:i:s', (int) Core::$now );
		$elapsed = self::format_uptime( $uptime );
		return "{$clock}  up {$elapsed}\n";
	}

	/**
	 * Elapsed seconds at the coarsest scale that fits: `07s`, `3m 04s`, `2h 09m`,
	 * and `4d 01:12:33` past a day. The trailing component zero-pads, so the
	 * column holds one width for as long as a worker stays in a given scale.
	 */
	private static function format_uptime( int $seconds ): string {
		if ( $seconds < 60 ) {
			return \sprintf( '%02ds', $seconds );
		}
		if ( $seconds < 3600 ) {
			$m = (int) ( $seconds / 60 );
			$s = $seconds % 60;
			return \sprintf( '%dm %02ds', $m, $s );
		}
		if ( $seconds < 86400 ) {
			$h = (int) ( $seconds / 3600 );
			$m = (int) ( ( $seconds % 3600 ) / 60 );
			return \sprintf( '%dh %02dm', $h, $m );
		}
		$d   = (int) ( $seconds / 86400 );
		$rem = $seconds - ( $d * 86400 );
		return "{$d}d " . \gmdate( 'H:i:s', $rem );
	}

	/**
	 * `help` — no args tabulates every help TOPIC; a topic returns its own text,
	 * and a topic that does not name a verb falls through to that node type's
	 * schema help.
	 *
	 * @param list<string>            $args     Command arguments.
	 * @param array<array-key,mixed> $envelope The command Message.
	 */
	private static function cmd_help( array $args, array $envelope = [] ): string {
		// Completion: sorted verb names, newline-separated, no help text.
		if ( 'completion' === ( $envelope[ Message::KEY ] ?? '' ) ) {
			// From dispatch table, not help-topic, so aliases offered too.
			$names = \array_keys( self::$C ?? [] );
			\sort( $names );
			return \implode( "\n", $names ) . "\n";
		}
		$topic = ( $args[0] ?? '' );
		if ( '' === $topic ) {
			$names = \array_keys( self::$H ?? [] );
			\sort( $names );
			$rows = \array_chunk( $names, 4 );
			return \implode( "\n", [
				'### COMMANDS ###',
				self::tabulate( [ 'left', 'left', 'left', 'left' ], null, $rows ),
			] );
		}
		// Keep aliases in lockstep with $C entries and Shell builtin dispatch.
		$alias_to_canonical = [
			'ls'           => 'list_nodes',
			'dump'         => 'dump_node',
			'make'         => 'make_node',
			'connect'      => 'connect_node',
			'disconnect'   => 'disconnect_node',
			'remove'       => 'remove_node',
			'rm'           => 'remove_node',
			'move'         => 'move_node',
			'mv'           => 'move_node',
			'chdir'        => 'cd',
			'tell'         => 'tell_node',
			'send'         => 'send_node',
			'command'      => 'command_node',
			'cmd'          => 'command_node',
			'request'      => 'request_node',
			'send_struct_node' => 'send_struct',
			'request_struct_node' => 'request_struct',
		];
		$key = $alias_to_canonical[ $topic ] ?? $topic;
		if ( isset( self::$H[ $key ] ) ) {
			return self::$H[ $key ];
		}
		// Not a command — maybe a node TYPE: surface its node_schema().
		$fqcn = self::resolve_class( $topic );
		if ( null !== $fqcn ) {
			return Node_Schema_Help::render( $topic, $fqcn::node_schema() );
		}
		throw new \RuntimeException( \esc_html( "no such topic: \"$topic\"" ) );
	}

	/**
	 * Resolve a shell type token to the first registered concrete Node-subclass
	 * FQCN, through `resolve_named()`.
	 *
	 * @param string $type Shell name (e.g. `Tee`, `Tap`, or the bare `Node`).
	 * @return class-string<Node>|null
	 */
	public static function resolve_class( string $type ): ?string {
		// Base Node lacks `_Node`; `make_node Node` resolves directly.
		return self::resolve_named( $type, 'Node' === $type ? '' : '_Node', Node::class );
	}

	/**
	 * Resolve a word to the first registered concrete class it names: a shell
	 * type token to its Node subclass, or a Row_Table's schema word to its
	 * Row_Schema.
	 *
	 * Walks the registered namespace prefixes and returns the first
	 * `{$prefix}{$name}{$suffix}` that exists, is a `$base`, and is NOT
	 * abstract. Abstract matches are skipped so a concrete `{$name}_Node`
	 * under a later-scanned prefix still resolves — otherwise `make_node`
	 * would see the abstract first and return null. Null when the namespaces
	 * do not yield a concrete match.
	 *
	 * @api The Row_Table's schema word resolves through it.
	 * @template T of object
	 * @param string          $name   Shell name, or a schema word.
	 * @param string          $suffix What the class name adds to the word: `_Node`, or `_Row_Schema`.
	 * @param class-string<T> $base   The class or interface it must be.
	 * @return class-string<T>|null
	 */
	public static function resolve_named( string $name, string $suffix, string $base ): ?string {
		$key = "{$base} {$name}{$suffix}";
		// Cache hits only; a miss resolves after later register_namespace().
		if ( isset( self::$resolve_cache[ $key ] ) ) {
			/** @var class-string<T> */
			return self::$resolve_cache[ $key ];
		}
		foreach ( self::registered_namespaces() as $prefix ) {
			$fqcn = $prefix . $name . $suffix;
			if ( \class_exists( $fqcn ) && \is_a( $fqcn, $base, true ) && ! ( new \ReflectionClass( $fqcn ) )->isAbstract() ) {
				return self::$resolve_cache[ $key ] = $fqcn;
			}
		}
		return null;
	}

	/**
	 * Read-only view of the registered namespace prefixes.
	 *
	 * @return array<int,string>
	 */
	public static function registered_namespaces(): array {
		return \array_keys( self::$namespaces );
	}

	/**
	 * Column-aligned table rendering; the last left-aligned column isn't padded.
	 * Public so the substrate's other text-table consumer, Node_Schema_Help,
	 * shares the ONE renderer rather than growing copies. Tachikoma keeps tabulate in CI; so do we.
	 *
	 * @param array<int,string>            $dirs   One per column ('left' or 'right').
	 * @param array<int,string>|null       $header Optional header row; null skips it.
	 * @param array<int,array<int,string>> $rows   Pre-stringified cells; a short row pads with empties.
	 */
	public static function tabulate( array $dirs, ?array $header, array $rows ): string {
		$ncols = \count( $dirs );
		$max   = \array_fill( 0, $ncols, 0 );
		if ( null !== $header ) {
			foreach ( $header as $col => $val ) {
				$max[ $col ] = \max( $max[ $col ], \strlen( $val ) );
			}
		}
		foreach ( $rows as $row ) {
			foreach ( $row as $col => $val ) {
				if ( $col >= $ncols ) {
					continue;
				}
				$max[ $col ] = \max( $max[ $col ], \strlen( $val ) );
			}
		}

		$format_row = function ( array $row ) use ( $dirs, $max, $ncols ): string {
			$parts = [];
			for ( $col = 0; $col < $ncols; ++$col ) {
				// Cells arrive pre-stringified; guard narrows before str_pad.
				$cell = $row[ $col ] ?? '';
				$val  = Core::as_string( $cell );
				$dir  = $dirs[ $col ] ?? 'left';
				$last = ( $col === $ncols - 1 );
				if ( 'right' === $dir ) {
					$parts[] = \str_pad( $val, $max[ $col ], ' ', \STR_PAD_LEFT );
				} elseif ( $last ) {
					$parts[] = $val;
				} else {
					$parts[] = \str_pad( $val, $max[ $col ], ' ', \STR_PAD_RIGHT );
				}
			}
			return \implode( ' ', $parts );
		};

		$out = '';
		if ( null !== $header ) {
			$out .= $format_row( $header ) . "\n";
		}
		foreach ( $rows as $row ) {
			$out .= $format_row( $row ) . "\n";
		}
		return $out;
	}

	/**
	 * Coerce a dispatch closure's raw `array $args` to the canonical argv shape —
	 * a re-indexed list of strings. The command dispatch closures are declared
	 * `array $args` (an inline closure param can't carry a narrower phpdoc type),
	 * so a handler wanting an argv list normalizes at entry; the few that only
	 * test one token read `$args` directly. The tokens are already strings at
	 * runtime — interpret() coerces the wire arguments before dispatch — so this
	 * is a static-analysis pin, not a behavioral coercion.
	 *
	 * @param array<array-key,mixed> $args
	 * @return list<string>
	 */
	protected static function arg_strings( array $args ): array {
		return \array_values( \array_map( static fn ( $v ): string => Core::as_string( $v ), $args ) );
	}

	/**
	 * `secure [<level>]` — climb the ratchet. Bare climbs one level; an explicit
	 * level must be all digits, be at least 1, and may never descend. Both forms
	 * cap at 3, so `secure 9` lands on 3. Follows Tachikoma's $C{secure}.
	 *
	 * @param list<string> $args Command arguments.
	 */
	private static function cmd_secure( array $args ): string {
		$current = Core::$secure_level ?? 0;
		$raw     = $args[0] ?? '';
		if ( '' !== $raw ) {
			if ( ! \ctype_digit( $raw ) || (int) $raw < 1 ) {
				throw new \RuntimeException( 'invalid secure level' );
			}
			$want = \min( 3, (int) $raw );
			if ( $want < $current ) {
				throw new \RuntimeException( \esc_html( "cannot lower secure level from {$current}" ) );
			}
			if ( $want === $current ) {
				return "already at secure level {$current}\n";
			}
			Core::$secure_level = $want;
			return '';
		}
		Core::$secure_level = $current < 1 ? 1 : \min( 3, $current + 1 );
		return '';
	}

	/**
	 * `insecure` — declare this process deliberately unratcheted. Refused once
	 * secured, so the declaration cannot be walked back. Mirrors
	 * Tachikoma's $C{insecure}.
	 */
	private static function cmd_insecure(): string {
		if ( ( Core::$secure_level ?? 0 ) > 0 ) {
			throw new \RuntimeException( 'process already secured' );
		}
		Core::$secure_level = -1;
		return '';
	}

	/**
	 * Shell entry: parse `<type> <name> [<args>...]` and delegate to `make_node()`.
	 *
	 * @param list<string> $args Command arguments.
	 */
	private static function cmd_make_node( Command_Interpreter_Node $self, array $args ): string {
		if ( \count( $args ) < 2 ) {
			throw new \RuntimeException( 'usage: make_node <type> <name> [<args>...]' );
		}
		$type = $args[0];
		$name = $args[1];
		$node = $self->make_node( $type, $name, ...\array_slice( $args, 2 ) );
		if ( null === $node ) {
			throw new \RuntimeException( \esc_html( "unknown class: $type" ) );
		}
		return "ok\n";
	}

	/**
	 * `pwd` command: return ` <cwd> -> <envelope.from>`.
	 *
	 * @param list<string>            $args     Command arguments.
	 * @param array<array-key,mixed> $envelope The command Message.
	 */
	private static function cmd_pwd( array $args, array $envelope ): string {
		$path = $args[0] ?? '';
		$cwd  = '' === $path ? '/' : $path;
		$from = Core::as_string( $envelope[ Message::FROM ] ?? '' );
		return ' ' . $cwd . ' -> ' . $from . "\n";
	}

	/**
	 * `set_sink <node> <target>` — repoint a node's physical next hop.
	 *
	 * Both names must already be registered: a sink is a node REFERENCE, not the
	 * string path a `target` carries (ADR-7).
	 *
	 * @param list<string> $args Command arguments.
	 */
	private static function cmd_set_sink( array $args ): string {
		[ $name, $target ] = \array_pad( $args, 2, '' );
		if ( '' === $name || '' === $target ) {
			throw new \RuntimeException( 'usage: set_sink <node> <target>' );
		}
		/** @var \Newspack_Nodes\Node|null $src Source node from the registry. */
		$src = Core::node( $name );
		/** @var \Newspack_Nodes\Node|null $dst Target node from the registry. */
		$dst = Core::node( $target );
		if ( null === $src || null === $dst ) {
			throw new \RuntimeException( 'unknown node' );
		}
		$src->sink( $dst );
		return "ok\n";
	}

	/**
	 * `connect_node <node> [<target>]` — point a node at a target path.
	 *
	 * A fan-out node appends; every other node replaces its single target. An
	 * omitted target defaults to the issuing message's FROM, which tees the node's
	 * flow back to the session that asked for it.
	 *
	 * @param list<string>            $args     Command arguments.
	 * @param array<array-key,mixed> $envelope The command Message.
	 */
	private static function cmd_connect_node( array $args, array $envelope = [] ): string {
		[ $name, $target ] = \array_pad( $args, 2, '' );
		if ( '' === $name ) {
			throw new \RuntimeException( 'usage: connect_node <node> [<target>]' );
		}
		/** @var \Newspack_Nodes\Node|null $src Source node from the registry. */
		$src = Core::node( $name );
		if ( null === $src ) {
			throw new \RuntimeException( \esc_html( "unknown node: $name" ) );
		}
		// An empty target defaults to the issuing FROM, teeing the flow back.
		if ( '' === $target ) {
			$target = Core::as_string( $envelope[ Message::FROM ] ?? '' );
			if ( '' === $target ) {
				throw new \RuntimeException( 'usage: connect_node <node> [<target>]' );
			}
		}
		$src->connect_node( $target );
		return "ok\n";
	}

	/**
	 * `disconnect_node <node> [<target>]` — drop a target.
	 *
	 * A node whose `target()` reads as a LIST — every `Fanout_Targets` node,
	 * connected or not — defaults the omitted target to the issuing FROM, undoing
	 * that session's own default `connect_node`, and refuses with the usage line
	 * when there is no FROM to fall back on. Every other node holds a scalar
	 * target, which `Node::disconnect_node()` clears whatever name it is handed.
	 *
	 * @param list<string>            $args     Command arguments.
	 * @param array<array-key,mixed> $envelope The command Message.
	 */
	private static function cmd_disconnect_node( array $args, array $envelope = [] ): string {
		[ $name, $target ] = \array_pad( $args, 2, '' );
		if ( '' === $name ) {
			throw new \RuntimeException( 'usage: disconnect_node <node> [<target>]' );
		}
		/** @var \Newspack_Nodes\Node|null $src Source node from the registry. */
		$src = Core::node( $name );
		if ( null === $src ) {
			throw new \RuntimeException( \esc_html( "unknown node: $name" ) );
		}
		// A fan-out list: an empty target removes the issuing FROM from it.
		if ( '' === $target && \is_array( $src->target() ) ) {
			$target = Core::as_string( $envelope[ Message::FROM ] ?? '' );
			if ( '' === $target ) {
				throw new \RuntimeException( 'usage: disconnect_node <node> [<target>]' );
			}
		}
		$src->disconnect_node( $target );
		return "ok\n";
	}

	/**
	 * `register <source> <target> <event>` — source registers target as a node-name listener for event (Tachikoma register).
	 *
	 * @param list<string> $args
	 */
	private static function cmd_register( array $args ): string {
		[ $source, $target, $event ] = \array_pad( $args, 3, '' );
		if ( '' === $source ) {
			throw new \RuntimeException( 'usage: register <source name> <target name> <event>' );
		}
		$node = Core::node( $source );
		if ( null === $node ) {
			throw new \RuntimeException( \esc_html( "unknown node: $source" ) );
		}
		if ( '' === $target ) {
			throw new \RuntimeException( 'usage: register <source name> <target name> <event>' );
		}
		if ( null === Core::node( $target ) ) {
			throw new \RuntimeException( \esc_html( "unknown node: $target" ) );
		}
		$node->register( $event, $target );
		return "ok\n";
	}

	/**
	 * `unregister <source> <target> <event>` — drop target's node-name registration for event on source (Tachikoma unregister).
	 *
	 * @param list<string> $args
	 */
	private static function cmd_unregister( array $args ): string {
		[ $source, $target, $event ] = \array_pad( $args, 3, '' );
		if ( '' === $source ) {
			throw new \RuntimeException( 'usage: unregister <source name> <target name> <event>' );
		}
		$node = Core::node( $source );
		if ( null === $node ) {
			throw new \RuntimeException( \esc_html( "unknown node: $source" ) );
		}
		if ( '' === $target ) {
			throw new \RuntimeException( 'usage: unregister <source name> <target name> <event>' );
		}
		$node->unregister( $event, $target );
		return "ok\n";
	}

	/**
	 * `move_node <node name> <new name>` — Tachikoma CommandInterpreter.pm:645.
	 *
	 * Node::name() owns the work: registry re-key, collision guard, and the
	 * cascade to owned siblings. Authorised under `make_node`, as in the
	 * reference — renaming is a construction privilege, not one of its own.
	 * An owned sibling is refused: its owner addresses it by the name it
	 * spells, so only renaming the owner carries it.
	 *
	 * @param list<string> $args
	 */
	private static function cmd_move_node( array $args ): string {
		$name     = $args[0] ?? '';
		$new_name = $args[1] ?? '';
		if ( '' === $name || '' === $new_name ) {
			throw new \RuntimeException( 'usage: move_node <node name> <new name>' );
		}
		$node = Core::node( $name );
		if ( null === $node ) {
			throw new \RuntimeException( \esc_html( "can't find node \"{$name}\"" ) );
		}
		$owner = $node->publisher();
		if ( null !== $owner ) {
			throw new \RuntimeException( \esc_html( "refusing to rename owned node: {$name}, owned by {$owner->name()}" ) );
		}
		$node->name( $new_name );
		return "ok\n";
	}

	/**
	 * `remove_node <name>...` or `remove_node -a <regex>` — tear nodes down.
	 *
	 * Refuses to destroy this interpreter, the session scaffolding — the
	 * siblings a scaffolding node published included — and any other owned
	 * sibling, since its owner's teardown owns it and its owner's slot would
	 * keep the dead node. Reports each refusal beside the removals rather than
	 * abandoning the rest of the batch.
	 *
	 * @param list<string> $args Command arguments.
	 */
	private static function cmd_remove_node( Command_Interpreter_Node $self, array $args ): string {
		if ( empty( $args ) ) {
			throw new \RuntimeException( 'usage: remove_node <node name>' );
		}

		$list_matches = false;
		$glob         = '';
		if ( '-a' === $args[0] ) {
			$list_matches = true;
			$glob         = $args[1] ?? '';
			if ( '' === $glob ) {
				throw new \RuntimeException( 'usage: remove_node -a <anchored regex glob>' );
			}
		}

		if ( $list_matches ) {
			// Anchored here, and `@` delimiters spare a user-supplied `/`.
			$names = [];
			foreach ( \array_keys( Core::$nodes_by_name ) as $candidate ) {
				if ( @\preg_match( '@^' . $glob . '$@', $candidate ) ) {
					$names[] = $candidate;
				}
			}
			\sort( $names );
		} else {
			$names = $args;
		}

		$removed = [];
		$errors  = [];
		foreach ( $names as $name ) {
			if ( '' === $name ) {
				continue;
			}
			/** @var \Newspack_Nodes\Node|null $node Node from the registry. */
			$node = Core::node( $name );
			if ( null === $node ) {
				$errors[] = "can't find node \"$name\"";
				continue;
			}
			if ( $node === $self ) {
				$errors[] = 'refusing to destroy interpreter';
				continue;
			}
			if ( self::is_scaffolding( $node ) ) {
				$errors[] = "refusing to destroy baseline scaffolding: $name";
				continue;
			}
			$owner = $node->publisher();
			if ( null !== $owner ) {
				$errors[] = "refusing to destroy owned node: {$name}, owned by {$owner->name()}";
				continue;
			}
			$node->remove_node();
			$removed[] = "removed $name";
		}

		$out = \implode( "\n", \array_merge( $removed, $errors ) );
		if ( $list_matches && empty( $removed ) && empty( $errors ) ) {
			return "no matches\n";
		}
		return '' === $out ? "ok\n" : $out . "\n";
	}

	/**
	 * Whether a node is session scaffolding, or a sibling one published, at
	 * any remove. It walks `publisher()`, never `patron()`: a patron owns no
	 * teardown — a partition may patron itself, and the interpreter patrons
	 * transient scratch — while the sibling owns a publisher's teardown.
	 *
	 * @param Node $node The node a remove names.
	 */
	private static function is_scaffolding( Node $node ): bool {
		$seen = [];
		for ( $at = $node; null !== $at && ! isset( $seen[ \spl_object_id( $at ) ] ); $at = $at->publisher() ) {
			if ( \in_array( $at->name(), Node_Names::SESSION_SCAFFOLDING, true ) ) {
				return true;
			}
			$seen[ \spl_object_id( $at ) ] = true;
		}
		return false;
	}

	/**
	 * `log <message>` command — broadcast `$args` through this node's stderr chain.
	 *
	 * It returns nothing, so the text reaches the session out of band through the
	 * stderr sink `Core::reset()` wires — the first of `_repl`, `_sse` and
	 * `_output` that is mounted — instead of as a command reply.
	 *
	 * @param list<string> $args Command arguments.
	 */
	private static function cmd_log( Command_Interpreter_Node $self, array $args ): string {
		$self->stderr( \implode( ' ', $args ) );
		return '';
	}

	/**
	 * `dmesg` command — dump Core's recent stderr ring buffer.
	 */
	private static function cmd_dmesg(): string {
		return \implode( '', Core::$recent_log );
	}

	/**
	 * Snapshot a node's state via Node::dump_node(), optionally key-filtered and
	 * sorted for stability, stringified with a class-name header (display-only).
	 *
	 * An unknown node and an unknown key both throw; an omitted name alone
	 * returns its complaint as the reply text.
	 *
	 * @param list<string> $args
	 */
	private static function cmd_dump_node( array $args ): string {
		/** @var list<string> $parts Pre-split argument tokens. */
		$parts = $args;
		$name  = $parts[0] ?? '';
		if ( '' === $name ) {
			return "no node specified\n";
		}
		/** @var \Newspack_Nodes\Node|null $node Node from the registry. */
		$node = Core::node( $name );
		if ( null === $node ) {
			throw new \RuntimeException( \esc_html( "can't find node \"$name\"" ) );
		}
		$wanted   = \array_slice( $parts, 1 );
		$snapshot = $node->dump_node();

		// `class` heads the output, so it is neither a body key nor filterable.
		$class_raw = $snapshot['class'] ?? '';
		$class     = Core::as_string( $class_raw );
		unset( $snapshot['class'] );
		$wanted = \array_values( \array_filter( $wanted, static fn ( $k ): bool => 'class' !== $k ) );

		// Alphabetical so output stable across nodes with different ancestors.
		\ksort( $snapshot );

		if ( ! empty( $wanted ) ) {
			foreach ( $wanted as $k ) {
				if ( ! \array_key_exists( $k, $snapshot ) ) {
					throw new \RuntimeException( \esc_html( "can't find key \"$k\"" ) );
				}
			}
			$snapshot = \array_intersect_key( $snapshot, \array_flip( $wanted ) );
		}

		// Stringify: display-only payload (not json_decode'd downstream).
		return $class . ' ' . (string) \wp_json_encode( $snapshot, \JSON_PRETTY_PRINT | \JSON_UNESCAPED_SLASHES );
	}

	/**
	 * `dump_config [<regex glob>]` — the graph as round-trippable config lines.
	 *
	 * Session scaffolding is skipped because every session already has it, and a
	 * patron's or publisher's siblings are skipped because that node's own line
	 * rebuilds them — emitting both would construct each sibling twice on replay.
	 *
	 * @param string $glob Regex filter on node names; empty dumps every node.
	 */
	private static function cmd_dump_config( string $glob = '' ): string {
		$glob = \trim( $glob );
		$out = '';
		foreach ( \array_keys( Core::$nodes_by_name ) as $name ) {
			if ( \in_array( $name, Node_Names::SESSION_SCAFFOLDING, true ) ) {
				continue;
			}
			if ( '' !== $glob && 1 !== \preg_match( '{' . $glob . '}', $name ) ) {
				continue; // A malformed glob matches nothing.
			}
			// $name from Core::$nodes_by_name keys; lookup always present.
			/** @var \Newspack_Nodes\Node $node Node from the registry. */
			$node = Core::node( $name );
			// A patron or publisher rebuilds this; replaying it duplicates.
			if ( null !== $node->patron() || null !== $node->publisher() ) {
				continue;
			}
			$out .= $node->dump_config();
		}
		return $out;
	}

	/**
	 * `profile [on|off]` — toggle or set _router dispatch profiling.
	 *
	 * Bare `profile` toggles (Tachikoma's `debug_state`-precedent); explicit
	 * `on`/`off` is an idempotent set the form scripts + UI use, so a caller
	 * that knows its desired state never races a stale toggle. A deliberate
	 * single-verb divergence from Tachikoma's enable_profiling/disable_profiling
	 * pair; the reply strings are preserved.
	 */
	private static function cmd_profile( string $arg ): string {
		if ( null === Core::node( Node_Names::ROUTER ) ) {
			throw new \RuntimeException( "can't find _router" );
		}
		$on = null !== Router_Node::profiles();
		if ( '' === $arg ) {
			$want = ! $on;
		} elseif ( 'on' === $arg ) {
			$want = true;
		} elseif ( 'off' === $arg ) {
			$want = false;
		} else {
			throw new \RuntimeException( 'usage: profile [ on | off ]' );
		}
		if ( $want === $on ) {
			return $want ? "profiling already enabled\n" : "profiling already disabled\n";
		}
		Router_Node::profiles( $want ? [] : null );
		return $want ? "profiling enabled\n" : "profiling disabled\n";
	}

	/**
	 * `trace [ <node name> | * [ <level> ] ]` — toggle or set a node's debug level.
	 *
	 * With no argument it toggles this interpreter, a bare number sets it, a
	 * name targets that node, and `*` writes one level across every registered
	 * node — toggling from this interpreter's own state when the command gives
	 * no level. The replies name `debug_state` because that is the property the
	 * command writes, and the two self-targeting forms name `_command_interpreter`
	 * literally, whichever interpreter handled the command.
	 *
	 * @param list<string> $args Command arguments.
	 */
	private static function cmd_trace( Command_Interpreter_Node $self, array $args ): string {
		[ $first, $second ] = \array_pad( $args, 2, '' );

		if ( '' === $first ) {
			$new = $self->debug_state() > 0 ? 0 : 1;
			$self->debug_state( $new );
			return "_command_interpreter debug_state: $new\n";
		}

		if ( '*' === $first ) {
			$new = '' === $second
				? ( $self->debug_state() > 0 ? 0 : 1 )
				: \max( 0, (int) $second );
			$all_names = \array_keys( Core::$nodes_by_name );
			foreach ( $all_names as $name ) {
				/** @var \Newspack_Nodes\Node $node Node from the registry. */
				$node = Core::node( $name );
				$node->debug_state( $new );
			}
			// Terse summary, not a per-node roster (ls lists them).
			return \sprintf( "debug_state %d on %d nodes\n", $new, \count( $all_names ) );
		}

		if ( \ctype_digit( $first ) && '' === $second ) {
			$self->debug_state( (int) $first );
			return '_command_interpreter debug_state: ' . $self->debug_state() . "\n";
		}

		/** @var \Newspack_Nodes\Node|null $node Node from the registry. */
		$node = Core::node( $first );
		if ( null === $node ) {
			throw new \RuntimeException( \esc_html( "unknown node: $first" ) );
		}
		$new = '' === $second
			? ( $node->debug_state() > 0 ? 0 : 1 )
			: (int) $second;
		$node->debug_state( $new );
		return "$first debug_state: " . $node->debug_state() . "\n";
	}

	/**
	 * `reply_to <node path> <command>` — run `<command>` in THIS interpreter but
	 * route its reply to `<node path>` (the inverse of `command_node`, which runs
	 * it AT the path). Mints the sub-command stamped FROM=<path> — interpret()
	 * replies TO=FROM — and re-enters via fill(). The LOCAL taint authorizes the
	 * in-process mint (the `reply_to` command itself already passed the auth gate).
	 * `reply_to` itself returns nothing; the output went to <path>.
	 *
	 * @param list<string> $args
	 */
	private static function cmd_reply_to( Command_Interpreter_Node $self, array $args ): string {
		$path         = $args[0] ?? '';
		$verb         = $args[1] ?? '';
		$command_args = \array_slice( $args, 2 );
		if ( '' === $path || '' === $verb ) {
			throw new \RuntimeException( 'usage: reply_to <node path> <command>' );
		}
		// Refuse nested reply_to: FROM is set raw, so recursion is unbounded.
		if ( 'reply_to' === $verb ) {
			throw new \RuntimeException( 'reply_to cannot invoke reply_to' );
		}
		$m                   = Message::new_message();
		$m[ Message::TYPE ]  = Message::TM_COMMAND;
		$m[ Message::FROM ]  = $path;
		$m[ Message::VALUE ] = [ 'name' => $verb, 'arguments' => $command_args ];
		$m[ Message::LOCAL ] = true;
		$self->fill( $m );
		return '';
	}

	/**
	 * Name the node, opening the secure ratchet at 0 if nothing has set it.
	 *
	 * Naming an interpreter is the moment this process gains a command surface,
	 * so it is the moment the ratchet has to hold a declared value rather than
	 * null. Follows Tachikoma's CommandInterpreter::name().
	 */
	public function name( ?string $name = null ): string {
		// Parent splits getter/setter on func_num_args(); null would write.
		if ( 0 === \func_num_args() ) {
			return parent::name();
		}
		if ( null === Core::$secure_level ) {
			Core::$secure_level = 0;
		}
		return parent::name( $name );
	}

	/**
	 * Register a class-namespace prefix for `make_node` resolution. Plugins
	 * call this once at boot (e.g. `register_namespace( 'Newspack_Nodes\\' )`);
	 * `make_node('Tee')` then resolves `Newspack_Nodes\Tee_Node`.
	 */
	public static function register_namespace( string $prefix ): void {
		self::$namespaces[ $prefix ] = true;
	}

	/**
	 * Canvas metadata.
	 *
	 * `Hidden` keeps the interpreter out of the palette, since `make_node` and
	 * `auto_wire_interpreter()` place it beside its patron rather than an operator
	 * dragging one out; the two false flags tell the canvas to draw neither an
	 * input port nor an output port on a node that is never rewired by hand.
	 *
	 * @return array<string,mixed>
	 */
	public static function node_schema(): array {
		return [
			'category'     => 'Hidden',
			'description'  => 'Command dispatch — placed implicitly as sibling of patron nodes; not draggable.',
			'arguments'    => [],
			'commands'     => [],
			'accepts_fill' => false,
			'has_target'   => false,
		];
	}
}
