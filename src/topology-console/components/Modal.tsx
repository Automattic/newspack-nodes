/**
 * The dialog layer of the topology console and the debug overlay: `ModalShell`,
 * which owns the backdrop, the panel chrome and the dismiss wiring, `ModalField`,
 * the one labelled text control a dialog body is built from, and the three
 * stock dialogs built on them — a confirmation, a single-line prompt, and the
 * new-node form a palette drop opens.
 *
 * Every dialog closes four ways: its close button, ESC, a mousedown on the
 * backdrop, and its own buttons through the shell's handle. Each plays the
 * shared exit before the dialog's close runs, the first close alone, and only
 * the topmost open dialog answers ESC and the mousedown. Each hands the shell,
 * as its first focus, where the answer begins — the confirm button for a
 * yes/no, the text input for the two that take typing, its value selected
 * as the dialog opens — so a dialog can be answered without the mouse. The
 * two that take typing are forms, so Enter in a field submits them.
 */

import {
	cloneElement,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from '@wordpress/element';
import type { CSSProperties, ReactElement, ReactNode, RefObject } from 'react';
import { useDialog } from '@newspack-nodes/shared/hooks/useDialog';
import type {
	DialogHandle,
	InitialFocus,
} from '@newspack-nodes/shared/hooks/useDialog';
import {
	ModalBox,
	ModalHeader,
	BodyPortal,
	classes,
} from '@newspack-nodes/shared/components/Modal';
import { __, sprintf } from '@wordpress/i18n';
import { CtorField, useFieldRefusals } from './CtorField';
import type { CtorArgSpec } from './CtorField';
import type { ArgCatalogs } from '../CatalogContext';
import { serializeCtorArgs } from '../utils/tslArgs';
import { primaryButtonClass } from '@newspack-nodes/shared/utils/buttonClass';

// Breathing room between a panel-anchored dialog's edge and the panel's own.
const PANEL_GUTTER = 16;

/**
 * `.topology-modal`'s own `min-width`, which outranks any max-width the panel
 * cap narrows. `styleOwnership` pins this to the stylesheet it is copied from.
 */
const MODAL_MIN_W = 360;

// @longform The compact header: its 32px title line and close, its 8px
// padding each side and a 1px rule. styleOwnership.test derives it from the
// shared sheet and fails when that moves.
const MODAL_HEADER_H = 49;

// The actions row: a 30px button, 10px padding each side and a 1px border.
const MODAL_ACTIONS_H = 51;

// @longform Chrome the caps cannot shrink. The body absorbs every other
// squeeze — it carries `min-height: 0` and scrolls — so the header and the
// actions row are the dialog's irreducible height.
const MODAL_CHROME_H = MODAL_HEADER_H + MODAL_ACTIONS_H;

// @longform Below either floor plus its gutters a panel cannot contain a dialog
// however tight the caps are, and `useDebugFrame` lets one be dragged down to
// 200x120 — so there the dialog stays viewport-centred rather than anchoring
// and painting outside the panel it is supposed to belong to.
const MIN_ANCHOR_W = MODAL_MIN_W + 2 * PANEL_GUTTER;
const MIN_ANCHOR_H = MODAL_CHROME_H + 2 * PANEL_GUTTER;

/**
 * The dialog's animated close, which `useDialog` publishes once mounted.
 *
 * @param handleRef The ref `ModalShell` fills.
 * @return The handle.
 */
export function handleOf( handleRef: RefObject< DialogHandle > ): DialogHandle {
	if ( ! handleRef.current ) {
		throw new Error( 'Modal: dialog handle missing' );
	}
	return handleRef.current;
}

/**
 * ModalShell — the backdrop, panel, header and dismiss wiring every dialog in
 * the console and the debug overlay reuses.
 *
 * It renders through the shared `BodyPortal`, so an ancestor's overflow or
 * stacking context can never clip it and the fixed backdrop dims the whole
 * page, overlay panel included. That host is what re-establishes the skin
 * classes out at body level, and it is shared because two spellings of one
 * contract drift.
 *
 * Rendered inside a debug-overlay panel big enough to hold it, the dialog
 * belongs to that panel rather than the viewport: it centers on the panel in
 * both axes and hands the panel's box down as `--nodes-modal-max-w` /
 * `--nodes-modal-max-h`, which the stylesheet narrows its standing width and
 * height caps with, so an edge never escapes the overlay. That cap is what
 * makes the vertical anchor safe — a dialog taller than the panel scrolls in
 * its own body instead of stranding its head above the fixed backdrop. The
 * measurement is all that crosses: the geometry stays in CSS. Anywhere else —
 * no panel, a panel the dialog does not render inside, or one under
 * MIN_ANCHOR_W / MIN_ANCHOR_H — it centers on the viewport as it always has.
 *
 * The dialog panel carries two class families: `topology-modal*` for the
 * console's geometry, `newspack-nodes-modal*` for the canonical shared paint.
 * Its header is the shared `ModalHeader` in its compact style.
 *
 * It joins the shared dialog stack through `useDialog`, so only the topmost
 * open dialog answers ESC, a mousedown on the backdrop and Tab, and a dialog
 * opened from another closes alone, and draws the shared `ModalBox`. On open
 * it moves focus to what `initialFocus` names, else to its title, unless a
 * child has already focused itself. Every close plays the shared exit: the
 * backdrop wears `is-closing`, the panel is `inert`, and `onDismiss` runs
 * once the animation has had its time. A caller closes the same way through
 * `handleRef.current.close()`, or through `closeWith( run )` to run `run` in
 * place of `onDismiss`; only the first close counts.
 *
 * Given `onSubmit`, the panel itself is the dialog's `<form>` (see
 * `submitProps`); a wrapper inside it would break the panel's flex column and
 * the body's `min-height: 0` scroll. The caller's primary button is then
 * `type="submit"` and every other button `type="button"`.
 *
 * @param props The title, the dismiss and submit, and the dialog's body.
 * @return The portal, or null where there is no document.
 */
export function ModalShell( {
	title,
	onDismiss,
	onSubmit,
	handleRef,
	initialFocus,
	wide = false,
	className = '',
	children,
}: {
	/** Dialog title, also its accessible name. */
	title: string;
	/**
	 * Runs once a close (ESC, a mousedown on the backdrop, the close button,
	 * the handle) has played the exit.
	 */
	onDismiss: () => void;
	/** The default action; makes the panel a form. */
	onSubmit?: () => void;
	/** Takes `{ close, closeWith }`, the animated close. */
	handleRef?: RefObject< DialogHandle >;
	/**
	 * What takes first focus, over the title: a ref, or `'field'`, the first
	 * enabled input, select or textarea, a button-type input excepted.
	 */
	initialFocus?: InitialFocus;
	/** Add the large-panel modifier class. */
	wide?: boolean;
	/** Extra classes on the panel. */
	className?: string;
	/** Body and action rows. */
	children: ReactNode;
} ) {
	// The panel: a `<form>` given `onSubmit`, else a `<div>`.
	const formRef = useRef< HTMLFormElement >( null );
	const divRef = useRef< HTMLDivElement >( null );
	const ref = onSubmit ? formRef : divRef;
	const backdropRef = useRef< HTMLDivElement >( null );
	// Sentinel at the render site: a dialog's panel is the one it is nested in.
	const anchorRef = useRef< HTMLSpanElement >( null );
	const [ panelRect, setPanelRect ] = useState< DOMRect | null >( null );
	const [ inPanel, setInPanel ] = useState( false );
	const { closing, close } = useDialog( ref, onDismiss, {
		handleRef,
		backdropRef,
		initialFocus,
	} );

	useLayoutEffect( () => {
		const panel = anchorRef.current?.closest( '.nodes-debug__panel' );
		setInPanel( Boolean( panel ) );
		const measure = () => {
			const rect = panel?.getBoundingClientRect();
			setPanelRect(
				rect &&
					MIN_ANCHOR_W <= rect.width &&
					MIN_ANCHOR_H <= rect.height
					? rect
					: null
			);
		};
		measure();
		if ( ! panel ) {
			return undefined;
		}
		// @longform The panel's own box, not the window's: `useDebugFrame`
		// re-clamps the panel on a window resize through a batched state
		// update, so a listener on the same event reads the box it had before
		// that landed. A ResizeObserver fires after layout whatever moved it.
		if ( typeof window.ResizeObserver === 'undefined' ) {
			window.addEventListener( 'resize', measure );
			return () => window.removeEventListener( 'resize', measure );
		}
		const observer = new window.ResizeObserver( measure );
		observer.observe( panel );
		return () => observer.disconnect();
	}, [] );

	// @longform A wide dialog sizes to live content, and a poll that narrowed
	// it would slide its centred edges under the pointer, so it keeps the
	// widest it has been as the floor the stylesheet's min-width reads. It
	// reads the border box, which the dialog's border-box sizing makes the box
	// min-width sets; a content box would grow it by its border every frame.
	useLayoutEffect( () => {
		const el = ref.current;
		if ( ! wide || ! el || typeof window.ResizeObserver === 'undefined' ) {
			return undefined;
		}
		let widest = 0;
		const observer = new window.ResizeObserver( ( [ entry ] ) => {
			const width = entry.borderBoxSize[ 0 ].inlineSize;
			if ( width > widest ) {
				widest = width;
				el.style.setProperty( '--nodes-modal-grown', `${ width }px` );
			}
		} );
		observer.observe( el, { box: 'border-box' } );
		return () => observer.disconnect();
	}, [ ref, wide ] );

	const modalStyle = panelRect
		? ( {
				position: 'absolute',
				left: panelRect.left + panelRect.width / 2,
				top: panelRect.top + panelRect.height / 2,
				translate: '-50% -50%',
				'--nodes-modal-max-w': `${ Math.max(
					0,
					panelRect.width - 2 * PANEL_GUTTER
				) }px`,
				'--nodes-modal-max-h': `${ Math.max(
					0,
					panelRect.height - 2 * PANEL_GUTTER
				) }px`,
		  } as CSSProperties )
		: undefined;
	const portal = (
		<BodyPortal>
			<div
				className={ classes(
					'topology-modal-backdrop',
					inPanel && 'is-in-panel',
					closing && 'is-closing'
				) }
				ref={ backdropRef }
				role="presentation"
			>
				<ModalBox
					formRef={ formRef }
					divRef={ divRef }
					closing={ closing }
					close={ close }
					className={ classes(
						'topology-modal',
						'newspack-nodes-modal',
						wide && 'topology-modal--large',
						className
					) }
					style={ modalStyle }
					onSubmit={ onSubmit }
				>
					<ModalHeader title={ title } compact />
					{ children }
				</ModalBox>
			</div>
		</BodyPortal>
	);
	return (
		<>
			<span ref={ anchorRef } hidden />
			{ portal }
		</>
	);
}

/**
 * The canonical labelled field: a `topology-modal__label` wrapping whatever
 * control it is given — an input, a textarea, a select — and giving that
 * control the id the label names, so the id is written once. `wide` spans a
 * two-column body.
 *
 * @param props The id, the label, and the one control.
 * @return The labelled control.
 */
export function ModalField( {
	id,
	label,
	wide = false,
	children,
}: {
	/** The id the control takes and the label names. */
	id: string;
	/** The visible label. */
	label: ReactNode;
	/** Spans the whole row of a paired body. */
	wide?: boolean;
	/** The one control, without an id. */
	children: ReactElement;
} ) {
	return (
		<label
			className={ classes(
				'topology-modal__label',
				wide && 'topology-modal__label--wide'
			) }
			htmlFor={ id }
		>
			{ label }
			{ cloneElement( children, { id } ) }
		</label>
	);
}

/**
 * ConfirmModal — a yes/no dialog. The confirm button takes first focus, so
 * Enter accepts and ESC cancels without reaching for the mouse. Each answer
 * runs once the exit has played, the first one given alone.
 *
 * @param props The title, the question, the labels, and the two answers.
 * @return The dialog.
 */
export function ConfirmModal( {
	title,
	body,
	confirmLabel = __( 'Confirm', 'newspack-nodes' ),
	cancelLabel = __( 'Cancel', 'newspack-nodes' ),
	danger = false,
	onConfirm,
	onCancel,
}: {
	/** Dialog title. */
	title: string;
	/** Question or explanation above the actions. */
	body: ReactNode;
	/** Label on the primary button. */
	confirmLabel?: string;
	/** Label on the dismiss button. */
	cancelLabel?: string;
	/** Style the primary button as destructive. */
	danger?: boolean;
	/** Runs when the primary button is pressed, once the exit has played. */
	onConfirm: () => void;
	/**
	 * Runs on cancel, ESC, and a mousedown on the backdrop, once the exit has
	 * played.
	 */
	onCancel: () => void;
} ) {
	const primaryRef = useRef< HTMLButtonElement >( null );
	const handleRef = useRef< DialogHandle >( null );

	return (
		<ModalShell
			title={ title }
			onDismiss={ onCancel }
			handleRef={ handleRef }
			initialFocus={ primaryRef }
		>
			<div className="topology-modal__body">{ body }</div>
			<div className="topology-modal__actions">
				<button
					type="button"
					className="button"
					onClick={ () => handleOf( handleRef ).close() }
				>
					{ cancelLabel }
				</button>
				<button
					type="button"
					ref={ primaryRef }
					className={ classes(
						'button',
						'button-primary',
						danger && 'is-danger'
					) }
					onClick={ () =>
						handleOf( handleRef ).closeWith( onConfirm )
					}
				>
					{ confirmLabel }
				</button>
			</div>
		</ModalShell>
	);
}

/**
 * PromptModal — a single-line text prompt. The input takes first focus and
 * selects its initial value, Enter submits, and confirm stays disabled — so
 * Enter does nothing — while the value is empty or fails `pattern`. Each
 * answer runs once the exit has played, the first one given alone.
 *
 * @param props The title, the prompt and its input, and the two answers.
 * @return The dialog.
 */
export function PromptModal( {
	title,
	body,
	initialValue = '',
	placeholder = '',
	pattern,
	confirmLabel = __( 'Save', 'newspack-nodes' ),
	cancelLabel = __( 'Cancel', 'newspack-nodes' ),
	onConfirm,
	onCancel,
}: {
	/** Dialog title. */
	title: string;
	/** Prompt text above the input. */
	body: ReactNode;
	/** Value the input starts with, pre-selected. */
	initialValue?: string;
	/** Placeholder for the empty input. */
	placeholder?: string;
	/** Value must match this to submit; a miss names it in a hint. */
	pattern?: RegExp;
	/** Label on the primary button. */
	confirmLabel?: string;
	/** Label on the dismiss button. */
	cancelLabel?: string;
	/** Runs with the entered value, once the exit has played. */
	onConfirm: ( value: string ) => void;
	/**
	 * Runs on cancel, ESC, and a mousedown on the backdrop, once the exit has
	 * played.
	 */
	onCancel: () => void;
} ) {
	const [ value, setValue ] = useState( initialValue );
	const inputRef = useRef< HTMLInputElement >( null );
	const handleRef = useRef< DialogHandle >( null );
	const ready = '' !== value && ( ! pattern || pattern.test( value ) );
	useEffect( () => inputRef.current?.select(), [] );

	return (
		<ModalShell
			title={ title }
			onDismiss={ onCancel }
			handleRef={ handleRef }
			initialFocus={ inputRef }
			onSubmit={ () =>
				handleOf( handleRef ).closeWith( () => onConfirm( value ) )
			}
		>
			<div className="topology-modal__body">
				{ body }
				<input
					ref={ inputRef }
					type="text"
					className="topology-modal__input"
					value={ value }
					placeholder={ placeholder }
					onChange={ ( e ) => setValue( e.target.value ) }
				/>
				{ ! ready && '' !== value && (
					<div className="topology-modal__hint">
						{ sprintf(
							// translators: %s: the regular expression the input must match.
							__( 'Invalid: must match %s', 'newspack-nodes' ),
							String( pattern )
						) }
					</div>
				) }
			</div>
			<div className="topology-modal__actions">
				<button
					type="button"
					className="button"
					onClick={ () => handleOf( handleRef ).close() }
				>
					{ cancelLabel }
				</button>
				<button
					type="submit"
					className={ primaryButtonClass( ! ready ) }
					disabled={ ! ready }
				>
					{ confirmLabel }
				</button>
			</div>
		</ModalShell>
	);
}

/**
 * NewNodeModal — the form a palette drop opens in live mode, in both the
 * topology console and the debug overlay. It takes the node's name, pre-filled
 * with the auto-generated one, above one row per constructor argument the
 * class's `node_schema()` declares.
 *
 * Those rows are the `CtorField` widgets edit mode renders — typed text,
 * formatter and vault pickers, node-path suggestions, per-field defaults —
 * rather than a single freeform args string, so adding a node live offers the
 * same widgets the editor does. On confirm the per-field values
 * serialize positionally with defaults filled and trailing empties dropped,
 * which is what the editor writes for the same node, and `onConfirm` receives
 * `{ name, args }` for the caller to format into its `make_node` line. Enter
 * in a text field adds, a json textarea keeps Enter for its newline, and Add
 * stays disabled, so Enter does nothing, while a field shows a refusal. Each
 * answer runs once the exit has played, the first one given alone.
 *
 * @param props The class, its arguments, the registries, and the two answers.
 * @return The dialog.
 */
export function NewNodeModal( {
	shellName,
	defaultName,
	argSchema = [],
	nodeNames = [],
	formatters = [],
	vaults = [],
	onConfirm,
	onCancel,
}: Partial< ArgCatalogs > & {
	/** Class shell name, such as "Partition". */
	shellName: string;
	/** Auto-generated node id; pre-fills the name input. */
	defaultName: string;
	/** Constructor arguments the class declares. */
	argSchema?: CtorArgSpec[];
	/** Node ids the `node_name` inputs suggest. */
	nodeNames?: string[];
	/**
	 * Runs with the node id and its serialized args string, once the exit has
	 * played.
	 */
	onConfirm: ( node: { name: string; args: string } ) => void;
	/**
	 * Runs on cancel, ESC, and a mousedown on the backdrop, once the exit has
	 * played.
	 */
	onCancel: () => void;
} ) {
	const [ name, setName ] = useState( defaultName || '' );
	const [ values, setValues ] = useState< ( string | number )[] >( () =>
		argSchema.map( () => '' )
	);
	const [ refused, reportRefusal ] = useFieldRefusals();
	const nameRef = useRef< HTMLInputElement >( null );
	const handleRef = useRef< DialogHandle >( null );
	useEffect( () => nameRef.current?.select(), [] );

	const valid = '' !== name.trim() && ! refused;
	const submit = () => {
		const node = {
			name: name.trim(),
			args: serializeCtorArgs( values, argSchema ),
		};
		handleOf( handleRef ).closeWith( () => onConfirm( node ) );
	};

	const title = sprintf(
		// translators: %s: class shell name (e.g. "Partition").
		__( 'Add %s', 'newspack-nodes' ),
		shellName
	);

	return (
		<ModalShell
			title={ title }
			onDismiss={ onCancel }
			handleRef={ handleRef }
			initialFocus={ nameRef }
			onSubmit={ submit }
		>
			<div className="topology-modal__body">
				<ModalField
					id="newspack-nodes-newnode-name"
					label={ __( 'name', 'newspack-nodes' ) }
				>
					<input
						ref={ nameRef }
						type="text"
						className="topology-modal__input"
						value={ name }
						onChange={ ( e ) => setName( e.target.value ) }
					/>
				</ModalField>
				{ argSchema.length > 0 && (
					<div className="topology-modal__ctor">
						{ argSchema.map( ( spec, i ) => (
							<CtorField
								key={ spec.name }
								spec={ spec }
								value={ values[ i ] }
								nodeNames={ nodeNames }
								formatters={ formatters }
								vaults={ vaults }
								onRefusal={ reportRefusal( spec.name ) }
								onChange={ ( v ) => {
									const next = values.slice();
									next[ i ] = v;
									setValues( next );
								} }
							/>
						) ) }
					</div>
				) }
			</div>
			<div className="topology-modal__actions">
				<button
					type="button"
					className="button"
					onClick={ () => handleOf( handleRef ).close() }
				>
					{ __( 'Cancel', 'newspack-nodes' ) }
				</button>
				<button
					type="submit"
					className={ primaryButtonClass( ! valid ) }
					disabled={ ! valid }
				>
					{ __( 'Add', 'newspack-nodes' ) }
				</button>
			</div>
		</ModalShell>
	);
}
