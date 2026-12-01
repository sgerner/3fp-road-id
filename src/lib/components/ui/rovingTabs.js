export const ROVING_TABLIST_CONTEXT_KEY = Symbol('roving-tablist');

/**
 * @typedef {{
 *   getActiveValue: () => string,
 *   getFocusableValue: () => string,
 *   activateTab: (nextValue: string) => void,
 *   handleTabKeydown: (event: KeyboardEvent, currentTabEl: HTMLButtonElement, tabValue: string) => void
 * }} RovingTabListContext
 */

/**
 * Resolves and validates a non-empty accessible name (`aria-label` or `aria-labelledby`)
 * for `role="tablist"` containers.
 *
 * @param {{ ariaLabel?: string, ariaLabelledby?: string }} props
 * @returns {{ 'aria-label': string | undefined, 'aria-labelledby': string | undefined }}
 */
export function resolveAccessibleTabListName({ ariaLabel, ariaLabelledby }) {
	const labelledby = ariaLabelledby?.trim() || undefined;
	const label = labelledby ? undefined : ariaLabel?.trim() || undefined;
	if (!labelledby && !label) {
		throw new Error('RovingTabList requires a non-empty ariaLabel or ariaLabelledby prop.');
	}
	return {
		'aria-label': label,
		'aria-labelledby': labelledby
	};
}

/**
 * Validates that a DOM ID or single IDREF token (`id`, `panelId`, `tabId`) is non-empty
 * and free of whitespace.
 *
 * @param {string | undefined | null} rawId
 * @param {string} errorMessage
 * @returns {string}
 */
export function resolveRequiredId(rawId, errorMessage) {
	const trimmed = typeof rawId === 'string' ? rawId.trim() : '';
	if (!trimmed || /\s/.test(trimmed)) {
		throw new Error(errorMessage);
	}
	return trimmed;
}

/**
 * Computes the next tab index for horizontal roving tablists (`ArrowRight`, `ArrowLeft`,
 * `Home`, `End`), or `-1` when the key is not a roving navigation key.
 *
 * @param {string} key
 * @param {number} currentIndex
 * @param {number} count
 * @returns {number}
 */
export function resolveRovingTabKey(key, currentIndex, count) {
	if (
		!Number.isInteger(count) ||
		count <= 0 ||
		!Number.isInteger(currentIndex) ||
		currentIndex < 0 ||
		currentIndex >= count
	) {
		return -1;
	}
	if (key === 'ArrowRight') return (currentIndex + 1) % count;
	if (key === 'ArrowLeft') return (currentIndex - 1 + count) % count;
	if (key === 'Home') return 0;
	if (key === 'End') return count - 1;
	return -1;
}
