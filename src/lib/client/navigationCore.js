/**
 * Pure SvelteKit 3 client navigation option builders, shallow-navigation guards,
 * and dependency-injected helper factories. Kept free of `$app/*` imports so
 * server/Node test suites can verify option mappings and execution ordering directly.
 */

/**
 * @param {{ reset?: boolean, navigate?: boolean }} [options]
 * @returns {{ reset: boolean, refreshAll: false, navigate?: boolean }}
 */
export function buildDeferredFormUpdateOptions({ reset = false, navigate } = {}) {
	/** @type {{ reset: boolean, refreshAll: false, navigate?: boolean }} */
	const options = {
		reset: Boolean(reset),
		refreshAll: false
	};
	if (typeof navigate === 'boolean') {
		options.navigate = navigate;
	}
	return options;
}

/**
 * @param {Record<string, any>} [state]
 */
export function buildShallowReplaceGotoOptions(state = {}) {
	return {
		state,
		shallow: true,
		replace: true
	};
}

/**
 * @param {{ refreshAll?: boolean, replace?: boolean }} [options]
 */
export function buildClientGotoOptions({ refreshAll = false, replace = false } = {}) {
	return {
		refreshAll: Boolean(refreshAll),
		replace: Boolean(replace)
	};
}

/**
 * @param {string | URL} currentHref
 * @param {string} param
 * @param {string | number | boolean | null | undefined} value
 */
export function buildShallowQueryUrl(currentHref, param, value) {
	const url = new URL(currentHref);
	if (value == null) {
		url.searchParams.delete(param);
	} else {
		url.searchParams.set(param, String(value));
	}
	return url;
}

/**
 * @param {{ shallow?: boolean } | null | undefined} navigation
 */
export function isNonShallowNavigation(navigation) {
	return !navigation?.shallow;
}

/**
 * @internal
 * @param {{
 *   from?: { url?: URL | { origin?: string, pathname?: string, search?: string } | null } | null,
 *   to?: { url?: URL | { origin?: string, pathname?: string, search?: string } | null } | null
 * } | null | undefined} navigation
 * @param {{ ignoreSearch?: boolean }} [options]
 */
export function isSamePathnameNavigation(navigation, { ignoreSearch = false } = {}) {
	const fromUrl = navigation?.from?.url;
	const toUrl = navigation?.to?.url;
	if (!fromUrl || !toUrl) return false;
	if (fromUrl.origin && toUrl.origin && fromUrl.origin !== toUrl.origin) {
		return false;
	}
	if (!fromUrl.pathname || !toUrl.pathname || fromUrl.pathname !== toUrl.pathname) {
		return false;
	}
	if (!ignoreSearch && (fromUrl.search ?? '') !== (toUrl.search ?? '')) {
		return false;
	}
	return true;
}

/**
 * @typedef {{
 *   type?: string;
 *   delta?: number | null;
 *   shallow?: boolean;
 *   willUnload?: boolean;
 *   from?: { url?: URL | { origin?: string; pathname?: string; search?: string } | null } | null;
 *   to?: { url?: URL | { origin?: string; pathname?: string; search?: string; hash?: string } | null } | null;
 *   cancel?: () => void;
 * }} UnsavedBeforeNavigation
 */

/**
 * @param {string | URL | { pathname?: string; search?: string; hash?: string } | null | undefined} target
 * @returns {string | null}
 */
export function resolveNavigationTarget(target) {
	if (typeof target === 'string') {
		const trimmed = target.trim();
		if (!trimmed) return null;
		if (trimmed.startsWith('/') || trimmed.startsWith('?') || trimmed.startsWith('#')) {
			return trimmed;
		}
		try {
			const parsed = new URL(trimmed);
			return `${parsed.pathname}${parsed.search}${parsed.hash}`;
		} catch {
			return null;
		}
	}
	if (!target || typeof target.pathname !== 'string' || !target.pathname) return null;
	return `${target.pathname}${target.search ?? ''}${target.hash ?? ''}`;
}

/**
 * Creates a stateful cancel-and-resume navigation guard so dirty client navigations
 * (links, programmatic `goto`, `popstate` history traversals, and explicit in-route
 * link/query switches) are confirmed through `ConfirmDialog` instead of native browser prompts.
 *
 * @param {{
 *   isDirty: boolean | (() => boolean);
 *   navigate: (target: string) => unknown | Promise<unknown>;
 *   traverseHistory?: (delta: number) => unknown | Promise<unknown>;
 *   onOpenChange?: (open: boolean) => void;
 *   skipSamePathname?: boolean;
 * }} options
 */
export function createUnsavedNavigationGuard({
	isDirty,
	navigate,
	traverseHistory = typeof window === 'undefined' ? undefined : (delta) => window.history.go(delta),
	onOpenChange,
	skipSamePathname = false
}) {
	/**
	 * @type {
	 *   | { kind: 'goto'; target: string; delta: null; onConfirm?: (() => void) | null }
	 *   | { kind: 'history'; target: string | null; delta: number; onConfirm?: (() => void) | null }
	 *   | null
	 * }
	 */
	let pendingNavigation = null;
	/** @type {'goto' | 'history' | null} */
	let bypassMode = null;
	/** @type {number | null} */
	let bypassDelta = null;

	/**
	 * @param {boolean} nextOpen
	 */
	function setOpen(nextOpen) {
		onOpenChange?.(nextOpen);
	}

	function checkDirty() {
		return typeof isDirty === 'function' ? Boolean(isDirty()) : Boolean(isDirty);
	}

	/**
	 * @param {UnsavedBeforeNavigation | null | undefined} navigation
	 * @returns {boolean} True when navigation was intercepted and cancelled.
	 */
	function handleBeforeNavigate(navigation) {
		if (bypassMode === 'goto') {
			bypassMode = null;
			bypassDelta = null;
			return false;
		}
		if (bypassMode === 'history') {
			const expectedDelta = bypassDelta;
			bypassMode = null;
			bypassDelta = null;
			if (
				navigation?.type === 'popstate' &&
				(navigation.delta == null || navigation.delta === expectedDelta)
			) {
				return false;
			}
		}
		if (!checkDirty()) return false;
		if (
			!isNonShallowNavigation(navigation) ||
			navigation?.willUnload ||
			isSamePathnameNavigation(navigation, { ignoreSearch: skipSamePathname })
		) {
			return false;
		}
		const target = resolveNavigationTarget(navigation?.to?.url);
		const isHistoryTraversal =
			navigation?.type === 'popstate' &&
			typeof navigation.delta === 'number' &&
			Number.isInteger(navigation.delta) &&
			navigation.delta !== 0;
		if (!isHistoryTraversal && !target) return false;
		navigation?.cancel?.();
		pendingNavigation = isHistoryTraversal
			? {
					kind: 'history',
					delta: /** @type {number} */ (navigation.delta),
					target,
					onConfirm: null
				}
			: {
					kind: 'goto',
					delta: null,
					target: /** @type {string} */ (target),
					onConfirm: null
				};
		setOpen(true);
		return true;
	}

	/**
	 * Intercepts an explicit link or same-pathname query transition (such as switching drafts)
	 * so confirmation happens once through `ConfirmDialog` and resumes via `navigate(target)`.
	 *
	 * @param {string | URL | { pathname?: string; search?: string; hash?: string } | null | undefined} target
	 * @param {{ cancel?: () => void; onConfirm?: (() => void) | null }} [options]
	 * @returns {boolean} True when the transition was intercepted and cancelled.
	 */
	function requestNavigation(target, { cancel, onConfirm = null } = {}) {
		if (!checkDirty()) return false;
		const resolvedTarget = resolveNavigationTarget(target);
		if (!resolvedTarget) return false;
		cancel?.();
		pendingNavigation = {
			kind: 'goto',
			delta: null,
			target: resolvedTarget,
			onConfirm
		};
		setOpen(true);
		return true;
	}

	function cancelLeave() {
		pendingNavigation = null;
		setOpen(false);
	}

	async function confirmLeave() {
		const pending = pendingNavigation;
		pendingNavigation = null;
		if (!pending) {
			setOpen(false);
			return false;
		}
		if (pending.kind === 'history' && typeof traverseHistory === 'function') {
			bypassMode = 'history';
			bypassDelta = pending.delta;
			try {
				pending.onConfirm?.();
				await traverseHistory(pending.delta);
				return true;
			} catch (error) {
				bypassMode = null;
				bypassDelta = null;
				throw error;
			} finally {
				setOpen(false);
			}
		}
		if (!pending.target) {
			setOpen(false);
			return false;
		}
		bypassMode = 'goto';
		bypassDelta = null;
		try {
			pending.onConfirm?.();
			await navigate(pending.target);
			return true;
		} finally {
			bypassMode = null;
			bypassDelta = null;
			setOpen(false);
		}
	}

	return {
		handleBeforeNavigate,
		requestNavigation,
		cancelLeave,
		confirmLeave,
		getPendingTarget: () => pendingNavigation?.target ?? null
	};
}

/**
 * @param {{
 *   goto: (url: string | URL, opts?: any) => any,
 *   refreshAll: () => any,
 *   getHref?: () => string | null | undefined
 * }} deps
 */
export function createClientNavigationHelpers({
	goto,
	refreshAll,
	getHref = () => globalThis.window?.location?.href
}) {
	if (typeof goto !== 'function' || typeof refreshAll !== 'function') {
		throw new TypeError('createClientNavigationHelpers requires goto and refreshAll functions.');
	}

	function refreshPageData() {
		return refreshAll();
	}

	/**
	 * @param {((options?: { reset?: boolean, refreshAll?: boolean, navigate?: boolean }) => any) | null | undefined} update
	 * @param {{ reset?: boolean, navigate?: boolean }} [options]
	 */
	async function applyFormUpdate(update, { reset = false, navigate } = {}) {
		if (typeof update === 'function') {
			await update(buildDeferredFormUpdateOptions({ reset, navigate }));
		}
	}

	/**
	 * @param {((options?: { reset?: boolean, refreshAll?: boolean, navigate?: boolean }) => any) | null | undefined} update
	 * @param {any} result
	 * @param {{
	 *   reset?: boolean,
	 *   succeeded?: boolean,
	 *   onSuccess?: ((result: any) => any) | null
	 * }} [options]
	 */
	async function completeFormUpdate(
		update,
		result,
		{ reset = false, succeeded = result?.type === 'success', onSuccess } = {}
	) {
		await applyFormUpdate(update, { reset });
		if (!succeeded) return false;
		if (typeof onSuccess === 'function') {
			await onSuccess(result);
		}
		await refreshPageData();
		return true;
	}

	/**
	 * @param {string | URL} url
	 * @param {Record<string, any>} [state]
	 */
	function replaceShallowState(url, state = {}) {
		return goto(url, buildShallowReplaceGotoOptions(state));
	}

	/**
	 * @param {string} param
	 * @param {string | number | boolean | null | undefined} value
	 * @param {{ href?: string | null | undefined, state?: Record<string, any> }} [options]
	 */
	function replaceShallowQueryParam(param, value, { href = getHref(), state = {} } = {}) {
		if (!href) return undefined;
		const url = buildShallowQueryUrl(href, param, value);
		return replaceShallowState(url, state);
	}

	/**
	 * @param {string | URL} url
	 * @param {{ refreshAll?: boolean, replace?: boolean }} [options]
	 */
	function navigateClient(url, { refreshAll: shouldRefreshAll = false, replace = false } = {}) {
		return goto(url, buildClientGotoOptions({ refreshAll: shouldRefreshAll, replace }));
	}

	/**
	 * @param {string | URL} url
	 * @param {{ replace?: boolean }} [options]
	 */
	function navigateAfterMutation(url, { replace = true } = {}) {
		return navigateClient(url, { refreshAll: true, replace });
	}

	/**
	 * @param {string | URL} url
	 */
	function replaceClientLocation(url) {
		return navigateClient(url, { refreshAll: false, replace: true });
	}

	return {
		applyFormUpdate,
		completeFormUpdate,
		navigateAfterMutation,
		navigateClient,
		refreshPageData,
		replaceClientLocation,
		replaceShallowQueryParam,
		replaceShallowState
	};
}
