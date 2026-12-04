import {
	createContext,
	createPortal,
	useContext,
	useId,
	useRef,
} from '@wordpress/element';
import { __ } from '@wordpress/i18n';
import type {
	CSSProperties,
	HTMLAttributes,
	ReactNode,
	Ref,
	RefObject,
} from 'react';
import { closeDialog, useDialog } from '../hooks/useDialog';
import type { DialogHandle, DialogOptions } from '../hooks/useDialog';
import { primaryButtonClass } from '../utils/buttonClass';
import { submitProps } from '../utils/submitProps';
import CloseIcon from './CloseIcon';
import { SKIN_ROOT_CLASSES } from './ThemedRoot';
import './Modal.scss';

/**
 * The class attribute for the names given, falsy ones skipped.
 *
 * @param names Class names.
 * @return The names, space-separated.
 */
export const classes = ( ...names: Array< string | false | undefined > ) =>
	names.filter( Boolean ).join( ' ' );

/**
 * The body-level host for what must paint above every box on the page: a
 * portal onto `document.body` behind a `display: contents` root wearing the
 * skin classes.
 *
 * A caller's box is routinely a stacking context — a dashboard shell is
 * `position: fixed; z-index: 99` — and a z-index inside one ranks only against
 * its siblings there, so what must cover a `@wordpress/components` modal
 * portalled to the body at 100000 cannot win from inside the tree. Out here
 * it can. The skin tokens resolve at `<html>`, but the type and colour
 * rules key off those class names, so the host wears them; `display: contents`
 * keeps it from adding a box between `<body>` and what it carries.
 *
 * @param props What the portal carries.
 * @return The portal, or null where there is no document.
 */
export function BodyPortal( {
	children,
}: {
	/** What to render at body level. */
	children: ReactNode;
} ) {
	if ( 'undefined' === typeof document ) {
		return null;
	}

	return createPortal(
		<div className={ SKIN_ROOT_CLASSES } style={ { display: 'contents' } }>
			{ children }
		</div>,
		document.body
	);
}

/**
 * The id a dialog shell names itself by: the box points `aria-labelledby` at
 * it, and the `ModalHeader` inside gives it to its title. `ModalBox` provides
 * it from its own `useId()`, for `Modal` and the console's `ModalShell`
 * alike.
 */
export const ModalTitleId = createContext< string | null >( null );

/**
 * The close a dialog shell plays its exit through, which `ModalHeader`'s close
 * button runs. `ModalBox` provides it from the shell's `useDialog`, or null
 * for a shell without `onClose`, which stays open until its caller unmounts
 * it.
 */
export const ModalClose = createContext< ( () => void ) | null >( null );

/**
 * The one dialog header: the title, then any `actions`, then an icon close
 * button, as siblings of the canonical `.newspack-nodes-modal__header`, whose
 * row layout, title type and close geometry the shared `_modal.scss` owns.
 * The title names the dialog, through the id `ModalTitleId` provides, and
 * holds one line, ellipsised, with its whole text in its `title` attribute.
 * A dialog that focuses its close button first hands `closeRef` in.
 *
 * The close button draws when the shell can be dismissed, and plays the
 * shell's close: the exit and then the shell's own `onClose`. A shell without
 * `onClose` provides a null `ModalClose`, so its header draws no close.
 * `compact` is the second header style, for consoles, confirms and pickers.
 *
 * `closeLabel` defaults to the substrate's "Close", which only a substrate
 * bundle translates; a consumer hands in its own, translated in its own text
 * domain, as it does `LogStreamViewer`'s `pickerLabel`.
 *
 * @param  props The title, the close button and its name, and the actions.
 * @return The header.
 * @throws {Error} Outside a dialog providing `ModalTitleId`, which would be left unnamed.
 */
export function ModalHeader( {
	title,
	closeRef,
	closeLabel = __( 'Close', 'newspack-nodes' ),
	actions,
	compact = false,
}: {
	/** The dialog's title, and its name. */
	title: string;
	/** Takes the close button. */
	closeRef?: Ref< HTMLButtonElement >;
	/** The close button's name. */
	closeLabel?: string;
	/** Rendered between the title and the close. */
	actions?: ReactNode;
	/** The compact header style. */
	compact?: boolean;
} ) {
	const titleId = useContext( ModalTitleId );
	const close = useContext( ModalClose );
	if ( null === titleId ) {
		throw new Error(
			'ModalHeader renders inside a dialog that provides ModalTitleId'
		);
	}
	return (
		<div
			className={ classes(
				'newspack-nodes-modal__header',
				compact && 'newspack-nodes-modal__header--compact'
			) }
		>
			<h2
				id={ titleId }
				className="newspack-nodes-modal__title"
				title={ title }
				tabIndex={ -1 }
			>
				{ title }
			</h2>
			{ actions && (
				<div className="newspack-nodes-modal__header-actions">
					{ actions }
				</div>
			) }
			{ close && (
				<button
					type="button"
					ref={ closeRef }
					className="newspack-nodes-modal__close"
					aria-label={ closeLabel }
					onClick={ close }
				>
					<CloseIcon />
				</button>
			) }
		</div>
	);
}

/** What both shells' box takes: its role, its name and its default action. */
interface BoxProps {
	/** `dialog`, or `alertdialog` for a refusal. */
	role?: 'dialog' | 'alertdialog';
	/**
	 * The name of a box with no `ModalHeader`; one headed by it is named by
	 * its title.
	 */
	ariaLabel?: string;
	/**
	 * The id of the element that describes the box, such as an alert's
	 * message.
	 */
	ariaDescribedby?: string;
	/** The default action; makes the box a form. */
	onSubmit?: () => void;
}

/**
 * The shared plain-DOM modal shell (no `@wordpress/components`): a backdrop and
 * a `dialog` (or `alertdialog`) box carrying the canonical `.newspack-nodes-modal`
 * role and its `--<size>` modifier, so every dashboard's dialog looks identical
 * without declaring its own selectors.
 *
 * ESC and a mousedown on the backdrop close it, through the shared
 * `useDialog`, and only while it is the topmost open dialog, so a dialog
 * opened from another closes alone. An ESC something inside already took, and
 * a press in a popover the dialog opened, leave it open. A press on the
 * backdrop never moves focus out of the box. Every close plays the exit: the
 * backdrop wears `is-closing`, and `onClose` runs once the animation has had
 * its time, the box `inert` meanwhile, so an exiting dialog takes no click
 * and no focus.
 * A caller closes the same way through `closeDialog( handleRef )`, or through
 * `closeDialog( handleRef, run )` to run `run` in place of `onClose`; only the
 * first close counts. Without `onClose` nothing dismisses it. The backdrop covers the
 * viewport and stays `role="presentation"`: its mousedown is a pointer
 * shortcut for the ESC the keyboard already has, which `useDialog` listens
 * for rather than a handler on the element.
 *
 * It renders through `BodyPortal`, which is what lets a dialog cover the
 * `@wordpress/components` modal it was summoned from.
 *
 * First focus goes to what `initialFocus` names, a ref or `'field'`, the
 * first enabled input, select or textarea that is not a button-type input;
 * when that names nothing or the target does not take focus, to the title,
 * or to the box without one. A child inside the dialog that focused itself on mount wins.
 * A close the caller declines puts focus back the same way, unless another
 * dialog stands above it. `useFocusTrap` keeps Tab inside the box, from the
 * title or the box as from any control, and hands focus back on close to the
 * element `returnFocus` holds, else to the opener. Only the topmost dialog
 * traps Tab.
 *
 * Given `onSubmit`, the box itself is the dialog's `<form>` (see
 * `submitProps`), so Enter in a field runs the default action; the caller's
 * primary button is then `type="submit"` and every other button
 * `type="button"`.
 *
 * @param props The box's name, role, size and classes, its close and its
 *              focus, and the body.
 * @return The modal.
 */
export default function Modal( {
	ariaLabel,
	ariaDescribedby,
	onClose,
	size = 'medium',
	role = 'dialog',
	handleRef,
	className = '',
	backdropClassName = '',
	onSubmit,
	returnFocus,
	initialFocus,
	children,
}: BoxProps &
	Pick< DialogOptions, 'handleRef' | 'returnFocus' | 'initialFocus' > & {
		/**
		 * Runs once a close (ESC, backdrop, header close, handle) has played
		 * the exit; omitted, the dialog cannot be dismissed.
		 */
		onClose?: () => void;
		/** `medium`, the default, or `large`. */
		size?: 'medium' | 'large';
		/** Extra classes on the dialog box. */
		className?: string;
		/**
		 * Extra classes on the BACKDROP — where `position`/`z-index` live, so
		 * a dialog opened over another modal layer raises itself here.
		 */
		backdropClassName?: string;
		/** Dialog body. */
		children: ReactNode;
	} ) {
	const formRef = useRef< HTMLFormElement >( null );
	const divRef = useRef< HTMLDivElement >( null );
	const backdropRef = useRef< HTMLDivElement >( null );
	const { closing, close } = useDialog(
		onSubmit ? formRef : divRef,
		onClose,
		{
			handleRef,
			returnFocus,
			backdropRef,
			initialFocus,
		}
	);

	return (
		<BodyPortal>
			<div
				className={ classes(
					'newspack-nodes-modal__backdrop',
					closing && 'is-closing',
					backdropClassName
				) }
				ref={ backdropRef }
				role="presentation"
			>
				<ModalBox
					formRef={ formRef }
					divRef={ divRef }
					closing={ closing }
					close={ onClose ? close : null }
					className={ classes(
						'newspack-nodes-modal',
						`newspack-nodes-modal--${ size }`,
						className
					) }
					role={ role }
					ariaLabel={ ariaLabel }
					ariaDescribedby={ ariaDescribedby }
					onSubmit={ onSubmit }
				>
					{ children }
				</ModalBox>
			</div>
		</BodyPortal>
	);
}

/**
 * The dialog box both shells draw, `Modal` and the console's `ModalShell`:
 * the role, `aria-modal`, its name, `inert` while closing, a `<form>` given
 * `onSubmit`, and the `ModalTitleId` and `ModalClose` its header reads. The
 * shell keeps its own classes, style and backdrop.
 *
 * @param props The box, `useDialog`'s state, its name and role, and the
 *              header and body.
 * @return The box.
 */
export function ModalBox( {
	formRef,
	divRef,
	closing,
	close,
	className,
	role = 'dialog',
	ariaLabel,
	ariaDescribedby,
	onSubmit,
	style,
	children,
}: BoxProps & {
	/** Takes the box while it is a `form`, as `useDialog`'s `ref` then. */
	formRef: RefObject< HTMLFormElement >;
	/** Takes the box while it is a `div`, as `useDialog`'s `ref` then. */
	divRef: RefObject< HTMLDivElement >;
	/** `useDialog`'s `closing`. */
	closing: boolean;
	/**
	 * `useDialog`'s `close`, null for a box that stays open until its caller
	 * unmounts it.
	 */
	close: ( () => void ) | null;
	/** The box's classes. */
	className: string;
	/** Inline style on the box. */
	style?: CSSProperties;
	/** The header and body. */
	children: ReactNode;
} ) {
	const titleId = useId();
	const box: HTMLAttributes< HTMLElement > = {
		className,
		role,
		tabIndex: -1,
		// React 18 writes an unknown attribute as its string.
		inert: closing ? '' : undefined,
		'aria-modal': 'true',
		'aria-label': ariaLabel,
		'aria-labelledby': ariaLabel ? undefined : titleId,
		'aria-describedby': ariaDescribedby,
		style,
	};
	const inner = (
		<ModalTitleId.Provider value={ titleId }>
			<ModalClose.Provider value={ close }>
				{ children }
			</ModalClose.Provider>
		</ModalTitleId.Provider>
	);
	return onSubmit ? (
		<form ref={ formRef } { ...box } { ...submitProps( onSubmit ) }>
			{ inner }
		</form>
	) : (
		<div ref={ divRef } { ...box }>
			{ inner }
		</div>
	);
}

/**
 * A question whose yes loses work, its safe answer focused: the shared
 * dialog headed by its question, the yes painted as danger.
 *
 * Each answer closes through the handle and runs once the exit has played;
 * the first close is the one that runs, and a close without a button (ESC,
 * outside, the header's close) answers no.
 *
 * @param props The question, its cost, the two buttons and what each runs.
 * @return The dialog.
 */
export function Confirm( {
	title,
	body,
	yes,
	no,
	onYes,
	onNo,
}: {
	/** The question. */
	title: string;
	/** What the yes costs. */
	body?: string;
	/** The yes button. */
	yes: string;
	/** The safe button. */
	no: string;
	/** Runs on the yes, once the exit has played. */
	onYes: () => void;
	/**
	 * Runs on the safe answer, ESC or a click outside, once the exit has
	 * played.
	 */
	onNo: () => void;
} ) {
	const noRef = useRef< HTMLButtonElement >( null );
	const handle = useRef< DialogHandle >( null );
	return (
		<Modal onClose={ onNo } handleRef={ handle } initialFocus={ noRef }>
			<ModalHeader title={ title } compact />
			{ body && <p>{ body }</p> }
			<div className="newspack-nodes-modal__actions">
				<button
					type="button"
					ref={ noRef }
					className="button"
					onClick={ () => closeDialog( handle ) }
				>
					{ no }
				</button>
				<button
					type="button"
					className={ primaryButtonClass( false, 'is-danger' ) }
					onClick={ () => closeDialog( handle, onYes ) }
				>
					{ yes }
				</button>
			</div>
		</Modal>
	);
}
