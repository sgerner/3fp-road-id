let activeScrollLockCount = 0;
/** @type {string | null} */
let savedDocumentOverflow = null;

/**
 * Acquires a reference-counted scroll lock on `document.documentElement`.
 * Saves the initial inline `overflow` value on the `0 -> 1` transition, sets
 * `overflow` to `'hidden'`, and restores the saved value only when the last
 * active lock is released. Each returned `release()` function is idempotent.
 *
 * @returns {() => void}
 */
export function acquireDocumentScrollLock() {
	if (typeof document === 'undefined' || !document.documentElement) {
		return () => {};
	}

	const root = document.documentElement;
	if (activeScrollLockCount === 0) {
		savedDocumentOverflow = root.style.overflow;
	}
	root.style.overflow = 'hidden';
	activeScrollLockCount += 1;

	let released = false;
	return function releaseDocumentScrollLock() {
		if (released) return;
		released = true;
		activeScrollLockCount = Math.max(0, activeScrollLockCount - 1);
		if (activeScrollLockCount === 0) {
			if (typeof document !== 'undefined' && document.documentElement) {
				document.documentElement.style.overflow = savedDocumentOverflow ?? '';
			}
			savedDocumentOverflow = null;
		}
	};
}

/**
 * Returns `true` when a click event on a `<dialog>` landed on its backdrop
 * outside the dialog element's bounding client rect.
 *
 * @param {{
 *   target: EventTarget | null,
 *   currentTarget: EventTarget | null,
 *   clientX: number,
 *   clientY: number
 * } | null | undefined} event
 * @returns {boolean}
 */
export function isDialogBackdropClick(event) {
	if (!event || event.target !== event.currentTarget) return false;
	const currentTarget = /** @type {{ getBoundingClientRect?: () => DOMRect } | null} */ (
		event.currentTarget
	);
	if (!currentTarget || typeof currentTarget.getBoundingClientRect !== 'function') {
		return false;
	}

	const rect = currentTarget.getBoundingClientRect();
	const clickedInside =
		rect.width > 0 &&
		rect.height > 0 &&
		event.clientX >= rect.left &&
		event.clientX <= rect.right &&
		event.clientY >= rect.top &&
		event.clientY <= rect.bottom;

	return !clickedInside;
}

/**
 * @typedef {HTMLElement | string | (() => HTMLElement | string | null | undefined) | null | undefined} DialogFocusCandidate
 */

/**
 * @param {DialogFocusCandidate} candidate
 * @returns {HTMLElement | null}
 */
function resolveDialogFocusCandidate(candidate) {
	if (!candidate) return null;
	if (typeof candidate === 'function') {
		return resolveDialogFocusCandidate(candidate());
	}
	if (typeof candidate === 'string') {
		if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
			return null;
		}
		return /** @type {HTMLElement | null} */ (document.querySelector(candidate));
	}
	if (typeof candidate === 'object') {
		return /** @type {HTMLElement} */ (candidate);
	}
	return null;
}

/**
 * @param {HTMLElement | null} element
 * @returns {boolean}
 */
function isFocusableDialogReturnTarget(element) {
	if (!element || !element.isConnected || typeof element.focus !== 'function') {
		return false;
	}
	if ('disabled' in element && Boolean(/** @type {{ disabled?: boolean }} */ (element).disabled)) {
		return false;
	}
	if (typeof element.hasAttribute === 'function' && element.hasAttribute('disabled')) {
		return false;
	}
	if (
		typeof element.getAttribute === 'function' &&
		element.getAttribute('aria-disabled') === 'true'
	) {
		return false;
	}
	if (
		typeof element.closest === 'function' &&
		element.closest('[hidden], [inert], dialog:not([open])')
	) {
		return false;
	}
	return true;
}

/**
 * Restores keyboard focus after a `<dialog>` closes. Focuses `triggerEl` when
 * it remains connected and enabled; otherwise tries the caller-supplied
 * `fallback` element(s), CSS selector(s), or resolver function(s) in order.
 *
 * @param {HTMLElement | null | undefined} triggerEl
 * @param {DialogFocusCandidate | DialogFocusCandidate[]} [fallback]
 * @returns {HTMLElement | null}
 */
export function restoreDialogFocus(triggerEl, fallback = null) {
	const candidates = Array.isArray(fallback) ? [triggerEl, ...fallback] : [triggerEl, fallback];
	for (const candidate of candidates) {
		const target = resolveDialogFocusCandidate(candidate);
		if (target && isFocusableDialogReturnTarget(target)) {
			target.focus({ preventScroll: true });
			return target;
		}
	}
	return null;
}
