import { getContext, setContext, untrack } from 'svelte';
import { getContextualModeDefaults } from '#lib/ai/assistantHelpers.js';

const ASSISTANT_CONTEXT_KEY = Symbol('3fp-assistant-context');

/**
 * @typedef {Object} PendingAssistantRequest
 * @property {number} id
 * @property {'page' | 'discover'} mode
 * @property {string} prompt
 * @property {boolean} submit
 * @property {string} learnAction
 * @property {string} topic
 * @property {HTMLElement | null} triggerEl
 */

function createAssistantStore() {
	let pathname = $state('/');
	/** @type {Array<{ token: symbol, getConfig: () => Record<string, any> | null }>} */
	let registrations = $state([]);
	let modePreference = $state(/** @type {'page' | 'discover'} */ ('page'));
	let requestedOpen = $state(false);
	/** @type {PendingAssistantRequest | null} */
	let pendingRequest = $state(null);
	let requestSeq = 0;
	let lastRouteSignature = '';

	const pageConfig = $derived.by(() => {
		const active = registrations.at(-1);
		if (!active || typeof active.getConfig !== 'function') return null;
		const config = active.getConfig();
		if (!config || typeof config !== 'object' || !config.mode || config.mode === 'discover') {
			return null;
		}
		return config;
	});

	const discoverContext = $derived.by(() => {
		const active = registrations.at(-1);
		if (!active || typeof active.getConfig !== 'function') return null;
		const config = active.getConfig();
		if (!config || typeof config !== 'object' || config.mode !== 'discover') {
			return null;
		}
		return config;
	});

	const openRideContext = $derived.by(() => {
		if (!discoverContext?.openRide || typeof discoverContext.openRide !== 'object') {
			return null;
		}
		return discoverContext.openRide;
	});

	const hasPageMode = $derived(Boolean(pageConfig?.mode));

	const activeMode = $derived(
		pageConfig?.mode && modePreference !== 'discover' ? pageConfig.mode : 'discover'
	);

	const pageModeMeta = $derived.by(() => {
		if (!pageConfig?.mode) return null;
		const defaults = getContextualModeDefaults(pageConfig.mode, {
			pathname,
			categorySlug: pageConfig.categorySlug,
			categoryName: pageConfig.categoryName,
			articleTitle: pageConfig.articleTitle,
			topic: pageConfig.topic,
			canAskSavedArticle: pageConfig.canAskSavedArticle
		});
		return {
			...defaults,
			...(pageConfig.tabLabel ? { tabLabel: pageConfig.tabLabel } : {}),
			...(pageConfig.buttonBadge ? { buttonBadge: pageConfig.buttonBadge } : {}),
			...(pageConfig.subtitle ? { subtitle: pageConfig.subtitle } : {}),
			...(pageConfig.placeholder ? { placeholder: pageConfig.placeholder } : {}),
			...(Array.isArray(pageConfig.starterPrompts) && pageConfig.starterPrompts.length
				? { starterPrompts: pageConfig.starterPrompts }
				: {})
		};
	});

	const discoveryModeMeta = $derived(
		getContextualModeDefaults('discover', {
			pathname,
			openRide: openRideContext,
			rideTitle: openRideContext?.title || ''
		})
	);

	const activeModeMeta = $derived(
		activeMode !== 'discover' && pageModeMeta ? pageModeMeta : discoveryModeMeta
	);

	/** @param {() => Record<string, any> | null} getConfig */
	function register(getConfig) {
		const token = Symbol('assistant-route-registration');
		untrack(() => {
			registrations = [...registrations, { token, getConfig }];
			modePreference = 'page';
		});
		return () => {
			untrack(() => {
				registrations = registrations.filter((entry) => entry.token !== token);
			});
		};
	}

	/** @param {string} nextPathname */
	function setPathname(nextPathname) {
		const normalized = String(nextPathname || '/').trim() || '/';
		untrack(() => {
			if (normalized === pathname) return;
			pathname = normalized;
			if (normalized !== lastRouteSignature) {
				lastRouteSignature = normalized;
				modePreference = 'page';
			}
		});
	}

	/** @param {string} preference */
	function selectMode(preference) {
		untrack(() => {
			modePreference = preference === 'discover' ? 'discover' : 'page';
		});
	}

	/** @param {Record<string, any>} [options] */
	function open(options = {}) {
		untrack(() => {
			const targetPreference = options.mode === 'discover' ? 'discover' : 'page';
			modePreference = targetPreference;
			requestedOpen = true;
			pendingRequest = {
				id: ++requestSeq,
				mode: targetPreference,
				prompt: typeof options.prompt === 'string' ? options.prompt : '',
				submit: Boolean(options.submit),
				learnAction: typeof options.learnAction === 'string' ? options.learnAction : '',
				topic: typeof options.topic === 'string' ? options.topic : '',
				triggerEl: options.triggerEl ?? null
			};
		});
	}

	/** @param {number} id */
	function consumePendingRequest(id) {
		untrack(() => {
			if (pendingRequest?.id === id) {
				pendingRequest = null;
			}
		});
	}

	function markClosed() {
		untrack(() => {
			requestedOpen = false;
		});
	}

	return {
		get pathname() {
			return pathname;
		},
		get pageConfig() {
			return pageConfig;
		},
		get discoverContext() {
			return discoverContext;
		},
		get openRideContext() {
			return openRideContext;
		},
		get hasPageMode() {
			return hasPageMode;
		},
		get activeMode() {
			return activeMode;
		},
		get modePreference() {
			return modePreference;
		},
		get pageModeMeta() {
			return pageModeMeta;
		},
		get discoveryModeMeta() {
			return discoveryModeMeta;
		},
		get activeModeMeta() {
			return activeModeMeta;
		},
		get requestedOpen() {
			return requestedOpen;
		},
		get pendingRequest() {
			return pendingRequest;
		},
		register,
		setPathname,
		selectMode,
		open,
		consumePendingRequest,
		markClosed
	};
}

/** @type {ReturnType<typeof createAssistantStore>} */
const FALLBACK_STORE = {
	pathname: '/',
	pageConfig: null,
	discoverContext: null,
	openRideContext: null,
	hasPageMode: false,
	activeMode: 'discover',
	modePreference: 'page',
	pageModeMeta: null,
	discoveryModeMeta: getContextualModeDefaults('discover', { pathname: '/' }),
	activeModeMeta: getContextualModeDefaults('discover', { pathname: '/' }),
	requestedOpen: false,
	pendingRequest: null,
	register: () => () => {},
	setPathname: () => {},
	selectMode: () => {},
	open: () => {},
	consumePendingRequest: () => {},
	markClosed: () => {}
};

export function setAssistantContext() {
	const store = createAssistantStore();
	setContext(ASSISTANT_CONTEXT_KEY, store);
	return store;
}

export function getAssistantContext() {
	return getContext(ASSISTANT_CONTEXT_KEY) ?? FALLBACK_STORE;
}
