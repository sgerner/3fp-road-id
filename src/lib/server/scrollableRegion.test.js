import assert from 'node:assert/strict';
import test from 'node:test';
import {
	enhanceScrollableRegions,
	scrollableProseRegions,
	scrollableRegion,
	syncScrollableRegion
} from '../client/scrollableRegion.js';

/**
 * Creates a lightweight fake HTMLElement for unit-testing DOM attribute toggling without a browser.
 *
 * @param {{ scrollWidth: number, clientWidth: number, scrollLeft?: number, tagName?: string, firstElementChild?: any }} metrics
 */
function createMockElement({
	scrollWidth,
	clientWidth,
	scrollLeft = 0,
	tagName = 'DIV',
	firstElementChild = null
}) {
	/** @type {Map<string, string>} */
	const attrs = new Map();
	/** @type {Map<string, Set<Function>>} */
	const listeners = new Map();
	/** @type {Record<string, string>} */
	const dataset = {};

	return {
		tagName,
		scrollWidth,
		clientWidth,
		scrollLeft,
		firstElementChild,
		dataset,
		/** @param {string} name @param {string} value */
		setAttribute(name, value) {
			attrs.set(name, String(value));
		},
		/** @param {string} name */
		getAttribute(name) {
			return attrs.has(name) ? (attrs.get(name) ?? null) : null;
		},
		/** @param {string} name */
		removeAttribute(name) {
			attrs.delete(name);
		},
		/** @param {string} type @param {Function} handler */
		addEventListener(type, handler) {
			if (!listeners.has(type)) listeners.set(type, new Set());
			listeners.get(type)?.add(handler);
		},
		/** @param {string} type @param {Function} handler */
		removeEventListener(type, handler) {
			listeners.get(type)?.delete(handler);
		},
		/** @param {string} type */
		dispatch(type) {
			for (const handler of listeners.get(type) ?? []) {
				handler();
			}
		},
		listenerCount(type) {
			return listeners.get(type)?.size ?? 0;
		}
	};
}

test('syncScrollableRegion sets region attributes only when scrollWidth > clientWidth + 1', () => {
	const el = createMockElement({ scrollWidth: 480, clientWidth: 320 });
	/** @type {any[]} */
	const states = [];

	const overflowing = syncScrollableRegion(/** @type {any} */ (el), {
		label: 'Road scene: Room to pass?',
		onChange: (state) => states.push(state)
	});

	assert.deepEqual(overflowing, {
		isOverflowing: true,
		atEnd: false,
		canScrollRight: true
	});
	assert.equal(el.dataset.overflowing, 'true');
	assert.equal(el.getAttribute('tabindex'), '0');
	assert.equal(el.getAttribute('role'), 'region');
	assert.equal(el.getAttribute('aria-label'), 'Road scene: Room to pass?');
	assert.equal(states.length, 1);

	// Scroll to right edge: still overflowing, but atEnd becomes true
	el.scrollLeft = 160;
	const scrolledEnd = syncScrollableRegion(/** @type {any} */ (el), {
		label: 'Road scene: Room to pass?'
	});
	assert.deepEqual(scrolledEnd, {
		isOverflowing: true,
		atEnd: true,
		canScrollRight: false
	});
	assert.equal(el.getAttribute('tabindex'), '0');

	// Content fits within 1px tolerance: attributes removed
	el.scrollWidth = 321;
	el.clientWidth = 320;
	el.scrollLeft = 0;
	const fitting = syncScrollableRegion(/** @type {any} */ (el), {
		label: 'Road scene: Room to pass?'
	});
	assert.deepEqual(fitting, {
		isOverflowing: false,
		atEnd: true,
		canScrollRight: false
	});
	assert.equal(el.dataset.overflowing, 'false');
	assert.equal(el.getAttribute('tabindex'), null);
	assert.equal(el.getAttribute('role'), null);
	assert.equal(el.getAttribute('aria-label'), null);
});

test('scrollableRegion action supports dynamic label updates, scroll/resize listeners, and cleanup', () => {
	const prevResizeObserver = globalThis.ResizeObserver;
	/** @type {Array<{ observed: any[], disconnected: boolean, trigger: () => void }>} */
	const observers = [];

	class MockResizeObserver {
		/** @param {() => void} cb */
		constructor(cb) {
			/** @type {{ observed: any[], disconnected: boolean, trigger: () => void }} */
			this.record = { observed: [], disconnected: false, trigger: cb };
			observers.push(this.record);
		}
		/** @param {any} target */
		observe(target) {
			this.record.observed.push(target);
		}
		disconnect() {
			this.record.disconnected = true;
		}
	}

	globalThis.ResizeObserver = /** @type {any} */ (MockResizeObserver);

	try {
		const child = { tagName: 'SVG' };
		const el = createMockElement({
			scrollWidth: 600,
			clientWidth: 320,
			firstElementChild: child
		});
		let latestState = null;

		const action = scrollableRegion(/** @type {any} */ (el), {
			label: 'Road scene: Before the door opens',
			onChange: (state) => {
				latestState = state;
			}
		});

		assert.equal(el.getAttribute('tabindex'), '0');
		assert.equal(el.getAttribute('role'), 'region');
		assert.equal(el.getAttribute('aria-label'), 'Road scene: Before the door opens');
		assert.deepEqual(latestState, { isOverflowing: true, atEnd: false, canScrollRight: true });
		assert.equal(observers.length, 1);
		assert.deepEqual(observers[0].observed, [el, child]);

		// Dynamic label update
		action.update({
			label: 'Road scene: Before the turn',
			onChange: (state) => {
				latestState = state;
			}
		});
		assert.equal(el.getAttribute('aria-label'), 'Road scene: Before the turn');

		// ResizeObserver callback reflects non-overflowing desktop width
		el.clientWidth = 700;
		observers[0].trigger();
		assert.equal(el.dataset.overflowing, 'false');
		assert.equal(el.getAttribute('tabindex'), null);
		assert.equal(el.getAttribute('role'), null);
		assert.equal(el.getAttribute('aria-label'), null);

		// Cleanup removes scroll listener and disconnects ResizeObserver
		action.destroy();
		assert.equal(el.listenerCount('scroll'), 0);
		assert.equal(observers[0].disconnected, true);
	} finally {
		globalThis.ResizeObserver = prevResizeObserver;
	}
});

test('enhanceScrollableRegions and scrollableProseRegions enhance matching HTMLElements and clean up', () => {
	const prevHTMLElement = globalThis.HTMLElement;
	class MockHTMLElement {
		/** @param {{ scrollWidth: number, clientWidth: number, tagName: string }} opts */
		constructor(opts) {
			Object.assign(this, createMockElement(opts));
		}
	}
	globalThis.HTMLElement = /** @type {any} */ (MockHTMLElement);

	try {
		const pre = new MockHTMLElement({ scrollWidth: 540, clientWidth: 300, tagName: 'PRE' });
		const table = new MockHTMLElement({ scrollWidth: 280, clientWidth: 300, tagName: 'TABLE' });
		const container = {
			querySelectorAll(selector) {
				assert.equal(selector, 'pre, table');
				return [pre, table];
			}
		};

		const cleanup = enhanceScrollableRegions(/** @type {any} */ (container), {
			selector: 'pre, table',
			getLabel: (el) => (el.tagName === 'TABLE' ? 'Scrollable table' : 'Scrollable code block')
		});

		assert.equal(/** @type {any} */ (pre).getAttribute('tabindex'), '0');
		assert.equal(/** @type {any} */ (pre).getAttribute('role'), 'region');
		assert.equal(/** @type {any} */ (pre).getAttribute('aria-label'), 'Scrollable code block');
		assert.equal(/** @type {any} */ (table).getAttribute('tabindex'), null);
		assert.equal(/** @type {any} */ (table).dataset.overflowing, 'false');

		cleanup();
		assert.equal(/** @type {any} */ (pre).listenerCount('scroll'), 0);

		const proseAction = scrollableProseRegions(/** @type {any} */ (container), {
			selector: 'pre, table',
			contentKey: '<pre>1</pre>',
			getLabel: () => 'News code block'
		});
		assert.equal(/** @type {any} */ (pre).getAttribute('aria-label'), 'News code block');

		proseAction.update({
			selector: 'pre, table',
			contentKey: '<pre>2</pre>',
			getLabel: () => 'Updated news code block'
		});
		assert.equal(/** @type {any} */ (pre).getAttribute('aria-label'), 'Updated news code block');

		proseAction.destroy();
		assert.equal(/** @type {any} */ (pre).listenerCount('scroll'), 0);
	} finally {
		globalThis.HTMLElement = prevHTMLElement;
	}
});
