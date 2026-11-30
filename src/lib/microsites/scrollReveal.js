const REVEAL_SELECTOR = [
	'[data-scroll-reveal]',
	".microsite-page > section:not([data-site-block-type='hero'])",
	'.microsite-page > footer',
	'.microsite-updates-page > section'
].join(', ');

const REVEAL_CLASS = 'microsite-scroll-reveal';
const REVEALED_CLASS = 'is-visible';
const INSTANT_CLASS = 'is-instant';

/**
 * @typedef {Element & { style?: CSSStyleDeclaration }} RevealElement
 */

/**
 * @param {ParentNode} node
 * @returns {RevealElement[]}
 */
function getTargets(node) {
	return /** @type {RevealElement[]} */ (Array.from(node.querySelectorAll(REVEAL_SELECTOR)));
}

/**
 * @param {Element} target
 */
function isIntersectingViewport(target) {
	const docElement = typeof document !== 'undefined' ? document.documentElement : null;
	const viewportHeight = window.innerHeight || docElement?.clientHeight || 0;
	const viewportWidth = window.innerWidth || docElement?.clientWidth || 0;
	if (
		viewportHeight <= 0 ||
		viewportWidth <= 0 ||
		typeof target.getBoundingClientRect !== 'function'
	) {
		return false;
	}
	const rect = target.getBoundingClientRect();
	return (
		rect.bottom > 0 && rect.top < viewportHeight && rect.right > 0 && rect.left < viewportWidth
	);
}

/**
 * Reveals tenant-site content as it approaches the viewport.
 *
 * The action only adds the hidden state in the browser, so server-rendered
 * content remains fully usable if JavaScript is unavailable. It also reveals
 * immediately when reduced motion is requested, IntersectionObserver is
 * unavailable, a target already intersects the initial viewport, or keyboard
 * focus enters a target.
 *
 * @param {HTMLElement} node
 */
export function scrollReveal(node) {
	if (typeof window === 'undefined') return {};

	const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
	/** @type {Set<RevealElement>} */
	const observedTargets = new Set();
	/** @type {Set<RevealElement>} */
	const pendingInitialCheck = new Set();
	/** @type {IntersectionObserver | null} */
	let observer = null;

	/**
	 * @param {RevealElement} target
	 * @param {{ immediate?: boolean }} [options]
	 */
	const reveal = (target, { immediate = false } = {}) => {
		pendingInitialCheck.delete(target);
		if (immediate) {
			target.classList.add(INSTANT_CLASS);
			target.style?.setProperty('--microsite-reveal-delay', '0ms');
		}
		target.classList.add(REVEALED_CLASS);
		observer?.unobserve(target);
	};

	const revealAll = () => {
		for (const target of getTargets(node)) reveal(target, { immediate: true });
	};

	const registerTargets = () => {
		const targets = getTargets(node);
		/** @type {Set<RevealElement>} */
		const initiallyVisible = new Set();
		if (!motionQuery.matches && observer) {
			for (const target of targets) {
				if (!observedTargets.has(target) && isIntersectingViewport(target)) {
					initiallyVisible.add(target);
				}
			}
		}

		for (const [index, target] of targets.entries()) {
			if (observedTargets.has(target)) continue;

			observedTargets.add(target);
			target.classList.add(REVEAL_CLASS);

			if (motionQuery.matches || !observer || initiallyVisible.has(target)) {
				reveal(target, { immediate: true });
			} else {
				target.style?.setProperty(
					'--microsite-reveal-delay',
					`${Math.min((index % 5) * 45, 180)}ms`
				);
				pendingInitialCheck.add(target);
				observer.observe(target);
			}
		}
	};

	if ('IntersectionObserver' in window) {
		observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					const target = /** @type {RevealElement} */ (entry.target);
					const isInitialObservation = pendingInitialCheck.delete(target);
					if (entry.isIntersecting) {
						reveal(target, { immediate: isInitialObservation });
					}
				}
			},
			{ rootMargin: '0px', threshold: 0 }
		);
	}

	registerTargets();

	const mutationObserver =
		'MutationObserver' in window ? new MutationObserver(registerTargets) : null;
	mutationObserver?.observe(node, { childList: true, subtree: true });

	/**
	 * @param {FocusEvent} event
	 */
	const handleFocusIn = (event) => {
		let current =
			typeof Element !== 'undefined'
				? event.target instanceof Element
					? /** @type {RevealElement} */ (event.target)
					: null
				: /** @type {RevealElement | null} */ (event.target);
		while (current && current !== node) {
			if (
				observedTargets.has(current) ||
				current.classList?.contains(REVEAL_CLASS) ||
				current.matches?.(REVEAL_SELECTOR)
			) {
				observedTargets.add(current);
				current.classList?.add(REVEAL_CLASS);
				reveal(current, { immediate: true });
			}
			current = /** @type {RevealElement | null} */ (current.parentElement ?? null);
		}
	};

	if (typeof node.addEventListener === 'function') {
		node.addEventListener('focusin', handleFocusIn);
	}

	const handleMotionPreferenceChange = () => {
		if (motionQuery.matches) revealAll();
		else registerTargets();
	};

	motionQuery.addEventListener('change', handleMotionPreferenceChange);

	return {
		destroy() {
			if (typeof node.removeEventListener === 'function') {
				node.removeEventListener('focusin', handleFocusIn);
			}
			mutationObserver?.disconnect();
			observer?.disconnect();
			motionQuery.removeEventListener('change', handleMotionPreferenceChange);
		}
	};
}
