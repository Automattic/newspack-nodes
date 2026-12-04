/**
 * scope — resolve a shell cwd to the scope the console displays and stores
 * under, so the canvas follows `cd`.
 *
 * The key is the bucket every per-scope surface persists under: the layout and
 * viewport in localStorage, the canvas reset key, the METADATA cache. Deriving
 * it from the cwd is what stops a layout saved at one worker from being read
 * back at the next — the topology and partition sitting in React state still
 * describe whichever worker was attached before the `cd`.
 */

import { parseWorkerId, workerId } from '@newspack-nodes/shared/utils/workerId';
import names from '../../runtime/reserved-node-names.json';

/** A cwd resolved to one console scope. */
interface ConsoleScope {
	/** Storage bucket: `local` for the browser graph, `<topology>.p<N>` for a worker, otherwise the cwd verbatim. */
	key: string;
	/** Title the canvas meta line shows, and at a worker scope the topology name the console matches its catalog entry and its server-saved layout against. A leading `_` is stripped. */
	label: string;
	/** The worker's partition index; null off a worker. */
	partition: number | null;
	/** The cwd addresses a live worker, which is what admits the server-saved layout and the `topologies/<label>.tsl` line. */
	isWorker: boolean;
}

/**
 * Resolves a shell cwd to its console scope.
 *
 * A cwd `workerOfPath()` mounts on a worker is that worker, so `cd`-ing into a
 * node keeps the layout the worker already has. The empty cwd is the
 * browser-local graph. Every other cwd is a scope of its own, keyed by the cwd
 * itself.
 *
 * @param cwd Shell cwd — `''`, `'digest.p0'`, `'digest.p0/summarizer'`, or a node name such as `'_http'`.
 * @return The scope the cwd names.
 */
export function scopeFromCwd( cwd: string ): ConsoleScope {
	const worker = workerOfPath( cwd );
	if ( worker ) {
		return {
			key: workerId( worker.topology, worker.partition ),
			label: worker.topology,
			partition: worker.partition,
			isWorker: true,
		};
	}
	if ( '' === cwd ) {
		return {
			key: 'local',
			label: 'local',
			partition: null,
			isWorker: false,
		};
	}
	// Reserved names lead with `_`; the meta line reads better without it.
	const label = cwd.startsWith( '_' ) ? cwd.slice( 1 ) : cwd;
	return { key: cwd, label, partition: null, isWorker: false };
}

/**
 * The worker a TO path or shell cwd is mounted on, read off its first segment.
 * A worker id holds no `/`, so a later segment of a TO path never names one:
 * `_http/foo.p3` is a node under a view boundary, never a worker. A FROM trail
 * carries its worker mid-path; `workerOfFrom()` reads that.
 *
 * @param path Node path or shell cwd.
 * @return The worker, or null when the path mounts none.
 */
export function workerOfPath( path: string | null ) {
	return parseWorkerId( String( path ?? '' ).split( '/' )[ 0 ] );
}

/**
 * Whether a TO path addresses the browser's own graph: it mounts no worker
 * and passes no `_http` boundary, which posts what it receives to the server.
 *
 * @param path Node path or shell cwd.
 * @return True when the browser's own interpreter answers it.
 */
export function addressesBrowser( path: string | null ) {
	const segments = String( path ?? '' ).split( '/' );
	return null === workerOfPath( path ) && ! segments.includes( names.HTTP );
}
