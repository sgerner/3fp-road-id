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
