export const ROVING_TABLIST_CONTEXT_KEY = Symbol('roving-tablist');

/**
 * @typedef {'horizontal' | 'vertical'} RovingTabListOrientation
 */

/**
 * @typedef {{
 *   token: symbol,
 *   getValue: () => string,
 *   isDisabled: () => boolean,
 *   getElement: () => HTMLButtonElement | null,
 *   consumePreDisableFocus: () => boolean
 * }} RegisteredRovingTab
 */

/**
 * @typedef {{
 *   getActiveValue: () => string | null,
 *   getFocusableValue: () => string | null,
 *   activateTab: (nextValue: string) => void,
 *   registerTab: (entry: RegisteredRovingTab) => () => void,
 *   recordSsrTab: (getValue: () => string, isDisabled: () => boolean) => void,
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
 * Injectively encodes an arbitrary string into a collision-free, whitespace-free DOM ID token.
 * ASCII letters, digits, and hyphens are preserved verbatim; every other UTF-16 code unit
 * (including `_`, `/`, `%`, and whitespace) is encoded as `_XXXX` lowercase hex, and the empty
 * string is encoded as `_empty`.
 *
 * @param {string | undefined | null} rawValue
 * @returns {string}
 */
export function encodeRovingDomToken(rawValue) {
	const raw = String(rawValue ?? '');
	if (!raw) return '_empty';
	let out = '';
	for (let index = 0; index < raw.length; index += 1) {
		const ch = raw[index];
		if (
			(ch >= 'a' && ch <= 'z') ||
			(ch >= 'A' && ch <= 'Z') ||
			(ch >= '0' && ch <= '9') ||
			ch === '-'
		) {
			out += ch;
		} else {
			out += `_${raw.charCodeAt(index).toString(16).padStart(4, '0')}`;
		}
	}
	return out;
}

/**
 * Maps an ordered list of raw item identifiers into unique, collision-free DOM ID tokens.
 * Distinct raw values never collide because `encodeRovingDomToken` is injective, and duplicate
 * raw values are disambiguated with `__2`, `__3`, etc. (`__` never appears in encoded tokens).
 *
 * @param {readonly (string | undefined | null)[]} values
 * @returns {string[]}
 */
export function buildUniqueRovingDomTokens(values) {
	/** @type {Set<string>} */
	const used = new Set();
	return values.map((value) => {
		const base = encodeRovingDomToken(value);
		let candidate = base;
		let suffix = 2;
		while (used.has(candidate)) {
			candidate = `${base}__${suffix}`;
			suffix += 1;
		}
		used.add(candidate);
		return candidate;
	});
}

/**
 * Resolves and validates tablist orientation (`'horizontal'` or `'vertical'`).
 *
 * @param {{ orientation?: string, ariaOrientation?: string | null }} [props]
 * @returns {RovingTabListOrientation}
 */
export function resolveTabListOrientation({ orientation, ariaOrientation } = {}) {
	const explicitProp = typeof orientation === 'string' ? orientation.trim() : orientation;
	const explicitAria =
		typeof ariaOrientation === 'string' ? ariaOrientation.trim() : ariaOrientation;

	if (explicitProp !== undefined && explicitAria !== undefined && explicitAria !== null) {
		if (explicitProp !== explicitAria) {
			throw new Error('RovingTabList received conflicting orientation and aria-orientation props.');
		}
	}

	const raw = explicitProp ?? explicitAria ?? 'horizontal';
	if (raw === 'horizontal' || raw === 'vertical') {
		return raw;
	}
	throw new Error('RovingTabList orientation must be "horizontal" or "vertical".');
}

/**
 * Resolves the active/focusable tab value when the current selection may be disabled or absent.
 * Returns `currentValue` if it matches an enabled tab, the next enabled tab (wrapping around)
 * if the selected tab is disabled, the first enabled tab if `currentValue` is absent, or `null`
 * if no enabled tabs exist.
 *
 * @param {readonly { value: string, disabled?: boolean }[]} tabs
 * @param {string} currentValue
 * @returns {string | null}
 */
export function resolveEnabledTabFallback(tabs, currentValue) {
	if (!Array.isArray(tabs) || tabs.length === 0) {
		return null;
	}
	const currentIndex = tabs.findIndex((tab) => tab.value === currentValue);
	if (currentIndex >= 0) {
		if (!tabs[currentIndex].disabled) {
			return currentValue;
		}
		for (let offset = 1; offset < tabs.length; offset += 1) {
			const candidate = tabs[(currentIndex + offset) % tabs.length];
			if (!candidate.disabled) {
				return candidate.value;
			}
		}
		return null;
	}
	const firstEnabled = tabs.find((tab) => !tab.disabled);
	return firstEnabled ? firstEnabled.value : null;
}

/**
 * Computes the next tab index for roving tablists (`ArrowRight`/`ArrowLeft` when horizontal,
 * `ArrowDown`/`ArrowUp` when vertical, plus `Home` and `End`), or `-1` when the key is not
 * a roving navigation key for the given orientation.
 *
 * @param {string} key
 * @param {number} currentIndex
 * @param {number} count
 * @param {RovingTabListOrientation} [orientation]
 * @returns {number}
 */
export function resolveRovingTabKey(key, currentIndex, count, orientation = 'horizontal') {
	if (
		!Number.isInteger(count) ||
		count <= 0 ||
		!Number.isInteger(currentIndex) ||
		currentIndex < 0 ||
		currentIndex >= count
	) {
		return -1;
	}
	const resolvedOrientation = resolveTabListOrientation({ orientation });
	const nextKey = resolvedOrientation === 'vertical' ? 'ArrowDown' : 'ArrowRight';
	const prevKey = resolvedOrientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft';
	if (key === nextKey) return (currentIndex + 1) % count;
	if (key === prevKey) return (currentIndex - 1 + count) % count;
	if (key === 'Home') return 0;
	if (key === 'End') return count - 1;
	return -1;
}
