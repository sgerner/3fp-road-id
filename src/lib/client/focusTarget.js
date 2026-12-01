/**
 * Shared client focus and scroll helper for in-page navigation, skip links,
 * disclosures, and modal citation handoffs. Kept free of SvelteKit runtime imports
 * so Node unit tests (`node --test`) can verify focus and scroll behavior directly.
 */

const NATIVELY_FOCUSABLE_FORM_TAGS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA']);

/**
 * @param {any} node
 * @returns {string}
 */
function getUpperTagName(node) {
	if (!node || typeof node !== 'object') return '';
	return String(node.tagName || node.nodeName || '').toUpperCase();
}

/**
 * @param {any} node
 * @returns {boolean}
 */
function isDetailsElement(node) {
	return getUpperTagName(node) === 'DETAILS';
}

/**
 * @param {any} detailsEl
 * @returns {any}
 */
function findDirectSummary(detailsEl) {
	const children = detailsEl?.children;
	if (children && typeof children[Symbol.iterator] === 'function') {
		for (const child of children) {
			if (getUpperTagName(child) === 'SUMMARY') {
				return child;
			}
		}
	} else if (children && typeof children.length === 'number') {
		for (let index = 0; index < children.length; index += 1) {
			const child = children[index];
			if (getUpperTagName(child) === 'SUMMARY') {
				return child;
			}
		}
	}
	if (typeof detailsEl?.querySelector === 'function') {
		try {
			const scoped = detailsEl.querySelector(':scope > summary');
			if (scoped) return scoped;
		} catch {
			// Fallback for environments without `:scope` selector support.
		}
		return detailsEl.querySelector('summary');
	}
	return null;
}

/**
 * @param {any} element
 * @returns {boolean}
 */
function isNativelyFocusable(element) {
	const tag = getUpperTagName(element);
	if (!tag) return false;
	if (tag === 'SUMMARY' || tag === 'IFRAME') return true;
	if (NATIVELY_FOCUSABLE_FORM_TAGS.has(tag)) {
		const isDisabled =
			Boolean(element.disabled) ||
			(typeof element.hasAttribute === 'function' && element.hasAttribute('disabled'));
		return !isDisabled;
	}
	if (tag === 'A' || tag === 'AREA') {
		if (typeof element.hasAttribute === 'function') {
			return element.hasAttribute('href');
		}
		return Boolean(element.href);
	}
	if (element.isContentEditable === true) return true;
	const contentEditableAttr =
		typeof element.getAttribute === 'function' ? element.getAttribute('contenteditable') : null;
	return contentEditableAttr !== null && contentEditableAttr !== 'false';
}

/**
 * @param {any} element
 * @returns {boolean}
 */
function hasExplicitTabIndex(element) {
	if (typeof element?.hasAttribute === 'function') {
		return element.hasAttribute('tabindex');
	}
	return typeof element?.getAttribute === 'function' && element.getAttribute('tabindex') !== null;
}

/**
 * Opens all `<details>` elements along the target's ancestor chain (including the target itself).
 *
 * @param {any} target
 */
function openAncestorDetails(target) {
	let ancestor = target;
	while (ancestor && typeof ancestor === 'object') {
		if (isDetailsElement(ancestor)) {
			if ('open' in ancestor) {
				ancestor.open = true;
			} else if (typeof ancestor.setAttribute === 'function') {
				ancestor.setAttribute('open', '');
			}
		}
		ancestor = ancestor.parentElement ?? null;
	}
}

/**
 * Measures top-anchored sticky or fixed header bars that precede `target` so targets without
 * an authored CSS `scroll-margin-top` still land clear of sticky headers.
 *
 * @param {any} target
 * @param {any} doc
 * @param {any} win
 * @returns {number}
 */
function resolveStickyHeaderOffset(target, doc, win) {
	if (
		!doc ||
		typeof doc.querySelectorAll !== 'function' ||
		typeof win?.getComputedStyle !== 'function'
	) {
		return 0;
	}
	const maxAnchorTop = Math.max(200, ((Number(win.innerHeight) || 800) * 0.45) | 0);
	let stickyBottom = 0;
	const candidates = doc.querySelectorAll('.app-header, .mode-bar, header');
	for (const bar of candidates) {
		if (!bar || bar === target || (typeof bar.contains === 'function' && bar.contains(target))) {
			continue;
		}
		const style = win.getComputedStyle(bar);
		if (!style || style.display === 'none' || style.visibility === 'hidden') continue;
		const position = style.position;
		if (position !== 'sticky' && position !== 'fixed') continue;
		if (
			position === 'sticky' &&
			typeof bar.compareDocumentPosition === 'function' &&
			(bar.compareDocumentPosition(target) & 4) === 0
		) {
			continue;
		}
		const topPx = parseFloat(style.top);
		if (!Number.isFinite(topPx) || topPx < 0 || topPx > maxAnchorTop) continue;
		const rect =
			typeof bar.getBoundingClientRect === 'function' ? bar.getBoundingClientRect() : null;
		const height = Number(rect?.height ?? bar.offsetHeight ?? 0);
		if (height <= 0) continue;
		stickyBottom = Math.max(stickyBottom, topPx + height);
	}
	return stickyBottom;
}

/**
 * Ensures `target` has enough `scroll-margin-top` to clear sticky top bars before scrolling.
 *
 * @param {any} target
 * @param {any} doc
 * @param {any} win
 */
function ensureStickyHeaderScrollMargin(target, doc, win) {
	if (!target?.style || typeof win?.getComputedStyle !== 'function') return;
	const stickyOffset = resolveStickyHeaderOffset(target, doc, win);
	if (stickyOffset <= 0) return;
	const computedMargin = parseFloat(win.getComputedStyle(target)?.scrollMarginTop || '0');
	if (!Number.isFinite(computedMargin) || computedMargin < stickyOffset) {
		target.style.scrollMarginTop = `${Math.ceil(stickyOffset + 12)}px`;
	}
}

/**
 * Resolves a DOM element or `#id` string, opens ancestor `<details>` disclosures, moves
 * sequential keyboard focus (to child `<summary>` for `<details>`, or programmatic `-1`
 * for non-focusable sections/headings) with `focus({ preventScroll: true })`, and scrolls
 * the target into view respecting `prefers-reduced-motion: reduce` and sticky headers.
 *
 * @param {Element | HTMLElement | string | null | undefined} targetOrId
 * @param {{
 *   scroll?: boolean,
 *   focus?: boolean,
 *   block?: ScrollLogicalPosition,
 *   behavior?: ScrollBehavior,
 *   doc?: Document | any,
 *   win?: Window | any
 * }} [options]
 * @returns {HTMLElement | null}
 */
export function focusScrollTarget(
	targetOrId,
	{
		scroll = true,
		focus = true,
		block = 'start',
		behavior,
		doc = globalThis.document,
		win = globalThis.window
	} = {}
) {
	/** @type {any} */
	let target = null;
	if (typeof targetOrId === 'string') {
		const cleanId = targetOrId.trim().replace(/^#/, '');
		if (!cleanId || typeof doc?.getElementById !== 'function') return null;
		target = doc.getElementById(cleanId);
	} else if (targetOrId && typeof targetOrId === 'object') {
		target = targetOrId;
	}

	if (!target) return null;

	openAncestorDetails(target);

	const focusElement = isDetailsElement(target) ? (findDirectSummary(target) ?? target) : target;

	if (focus && focusElement) {
		if (!isNativelyFocusable(focusElement) && !hasExplicitTabIndex(focusElement)) {
			if (typeof focusElement.setAttribute === 'function') {
				focusElement.setAttribute('tabindex', '-1');
			} else if ('tabIndex' in focusElement) {
				focusElement.tabIndex = -1;
			}
		}
		if (typeof focusElement.focus === 'function') {
			focusElement.focus({ preventScroll: true });
		}
	}

	if (scroll && typeof target.scrollIntoView === 'function') {
		ensureStickyHeaderScrollMargin(target, doc, win);
		const prefersReducedMotion = Boolean(
			win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
		);
		const resolvedBehavior = behavior ?? (prefersReducedMotion ? 'instant' : 'smooth');
		target.scrollIntoView({
			behavior: resolvedBehavior,
			block
		});
	}

	return focusElement ?? target;
}
