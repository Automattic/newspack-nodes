/**
 * useComposition — one context's layout over the `compositions` service.
 *
 * Mounting reads the layout fresh (`compositions get`), never trusting what a
 * page carried, which another editor's save may have outdated. `save()` and
 * `restore()` are writes: each goes exactly once, still goes when the page is
 * left, and its reply is the layout the context now reads. Three commands,
 * three Fetchers, so no reply needs telling apart (ADR-7).
 *
 * The reader half of the composition layer: `save()` takes markup the editor
 * serialized, so this module imports no block library.
 */

import { useCallback, useEffect, useRef, useState } from '@wordpress/element';
import { Core } from '@newspack-nodes/runtime';
import { useCommandOnce } from '../hooks/useCommandOnce';
import { formatCommandArgs } from '../../runtime/command-args';
import { isRecord, nullableIs } from '../../runtime/message';
import type { OnDone } from '../hooks/useCommandOnce';
import { isCompositionNode } from './CompositionView';
import type { CompositionNode } from './CompositionView';

/** The server CI the three commands live on. */
const COMPOSITIONS_CI = 'compositions';

/** The layout a context reads, as `compositions` answers it. */
export interface CompositionAnswer {
	/** The context. */
	context: string;
	/** Which layout it reads. */
	source: 'saved' | 'default';
	/** Its tree. */
	blocks: CompositionNode[];
	/** When its record was written. */
	saved_ts: number | null;
	/** Who wrote it. */
	actor: string | null;
}

/**
 * @param value What a `compositions` command answered.
 * @return Whether it is the layout a context reads.
 */
function isCompositionAnswer( value: unknown ): value is CompositionAnswer {
	return (
		isRecord( value ) &&
		'string' === typeof value.context &&
		( 'saved' === value.source || 'default' === value.source ) &&
		Array.isArray( value.blocks ) &&
		value.blocks.every( isCompositionNode ) &&
		nullableIs( value.saved_ts, 'number' ) &&
		nullableIs( value.actor, 'string' )
	);
}

/** A context's layout and its two writes. */
interface ContextLayout {
	/** The last layout any of the three commands answered. */
	answer: CompositionAnswer | null;
	/** The read's refusal. */
	error: string | null;
	/** Whether the read has answered neither way. */
	loading: boolean;
	/** Saves the markup the editor serialized. */
	save: ( markup: string ) => void;
	/** Restores the context's default. */
	restore: () => void;
	/** The last write's refusal. */
	refusal: string | null;
	/** Holds while a write waits. */
	writing: boolean;
}

/**
 * Mounts a context's three commands and reads its layout.
 *
 * @param group     The surface sending them, whose `<group>:shell` Tap they pass.
 * @param context   A declared context, `<namespace>/<name>`.
 * @param onWritten Runs once per write the server took, with the layout it
 *                  answered and `save` or `restore`.
 * @return The layout and its writes.
 */
export function useComposition(
	group: string,
	context: string,
	onWritten?: ( answer: CompositionAnswer, verb: string ) => void
): ContextLayout {
	// A node name never holds `/`, which routes; a namespace never holds `:`.
	const scope = `${ COMPOSITIONS_CI }:${ context.replaceAll( '/', ':' ) }`;
	const [ answer, setAnswer ] = useState< CompositionAnswer | null >( null );
	const [ refusal, setRefusal ] = useState< string | null >( null );
	const onWrittenRef = useRef( onWritten );
	onWrittenRef.current = onWritten;

	const read = useCommandOnce( {
		group,
		ci: COMPOSITIONS_CI,
		command: 'get',
		scope: `${ scope }:get`,
		retry: true,
		onDone: ( { result } ) => {
			const layout = layoutOf( result, 'get' );
			if ( layout ) {
				setAnswer( layout );
			}
		},
	} );
	/**
	 * The handler a write's reply runs.
	 *
	 * @param verb The write.
	 * @return Its handler.
	 */
	const written =
		( verb: string ): OnDone =>
		( { result, error } ) => {
			setRefusal( error );
			const layout = layoutOf( result, verb );
			if ( layout ) {
				setAnswer( layout );
				onWrittenRef.current?.( layout, verb );
			}
		};
	const saving = useCommandOnce( {
		group,
		ci: COMPOSITIONS_CI,
		command: 'save',
		scope: `${ scope }:save`,
		sendsOnRemoval: true,
		onDone: written( 'save' ),
	} );
	const restoring = useCommandOnce( {
		group,
		ci: COMPOSITIONS_CI,
		command: 'restore',
		scope: `${ scope }:restore`,
		sendsOnRemoval: true,
		onDone: written( 'restore' ),
	} );

	const { run: runRead } = read;
	const { run: runSave } = saving;
	const { run: runRestore } = restoring;

	useEffect( () => {
		runRead( formatCommandArgs( [ context ] ) );
	}, [ context, runRead ] );

	const save = useCallback(
		( markup: string ) => {
			setRefusal( null );
			runSave( formatCommandArgs( [ context, markup ] ) );
		},
		[ context, runSave ]
	);
	const restore = useCallback( () => {
		setRefusal( null );
		runRestore( formatCommandArgs( [ context ] ) );
	}, [ context, runRestore ] );

	return {
		answer,
		error: read.error,
		loading: null === answer && null === read.error,
		save,
		restore,
		refusal,
		writing: saving.pending || restoring.pending,
	};
}

/**
 * The layout a command answered; one that answered no layout is logged.
 *
 * @param result What the command answered, null for a refusal.
 * @param verb   The command.
 * @return The layout, or null.
 */
function layoutOf( result: unknown, verb: string ): CompositionAnswer | null {
	if ( null === result ) {
		return null;
	}
	if ( isCompositionAnswer( result ) ) {
		return result;
	}
	Core.printLessOften(
		`ERROR: useComposition: ${ verb } answered no layout`
	);
	return null;
}
