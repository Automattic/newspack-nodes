#!/usr/bin/env bash
# shellcheck disable=SC2016 # the fixtures are PHP source, written verbatim
#
# test-lint-contract.sh — tests for the contract gate's PHP rules and its walk.
#
# Each case builds a throwaway plugin dir and runs the gate with that dir as
# its cwd, because the gate reads `src/`, `examples/` and `includes/` relative
# to where it runs.

set -u
cd "$( dirname "$0" )" || exit 2
command -v node >/dev/null 2>&1 || { echo "✗ node not found on PATH"; exit 2; }
gate="$( pwd )/lint-contract.mjs"

tmp="$( mktemp -d )"
trap 'rm -rf "$tmp"' EXIT
fail=0

# fixture NAME RELPATH BODY — one throwaway plugin dir holding one file.
fixture() {
	local dir="$tmp/$1"
	mkdir -p "$dir/$( dirname "$2" )"
	printf '%s\n' "$3" > "$dir/$2"
	echo "$dir"
}

# assert_flags LABEL DIR NEEDLE [ARGS…] — exit 1 and report NEEDLE.
assert_flags() {
	local label="$1" dir="$2" needle="$3" out status
	shift 3
	out="$( cd "$dir" && node "$gate" "$@" 2>&1 )"; status=$?
	if [[ $status -eq 1 && "$out" == *"$needle"* ]]; then
		echo "✓ $label"
	else
		echo "✗ $label: expected exit 1 mentioning '$needle'; got exit $status:"
		echo "$out"
		fail=1
	fi
}

# assert_clean LABEL DIR [ARGS…] — exit 0.
assert_clean() {
	local label="$1" dir="$2" out status
	shift 2
	out="$( cd "$dir" && node "$gate" "$@" 2>&1 )"; status=$?
	if [[ $status -eq 0 ]]; then
		echo "✓ $label"
	else
		echo "✗ $label: expected exit 0; got exit $status:"
		echo "$out"
		fail=1
	fi
}

bare='$ok = Capabilities::require( '"'"'tune'"'"' );'
scope='$ok = scope_covers( Capabilities::$session_scope, 3 );'
command='$ok = Capabilities::require_command( '"'"'tune'"'"' );'
gate_line='$ok = Capabilities::require( '"'"'tune'"'"' );'

d=$( fixture require includes/class-widget.php "$bare" )
assert_flags "Capabilities::require( is flagged" "$d" "[scope-check-in-handler]"

d=$( fixture qualified includes/class-widget.php '$ok = \Newspack_Nodes\Capabilities::require( '"'"'tune'"'"' );' )
assert_flags "a qualified Capabilities::require( is flagged" "$d" "[scope-check-in-handler]"

d=$( fixture command includes/class-widget.php "$command" )
assert_clean "Capabilities::require_command( is not flagged" "$d"

d=$( fixture owner includes/class-capabilities.php "$gate_line" )
assert_clean "class-capabilities.php may call require(" "$d"

d=$( fixture scope includes/class-widget.php "$scope" )
assert_flags "a command checking the session scope is still flagged" "$d" "[scope-check-in-handler]"

d=$( fixture release examples/demo/release/class-widget.php "$scope" )
assert_clean "a release/ tree is not walked" "$d"

d=$( fixture tests includes/tests/class-widget.php "$scope" )
assert_clean "a tests/ tree is not walked" "$d"
assert_clean "a tests/ path named directly is not scanned" "$d" includes/tests/class-widget.php

d=$( fixture named includes/class-widget.php "$scope" )
assert_flags "a path named directly is scanned" "$d" "[scope-check-in-handler]" includes/class-widget.php

stamp_cases=(
	'$p = Log_Discovery::SOURCES_PREFIX . '"'"':'"'"';'
	'$ok = \in_array( $g, Log_Discovery::GROUPS, true );'
	'$ok = \in_array( $g, Log_Discovery::STAMP_PREFIXES, true );'
	'$k = '"'"'logs'"'"' === $group ? $n : $g;'
	'$k = "offsets/{$n}";'
	'$s = "remote/{$vault}:{$stamp}";'
	'$ok = '"'"'logs'"'"' !== $group;'
	'$path = "{$base}/{$group}/{$rest}";'
	'$ok = $group === '"'"'logs'"'"';'
	'$ok = '"'"'sources'"'"' === $g;'
	'$ok = \str_starts_with( $sub, Log_Discovery::SOURCES_PREFIX );'
	'[ $g, $n ] = \explode( '"'"':'"'"', $stamp, 2 );'
	'$dir = "{$base_dir}/offsets/{$reader}";'
	'$dir = $base_dir . '"'"'/logs'"'"';'
)
for i in "${!stamp_cases[@]}"; do
	d=$( fixture "stamp$i" includes/class-widget.php "${stamp_cases[$i]}" )
	assert_flags "stamp grammar by hand is flagged: ${stamp_cases[$i]}" "$d" "[stamp-grammar-outside-discovery]"
done

d=$( fixture stamp-owner includes/class-log-discovery.php "${stamp_cases[1]}" )
assert_clean "class-log-discovery.php may read GROUPS" "$d"

d=$( fixture stamp-root includes/class-widget.php '$dir = Log_Discovery::root( $base_dir, '"'"'logs'"'"' ) . "/{$reader}";' )
assert_clean "a root joined through Log_Discovery::root() is not flagged" "$d"

d=$( fixture stamp-key includes/class-widget.php '$k = "remote:{$name}:p{$partition}";' )
assert_clean "a colon key that is not a stamp is not flagged" "$d"

d=$( fixture stamp-route includes/class-widget.php '$parts = \explode( '"'"'/'"'"', $to, 2 );' )
assert_clean "a TO path split on its slash is not flagged" "$d"

d=$( fixture stamp-writer includes/class-widget.php '$k = Log_Discovery::stamp_for( Log_Discovery::SOURCES_PREFIX, $n );' )
assert_clean "a stamp written through stamp_for() is not flagged" "$d"

fanout_use=$'<?php\nclass Widget_Node extends Node {\n\tuse Fanout_Targets;\n\tpublic function fill( array $m ): void {\n\t\t$this->sink?->fill( $m );\n\t}\n}'
d=$( fixture fanout-idle includes/class-widget-node.php "$fanout_use" )
assert_flags "a Fanout_Targets user that never fans out is flagged" "$d" "[fanout-without-fanout]"

for call in '$this->live_targets()' '$this->send_signed( $egress, $to, $verb, $args )'; do
	d=$( fixture "fanout-$RANDOM" includes/class-widget-node.php "${fanout_use/\$this->sink?->fill( \$m )/$call}" )
	assert_clean "a Fanout_Targets user calling ${call%%(*}( is not flagged" "$d"
done

for use_line in 'use Fanout_Targets, Schema_Reflection;' 'use Fanout_Targets {' 'use \Newspack_Nodes\Fanout_Targets;'; do
	d=$( fixture "fanout-use-$RANDOM" includes/class-widget-node.php "${fanout_use/use Fanout_Targets;/$use_line}" )
	assert_flags "a Fanout_Targets user written '$use_line' that never fans out is flagged" "$d" "[fanout-without-fanout]"
done

commented=$'<?php\nclass Widget_Node extends Node {\n\tuse Fanout_Targets;\n\t/**\n\t * Delivered by live_targets( $m ) elsewhere.\n\t */\n\tpublic function fill( array $m ): void {\n\t\t$this->sink?->fill( $m ); // send_signed( later )\n\t\t/* live_targets( never ) */\n\t}\n}'
d=$( fixture fanout-commented includes/class-widget-node.php "$commented" )
assert_flags "a Fanout_Targets user naming the calls only in comments is flagged" "$d" "[fanout-without-fanout]"

glob_string=$'<?php\nclass Widget_Node extends Node {\n\tuse Fanout_Targets;\n\tpublic function fill( array $m ): void {\n\t\t$logs = glob( "{$this->dir}/*.log" );\n\t\tforeach ( $this->live_targets( $m ) as $t ) {}\n\t}\n\t/** Sweep the logs. */\n\tpublic function sweep(): void {}\n}'
d=$( fixture fanout-glob includes/class-widget-node.php "$glob_string" )
assert_clean "a '/*' inside a string ahead of a real live_targets( is not flagged" "$d"

hash_string=$'<?php\nclass Widget_Node extends Node {\n\tuse Fanout_Targets;\n\tpublic function fill( array $m ): void {\n\t\t$tag = \'issue # 41\'; $this->send_signed( $m );\n\t}\n}'
d=$( fixture fanout-hash includes/class-widget-node.php "$hash_string" )
assert_clean "a '#' inside a string ahead of a real send_signed( is not flagged" "$d"

heredoc=$'<?php\nclass Widget_Node extends Node {\n\tuse Fanout_Targets;\n\tpublic function fill( array $m ): void {\n\t\t$sql = <<<SQL\nSELECT 1 /* hint\nSQL;\n\t\tforeach ( $this->live_targets( $m ) as $t ) {}\n\t}\n\t/** Doc. */\n\tpublic function sweep(): void {}\n}'
d=$( fixture fanout-heredoc includes/class-widget-node.php "$heredoc" )
assert_clean "a '/*' inside a heredoc ahead of a real live_targets( is not flagged" "$d"

d=$( fixture fanout-none includes/class-widget-node.php $'<?php\nclass Widget_Node extends Node {\n}' )
assert_clean "a file that does not use Fanout_Targets is not flagged" "$d"

mint='Command_Auth::sign_for( $spoke, $message );'
d=$( fixture mint includes/class-widget-node.php "$mint" )
assert_flags "Command_Auth::sign_for( outside its owner is flagged" "$d" "[signed-mint-outside-command-auth]"

d=$( fixture mint-qualified includes/class-widget-node.php '\Newspack_Nodes\Command_Auth::sign_for( $spoke, $message );' )
assert_flags "a qualified Command_Auth::sign_for( is flagged" "$d" "[signed-mint-outside-command-auth]"

d=$( fixture mint-owner includes/class-command-auth.php "$mint" )
assert_clean "class-command-auth.php may call sign_for(" "$d"

d=$( fixture mint-probe includes/class-http-out-node.php "$mint" )
assert_clean "class-http-out-node.php's blocking probe may call sign_for(" "$d"

d=$( fixture mint-send includes/class-widget-node.php '$m = Command_Auth::mint_for( $egress, $from, $to, $verb, $args );' )
assert_clean "a mint through Command_Auth::mint_for( is not flagged" "$d"

walk='$part->scan_index( fn ( $line ) => null, true );'
d=$( fixture walk includes/class-widget-node.php "$walk" )
assert_flags "an index walked outside Partition_Node is flagged" "$d" "[index-walk-outside-partition]"

d=$( fixture walk-owner includes/class-partition-node.php "$walk" )
assert_clean "class-partition-node.php may walk its own index" "$d"

d=$( fixture walk-tombstones includes/trait-dead-letter-queue.php "$walk" )
assert_clean "the dead-letter tombstone fold may walk every line" "$d"

d=$( fixture locate includes/class-widget-node.php '$at = $part->locate_by( $extract, $rids );' )
assert_clean "a lookup through locate_by( is not flagged" "$d"

d=$( fixture op-id src/runtime/widget.js 'm[ ID ] = nextId++;' )
assert_flags "a minted ID is flagged" "$d" "[op-id]"

d=$( fixture crumb src/runtime/widget.js 'record[ ID ] = formatPosition( at.segment, offset, length );' )
assert_clean "a breadcrumb through formatPosition( is not flagged" "$d"

d=$( fixture ts-op-id src/runtime/widget.ts 'm[ ID ] = nextId++;' )
assert_flags "a minted ID in a .ts file is flagged" "$d" "[op-id]"

d=$( fixture tsx-op-id src/panel.tsx 'm[ ID ] = nextId++;' )
assert_flags "a minted ID in a .tsx file is flagged" "$d" "[op-id]"

d=$( fixture ts-exempt-timer src/runtime/timer-node.ts 'const at = nextBoundary( now );' )
assert_clean "src/runtime/timer-node.ts implements the grid and is exempt" "$d"

d=$( fixture ts-exempt-index src/runtime/index.ts 'const at = nextBoundary( now );' )
assert_clean "src/runtime/index.ts re-exports the grid and is exempt" "$d"

d=$( fixture ts-timer-elsewhere src/runtime/other.ts 'const at = nextBoundary( now );' )
assert_flags "a boundary computed in another .ts file is flagged" "$d" "[grid-math]"

# fixture_hook RUNTIME TABLE CALL — a plugin dir whose runtime file holds TABLE
# and whose src/station/hook.ts holds CALL.
fixture_hook() {
	local dir
	dir="$( fixture "hook-$RANDOM" "$1" "$2" )"
	mkdir -p "$dir/src/station"
	printf '%s\n' "$3" > "$dir/src/station/hook.ts"
	echo "$dir"
}

runtime=src/runtime/command-interpreter-node
table=$'CommandInterpreterNode.includeNodes = {\n\tZorblax,\n};'
mint_in="makeNode( 'Quuxwidget' );"
known="makeNode( 'Zorblax' );"

d=$( fixture_hook $runtime.ts "$table" "$mint_in" )
assert_flags "a .ts runtime's class table drives the name-lookup rule" "$d" "[name-lookup-in-hook]"

d=$( fixture_hook $runtime.ts "$table" "$known" )
assert_clean "a node the .ts runtime ships may be resolved by name" "$d"

d=$( fixture_hook $runtime.js "$table" "$known" )
assert_clean "a .js runtime's class table still drives the rule" "$d"

d=$( fixture_hook $runtime.ts "$table" "makeNode( 'Other' );" )
printf '%s\n' $'CommandInterpreterNode.includeNodes = {\n\tOther,\n};' > "$d/$runtime.js"
assert_flags "with both runtimes present the .js class table is ignored" "$d" "[name-lookup-in-hook]"
printf '%s\n' "$known" > "$d/src/station/hook.ts"
assert_clean "with both runtimes present the .ts class table wins" "$d"

typed=$'export class CommandInterpreterNode {\n\tstatic includeNodes: Record< string, unknown > = {\n\t\tZorblax,\n\t\tNode: NodeBase,\n\t};\n}'
d=$( fixture_hook $runtime.ts "$typed" "$known" )
assert_clean "a typed static includeNodes field is read as the class table" "$d"
d=$( fixture_hook $runtime.ts "$typed" "$mint_in" )
assert_flags "a name outside a typed static class table is flagged" "$d" "[name-lookup-in-hook]"

for wrap in 'satisfies Record< string, unknown >' 'as Record< string, unknown >'; do
	d=$( fixture_hook $runtime.ts "class CommandInterpreterNode { static includeNodes = { Zorblax } $wrap; }" "$mint_in" )
	assert_flags "a class table followed by '$wrap' is read" "$d" "[name-lookup-in-hook]"
done

d=$( fixture_hook $runtime.ts $'register( { includeNodes: map } )\nconst q = {\n\tGhost,\n};\nCommandInterpreterNode.includeNodes = {\n\tZorblax,\n};' "$known" )
assert_clean "an includeNodes object key is not taken as the class table" "$d"

d=$( fixture_hook $runtime.ts $'class CommandInterpreterNode {\n\tstatic includeNodes: Record< string, new () => Node > = { Zorblax };\n}' "$mint_in" )
assert_flags "a class table typed with an arrow function type is read" "$d" "[name-lookup-in-hook]"

d=$( fixture_hook $runtime.ts $'/**\n * Once includeNodes = {} held nothing.\n */\nCommandInterpreterNode.includeNodes = {\n\tZorblax, // the one\n};' "$known" )
assert_clean "a comment naming includeNodes is not taken as the class table" "$d"

d=$( fixture_hook $runtime.ts $'CommandInterpreterNode.includeNodes = {\n\t...inherited,\n\tZorblax,\n};' "$known" )
assert_flags "a spread in the class table fails the gate" "$d" "...inherited"

d=$( fixture_hook $runtime.ts $'CommandInterpreterNode.includeNodes = {\n\t\'Zorblax\': Zorblax,\n};' "$known" )
assert_flags "a quoted key in the class table fails the gate" "$d" "'Zorblax'"

d=$( fixture grid-sibling src/runtime/timer-node.grid.ts 'const at = nextBoundary( now );' )
assert_flags "a file merely named like the timer is not exempt" "$d" "[grid-math]"

d=$( fixture_hook $runtime.ts $'export const x = 1;' "$known" )
assert_flags "a runtime with no class table fails the gate" "$d" "command-interpreter-node.ts"

d=$( fixture_hook $runtime.ts $'CommandInterpreterNode.includeNodes = {};' "$known" )
assert_flags "a runtime whose class table is empty fails the gate" "$d" "command-interpreter-node.ts"

# A consumer reads the sibling substrate's runtime from ../newspack-nodes.
mkdir -p "$tmp/sibling/newspack-nodes/src/runtime" "$tmp/sibling/consumer/src"
printf '%s\n' "$table" > "$tmp/sibling/newspack-nodes/$runtime.ts"
printf '%s\n' "$known" > "$tmp/sibling/consumer/src/hook.ts"
assert_clean "a sibling substrate's class table is read" "$tmp/sibling/consumer"
printf '%s\n' "$mint_in" > "$tmp/sibling/consumer/src/hook.ts"
assert_flags "a name outside the sibling substrate's table is flagged" "$tmp/sibling/consumer" "[name-lookup-in-hook]"

exit $fail
