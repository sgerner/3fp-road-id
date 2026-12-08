/**
 * Pure horizontal scroll-alignment helpers and Svelte action for compact mobile
 * navigation rails and horizontal tab strips. Kept free of `$app/*` and SvelteKit
 * imports so `node --test` suites can verify centering, clamping, SSR guards, and
 * `prefers-reduced-motion` behavior directly.
 */

/** @internal */
export const ACTIVE_HORIZONTAL_SCROLL_SELECTOR =
	'[aria-current="page"], [aria-selected="true"], [data-scroll-active="true"]';

/**
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clamp(value, min, max) {
	if (value < min) return min;
	if (value > max) return max;
	return value;
}

/**
 * Resolves horizontal scroll behavior, honoring explicit overrides and falling back
 * to `'instant'` when `prefers-reduced-motion: reduce` matches.
 *
 * @param {{
 *   behavior?: ScrollBehavior,
 *   win?: Window | any
 * }} [options]
 * @returns {ScrollBehavior}
 */
export function resolveHorizontalScrollBehavior({ behavior, win = globalThis.window } = {}) {
	if (behavior === 'instant' || behavior === 'smooth' || behavior === 'auto') {
		return behavior;
	}
	const prefersReducedMotion = Boolean(
		win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
	);
	return prefersReducedMotion ? 'instant' : 'smooth';
}

/**
 * Computes the clamped `scrollLeft` needed to center an active item inside a
 * horizontally scrollable container using bounding client rectangles.
 *
 * @param {{
 *   containerRect?: { left: number, width: number } | null,
 *   targetRect?: { left: number, width: number } | null,
 *   currentScrollLeft?: number,
 *   scrollWidth?: number,
 *   clientWidth?: number,
 *   clientLeft?: number
 * }} [options]
 * @returns {{
 *   aligned: boolean,
 *   scrollLeft: number,
 *   maxScrollLeft: number
 * }}
 */
export function computeHorizontalCenterScrollLeft({
	containerRect = null,
	targetRect = null,
	currentScrollLeft = 0,
	scrollWidth = 0,
	clientWidth = 0,
	clientLeft = 0
} = {}) {
	const safeCurrentScrollLeft = Number.isFinite(currentScrollLeft) ? currentScrollLeft : 0;
	const safeScrollWidth = Number.isFinite(scrollWidth) ? scrollWidth : 0;
	const safeClientWidth = Number.isFinite(clientWidth) ? clientWidth : 0;
	const safeClientLeft = Number.isFinite(clientLeft) ? clientLeft : 0;
	const maxScrollLeft = Math.max(0, safeScrollWidth - safeClientWidth);

	if (
		safeClientWidth <= 0 ||
		safeScrollWidth <= safeClientWidth ||
		maxScrollLeft <= 0 ||
		!containerRect ||
		!targetRect ||
		!Number.isFinite(containerRect.left) ||
		!Number.isFinite(targetRect.left) ||
		!Number.isFinite(targetRect.width) ||
		targetRect.width <= 0
	) {
		return {
			aligned: false,
			scrollLeft: safeCurrentScrollLeft,
			maxScrollLeft
		};
	}

	const scrollportLeft = containerRect.left + safeClientLeft;
	const targetOffsetLeft = targetRect.left - scrollportLeft + safeCurrentScrollLeft;
	const desiredScrollLeft =
		targetRect.width >= safeClientWidth
			? targetOffsetLeft
			: targetOffsetLeft + targetRect.width / 2 - safeClientWidth / 2;
	const nextScrollLeft = clamp(Math.round(desiredScrollLeft), 0, maxScrollLeft);

	return {
		aligned: true,
		scrollLeft: nextScrollLeft,
		maxScrollLeft
	};
}

/**
 * Finds the active child/descendant element inside a horizontal scroll container.
 *
 * @internal
 * @param {HTMLElement | Element | any} container
 * @param {string} [selector]
 * @returns {HTMLElement | null}
 */
export function findActiveHorizontalItem(container, selector = ACTIVE_HORIZONTAL_SCROLL_SELECTOR) {
	if (!container || typeof container !== 'object') return null;
	const resolvedSelector =
		typeof selector === 'string' && selector.trim() ? selector : ACTIVE_HORIZONTAL_SCROLL_SELECTOR;

	const isTabListContainer =
		typeof container.getAttribute === 'function' && container.getAttribute('role') === 'tablist';

	if (typeof container.querySelectorAll === 'function') {
		const candidates = Array.from(container.querySelectorAll(resolvedSelector));
		for (const candidate of candidates) {
			if (!candidate || candidate === container) continue;
			if (
				isTabListContainer &&
				typeof candidate.getAttribute === 'function' &&
				candidate.getAttribute('role') === 'tab' &&
				typeof candidate.closest === 'function'
			) {
				const owningTabList = candidate.closest('[role="tablist"]');
				if (owningTabList && owningTabList !== container) {
					continue;
				}
			}
			return /** @type {HTMLElement} */ (candidate);
		}
		return null;
	}

	if (typeof container.querySelector === 'function') {
		const found = container.querySelector(resolvedSelector);
		return found && found !== container ? /** @type {HTMLElement} */ (found) : null;
	}

	return null;
}

/**
 * Aligns `container.scrollLeft` so the active item is horizontally centered when
 * `container.scrollWidth > container.clientWidth`. Never calls `scrollIntoView()`
 * and never mutates vertical window scroll (`window.scrollY`).
 *
 * @param {HTMLElement | Element | any} container
 * @param {{
 *   target?: HTMLElement | Element | any,
 *   selector?: string,
 *   behavior?: ScrollBehavior,
 *   win?: Window | any
 * }} [options]
 * @returns {{
 *   aligned: boolean,
 *   scrollLeft: number,
 *   maxScrollLeft: number,
 *   behavior: ScrollBehavior,
 *   target: HTMLElement | null
 * }}
 */
export function alignHorizontalScroll(
	container,
	{ target, selector = ACTIVE_HORIZONTAL_SCROLL_SELECTOR, behavior, win = globalThis.window } = {}
) {
	const resolvedBehavior = resolveHorizontalScrollBehavior({ behavior, win });

	if (!container || typeof container !== 'object') {
		return {
			aligned: false,
			scrollLeft: 0,
			maxScrollLeft: 0,
			behavior: resolvedBehavior,
			target: null
		};
	}

	const currentScrollLeft = Number(container.scrollLeft) || 0;
	const scrollWidth = Number(container.scrollWidth) || 0;
	const clientWidth = Number(container.clientWidth) || 0;
	const maxScrollLeft = Math.max(0, scrollWidth - clientWidth);

	if (
		typeof win?.getComputedStyle === 'function' &&
		typeof win?.Element === 'function' &&
		container instanceof win.Element
	) {
		const computedStyle = win.getComputedStyle(container);
		if (computedStyle?.display === 'none') {
			return {
				aligned: false,
				scrollLeft: currentScrollLeft,
				maxScrollLeft,
				behavior: resolvedBehavior,
				target: null
			};
		}
		const overflowX = computedStyle?.overflowX || '';
		if (overflowX && overflowX !== 'auto' && overflowX !== 'scroll') {
			return {
				aligned: false,
				scrollLeft: currentScrollLeft,
				maxScrollLeft,
				behavior: resolvedBehavior,
				target: null
			};
		}
	}

	if (
		clientWidth <= 0 ||
		scrollWidth <= clientWidth ||
		typeof container.getBoundingClientRect !== 'function'
	) {
		return {
			aligned: false,
			scrollLeft: currentScrollLeft,
			maxScrollLeft,
			behavior: resolvedBehavior,
			target: null
		};
	}

	const resolvedTarget =
		target && typeof target === 'object' ? target : findActiveHorizontalItem(container, selector);
	if (!resolvedTarget || typeof resolvedTarget.getBoundingClientRect !== 'function') {
		return {
			aligned: false,
			scrollLeft: currentScrollLeft,
			maxScrollLeft,
			behavior: resolvedBehavior,
			target: null
		};
	}

	const computed = computeHorizontalCenterScrollLeft({
		containerRect: container.getBoundingClientRect(),
		targetRect: resolvedTarget.getBoundingClientRect(),
		currentScrollLeft,
		scrollWidth,
		clientWidth,
		clientLeft: Number(container.clientLeft) || 0
	});

	if (!computed.aligned) {
		return {
			aligned: false,
			scrollLeft: currentScrollLeft,
			maxScrollLeft: computed.maxScrollLeft,
			behavior: resolvedBehavior,
			target: resolvedTarget
		};
	}

	if (Math.abs(currentScrollLeft - computed.scrollLeft) >= 0.5) {
		if (resolvedBehavior !== 'instant' && typeof container.scrollTo === 'function') {
			container.scrollTo({
				left: computed.scrollLeft,
				behavior: resolvedBehavior
			});
		} else {
			if (typeof container.scrollTo === 'function') {
				container.scrollTo({
					left: computed.scrollLeft,
					behavior: 'instant'
				});
			}
			container.scrollLeft = computed.scrollLeft;
		}
	}

	return {
		aligned: true,
		scrollLeft: computed.scrollLeft,
		maxScrollLeft: computed.maxScrollLeft,
		behavior: resolvedBehavior,
		target: resolvedTarget
	};
}

/**
 * @typedef {{
 *   key?: unknown,
 *   selector?: string,
 *   behavior?: ScrollBehavior,
 *   enabled?: boolean,
 *   win?: Window | any
 * }} HorizontalScrollAlignParams
 */

/**
 * @param {HorizontalScrollAlignParams | string | number | boolean | null | undefined} params
 * @returns {{
 *   key: unknown,
 *   selector: string,
 *   behavior: ScrollBehavior | undefined,
 *   enabled: boolean,
 *   win: Window | any
 * }}
 */
function normalizeActionParams(params) {
	if (params && typeof params === 'object') {
		const obj = /** @type {HorizontalScrollAlignParams} */ (params);
		return {
			key: obj.key,
			selector:
				typeof obj.selector === 'string' && obj.selector.trim()
					? obj.selector
					: ACTIVE_HORIZONTAL_SCROLL_SELECTOR,
			behavior: obj.behavior,
			enabled: obj.enabled !== false,
			win: 'win' in obj ? obj.win : globalThis.window
		};
	}
	return {
		key: params,
		selector: ACTIVE_HORIZONTAL_SCROLL_SELECTOR,
		behavior: undefined,
		enabled: true,
		win: globalThis.window
	};
}

/**
 * Svelte action (`use:horizontalScrollAlign={...}`) that centers the active item
 * (`[aria-current="page"]`, `[aria-selected="true"]`, or `[data-scroll-active="true"]`)
 * horizontally on mount, reactive updates, and container width changes.
 *
 * @param {HTMLElement | any} node
 * @param {HorizontalScrollAlignParams | string | number | boolean | null | undefined} [params]
 */
export function horizontalScrollAlign(node, params) {
	if (!node || typeof node !== 'object' || typeof node.getBoundingClientRect !== 'function') {
		return {
			update() {},
			destroy() {}
		};
	}

	let current = normalizeActionParams(params);
	let destroyed = false;
	let updateToken = 0;
	let lastObservedWidth = Number(node.clientWidth) || 0;

	/**
	 * @param {ScrollBehavior | undefined} behaviorOverride
	 */
	function runAlign(behaviorOverride) {
		if (destroyed || !current.enabled) return null;
		return alignHorizontalScroll(node, {
			selector: current.selector,
			behavior: behaviorOverride ?? current.behavior,
			win: current.win
		});
	}

	const initialResult = runAlign(current.behavior ?? 'instant');
	if (current.enabled && !initialResult?.target) {
		const mountToken = ++updateToken;
		queueMicrotask(() => {
			if (destroyed || mountToken !== updateToken) return;
			runAlign(current.behavior ?? 'instant');
		});
	}

	const ResizeObserverCtor = current.win?.ResizeObserver ?? globalThis.ResizeObserver;
	/** @type {ResizeObserver | null} */
	let resizeObserver = null;
	if (typeof ResizeObserverCtor === 'function') {
		const observer = new ResizeObserverCtor(() => {
			if (destroyed) return;
			const nextWidth = Number(node.clientWidth) || 0;
			if (nextWidth === lastObservedWidth) return;
			lastObservedWidth = nextWidth;
			runAlign('instant');
		});
		observer.observe(node);
		resizeObserver = observer;
	}

	return {
		/**
		 * @param {HorizontalScrollAlignParams | string | number | boolean | null | undefined} [nextParams]
		 */
		update(nextParams) {
			current = normalizeActionParams(nextParams);
			const token = ++updateToken;
			queueMicrotask(() => {
				if (destroyed || token !== updateToken) return;
				runAlign(current.behavior);
			});
		},
		destroy() {
			destroyed = true;
			updateToken += 1;
			resizeObserver?.disconnect();
			resizeObserver = null;
		}
	};
}
