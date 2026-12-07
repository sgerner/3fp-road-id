export const DEFAULT_SCROLL_RIGHT_CUE = 'Scroll horizontally for more columns →';
export const DEFAULT_SCROLL_LEFT_CUE = '← Scroll horizontally to view all columns';

/**
 * @typedef {{
 *   isOverflowing: boolean,
 *   canScrollRight: boolean,
 *   cueText: string
 * }} TableOverflowState
 */

/**
 * Computes horizontal overflow state for a scrollable table container.
 *
 * @param {HTMLElement | null | undefined} scrollBox
 * @param {{ scrollRightCue?: string, scrollLeftCue?: string }} [options]
 * @returns {TableOverflowState}
 */
export function computeTableOverflowState(
	scrollBox,
	{ scrollRightCue = DEFAULT_SCROLL_RIGHT_CUE, scrollLeftCue = DEFAULT_SCROLL_LEFT_CUE } = {}
) {
	if (!scrollBox) {
		return {
			isOverflowing: false,
			canScrollRight: false,
			cueText: scrollRightCue
		};
	}

	const maxScrollLeft = scrollBox.scrollWidth - scrollBox.clientWidth;
	const isOverflowing = maxScrollLeft > 1;
	const canScrollRight = isOverflowing && scrollBox.scrollLeft < maxScrollLeft - 1;

	return {
		isOverflowing,
		canScrollRight,
		cueText: canScrollRight ? scrollRightCue : scrollLeftCue
	};
}

/**
 * Applies overflow attributes and keyboard-focusable region semantics to a scroll wrapper.
 *
 * @param {{
 *   wrap?: HTMLElement | null,
 *   scrollBox: HTMLElement,
 *   cue?: HTMLElement | null,
 *   regionLabel: string,
 *   scrollRightCue?: string,
 *   scrollLeftCue?: string
 * }} params
 * @returns {TableOverflowState}
 */
export function syncTableOverflowDom({
	wrap = null,
	scrollBox,
	cue = null,
	regionLabel,
	scrollRightCue = DEFAULT_SCROLL_RIGHT_CUE,
	scrollLeftCue = DEFAULT_SCROLL_LEFT_CUE
}) {
	const state = computeTableOverflowState(scrollBox, { scrollRightCue, scrollLeftCue });

	if (wrap) {
		wrap.dataset.overflowing = state.isOverflowing ? 'true' : 'false';
		wrap.dataset.canScrollRight = state.canScrollRight ? 'true' : 'false';
	}
	if (cue) {
		cue.textContent = state.cueText;
	}
	if (state.isOverflowing) {
		scrollBox.setAttribute('tabindex', '0');
		scrollBox.setAttribute('role', 'region');
		scrollBox.setAttribute('aria-label', regionLabel);
	} else {
		scrollBox.removeAttribute('tabindex');
		scrollBox.removeAttribute('role');
		scrollBox.removeAttribute('aria-label');
	}

	return state;
}

/**
 * Observes a scrollable container and its content for horizontal overflow changes.
 *
 * @param {{
 *   scrollBox: HTMLElement,
 *   observeTargets?: Array<Element | null | undefined>,
 *   onChange: (state: TableOverflowState) => void,
 *   scrollRightCue?: string,
 *   scrollLeftCue?: string
 * }} options
 * @returns {() => void}
 */
export function observeTableScrollOverflow({
	scrollBox,
	observeTargets = [],
	onChange,
	scrollRightCue = DEFAULT_SCROLL_RIGHT_CUE,
	scrollLeftCue = DEFAULT_SCROLL_LEFT_CUE
}) {
	const update = () => {
		onChange(computeTableOverflowState(scrollBox, { scrollRightCue, scrollLeftCue }));
	};

	scrollBox.addEventListener('scroll', update, { passive: true });

	const resizeObserver =
		typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => update()) : null;
	resizeObserver?.observe(scrollBox);
	for (const target of observeTargets) {
		if (target) resizeObserver?.observe(target);
	}

	const hasWindow = typeof window !== 'undefined';
	if (hasWindow) {
		window.addEventListener('resize', update, { passive: true });
	}

	update();

	return () => {
		scrollBox.removeEventListener('scroll', update);
		if (hasWindow) {
			window.removeEventListener('resize', update);
		}
		resizeObserver?.disconnect();
	};
}

/**
 * Wraps raw HTML `<table>` elements inside a container with a bounded horizontal scroll region
 * and visual scroll cue, exposing keyboard focus and `role="region"` when overflowing.
 *
 * @param {HTMLElement} container
 * @param {{
 *   getRegionLabel?: (table: HTMLTableElement, index: number, total: number) => string,
 *   wrapClass?: string,
 *   cueClass?: string,
 *   scrollClass?: string
 * }} [options]
 * @returns {() => void}
 */
export function enhanceScrollableTables(
	container,
	{
		getRegionLabel,
		wrapClass = 'learn-table-wrap',
		cueClass = 'learn-table-cue no-print',
		scrollClass = 'learn-table-scroll'
	} = {}
) {
	/** @type {Array<() => void>} */
	const cleanups = [];
	/** @type {Array<() => void>} */
	const overflowUpdaters = [];
	const resizeObserver =
		typeof ResizeObserver !== 'undefined'
			? new ResizeObserver(() => {
					overflowUpdaters.forEach((fn) => fn());
				})
			: null;

	const tables = Array.from(container.querySelectorAll('table'));
	const wrapSelector = `.${wrapClass.trim().split(/\s+/)[0]}`;

	tables.forEach((table, index) => {
		if (table.dataset.learnEnhanced === 'true' || table.closest(wrapSelector)) return;
		table.dataset.learnEnhanced = 'true';

		const regionLabel = getRegionLabel
			? getRegionLabel(table, index, tables.length)
			: tables.length > 1
				? `Scrollable table ${index + 1}`
				: 'Scrollable table';

		const wrap = document.createElement('div');
		wrap.className = wrapClass;
		wrap.dataset.overflowing = 'false';
		wrap.dataset.canScrollRight = 'false';

		const cue = document.createElement('div');
		cue.className = cueClass;
		cue.setAttribute('aria-hidden', 'true');
		cue.textContent = DEFAULT_SCROLL_RIGHT_CUE;

		const scrollBox = document.createElement('div');
		scrollBox.className = scrollClass;

		table.parentNode?.insertBefore(wrap, table);
		scrollBox.appendChild(table);
		wrap.append(cue, scrollBox);

		const updateTableOverflow = () => {
			syncTableOverflowDom({ wrap, scrollBox, cue, regionLabel });
		};

		scrollBox.addEventListener('scroll', updateTableOverflow, { passive: true });
		overflowUpdaters.push(updateTableOverflow);
		resizeObserver?.observe(scrollBox);
		resizeObserver?.observe(table);
		updateTableOverflow();

		cleanups.push(() => {
			scrollBox.removeEventListener('scroll', updateTableOverflow);
		});
	});

	const handleWindowResize = () => {
		overflowUpdaters.forEach((fn) => fn());
	};
	if (overflowUpdaters.length && typeof window !== 'undefined') {
		window.addEventListener('resize', handleWindowResize, { passive: true });
		cleanups.push(() => window.removeEventListener('resize', handleWindowResize));
	}
	if (resizeObserver) {
		cleanups.push(() => resizeObserver.disconnect());
	}

	return () => {
		cleanups.forEach((fn) => fn());
	};
}
