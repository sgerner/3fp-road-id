import assert from 'node:assert/strict';
import test from 'node:test';
import * as turnstileModule from './turnstile.js';
import {
	TURNSTILE_COMPACT_BREAKPOINT_PX,
	TURNSTILE_FAILURE_MESSAGE,
	TURNSTILE_TIMEOUT_MS,
	createTurnstileGate,
	loadTurnstile,
	requestTurnstileToken,
	resolveTurnstileSize
} from './turnstile.js';

const TURNSTILE_TEST_SITEKEYS = {
	pass: '1x00000000000000000000AA',
	fail: '2x00000000000000000000AB',
	interactive: '3x00000000000000000000FF'
};

function createFakeCloudflareTurnstile() {
	let nextWidgetId = 1;
	const widgets = new Map();
	const events = [];

	const api = {
		events,
		widgets,
		loadCount: 0,
		render(element, options) {
			const id = `widget-${nextWidgetId++}`;
			widgets.set(id, { element, options, executed: false, removed: false });
			events.push({ type: 'render', id, sitekey: options.sitekey, options });
			return id;
		},
		execute(id) {
			const widget = widgets.get(id);
			assert.ok(widget, `Expected widget ${id} to exist when executed`);
			widget.executed = true;
			events.push({ type: 'execute', id, sitekey: widget.options.sitekey });

			const { sitekey } = widget.options;
			if (sitekey === TURNSTILE_TEST_SITEKEYS.pass) {
				queueMicrotask(() => {
					if (!widgets.has(id)) return;
					widget.options.callback?.(`XXXX.DUMMY.TOKEN.${id}`);
				});
				return;
			}
			if (sitekey === TURNSTILE_TEST_SITEKEYS.fail) {
				queueMicrotask(() => {
					if (!widgets.has(id)) return;
					widget.options['error-callback']?.('600010');
				});
				return;
			}
			if (sitekey === TURNSTILE_TEST_SITEKEYS.interactive) {
				queueMicrotask(() => {
					if (!widgets.has(id)) return;
					widget.options['before-interactive-callback']?.();
				});
			}
		},
		completeInteractive(id, token = `XXXX.INTERACTIVE.TOKEN.${id}`) {
			const widget = widgets.get(id);
			assert.ok(widget, `Expected interactive widget ${id} to still be mounted`);
			widget.options['after-interactive-callback']?.();
			widget.options.callback?.(token);
		},
		remove(id) {
			const widget = widgets.get(id);
			if (widget) {
				widget.removed = true;
				widgets.delete(id);
			}
			events.push({ type: 'remove', id });
		}
	};

	const loadTurnstileImpl = async () => {
		api.loadCount += 1;
		return api;
	};

	return { api, loadTurnstileImpl };
}

test('retires legacy eager-mount helpers and enforces a 120-second default timeout', () => {
	assert.equal(TURNSTILE_TIMEOUT_MS, 120_000);
	assert.equal('renderTurnstile' in turnstileModule, false);
	assert.equal('executeTurnstile' in turnstileModule, false);
	assert.equal('resetTurnstile' in turnstileModule, false);
});

test('asynchronous request flows issue fresh tokens, show interactive prompts, and recover from failures with Cloudflare test sitekeys', async () => {
	const { api, loadTurnstileImpl } = createFakeCloudflareTurnstile();
	const slotElement = { isConnected: true };
	let currentSitekey = TURNSTILE_TEST_SITEKEYS.fail;
	const stateSnapshots = [];

	const gate = createTurnstileGate({
		isEnabled: () => true,
		getSiteKey: () => currentSitekey,
		prepareElement: async () => slotElement,
		requestTokenImpl: (el, key, opts) =>
			requestTurnstileToken(el, key, { ...opts, loadTurnstileImpl }),
		onStateChange: (snapshot) => stateSnapshots.push({ ...snapshot })
	});

	// 1. Local validation / honeypot failures short-circuit before loading or mounting Turnstile.
	let sentPayloads = [];
	const invalidAttempt = await gate.submit({
		validate: () => false,
		onSubmit: async (token) => sentPayloads.push(token)
	});
	assert.equal(invalidAttempt.ok, false);
	assert.equal(invalidAttempt.invalid, true);
	assert.equal(api.loadCount, 0);
	assert.equal(api.events.length, 0);
	assert.equal(sentPayloads.length, 0);

	// 2. Fail test sitekey (2x00000000000000000000AB) cleans up widget and announces accessible failure.
	const failedAttempt = await gate.submit({
		validate: () => true,
		onSubmit: async (token) => sentPayloads.push(token)
	});
	assert.equal(failedAttempt.ok, false);
	assert.equal(gate.state.error, TURNSTILE_FAILURE_MESSAGE);
	assert.equal(gate.state.busy, false);
	assert.equal(api.widgets.size, 0);
	assert.equal(sentPayloads.length, 0);
	assert.equal(api.events[0].options.size, 'flexible');
	assert.equal(api.events[0].options.execution, 'execute');
	assert.equal(api.events[0].options.appearance, 'interaction-only');
	assert.equal(api.events[0].options.retry, 'never');

	// 3. Interactive test sitekey (3x00000000000000000000FF) surfaces interactive state, blocks concurrent submits, and cleans up on completion.
	currentSitekey = TURNSTILE_TEST_SITEKEYS.interactive;
	const interactivePromise = gate.submit({
		validate: () => true,
		onSubmit: async (token) => {
			sentPayloads.push(token);
		}
	});

	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(gate.state.verifying, true);
	assert.equal(gate.state.interactive, true);
	assert.equal(gate.state.error, '');
	assert.equal(api.widgets.size, 1);

	const duplicateAttempt = await gate.submit({
		validate: () => true,
		onSubmit: async (token) => sentPayloads.push(token)
	});
	assert.equal(duplicateAttempt.ok, false);
	assert.equal(duplicateAttempt.duplicate, true);

	const [activeWidgetId] = api.widgets.keys();
	api.completeInteractive(activeWidgetId);

	const interactiveResult = await interactivePromise;
	assert.equal(interactiveResult.ok, true);
	assert.match(interactiveResult.token, /^XXXX\.INTERACTIVE\.TOKEN\./);
	assert.equal(api.widgets.size, 0);
	assert.equal(gate.state.busy, false);
	assert.equal(gate.state.interactive, false);

	// 4. Pass test sitekey (1x00000000000000000000AA) issues a fresh distinct token per submit.
	currentSitekey = TURNSTILE_TEST_SITEKEYS.pass;
	const passOne = await gate.submit({
		validate: () => true,
		onSubmit: async (token) => sentPayloads.push(token)
	});
	const passTwo = await gate.submit({
		validate: () => true,
		onSubmit: async (token) => sentPayloads.push(token)
	});
	assert.equal(passOne.ok, true);
	assert.equal(passTwo.ok, true);
	assert.notEqual(passOne.token, passTwo.token);
	assert.equal(sentPayloads.length, 3);
	assert.equal(api.widgets.size, 0);
});

test('standard SvelteKit enhance form actions attach fresh tokens, cancel on failure, and block duplicate submits', async () => {
	const { api, loadTurnstileImpl } = createFakeCloudflareTurnstile();
	const slotElement = { isConnected: true };
	let currentSitekey = TURNSTILE_TEST_SITEKEYS.fail;

	const gate = createTurnstileGate({
		isEnabled: () => true,
		getSiteKey: () => currentSitekey,
		prepareElement: async () => slotElement,
		requestTokenImpl: (el, key, opts) =>
			requestTurnstileToken(el, key, { ...opts, loadTurnstileImpl })
	});

	const handler = gate.enhance({
		fieldName: 'turnstileToken',
		validate: ({ formData }) => Boolean(formData.get('opportunityIds'))
	});

	// Missing local required selection cancels before Turnstile executes.
	let cancelled = false;
	const missingRoleData = new FormData();
	const missingResult = await handler({
		formData: missingRoleData,
		cancel: () => {
			cancelled = true;
		}
	});
	assert.equal(cancelled, true);
	assert.equal(missingResult, undefined);
	assert.equal(api.loadCount, 0);

	// Fail test sitekey cancels submission and sets error.
	cancelled = false;
	const failFormData = new FormData();
	failFormData.set('opportunityIds', 'role-1');
	const failCallback = await handler({
		formData: failFormData,
		cancel: () => {
			cancelled = true;
		}
	});
	assert.equal(cancelled, true);
	assert.equal(failCallback, undefined);
	assert.equal(gate.state.error, TURNSTILE_FAILURE_MESSAGE);
	assert.equal(api.widgets.size, 0);

	// Pass test sitekey attaches token, blocks concurrent submit while action POST is in flight, then unlocks after update().
	currentSitekey = TURNSTILE_TEST_SITEKEYS.pass;
	cancelled = false;
	const validFormData = new FormData();
	validFormData.set('opportunityIds', 'role-1');
	const postSubmitCallback = await handler({
		formData: validFormData,
		cancel: () => {
			cancelled = true;
		}
	});
	assert.equal(cancelled, false);
	assert.equal(typeof postSubmitCallback, 'function');
	assert.match(String(validFormData.get('turnstileToken')), /^XXXX\.DUMMY\.TOKEN\./);
	assert.equal(gate.state.busy, true);

	let duplicateCancelled = false;
	await handler({
		formData: new FormData(),
		cancel: () => {
			duplicateCancelled = true;
		}
	});
	assert.equal(duplicateCancelled, true);

	let updatedWithReset = null;
	if (!postSubmitCallback) throw new Error('Expected postSubmitCallback');
	await postSubmitCallback({
		update: async (opts) => {
			updatedWithReset = opts?.reset;
		}
	});
	assert.equal(updatedWithReset, false);
	assert.equal(gate.state.busy, false);
});

test('timeout and disabled Turnstile environments clean up widgets and bypass challenges cleanly', async () => {
	// 1. Timeout resolves null, removes widget, and announces failure.
	const { api, loadTurnstileImpl } = createFakeCloudflareTurnstile();
	const slotElement = { isConnected: true };

	const timeoutGate = createTurnstileGate({
		isEnabled: () => true,
		getSiteKey: () => TURNSTILE_TEST_SITEKEYS.interactive,
		prepareElement: async () => slotElement,
		getTimeoutMs: () => 25,
		requestTokenImpl: (el, key, opts) =>
			requestTurnstileToken(el, key, { ...opts, loadTurnstileImpl })
	});

	const timedOut = await timeoutGate.requestToken();
	assert.equal(timedOut.ok, false);
	assert.equal(timeoutGate.state.error, TURNSTILE_FAILURE_MESSAGE);
	assert.equal(api.widgets.size, 0);

	// 2. Disabled Turnstile bypasses without loading Cloudflare script.
	const { api: disabledApi, loadTurnstileImpl: disabledLoad } = createFakeCloudflareTurnstile();
	const disabledGate = createTurnstileGate({
		isEnabled: () => false,
		getSiteKey: () => TURNSTILE_TEST_SITEKEYS.pass,
		prepareElement: async () => slotElement,
		requestTokenImpl: (el, key, opts) =>
			requestTurnstileToken(el, key, { ...opts, loadTurnstileImpl: disabledLoad })
	});

	let submittedToken = null;
	const bypassed = await disabledGate.submit({
		validate: () => true,
		onSubmit: async (token) => {
			submittedToken = token;
		}
	});
	assert.equal(bypassed.ok, true);
	assert.equal(submittedToken, '');
	assert.equal(disabledApi.loadCount, 0);
});

test('selects compact widget below 300px, preserves flexible at >=300px or unmeasured mocks, and stamps data-turnstile-size', async () => {
	assert.equal(TURNSTILE_COMPACT_BREAKPOINT_PX, 300);

	// Direct width measurement boundaries
	assert.equal(resolveTurnstileSize(null), 'flexible');
	assert.equal(resolveTurnstileSize({ isConnected: true }), 'flexible');
	assert.equal(
		resolveTurnstileSize({ isConnected: true, getBoundingClientRect: () => ({ width: 0 }) }),
		'flexible'
	);
	assert.equal(
		resolveTurnstileSize({ isConnected: true, getBoundingClientRect: () => ({ width: 214 }) }),
		'compact'
	);
	assert.equal(
		resolveTurnstileSize({ isConnected: true, getBoundingClientRect: () => ({ width: 299.5 }) }),
		'compact'
	);
	assert.equal(resolveTurnstileSize({ isConnected: true, clientWidth: 272 }), 'compact');
	assert.equal(resolveTurnstileSize({ isConnected: true, offsetWidth: 286 }), 'compact');
	assert.equal(
		resolveTurnstileSize({ isConnected: true, getBoundingClientRect: () => ({ width: 300 }) }),
		'flexible'
	);
	assert.equal(
		resolveTurnstileSize({ isConnected: true, getBoundingClientRect: () => ({ width: 327 }) }),
		'flexible'
	);

	// End-to-end gate + requestTurnstileToken size selection and attribute stamping
	const { api, loadTurnstileImpl } = createFakeCloudflareTurnstile();
	let currentWidth = 269;
	/** @type {Record<string, string>} */
	const attrs = {};
	const measuredSlot = {
		isConnected: true,
		getBoundingClientRect: () => ({ width: currentWidth }),
		setAttribute(/** @type {string} */ key, /** @type {string} */ value) {
			attrs[key] = value;
		}
	};
	/** @type {Array<{ verifying: boolean, interactive: boolean, size: string }>} */
	const observedStates = [];

	const gate = createTurnstileGate({
		isEnabled: () => true,
		getSiteKey: () => TURNSTILE_TEST_SITEKEYS.interactive,
		prepareElement: async () => measuredSlot,
		getTimeoutMs: () => 500,
		requestTokenImpl: (el, key, opts) =>
			requestTurnstileToken(el, key, { ...opts, loadTurnstileImpl }),
		onStateChange: (snapshot) => {
			observedStates.push({
				verifying: snapshot.verifying,
				interactive: snapshot.interactive,
				size: snapshot.size
			});
		}
	});

	// Narrow slot (269px < 300px) renders size: 'compact' and keeps size through interactive state
	const narrowPromise = gate.requestToken();
	await new Promise((resolve) => setTimeout(resolve, 10));
	const renderEventsAfterNarrow = api.events.filter((event) => event.type === 'render');
	assert.equal(renderEventsAfterNarrow.at(-1)?.options.size, 'compact');
	assert.equal(attrs['data-turnstile-size'], 'compact');
	assert.equal(gate.state.size, 'compact');
	assert.equal(gate.state.interactive, true);

	const [narrowWidgetId] = api.widgets.keys();
	api.completeInteractive(narrowWidgetId);
	const narrowResult = await narrowPromise;
	assert.equal(narrowResult.ok, true);
	assert.equal(gate.state.size, '');

	// Wide slot (327px >= 300px) renders size: 'flexible'
	currentWidth = 327;
	const widePromise = gate.requestToken();
	await new Promise((resolve) => setTimeout(resolve, 10));
	const renderEventsAfterWide = api.events.filter((event) => event.type === 'render');
	assert.equal(renderEventsAfterWide.at(-1)?.options.size, 'flexible');
	assert.equal(attrs['data-turnstile-size'], 'flexible');
	assert.equal(gate.state.size, 'flexible');

	const [wideWidgetId] = api.widgets.keys();
	api.completeInteractive(wideWidgetId);
	const wideResult = await widePromise;
	assert.equal(wideResult.ok, true);
	assert.equal(gate.state.size, '');
	assert.ok(observedStates.some((entry) => entry.interactive && entry.size === 'compact'));
});

function createTurnstileDomStub() {
	/** @type {any[]} */
	const createdScripts = [];
	/** @type {any[]} */
	const headChildren = [];

	/**
	 * @param {string} [tagName]
	 */
	function createScriptNode(tagName = 'script') {
		/** @type {{ load: Array<{ fn: (event?: any) => void, once: boolean }>, error: Array<{ fn: (event?: any) => void, once: boolean }> }} */
		const listeners = { load: [], error: [] };
		/** @type {any} */
		const node = {
			tagName: String(tagName).toLowerCase(),
			src: '',
			async: false,
			defer: false,
			/** @type {Record<string, string>} */
			dataset: {},
			/** @type {any} */
			parentNode: null,
			/** @type {((event?: any) => void) | null} */
			onload: null,
			/** @type {((event?: any) => void) | null} */
			onerror: null,
			/**
			 * @param {'load' | 'error'} type
			 * @param {(event?: any) => void} fn
			 * @param {{ once?: boolean }} [options]
			 */
			addEventListener(type, fn, options = {}) {
				listeners[type]?.push({ fn, once: Boolean(options?.once) });
			},
			/**
			 * @param {'load' | 'error'} type
			 * @param {(event?: any) => void} fn
			 */
			removeEventListener(type, fn) {
				if (!listeners[type]) return;
				listeners[type] = listeners[type].filter((entry) => entry.fn !== fn);
			},
			remove() {
				if (node.parentNode && typeof node.parentNode.removeChild === 'function') {
					node.parentNode.removeChild(node);
				}
			},
			dispatchLoad(event = { type: 'load' }) {
				node.onload?.(event);
				const current = [...listeners.load];
				listeners.load = current.filter((entry) => !entry.once);
				for (const entry of current) {
					entry.fn(event);
				}
			},
			dispatchError(event = new Error('Script load failed')) {
				node.onerror?.(event);
				const current = [...listeners.error];
				listeners.error = current.filter((entry) => !entry.once);
				for (const entry of current) {
					entry.fn(event);
				}
			}
		};
		return node;
	}

	const head = {
		children: headChildren,
		appendChild(/** @type {any} */ node) {
			node.parentNode = head;
			headChildren.push(node);
			return node;
		},
		removeChild(/** @type {any} */ node) {
			const idx = headChildren.indexOf(node);
			if (idx !== -1) {
				headChildren.splice(idx, 1);
			}
			node.parentNode = null;
			return node;
		}
	};

	const fakeDocument = {
		head,
		createElement(/** @type {string} */ tagName) {
			const node = createScriptNode(tagName);
			createdScripts.push(node);
			return node;
		},
		querySelector(/** @type {string} */ selector) {
			if (selector === 'script[data-turnstile]') {
				return (
					headChildren.find(
						(node) => node.tagName === 'script' && node.dataset?.turnstile !== undefined
					) ?? null
				);
			}
			return null;
		}
	};

	/** @type {Record<string, any>} */
	const fakeWindow = {};

	return {
		fakeWindow,
		fakeDocument,
		head,
		createdScripts,
		createScriptNode
	};
}

/**
 * @param {(env: ReturnType<typeof createTurnstileDomStub>) => Promise<void>} fn
 */
async function withTurnstileDomStub(fn) {
	const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
	const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document');
	const prevWindow = globalThis.window;
	const prevDocument = globalThis.document;
	const prevConsoleError = console.error;
	const env = createTurnstileDomStub();

	globalThis.window = /** @type {any} */ (env.fakeWindow);
	globalThis.document = /** @type {any} */ (env.fakeDocument);
	console.error = () => {};

	try {
		await fn(env);
	} finally {
		console.error = prevConsoleError;
		if (hadWindow) {
			globalThis.window = prevWindow;
		} else {
			delete (/** @type {any} */ (globalThis).window);
		}
		if (hadDocument) {
			globalThis.document = prevDocument;
		} else {
			delete (/** @type {any} */ (globalThis).document);
		}
	}
}

test('loadTurnstile removes failed or stale script nodes, retries with a fresh script, and deduplicates concurrent loads', async () => {
	// 1. Script onerror removes failed script tag and allows a fresh retry to succeed.
	await withTurnstileDomStub(async ({ fakeWindow, head, createdScripts }) => {
		const firstAttempt = loadTurnstile();
		assert.equal(createdScripts.length, 1);
		assert.equal(head.children.length, 1);
		assert.equal(createdScripts[0].dataset.turnstile, 'true');
		assert.equal(createdScripts[0].dataset.turnstileLoading, 'true');

		createdScripts[0].dispatchError(new Error('network error'));
		assert.equal(await firstAttempt, null);
		assert.equal(head.children.length, 0);
		assert.equal(createdScripts[0].dataset.turnstileLoading, undefined);

		const { api } = createFakeCloudflareTurnstile();
		const retryAttempt = loadTurnstile();
		assert.equal(createdScripts.length, 2);
		assert.equal(head.children.length, 1);
		assert.equal(head.children[0], createdScripts[1]);

		fakeWindow.turnstile = api;
		createdScripts[1].dispatchLoad();
		assert.equal(await retryAttempt, api);
		assert.equal(createdScripts[1].dataset.turnstileLoading, undefined);
		assert.equal(head.children.length, 1);
	});

	// 2. Script onload without setting window.turnstile removes script node, returns null, and allows fresh retry.
	await withTurnstileDomStub(async ({ fakeWindow, head, createdScripts }) => {
		const missingGlobalAttempt = loadTurnstile();
		assert.equal(createdScripts.length, 1);
		assert.equal(head.children.length, 1);

		createdScripts[0].dispatchLoad();
		assert.equal(await missingGlobalAttempt, null);
		assert.equal(head.children.length, 0);

		const { api } = createFakeCloudflareTurnstile();
		const retryAttempt = loadTurnstile();
		assert.equal(createdScripts.length, 2);
		assert.equal(head.children.length, 1);

		fakeWindow.turnstile = api;
		createdScripts[1].dispatchLoad();
		assert.equal(await retryAttempt, api);
	});

	// 3. Stale script[data-turnstile] node without window.turnstile or active loading marker is removed before appending a fresh script.
	await withTurnstileDomStub(async ({ fakeWindow, head, createdScripts, createScriptNode }) => {
		const staleScript = createScriptNode('script');
		staleScript.dataset.turnstile = 'true';
		head.appendChild(staleScript);
		assert.equal(head.children.length, 1);

		const { api } = createFakeCloudflareTurnstile();
		const attempt = loadTurnstile();
		assert.equal(createdScripts.length, 1);
		assert.equal(head.children.length, 1);
		assert.equal(head.children[0], createdScripts[0]);
		assert.equal(head.children.includes(staleScript), false);

		fakeWindow.turnstile = api;
		createdScripts[0].dispatchLoad();
		assert.equal(await attempt, api);
	});

	// 4. Concurrent loadTurnstile calls share one in-flight loadPromise and mount only one script tag.
	await withTurnstileDomStub(async ({ fakeWindow, head, createdScripts }) => {
		const { api } = createFakeCloudflareTurnstile();
		const p1 = loadTurnstile();
		const p2 = loadTurnstile();
		assert.equal(createdScripts.length, 1);
		assert.equal(head.children.length, 1);

		fakeWindow.turnstile = api;
		createdScripts[0].dispatchLoad();
		const [res1, res2] = await Promise.all([p1, p2]);
		assert.equal(res1, api);
		assert.equal(res2, api);
	});

	// 5. Script load that never settles times out, clears the shared promise, discards the stale script, and retries cleanly.
	await withTurnstileDomStub(async ({ fakeWindow, head, createdScripts }) => {
		const timedOutAttempt = loadTurnstile({ timeoutMs: 25 });
		assert.equal(createdScripts.length, 1);
		assert.equal(head.children.length, 1);
		assert.equal(createdScripts[0].dataset.turnstileLoading, 'true');

		assert.equal(await timedOutAttempt, null);
		assert.equal(head.children.length, 0);
		assert.equal(createdScripts[0].dataset.turnstileLoading, undefined);

		// Late events on the discarded script should be ignored.
		createdScripts[0].dispatchLoad();
		assert.equal(head.children.length, 0);

		const { api } = createFakeCloudflareTurnstile();
		const retryAttempt = loadTurnstile({ timeoutMs: 500 });
		assert.equal(createdScripts.length, 2);
		assert.equal(head.children.length, 1);
		assert.equal(head.children[0], createdScripts[1]);

		fakeWindow.turnstile = api;
		createdScripts[1].dispatchLoad();
		assert.equal(await retryAttempt, api);
		assert.equal(createdScripts[1].dataset.turnstileLoading, undefined);
	});
});

test('requestTurnstileToken enforces abort and timeout bounds during script loading without canceling concurrent callers', async () => {
	// 1. Aborting caller 1 during script load settles caller 1 with null while caller 2 completes on the same in-flight script.
	await withTurnstileDomStub(async ({ fakeWindow, head, createdScripts }) => {
		const { api } = createFakeCloudflareTurnstile();
		const slot1 = { isConnected: true };
		const slot2 = { isConnected: true };
		const controller1 = new AbortController();
		const controller2 = new AbortController();

		const req1 = requestTurnstileToken(slot1, TURNSTILE_TEST_SITEKEYS.pass, {
			signal: controller1.signal,
			timeoutMs: 500
		});
		const req2 = requestTurnstileToken(slot2, TURNSTILE_TEST_SITEKEYS.pass, {
			signal: controller2.signal,
			timeoutMs: 500
		});

		assert.equal(createdScripts.length, 1);
		assert.equal(head.children.length, 1);

		controller1.abort();
		assert.equal(await req1, null);
		assert.equal(head.children.length, 1);
		assert.equal(api.events.length, 0);

		fakeWindow.turnstile = api;
		createdScripts[0].dispatchLoad();
		const token2 = await req2;
		assert.match(String(token2), /^XXXX\.DUMMY\.TOKEN\./);
		assert.equal(api.events.filter((event) => event.type === 'render').length, 1);
		assert.equal(api.widgets.size, 0);
	});

	// 2. Timeout during script load settles with null and never renders a widget if the loader resolves later.
	{
		const { api } = createFakeCloudflareTurnstile();
		/** @type {(value: any) => void} */
		let resolveLateLoad = () => {};
		const lateLoadPromise = new Promise((resolve) => {
			resolveLateLoad = resolve;
		});
		const slot = { isConnected: true };

		const startedAt = Date.now();
		const token = await requestTurnstileToken(slot, TURNSTILE_TEST_SITEKEYS.pass, {
			timeoutMs: 25,
			loadTurnstileImpl: () => lateLoadPromise
		});
		const elapsedMs = Date.now() - startedAt;

		assert.equal(token, null);
		assert.ok(
			elapsedMs < 200,
			`Expected timeout during load to settle promptly, took ${elapsedMs}ms`
		);

		resolveLateLoad(api);
		await new Promise((resolve) => setTimeout(resolve, 15));
		assert.equal(api.events.length, 0);
		assert.equal(api.widgets.size, 0);
	}

	// 3. Remaining timeout budget after script load is applied to widget execution and cleans up the widget.
	{
		const { api } = createFakeCloudflareTurnstile();
		const slot = { isConnected: true };

		const startedAt = Date.now();
		const token = await requestTurnstileToken(slot, TURNSTILE_TEST_SITEKEYS.interactive, {
			timeoutMs: 70,
			loadTurnstileImpl: () =>
				new Promise((resolve) => {
					setTimeout(() => resolve(api), 35);
				})
		});
		const elapsedMs = Date.now() - startedAt;

		assert.equal(token, null);
		assert.ok(
			elapsedMs >= 55 && elapsedMs < 200,
			`Expected total timeout near 70ms, took ${elapsedMs}ms`
		);
		assert.equal(api.widgets.size, 0);
	}

	// 4. createTurnstileGate clears busy/verifying on load timeout and recovers on subsequent retry.
	{
		const { api } = createFakeCloudflareTurnstile();
		const slot = { isConnected: true };
		let hangLoader = true;

		const gate = createTurnstileGate({
			isEnabled: () => true,
			getSiteKey: () => TURNSTILE_TEST_SITEKEYS.pass,
			prepareElement: async () => slot,
			getTimeoutMs: () => 25,
			requestTokenImpl: (el, key, opts) =>
				requestTurnstileToken(el, key, {
					...opts,
					loadTurnstileImpl: () => (hangLoader ? new Promise(() => {}) : Promise.resolve(api))
				})
		});

		const firstResult = await gate.requestToken();
		assert.equal(firstResult.ok, false);
		assert.equal(gate.state.verifying, false);
		assert.equal(gate.state.busy, false);
		assert.equal(gate.state.error, TURNSTILE_FAILURE_MESSAGE);

		hangLoader = false;
		const retryResult = await gate.requestToken();
		assert.equal(retryResult.ok, true);
		assert.match(retryResult.token, /^XXXX\.DUMMY\.TOKEN\./);
		assert.equal(gate.state.verifying, false);
		assert.equal(gate.state.busy, false);
		assert.equal(gate.state.error, '');
	}

	// 5. Defensive retry regression: shared loadTurnstile discards a hung mocked script on timeout and succeeds on retry.
	await withTurnstileDomStub(async ({ fakeWindow, head, createdScripts }) => {
		const { api } = createFakeCloudflareTurnstile();
		const slot = { isConnected: true };

		// First attempt uses a mocked script that never fires load or error and times out.
		const firstToken = await requestTurnstileToken(slot, TURNSTILE_TEST_SITEKEYS.pass, {
			timeoutMs: 25
		});
		assert.equal(firstToken, null);
		assert.equal(createdScripts.length, 1);
		assert.equal(head.children.length, 0);
		assert.equal(createdScripts[0].dataset.turnstileLoading, undefined);

		// Immediate retry mounts a fresh script that loads successfully.
		const retryPromise = requestTurnstileToken(slot, TURNSTILE_TEST_SITEKEYS.pass, {
			timeoutMs: 500
		});
		assert.equal(createdScripts.length, 2);
		assert.equal(head.children.length, 1);
		assert.equal(head.children[0], createdScripts[1]);

		fakeWindow.turnstile = api;
		createdScripts[1].dispatchLoad();
		const retryToken = await retryPromise;
		assert.match(String(retryToken), /^XXXX\.DUMMY\.TOKEN\./);
		assert.equal(api.widgets.size, 0);
	});

	// 6. Concurrent callers with different timeouts extend the shared script deadline instead of discarding it early.
	await withTurnstileDomStub(async ({ fakeWindow, head, createdScripts }) => {
		const { api } = createFakeCloudflareTurnstile();
		const slot1 = { isConnected: true };
		const slot2 = { isConnected: true };

		const shortReq = requestTurnstileToken(slot1, TURNSTILE_TEST_SITEKEYS.pass, {
			timeoutMs: 25
		});
		const longReq = requestTurnstileToken(slot2, TURNSTILE_TEST_SITEKEYS.pass, {
			timeoutMs: 500
		});
		assert.equal(createdScripts.length, 1);
		assert.equal(head.children.length, 1);

		// Short caller times out, while the shared script stays mounted for the longer caller.
		assert.equal(await shortReq, null);
		assert.equal(head.children.length, 1);
		assert.equal(head.children[0], createdScripts[0]);

		fakeWindow.turnstile = api;
		createdScripts[0].dispatchLoad();
		const longToken = await longReq;
		assert.match(String(longToken), /^XXXX\.DUMMY\.TOKEN\./);
		assert.equal(api.widgets.size, 0);
	});
});
