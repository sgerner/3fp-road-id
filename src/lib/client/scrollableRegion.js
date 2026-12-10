/**
 * Headless keyboard-accessible horizontal scroll region utilities.
 *
 * Guidance — when to use `scrollableRegion` vs `ResponsiveTableScroll.svelte`:
 * - Use `scrollableRegion` / `syncScrollableRegion` / `enhanceScrollableRegions` for custom
 *   editorial, diagram, or raw-HTML prose scroll containers (such as safety report chapter tables,
 *   SVG diagrams, and `.news-prose`/`.learn-prose` blocks) that own their own layout, visual cues,
 *   and `:focus-visible` outline styles. Because this action is headless, every consumer MUST
 *   define an explicit `:focus-visible` outline rule with sufficient contrast on its surface.
 * - Use `src/lib/components/ui/ResponsiveTableScroll.svelte` for standard application, admin, and
 *   accounting data tables that want the shared cue bar, right-edge scroll indicator border, and
 *   built-in `:focus-visible` styling out of the box.
 */

const DEFAULT_REGION_LABEL = 'Scrollable region';

/**
 * @typedef {{
 *   isOverflowing: boolean,
 *   atEnd: boolean,
 *   canScrollRight: boolean
 * }} ScrollableRegionState
 */

/**
 * @typedef {{
 *   label?: string | (() => string),
 *   onChange?: (state: ScrollableRegionState) => void
 * }} ScrollableRegionOptions
 */

/**
 * @typedef {string | ScrollableRegionOptions | undefined} ScrollableRegionParams
 */

/**
 * Normalizes action/helper options into a consistent object.
 *
 * @param {ScrollableRegionParams} params
 * @returns {ScrollableRegionOptions}
 */
function normalizeOptions(params) {
	if (typeof params === 'string') {
		return { label: params };
	}
	return params ?? {};
}

/**
 * Resolves a non-empty accessible label for a scrollable region.
 *
 * @param {string | (() => string) | undefined} label
 * @returns {string}
 */
function resolveRegionLabel(label) {
	const raw = typeof label === 'function' ? label() : label;
	const trimmed = typeof raw === 'string' ? raw.trim() : '';
	return trimmed || DEFAULT_REGION_LABEL;
}

/**
 * Measures horizontal overflow on `node`, toggles `tabindex="0"`, `role="region"`, `aria-label`,
 * and `data-overflowing`, and notifies an optional `onChange` callback.
 *
 * @param {HTMLElement} node
 * @param {ScrollableRegionParams} [params]
 * @returns {ScrollableRegionState}
 */
export function syncScrollableRegion(node, params) {
	const { label, onChange } = normalizeOptions(params);
	const isOverflowing = node.scrollWidth > node.clientWidth + 1;
	const atEnd = !isOverflowing || node.scrollLeft + node.clientWidth >= node.scrollWidth - 2;
	const canScrollRight = isOverflowing && !atEnd;

	node.dataset.overflowing = isOverflowing ? 'true' : 'false';

	if (isOverflowing) {
		node.setAttribute('tabindex', '0');
		node.setAttribute('role', 'region');
		node.setAttribute('aria-label', resolveRegionLabel(label));
	} else {
		node.removeAttribute('tabindex');
		node.removeAttribute('role');
		node.removeAttribute('aria-label');
	}

	/** @type {ScrollableRegionState} */
	const state = { isOverflowing, atEnd, canScrollRight };
	onChange?.(state);
	return state;
}

/**
 * Headless Svelte action that makes an element keyboard-focusable (`tabindex="0"`,
 * `role="region"`, `aria-label`) only when its horizontal content overflows.
 *
 * @param {HTMLElement} node
 * @param {ScrollableRegionParams} [params]
 * @returns {{ update: (nextParams?: ScrollableRegionParams) => void, destroy: () => void }}
 */
export function scrollableRegion(node, params) {
	let currentParams = params;
	const sync = () => syncScrollableRegion(node, currentParams);

	node.addEventListener('scroll', sync, { passive: true });

	const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null;
	resizeObserver?.observe(node);
	if (node.firstElementChild) {
		resizeObserver?.observe(node.firstElementChild);
	}

	const hasWindow = typeof window !== 'undefined';
	if (hasWindow) {
		window.addEventListener('resize', sync, { passive: true });
	}

	sync();

	return {
		update(nextParams) {
			currentParams = nextParams;
			sync();
		},
		destroy() {
			node.removeEventListener('scroll', sync);
			if (hasWindow) {
				window.removeEventListener('resize', sync);
			}
			resizeObserver?.disconnect();
		}
	};
}

/**
 * @typedef {{
 *   selector: string,
 *   getLabel?: (element: HTMLElement, index: number, total: number) => string,
 *   contentKey?: unknown
 * }} EnhanceScrollableRegionsOptions
 */

/**
 * Enhances matching elements inside a raw-HTML prose container so overflowing blocks become
 * keyboard-focusable scroll regions with descriptive labels.
 *
 * @param {HTMLElement} container
 * @param {EnhanceScrollableRegionsOptions} options
 * @returns {() => void}
 */
export function enhanceScrollableRegions(container, { selector, getLabel }) {
	const elements = Array.from(container.querySelectorAll(selector)).filter(
		(el) => el instanceof HTMLElement
	);
	/** @type {Array<() => void>} */
	const cleanups = [];

	elements.forEach((element, index) => {
		const label = getLabel
			? getLabel(element, index, elements.length)
			: elements.length > 1
				? `${DEFAULT_REGION_LABEL} ${index + 1}`
				: DEFAULT_REGION_LABEL;
		const action = scrollableRegion(element, { label });
		cleanups.push(() => action.destroy());
	});

	return () => {
		for (const cleanup of cleanups) cleanup();
	};
}

/**
 * Svelte action wrapper around `enhanceScrollableRegions` for reactive `{@html ...}` containers.
 * Pass `contentKey` (e.g. the rendered HTML string) so regions re-sync when prose content changes.
 *
 * @param {HTMLElement} container
 * @param {EnhanceScrollableRegionsOptions} params
 * @returns {{ update: (nextParams: EnhanceScrollableRegionsOptions) => void, destroy: () => void }}
 */
export function scrollableProseRegions(container, params) {
	let cleanup = enhanceScrollableRegions(container, params);

	return {
		update(nextParams) {
			cleanup();
			cleanup = enhanceScrollableRegions(container, nextParams);
		},
		destroy() {
			cleanup();
		}
	};
}
