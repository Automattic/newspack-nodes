/**
 * The force graph's engine: it owns the model and the d3 simulation that
 * moves it.
 *
 * A layout moves while it cools, and while rate polls hold its energy; after
 * that it is still. The simulation's own timer never runs. One d3 timer, a
 * call an animation frame, ticks it while it is not still and nothing holds
 * it: a pause, a hidden canvas, a gesture or a drag.
 */

import { forceLink, forceSimulation, now, randomLcg, timer } from 'd3';
import {
	CHARGE,
	forceDock,
	forceCohesion,
	forceGroupCentre,
	forceChains,
	forceCharge,
	forceParallel,
	forceTerminals,
	forceSiblings,
	placeNodes,
	updateBoxes,
	steadied,
} from './forces';
import { carry, compare, crowds, refresh } from './follow';
import { LABEL_HALF_H, buildModel, docks } from './model';
import type { HostGraph, Leaf, Link, Model, Point, Size } from './model';

/** Alpha of a full layout and of a drop, and the energy of a first poll. */
const ALPHA = 0.5;

/** Alpha a changed graph reheats to. */
const REHEAT_ALPHA = 0.1;

/** Share of its distance to its target that alpha covers each tick. */
const ALPHA_DECAY = 0.0075;

/** Share of its speed a leaf loses each tick: the friction. */
const VELOCITY_DECAY = 0.5;

/** Pixels a line that names no gap pulls its ends' edges apart to. */
const LINK_GAP = 30;

/**
 * A line's pull over the root of the lines its less joined end holds, at
 * most 1, past which d3 overshoots: one over the count left a busy end's
 * lines stretched past their length.
 */
const LINE_PULL = 1.5;

/** Pixels of a ring's rim each line of its centre takes: a label and clearance. */
const RING_SEAT = 2 * LABEL_HALF_H + 15;

/** Share of its error a line across hulls corrects a tick, a tenth of one within. */
const REACH_STRENGTH = 0.1;

/** Times a tick d3 holds a tight line to its length. */
const TETHER_ITERATIONS = 32;

/** Friction of a layout its steady polls let go: every speed is lost. */
const FROZEN = 1;

/** Steady polls that let a live layout go. */
const STEADY_POLLS = 10;

/** Energy a steady poll takes, and friction it adds. */
const POLL_STEP = 0.05;

/** Least milliseconds a poll's energy holds without another poll. */
const MIN_HOLD_MS = 10000;

/** Gaps between two polls that the energy of the second holds for. */
const HOLD_GAPS = 2;

/** Least energy a poll sets before the layout is let go. */
const MIN_ENERGY = 0.1;

/** Seed of the jiggle that parts bodies at one x or y, so a reset repeats. */
const SEED = 1;

/** Milliseconds of ticks in a frame that is not painted. */
const SLICE_MS = 12;

export interface Engine {
	/** Take the host's graph. */
	setGraph: ( graph: HostGraph, layoutKey: string | undefined ) => void;
	/** Take a poll's rates by node id, which drive the energy alone. */
	setRates: ( rates: Map< string, number > ) => void;
	/** Lay the graph out from scratch. */
	reset: () => void;
	/** Put a node at a point and hold the layout. */
	drag: ( id: string, x: number, y: number ) => void;
	/** End a drag, reheating a layout not frozen. */
	drop: () => void;
	/** Take the canvas's size. */
	setSize: ( size: Size ) => void;
	/** Hold the layout, or let it go on. */
	setPaused: ( paused: boolean ) => void;
	/** Hold the layout for a gesture, or let it go on. */
	setHeld: ( held: boolean ) => void;
	/** Let polls drive the layout's energy, or leave it to cool. */
	setLive: ( live: boolean ) => void;
	/** Hold a live layout's energy and friction, or let polls step them. */
	setKeepWarm: ( keepWarm: boolean ) => void;
	/** Hold the layout of a canvas no one sees. */
	setHidden: ( hidden: boolean ) => void;
	/** The model, replaced when its shape changes. */
	model: () => Model;
	/** Whether the layout runs and the frame that ends it is the next one painted. */
	runsUnpainted: () => boolean;
	/** Ticks the layout has run, painted or not. */
	ticks: () => number;
	/** Stop for good. */
	destroy: () => void;
}

/** What an engine is made with. */
interface EngineOptions extends Size {
	/** Paints a frame of motion. */
	onTick: () => void;
	/** Told whether the layout runs unpainted, as that changes. */
	onUnpainted?: ( unpainted: boolean ) => void;
	/** Whether motion goes unpainted. */
	reducedMotion?: boolean;
}

/**
 * Whether a canvas has area to lay a graph out in.
 *
 * @param size Canvas size.
 * @return True when neither side is zero.
 */
const hasArea = ( { width, height }: Size ): boolean => width > 0 && height > 0;

/**
 * Make an engine. It starts still, with an empty model.
 *
 * `onTick` is for motion: the host paints what its own call placed, unless
 * the layout then runs unpainted, and `onTick` paints each frame after it.
 * Under reduced motion a layout runs unpainted until `onTick` paints where it
 * stopped. The layout is already still at the last call. `onUnpainted` is told
 * as that begins and as it no longer runs, ahead of that paint.
 *
 * A center node stands at the centre of the canvas, and a resize moves it
 * there. A drag takes it along, and the first tick after the drop puts it back.
 *
 * A full layout waits, still, for a canvas with area. Every leaf carries its
 * node's own charge or the fixed one, live or not, as the class grapher's do;
 * a live engine's polls drive its energy alone. An engine starts out of live.
 *
 * @param options What it is made with.
 * @return The engine.
 */
export const createEngine = ( {
	width,
	height,
	onTick,
	onUnpainted = () => {},
	reducedMotion = false,
}: EngineOptions ): Engine => {
	// The last size with area, which a canvas without any leaves in place.
	let size = { width, height };
	let sized = hasArea( size );
	// Whether a full layout waits for a canvas with area.
	let pending = false;
	let model = buildModel( { nodes: [], links: [], groups: [] } );
	let still = true;
	let key: string | undefined;
	const seen = new Map< string, Point >();
	let ticks = 0;

	// Steps the polls have taken, and whether the next poll starts them over.
	let steadyPolls = 0;
	let startOver = true;
	let live = false;
	let keepWarm = false;
	// What the polls last asked of the layout.
	let energy = 0;
	let friction = VELOCITY_DECAY;

	// When the last poll came, how long its energy holds, and until when.
	let polledAt = Infinity;
	let holdMs = MIN_HOLD_MS;
	let holdEnds = 0;
	// When the layout was held, null while it is not, and for how long so far.
	let heldAt: number | null = null;
	let heldMs = 0;

	let paused = false;
	let hidden = false;
	let held = false;
	let dragging = false;
	let destroyed = false;
	// What `onUnpainted` was last told.
	let unpainted = false;

	const simulation = forceSimulation< Leaf >()
		.stop()
		.alphaDecay( ALPHA_DECAY )
		.velocityDecay( VELOCITY_DECAY );
	let charge = forceCharge( model );
	const centre = { x: width / 2, y: height / 2 };
	let pull = forceLink< Leaf, Link >();
	let tether = forceLink< Leaf, Link >();
	let reach = forceLink< Leaf, Link >();

	/** Move the centre the groups are pulled toward. */
	const fitForces = () => {
		centre.x = size.width / 2;
		centre.y = size.height / 2;
	};
	fitForces();

	// Whether the layout ticks, or will once a gesture or a drag ends.
	const running = () => ! ( still || paused || hidden || destroyed );

	const runsUnpainted = () => running() && reducedMotion;

	/**
	 * The layout's clock: d3's, less what the layout was held for.
	 *
	 * @return Milliseconds.
	 */
	const time = (): number => ( heldAt ?? now() ) - heldMs;

	/**
	 * Take an energy and a friction, and hold them.
	 *
	 * @param nextEnergy   The alpha to settle at.
	 * @param nextFriction The friction.
	 */
	const ask = ( nextEnergy: number, nextFriction: number ): void => {
		energy = nextEnergy;
		friction = nextFriction;
		simulation.alphaTarget( energy ).velocityDecay( friction );
		holdEnds = time() + holdMs;
	};

	/** Let the layout cool, at the friction of one no poll drives. */
	const release = () => ask( 0, VELOCITY_DECAY );

	const tick = () => {
		ticks++;
		simulation.tick();
		if ( energy && time() >= holdEnds ) {
			release();
		}
		// A frozen layout loses every speed, so a tick more moves nothing.
		const frozen = FROZEN === friction;
		if ( frozen || simulation.alpha() < simulation.alphaMin() ) {
			still = true;
		}
	};

	/** Run a tick, or while the layout runs unpainted a slice of them. */
	const frame = () => {
		const until = performance.now() + SLICE_MS;
		do {
			tick();
		} while ( runsUnpainted() && performance.now() < until );
		run();
		if ( ! runsUnpainted() ) {
			onTick();
		}
	};

	const stepper = timer( frame );
	stepper.stop();

	/**
	 * Stop or start the layout's clock as it is held, and the timer as it runs,
	 * and tell the host as it begins or ends running unpainted.
	 */
	const run = () => {
		const isHeld = paused || hidden || held || dragging;
		if ( isHeld ) {
			heldAt ??= now();
		} else if ( null !== heldAt ) {
			heldMs += now() - heldAt;
			heldAt = null;
		}
		if ( running() && ! isHeld ) {
			stepper.restart( frame );
		} else {
			stepper.stop();
		}
		if ( runsUnpainted() !== unpainted ) {
			unpainted = ! unpainted;
			onUnpainted( unpainted );
		}
	};

	/**
	 * Set the layout moving; an empty graph, or one that waits for area, is
	 * still.
	 */
	const start = () => {
		still = pending || ! model.leaves.length;
		run();
	};

	/**
	 * Raise alpha to at least this.
	 *
	 * @param alpha The alpha.
	 */
	const raise = ( alpha: number ) =>
		simulation.alpha( Math.max( simulation.alpha(), alpha ) );

	/**
	 * Raise alpha and cool from it.
	 *
	 * @param alpha The alpha.
	 */
	const reheat = ( alpha: number ): void => {
		raise( alpha );
		start();
	};

	/** Reheat to make room, thawing a frozen layout, its held energy kept. */
	const makeRoom = () => {
		if ( FROZEN === friction ) {
			ask( energy, VELOCITY_DECAY );
		}
		reheat( REHEAT_ALPHA );
	};

	/** The leaves the host centers, read as the model is engaged. */
	let hubs: Leaf[] = [];
	const centered = () => hubs;

	/**
	 * Fix the center leaves at the centre of the canvas, unless a drag has the
	 * layout; a tick puts them there.
	 *
	 * @return Whether any was fixed elsewhere, or nowhere.
	 */
	const fixCenter = (): boolean => {
		if ( dragging ) {
			return false;
		}
		const [ fx, fy ] = [ size.width / 2, size.height / 2 ];
		const moved = centered().filter(
			( leaf ) => leaf.fx !== fx || leaf.fy !== fy
		);
		moved.forEach( ( leaf ) => Object.assign( leaf, { fx, fy } ) );
		return moved.length > 0;
	};

	/** Hand each leaf its node's charge, else `CHARGE`, a docked leaf none. */
	const applyCharge = () => {
		charge.strength( ( { node } ) =>
			docks( node ) ? 0 : node.charge ?? CHARGE
		);
	};

	/** Build the model's forces, the boxes fitted before what reads them. */
	const engage = () => {
		hubs = model.leaves.filter( ( { node } ) => node.center );
		charge = forceCharge( model );
		// Counted over pull and tether lines together.
		const lines = new Map< Leaf, number >();
		model.pulls.forEach( ( { source, target } ) =>
			[ source, target ].forEach( ( end ) =>
				lines.set( end, ( lines.get( end ) ?? 0 ) + 1 )
			)
		);
		const seats = new Map< Leaf, number >();
		model.links.forEach( ( { source, target, link } ) => {
			if ( ! link.loose ) {
				[ source, target ].forEach( ( end ) =>
					seats.set( end, ( seats.get( end ) ?? 0 ) + 1 )
				);
			}
		} );
		// A busier end's lines reach the ring that seats them all around it.
		const ring = ( end: Leaf ) =>
			( ( seats.get( end ) ?? 0 ) * RING_SEAT ) / ( 2 * Math.PI );
		const length = ( { source, target, link }: Link ) =>
			link.distance ??
			( undefined === link.gap
				? Math.max(
						LINK_GAP + source.halfW + target.halfW,
						ring( source ),
						ring( target )
				  )
				: link.gap + source.halfW + target.halfW );
		const strength = ( { source, target, link }: Link ) =>
			link.strength ??
			Math.min(
				1,
				LINE_PULL /
					Math.sqrt(
						Math.min(
							lines.get( source ) ?? 1,
							lines.get( target ) ?? 1
						)
					)
			);
		const [ tethers, rest ] = [ true, false ].map( ( tight ) =>
			model.pulls.filter( ( { link } ) => tight === !! link.tight )
		);
		pull = forceLink< Leaf, Link >( rest )
			.distance( length )
			.strength( strength );
		tether = forceLink< Leaf, Link >( tethers )
			.distance( length )
			.strength( strength )
			.iterations( TETHER_ITERATIONS );
		reach = forceLink< Leaf, Link >(
			model.links.filter(
				( { source, target, link } ) =>
					! link.loose && source.parent !== target.parent
			)
		)
			.distance( length )
			.strength( REACH_STRENGTH );
		fixCenter();
		simulation
			.nodes( model.leaves )
			.randomSource( randomLcg( SEED ) )
			.force( 'link', steadied( model, pull ) )
			.force( 'tether', steadied( model, tether ) )
			.force( 'reach', steadied( model, reach ) )
			.force( 'boxes', () => updateBoxes( model ) )
			.force( 'cohesion', forceCohesion( model ) )
			.force( 'centre', forceGroupCentre( model, centre ) )
			.force( 'siblings', forceSiblings( model ) )
			.force( 'chains', forceChains( model ) )
			.force( 'parallel', forceParallel( model ) )
			.force( 'terminals', steadied( model, forceTerminals( model ) ) )
			.force( 'charge', charge )
			.force( 'dock', forceDock( model ) );
		applyCharge();
	};
	engage();

	/** Place the model and lay it out in full, once the canvas has area. */
	const layOut = () => {
		seen.clear();
		startOver = true;
		pending = ! sized;
		if ( sized ) {
			placeNodes( model, size );
		}
		engage();
		release();
		simulation.alpha( ALPHA );
		start();
	};

	/**
	 * Take a model of another shape, keeping the picture.
	 *
	 * @param next          The model.
	 * @param sameSurvivors Whether what stays is as it was.
	 */
	const follow = ( next: Model, sameSurvivors: boolean ): void => {
		const { added, unsettled } = carry( model, next, seen, size );
		model = next;
		engage();
		if ( added || ! sameSurvivors || crowds( unsettled, model ) ) {
			makeRoom();
		} else {
			still ||= ! model.leaves.length;
			run();
		}
	};

	/** Hand the layout to a drag, the center leaves with it. */
	const hold = () => {
		if ( ! dragging ) {
			dragging = true;
			centered().forEach( ( leaf ) =>
				Object.assign( leaf, { fx: null, fy: null } )
			);
		}
		run();
	};

	return {
		setGraph: ( graph, layoutKey ) => {
			const next = buildModel( graph );
			const { same, sameSurvivors } = compare( model, next );
			startOver ||= ! same;
			if ( layoutKey !== key || ! model.leaves.length ) {
				key = layoutKey;
				model = next;
				layOut();
			} else if ( ! same ) {
				follow( next, sameSurvivors );
			} else {
				const resized = refresh( model, next );
				// d3 reads each radius and length only as it takes the leaves.
				pull.distance( pull.distance() );
				tether.distance( tether.distance() );
				reach.distance( reach.distance() );
				if ( crowds( resized, model ) ) {
					makeRoom();
				}
			}
		},

		setRates: () => {
			if ( ! live ) {
				return;
			}
			if ( reducedMotion || paused || hidden || held ) {
				return;
			}
			const at = time();
			holdMs = Math.max( MIN_HOLD_MS, HOLD_GAPS * ( at - polledAt ) );
			polledAt = at;
			if ( startOver ) {
				startOver = false;
				steadyPolls = 0;
			} else if ( STEADY_POLLS === steadyPolls ) {
				return;
			} else if ( ! keepWarm ) {
				steadyPolls++;
			}
			if ( STEADY_POLLS === steadyPolls ) {
				// d3_visualizer.html's friction ends at 1: the layout freezes.
				ask( 0, FROZEN );
			} else {
				const taken = POLL_STEP * steadyPolls;
				ask(
					Math.max( MIN_ENERGY, ALPHA - taken ),
					VELOCITY_DECAY + taken
				);
			}
			start();
		},

		reset: layOut,

		drag: ( id, x, y ) => {
			const leaf = model.byId.get( id );
			// A docked leaf keeps its row.
			if ( leaf && ! docks( leaf.node ) ) {
				leaf.x = x;
				leaf.y = y;
				hold();
			}
		},

		drop: () => {
			if ( dragging ) {
				dragging = false;
				const strayed = fixCenter();
				if ( FROZEN !== friction ) {
					reheat( ALPHA );
				} else if ( strayed ) {
					// One tick takes a frozen centre node back to its pin.
					start();
				}
			}
		},

		setSize: ( next ) => {
			sized = hasArea( next );
			if ( ! sized ) {
				return;
			}
			size = next;
			const strayed = fixCenter();
			fitForces();
			if ( pending ) {
				layOut();
			} else if ( strayed ) {
				makeRoom();
			}
		},

		setPaused: ( next ) => {
			paused = next;
			run();
		},

		setHeld: ( next ) => {
			held = next;
			run();
		},

		setLive: ( next ) => {
			if ( next === live ) {
				return;
			}
			live = next;
			polledAt = Infinity;
			release();
			applyCharge();
			pull.distance( pull.distance() );
			raise( REHEAT_ALPHA );
			start();
		},

		setKeepWarm: ( next ) => {
			keepWarm = next;
			startOver ||= keepWarm && STEADY_POLLS === steadyPolls;
		},

		setHidden: ( next ) => {
			hidden = next;
			run();
		},

		model: () => model,
		runsUnpainted,
		ticks: () => ticks,

		destroy: () => {
			destroyed = true;
			run();
		},
	};
};
