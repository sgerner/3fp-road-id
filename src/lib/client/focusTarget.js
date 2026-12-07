/**
 * Shared client focus and scroll helper for in-page navigation, skip links,
 * disclosures, and modal citation handoffs. Kept free of SvelteKit runtime imports
 * so Node unit tests (`node --test`) can verify focus and scroll behavior directly.
 */

import { rankContainerFocusFallbacks } from '#lib/ui/formControlHelpers.js';

const NATIVELY_FOCUSABLE_FORM_TAGS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA']);
const FOCUSABLE_CANDIDATE_SELECTOR = [
	'a[href]',
	'area[href]',
	'button:not([disabled])',
	'input:not([disabled]):not([type="hidden"])',
	'select:not([disabled])',
	'textarea:not([disabled])',
	'summary',
	'iframe',
	'[contenteditable]:not([contenteditable="false"])',
	'[tabindex]:not([tabindex="-1"])'
].join(', ');
const INTERACTIVE_TRIGGER_SELECTOR = [
	'button',
	'a[href]',
	'input',
	'select',
	'textarea',
	'summary',
	'[role="button"]',
	'[role="link"]',
	'[role="tab"]',
	'[role="menuitem"]',
	'[role="option"]',
	'[tabindex]'
].join(', ');
const SEMANTIC_CONTAINER_TAGS = new Set([
	'LABEL',
	'FORM',
	'SEARCH',
	'UL',
	'OL',
	'LI',
	'TBODY',
	'TABLE',
	'NAV',
	'SECTION',
	'ASIDE',
	'ARTICLE',
	'FIELDSET',
	'DIALOG',
	'MAIN'
]);
const SEMANTIC_CONTAINER_ROLES = new Set([
	'group',
	'search',
	'toolbar',
	'region',
	'list',
	'listbox',
	'grid',
	'menu',
	'tablist',
	'dialog',
	'alertdialog',
	'form'
]);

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
 * @param {any} element
 * @param {{ win?: Window | any }} [options]
 * @returns {boolean}
 */
export function isElementVisibleAndFocusable(element, { win = globalThis.window } = {}) {
	if (!element || typeof element !== 'object') return false;
	if ('isConnected' in element && element.isConnected === false) return false;
	if (!isNativelyFocusable(element) && !hasExplicitTabIndex(element)) return false;
	if (
		Boolean(element.disabled) ||
		(typeof element.hasAttribute === 'function' && element.hasAttribute('disabled'))
	) {
		return false;
	}

	let cur = element;
	while (cur && typeof cur === 'object') {
		if (
			cur.hidden === true ||
			(typeof cur.hasAttribute === 'function' && cur.hasAttribute('hidden'))
		) {
			return false;
		}
		if (
			cur.inert === true ||
			(typeof cur.hasAttribute === 'function' && cur.hasAttribute('inert'))
		) {
			return false;
		}
		if (typeof cur.getAttribute === 'function' && cur.getAttribute('aria-hidden') === 'true') {
			return false;
		}
		if (
			cur !== element &&
			isDetailsElement(cur) &&
			!cur.open &&
			!(typeof cur.hasAttribute === 'function' && cur.hasAttribute('open')) &&
			element !== findDirectSummary(cur)
		) {
			return false;
		}
		if (typeof win?.getComputedStyle === 'function') {
			const style = win.getComputedStyle(cur);
			if (style) {
				if (
					style.display === 'none' ||
					style.visibility === 'hidden' ||
					style.visibility === 'collapse'
				) {
					return false;
				}
				const opacity = parseFloat(style.opacity);
				if (Number.isFinite(opacity) && opacity <= 0) {
					return false;
				}
			}
		}
		cur = cur.parentElement ?? null;
	}

	if (
		typeof element.checkVisibility === 'function' &&
		element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) === false
	) {
		return false;
	}

	if (typeof element.getClientRects === 'function') {
		const rects = element.getClientRects();
		if (!rects || rects.length === 0) return false;
	}

	if (typeof element.getBoundingClientRect === 'function') {
		const rect = element.getBoundingClientRect();
		const width = Number(rect?.width ?? 0);
		const height = Number(rect?.height ?? 0);
		if (!(width > 0 && height > 0)) return false;

		let left = Number(rect?.left ?? 0);
		let right = Number(rect?.right ?? left + width);
		let top = Number(rect?.top ?? 0);
		let bottom = Number(rect?.bottom ?? top + height);

		let parent = element.parentElement ?? null;
		while (parent && typeof parent === 'object') {
			const parentTag = getUpperTagName(parent);
			if (parentTag === 'HTML' || parentTag === 'BODY') break;
			if (
				typeof win?.getComputedStyle === 'function' &&
				typeof parent.getBoundingClientRect === 'function'
			) {
				const pStyle = win.getComputedStyle(parent);
				const clipsX = pStyle?.overflowX === 'hidden' || pStyle?.overflowX === 'clip';
				const clipsY = pStyle?.overflowY === 'hidden' || pStyle?.overflowY === 'clip';
				if (clipsX || clipsY) {
					const pRect = parent.getBoundingClientRect();
					if (pRect) {
						if (clipsX) {
							left = Math.max(left, Number(pRect.left ?? left));
							right = Math.min(right, Number(pRect.right ?? right));
						}
						if (clipsY) {
							top = Math.max(top, Number(pRect.top ?? top));
							bottom = Math.min(bottom, Number(pRect.bottom ?? bottom));
						}
						const minVisibleWidth = Math.min(width, Math.max(4, width * 0.5));
						const minVisibleHeight = Math.min(height, Math.max(4, height * 0.5));
						if (right - left < minVisibleWidth || bottom - top < minVisibleHeight) {
							return false;
						}
					}
				}
			}
			parent = parent.parentElement ?? null;
		}
	}

	return true;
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
	const candidates = doc.querySelectorAll('.app-header, .mode-bar, .microsite-nav-shell, header');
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
 * When `target` is inside a same-origin `<iframe>`, `scrollIntoView` aligns `target` with the
 * top edge of the parent window without accounting for fixed/sticky parent headers (such as
 * `.microsite-nav-shell`). Nudge the parent scroll position so `target` clears parent headers.
 *
 * @param {any} target
 * @param {any} win
 * @param {ScrollBehavior} behavior
 */
function ensureParentFrameClearance(target, win, behavior) {
	try {
		const frameEl = win?.frameElement;
		const parentWin = win?.parent;
		const parentDoc = parentWin?.document;
		if (!frameEl || !parentWin || parentWin === win || !parentDoc) return;
		if (
			typeof frameEl.getBoundingClientRect !== 'function' ||
			typeof target.getBoundingClientRect !== 'function' ||
			typeof parentWin.scrollBy !== 'function'
		) {
			return;
		}
		const parentStickyOffset = resolveStickyHeaderOffset(frameEl, parentDoc, parentWin);
		if (parentStickyOffset <= 0) return;
		const parentViewportHeight = Number(parentWin.innerHeight) || 0;
		if (parentViewportHeight > 0 && parentStickyOffset > parentViewportHeight - 80) return;

		const frameRect = frameEl.getBoundingClientRect();
		const targetRect = target.getBoundingClientRect();
		const frameClientWidth = Number(frameEl.clientWidth) || 0;
		const frameScale =
			frameClientWidth > 0 && Number(frameRect?.width) > 0
				? Number(frameRect.width) / frameClientWidth
				: 1;
		const targetTopInParent =
			Number(frameRect?.top ?? 0) + Math.max(0, Number(targetRect?.top ?? 0)) * frameScale;
		const desiredMinTop = Math.ceil(parentStickyOffset + 12);
		if (targetTopInParent < desiredMinTop) {
			parentWin.scrollBy({
				top: targetTopInParent - desiredMinTop,
				behavior
			});
		}
	} catch {
		// Cross-origin parent frames deny access to win.frameElement / win.parent.document; ignore safely.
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
		ensureParentFrameClearance(target, win, resolvedBehavior);
	}

	return focusElement ?? target;
}

/**
 * @param {any} el
 * @returns {boolean}
 */
function isDialogOpen(el) {
	if (!el || typeof el !== 'object') return false;
	if ('isConnected' in el && el.isConnected === false) return false;
	if (getUpperTagName(el) !== 'DIALOG') return false;
	return Boolean(el.open) || (typeof el.hasAttribute === 'function' && el.hasAttribute('open'));
}

/**
 * @param {any} el
 * @returns {any}
 */
function findNearestOpenDialog(el) {
	let cur = el;
	while (cur && typeof cur === 'object') {
		if (isDialogOpen(cur)) return cur;
		cur = cur.parentElement ?? null;
	}
	return null;
}

/**
 * @param {any} element
 * @returns {string}
 */
function getElementLabel(element) {
	if (!element || typeof element !== 'object') return '';
	const ariaLabel =
		typeof element.getAttribute === 'function' ? element.getAttribute('aria-label') : '';
	if (ariaLabel && String(ariaLabel).trim()) {
		return String(ariaLabel).replace(/\s+/g, ' ').trim();
	}
	const title = typeof element.getAttribute === 'function' ? element.getAttribute('title') : '';
	const text = typeof element.textContent === 'string' ? element.textContent : '';
	return String(text || title || element.value || '')
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * @param {any} element
 * @param {any} doc
 * @returns {boolean}
 */
function isDocumentRootOrBody(element, doc) {
	if (!element || typeof element !== 'object') return true;
	if (element === doc?.body || element === doc?.documentElement) return true;
	const tag = getUpperTagName(element);
	return tag === 'BODY' || tag === 'HTML';
}

/**
 * @param {any} el
 * @returns {boolean}
 */
function isSemanticContainer(el) {
	if (!el || typeof el !== 'object') return false;
	const tag = getUpperTagName(el);
	if (SEMANTIC_CONTAINER_TAGS.has(tag)) return true;
	const role =
		typeof el.getAttribute === 'function'
			? String(el.getAttribute('role') || '')
					.trim()
					.toLowerCase()
			: '';
	if (role && SEMANTIC_CONTAINER_ROLES.has(role)) return true;
	if (typeof el.hasAttribute === 'function' && el.hasAttribute('data-focus-fallback')) {
		return true;
	}
	return false;
}

/**
 * Collects focusable controls inside `container` (supports both real DOM `querySelectorAll`
 * and lightweight tree mocks in Node unit tests).
 *
 * @param {any} container
 * @param {{ win?: any, exclude?: any, requireFocusable?: boolean }} [options]
 * @returns {any[]}
 */
function collectVisibleFocusableControls(
	container,
	{ win = globalThis.window, exclude = null, requireFocusable = true } = {}
) {
	if (!container || typeof container !== 'object') return [];
	/** @type {any[]} */
	let rawNodes = [];
	if (typeof container.querySelectorAll === 'function') {
		rawNodes = Array.from(container.querySelectorAll(FOCUSABLE_CANDIDATE_SELECTOR));
	} else {
		/** @type {any[]} */
		const stack = [];
		const pushChildren = (node) => {
			const children = node?.children;
			if (!children) return;
			for (let i = children.length - 1; i >= 0; i -= 1) {
				stack.push(children[i]);
			}
		};
		pushChildren(container);
		while (stack.length > 0) {
			const node = stack.pop();
			rawNodes.push(node);
			pushChildren(node);
		}
	}

	/** @type {any[]} */
	const result = [];
	for (const node of rawNodes) {
		if (!node || node === exclude) continue;
		if (requireFocusable && !isElementVisibleAndFocusable(node, { win })) continue;
		result.push(node);
	}
	return result;
}

/**
 * Checks if an explicit `data-focus-fallback` target is connected, visible, enabled,
 * and inside `scopeRoot` (e.g. an open `<dialog>`). Unlike automatic candidates,
 * explicit fallback targets may be headings or containers without `tabindex` because
 * `focusScrollTarget` assigns `tabindex="-1"` when needed.
 *
 * @param {any} target
 * @param {{ win?: any, scopeRoot?: any }} [options]
 * @returns {boolean}
 */
function isValidExplicitFallbackTarget(target, { win = globalThis.window, scopeRoot = null } = {}) {
	if (!target || typeof target !== 'object') return false;
	if ('isConnected' in target && target.isConnected === false) return false;
	if (
		scopeRoot &&
		target !== scopeRoot &&
		typeof scopeRoot.contains === 'function' &&
		!scopeRoot.contains(target)
	) {
		return false;
	}
	if (
		Boolean(target.disabled) ||
		(typeof target.hasAttribute === 'function' && target.hasAttribute('disabled'))
	) {
		return false;
	}
	let cur = target;
	while (cur && typeof cur === 'object') {
		if (
			cur.hidden === true ||
			(typeof cur.hasAttribute === 'function' && cur.hasAttribute('hidden'))
		) {
			return false;
		}
		if (
			cur.inert === true ||
			(typeof cur.hasAttribute === 'function' && cur.hasAttribute('inert'))
		) {
			return false;
		}
		if (typeof cur.getAttribute === 'function' && cur.getAttribute('aria-hidden') === 'true') {
			return false;
		}
		if (typeof win?.getComputedStyle === 'function') {
			const style = win.getComputedStyle(cur);
			if (
				style &&
				(style.display === 'none' ||
					style.visibility === 'hidden' ||
					style.visibility === 'collapse')
			) {
				return false;
			}
		}
		cur = cur.parentElement ?? null;
	}
	return true;
}

/**
 * @param {string | null | undefined} selector
 * @param {{ doc: any, win: any, scopeRoot: any, exclude: any }} options
 * @returns {any}
 */
function resolveFallbackSelectorTarget(selector, { doc, win, scopeRoot, exclude }) {
	const trimmed = String(selector || '').trim();
	if (!trimmed) return null;
	const queryRoot = scopeRoot ?? doc;
	if (!queryRoot || typeof queryRoot.querySelector !== 'function') return null;
	try {
		const found = queryRoot.querySelector(trimmed);
		if (!found || found === exclude) return null;
		if (!isValidExplicitFallbackTarget(found, { win, scopeRoot })) return null;
		return found;
	} catch {
		return null;
	}
}

/**
 * @param {any} target
 * @returns {any}
 */
function resolveInteractiveTrigger(target) {
	if (!target || typeof target !== 'object') return null;
	if (typeof target.closest === 'function') {
		try {
			const matched = target.closest(INTERACTIVE_TRIGGER_SELECTOR);
			if (matched) return matched;
		} catch {
			// Fallback to ancestor walk in environments without full `closest` support.
		}
	}
	let cur = target;
	while (cur && typeof cur === 'object') {
		if (isNativelyFocusable(cur) || hasExplicitTabIndex(cur)) {
			return cur;
		}
		cur = cur.parentElement ?? null;
	}
	return null;
}

/**
 * Captures a snapshot of the active control, its nearest open `<dialog>` (if any),
 * and its chain of ancestor semantic containers with sibling indices.
 *
 * @param {any} trigger
 * @param {any} doc
 * @param {any} win
 */
function captureFocusSnapshot(trigger, doc, win) {
	if (!trigger || isDocumentRootOrBody(trigger, doc)) return null;
	if ('isConnected' in trigger && trigger.isConnected === false) return null;

	const dialogEl = findNearestOpenDialog(trigger);
	const triggerTag = getUpperTagName(trigger);
	const triggerLabel = getElementLabel(trigger);
	const triggerFallbackSelector =
		typeof trigger.getAttribute === 'function' ? trigger.getAttribute('data-focus-fallback') : null;

	/**
	 * @type {Array<{
	 *   el: any;
	 *   fallbackSelector: string | null;
	 *   siblingIndex: number;
	 *   containerTag: string;
	 *   containerRole: string;
	 *   containerLabel: string;
	 *   containerClass: string;
	 *   containerId: string;
	 * }>}
	 */
	const containers = [];
	const seen = new Set();

	/** @param {any} el */
	const recordContainer = (el) => {
		if (!el || seen.has(el) || isDocumentRootOrBody(el, doc)) return;
		seen.add(el);
		const controls = collectVisibleFocusableControls(el, { win });
		const siblingIndex = controls.indexOf(trigger);
		containers.push({
			el,
			fallbackSelector:
				typeof el.getAttribute === 'function' ? el.getAttribute('data-focus-fallback') : null,
			siblingIndex: siblingIndex >= 0 ? siblingIndex : 0,
			containerTag: getUpperTagName(el),
			containerRole: typeof el.getAttribute === 'function' ? el.getAttribute('role') || '' : '',
			containerLabel:
				typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') || '' : '',
			containerClass: typeof el.className === 'string' ? el.className : '',
			containerId: typeof el.id === 'string' ? el.id : ''
		});
	};

	const immediateParent = trigger.parentElement ?? null;
	if (immediateParent && !isDocumentRootOrBody(immediateParent, doc)) {
		recordContainer(immediateParent);
	}

	let cur = immediateParent;
	while (cur && typeof cur === 'object' && !isDocumentRootOrBody(cur, doc)) {
		if (isSemanticContainer(cur) || cur === dialogEl) {
			recordContainer(cur);
		}
		if (dialogEl && cur === dialogEl) {
			break;
		}
		cur = cur.parentElement ?? null;
	}

	return {
		trigger,
		triggerTag,
		triggerLabel,
		triggerFallbackSelector,
		dialogEl,
		containers
	};
}

/**
 * Observes `doc.body` for DOM removals and `disabled` / `hidden` / `inert` attribute
 * mutations that evict the active control and drop focus to `doc.body`.
 *
 * When eviction occurs, resolves the best surviving fallback inside the active container
 * (respecting `data-focus-fallback="#selector"`, open `<dialog>` containment, and
 * `rankContainerFocusFallbacks`) and restores focus via `focusScrollTarget(target, { scroll: false })`.
 *
 * @param {Document | any} [doc]
 * @param {{
 *   win?: Window | any;
 *   shouldSkip?: () => boolean;
 *   MutationObserverImpl?: typeof MutationObserver | any;
 *   scheduleMicrotask?: (callback: () => void) => void;
 * }} [options]
 * @returns {() => void}
 */
export function observeFocusEviction(doc = globalThis.document, options = {}) {
	if (!doc || !doc.body) {
		return () => {};
	}

	const win = options.win ?? doc.defaultView ?? globalThis.window;
	const shouldSkip = typeof options.shouldSkip === 'function' ? options.shouldSkip : () => false;
	const ObserverCtor =
		options.MutationObserverImpl ?? win?.MutationObserver ?? globalThis.MutationObserver;
	const scheduleMicrotask =
		typeof options.scheduleMicrotask === 'function'
			? options.scheduleMicrotask
			: (cb) => queueMicrotask(cb);

	if (typeof ObserverCtor !== 'function') {
		return () => {};
	}

	/** @type {ReturnType<typeof captureFocusSnapshot>} */
	let snapshot = null;
	let recoveryScheduled = false;
	let disposed = false;

	const updateSnapshot = (element) => {
		const next = captureFocusSnapshot(element, doc, win);
		if (next) {
			snapshot = next;
		}
	};

	const handleFocusIn = (event) => {
		if (disposed || shouldSkip()) return;
		const target = event?.target ?? doc.activeElement;
		if (!target || isDocumentRootOrBody(target, doc)) return;
		updateSnapshot(target);
	};

	const handleKeyDown = (event) => {
		if (disposed || shouldSkip()) return;
		if (event?.key === 'Escape') {
			snapshot = null;
			return;
		}
		const active = doc.activeElement;
		if (active && !isDocumentRootOrBody(active, doc)) {
			updateSnapshot(active);
		}
	};

	const handlePointerDown = (event) => {
		if (disposed || shouldSkip()) return;
		const interactive = resolveInteractiveTrigger(event?.target);
		if (!interactive || isDocumentRootOrBody(interactive, doc)) {
			snapshot = null;
			return;
		}
		updateSnapshot(interactive);
	};

	const runRecovery = () => {
		recoveryScheduled = false;
		if (disposed) return;

		if (shouldSkip()) {
			snapshot = null;
			return;
		}

		const current = snapshot;
		if (!current) return;

		const activeEl = doc.activeElement;
		const triggerEvicted =
			current.trigger.isConnected === false ||
			!isElementVisibleAndFocusable(current.trigger, { win });

		if (!triggerEvicted) {
			return;
		}

		const focusDroppedToBody =
			activeEl === doc.body || activeEl === doc.documentElement || activeEl == null;
		const focusStuckOnDisabledTrigger = activeEl === current.trigger;

		if (!focusDroppedToBody && !focusStuckOnDisabledTrigger) {
			// Another handler (e.g., modal close or explicit focus handoff) already moved focus.
			snapshot = null;
			return;
		}

		// Dialog guard (WCAG Failure F85 + modal close handoff):
		// If the trigger lived inside an open <dialog> that has since closed, let the dialog's
		// own `onclose` handler restore focus rather than stealing it in a microtask.
		// If the <dialog> is still open, keep all fallback resolution strictly inside it.
		const dialogEl = current.dialogEl;
		if (dialogEl && !isDialogOpen(dialogEl)) {
			snapshot = null;
			return;
		}
		const scopeRoot = dialogEl ?? null;

		/** @type {any} */
		let fallbackTarget = resolveFallbackSelectorTarget(current.triggerFallbackSelector, {
			doc,
			win,
			scopeRoot,
			exclude: current.trigger
		});

		if (!fallbackTarget) {
			for (const containerInfo of current.containers) {
				const containerEl = containerInfo.el;
				if (!containerEl || containerEl.isConnected === false) continue;
				if (
					scopeRoot &&
					containerEl !== scopeRoot &&
					typeof scopeRoot.contains === 'function' &&
					!scopeRoot.contains(containerEl)
				) {
					continue;
				}

				const explicitContainerTarget = resolveFallbackSelectorTarget(
					containerInfo.fallbackSelector,
					{
						doc,
						win,
						scopeRoot,
						exclude: current.trigger
					}
				);
				if (explicitContainerTarget) {
					fallbackTarget = explicitContainerTarget;
					break;
				}

				const candidates = collectVisibleFocusableControls(containerEl, {
					win,
					exclude: current.trigger
				}).filter(
					(candidate) =>
						!scopeRoot ||
						candidate === scopeRoot ||
						typeof scopeRoot.contains !== 'function' ||
						scopeRoot.contains(candidate)
				);

				if (candidates.length > 0) {
					const ranked = rankContainerFocusFallbacks(candidates, {
						containerTag: containerInfo.containerTag,
						containerRole: containerInfo.containerRole,
						containerLabel: containerInfo.containerLabel,
						containerClass: containerInfo.containerClass,
						containerId: containerInfo.containerId,
						triggerTag: current.triggerTag,
						triggerLabel: current.triggerLabel,
						siblingIndex: containerInfo.siblingIndex
					});
					fallbackTarget = ranked[0] ?? null;
					if (fallbackTarget) break;
				}
			}
		}

		if (!fallbackTarget && scopeRoot && isValidExplicitFallbackTarget(scopeRoot, { win })) {
			fallbackTarget = scopeRoot;
		}

		snapshot = null;

		if (fallbackTarget) {
			const focused = focusScrollTarget(fallbackTarget, { scroll: false, doc, win });
			if (focused && !isDocumentRootOrBody(focused, doc)) {
				updateSnapshot(focused);
			}
		}
	};

	const observer = new ObserverCtor(() => {
		if (disposed || !snapshot || recoveryScheduled) return;
		recoveryScheduled = true;
		scheduleMicrotask(runRecovery);
	});

	observer.observe(doc.body, {
		childList: true,
		subtree: true,
		attributes: true,
		attributeFilter: ['disabled', 'hidden', 'inert']
	});

	doc.addEventListener?.('focusin', handleFocusIn, true);
	doc.addEventListener?.('keydown', handleKeyDown, true);
	doc.addEventListener?.('pointerdown', handlePointerDown, true);

	if (doc.activeElement && !isDocumentRootOrBody(doc.activeElement, doc)) {
		updateSnapshot(doc.activeElement);
	}

	return () => {
		if (disposed) return;
		disposed = true;
		snapshot = null;
		observer.disconnect?.();
		doc.removeEventListener?.('focusin', handleFocusIn, true);
		doc.removeEventListener?.('keydown', handleKeyDown, true);
		doc.removeEventListener?.('pointerdown', handlePointerDown, true);
	};
}
