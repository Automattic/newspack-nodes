/**
 * usePoller — one poller node mounted on the backbone for the life of a view,
 * asking its command of `_cwd`, the scope the console draws, and handing back the
 * field it publishes. The host of the view builds `_cwd`: the console's
 * `useConsoleGraph`, and the overlay's `useDebugRepl`.
 *
 * The node is a `PollerNode`, or a subclass such as `MetadataNode` that says
 * what a reply means, handed over as the class (ADR-16). It rides the Router's grid at the live cadence
 * (`LIVE_POLL_INTERVAL_MS`), so a modal open on a worker keeps that worker's
 * stream from idling out, and its first poll goes in the Router tick the mount
 * asks for, beside everything else that tick sends. A `subject` rides on FROM,
 * so the reply comes back naming what it answers (ADR-7): the node publishes
 * only an answer about the subject it asks about now, and the hook hands back
 * a value only while the node standing asks about that subject. Any change to
 * what is asked mounts a fresh node, unless the view `retarget`s: then the
 * node standing is asked anew through its `ask()` at once, and keeps what it
 * last published until its own `ask()` says otherwise.
 */

import { useCallback, useEffect, useRef, useState } from '@wordpress/element';
import { Core } from '../../runtime/core';
import { mountExospine } from '../../runtime/exospine';
import type { ExospineBuild } from '../../runtime/exospine';
import { LIVE_POLL_INTERVAL_MS, PollerNode } from '../../runtime/poller-node';
import { useNodeField } from '../../runtime/react';
import { isPollerNode } from '../../runtime/node-kinds';
import names from '../../runtime/reserved-node-names.json';
import {
	armTimer,
	pollTimerNow,
} from '@newspack-nodes/shared/helpers/armTimer';
import type { Node } from '../../runtime/node';

/** The arguments a poll passes when it names none. */
const NO_ARGS: string[] = [];

/**
 * Mount a poller while `enabled`, and read what it publishes.
 *
 * @param options What to poll, and how.
 * @return The field, null until the node standing answers about this
 *   subject; that node, of the guard's kind, while it asks about this
 *   subject and null otherwise; and a call that polls again inside the
 *   next Router tick.
 */
export function usePoller< N extends PollerNode, K extends keyof N & string >( {
	name,
	guard,
	nodeClass = PollerNode,
	verb,
	args = NO_ARGS,
	field,
	subject = null,
	enabled = true,
	retarget = false,
}: {
	/** The node's registered name. */
	name: string;
	/** The guard of the kind `nodeClass` builds, from `kindGuard()`. */
	guard: ( node: Node ) => node is N;
	/** The class `makeNode` builds, handed over (ADR-16): `PollerNode` by default. */
	nodeClass?: typeof PollerNode;
	/** The verb it asks. */
	verb: string;
	/** The command's argument tokens. */
	args?: string[];
	/** The field it publishes: a Poller's `reply`, a Metadata's `metadata`. */
	field: K;
	/** What it asks about, ridden on FROM; null for none. */
	subject?: string | null;
	/** False mounts nothing. Default true. */
	enabled?: boolean;
	/** Re-ask the node standing when what is asked changes, rather than mount a fresh one. Default false. */
	retarget?: boolean;
} ) {
	/**
	 * Bumped once the node exists, so `useNodeField` re-resolves it: on the
	 * render that mounts it, nothing by that name was registered yet.
	 */
	const [ builds, bumpBuild ] = useState( 0 );
	const argsKey = JSON.stringify( args );
	// What is asked now, which a retargeting node is built asking.
	const asked = useRef( { args, subject } );
	asked.current = { args: JSON.parse( argsKey ), subject };
	const mountedArgs = retarget ? null : argsKey;
	const mountedSubject = retarget ? null : subject;

	useEffect( () => {
		if ( ! enabled ) {
			return undefined;
		}
		const build: ExospineBuild = ( { interpreter } ) => {
			const poller = interpreter.makeNode( nodeClass, name );
			poller.verb = verb;
			poller.pollArgs = asked.current.args;
			poller.subject = asked.current.subject;
			poller.target = names.CWD;
			poller.pollIntervalMs = LIVE_POLL_INTERVAL_MS;
			bumpBuild( ( n ) => n + 1 );
		};
		const { teardown } = mountExospine( build );
		return teardown;
	}, [ enabled, name, nodeClass, verb, mountedArgs, mountedSubject ] );

	// An unarmed node is armed once its host's effects have run.
	useEffect( () => {
		const poller = enabled ? Core.nodeOf( name, isPollerNode ) : null;
		if ( 'inactive' === poller?.mode ) {
			armTimer( poller, LIVE_POLL_INTERVAL_MS );
		}
	}, [ enabled, name, builds ] );

	useEffect( () => {
		const poller = retarget ? Core.nodeOf( name, isPollerNode ) : null;
		const moved =
			poller?.subject !== subject ||
			JSON.stringify( poller?.pollArgs ) !== argsKey;
		if ( poller && moved ) {
			poller.ask( JSON.parse( argsKey ), subject );
			pollTimerNow( poller );
		}
	}, [ retarget, name, argsKey, subject ] );

	const pollNow = useCallback( () => {
		const poller = Core.nodeOf( name, isPollerNode );
		if ( poller ) {
			pollTimerNow( poller );
		}
	}, [ name ] );

	// Only the re-render: the value is read off the live node below.
	useNodeField( name, guard, field );
	// @longform Value and subject come off the one node standing now, so a
	// render between a switch and the new node's first answer cannot pair the
	// last node's value with the new subject.
	const standing = Core.nodeOf( name, guard );
	const current =
		enabled &&
		null !== standing &&
		( retarget || standing.subject === subject );
	return current
		? { value: standing[ field ] ?? null, node: standing, pollNow }
		: { value: null, node: null, pollNow };
}
