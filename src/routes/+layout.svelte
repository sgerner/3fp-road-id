<script>
	import '../app.css';
	/** @type {Record<string, any>} */
	let { children, data } = $props();
	import { Toast } from '@skeletonlabs/skeleton-svelte';
	import { onMount, tick } from 'svelte';
	import { afterNavigate, beforeNavigate } from '$app/navigation';
	import { page } from '$app/state';
	import { toaster } from './toaster-svelte';
	import TurnstileVerification from '#lib/components/security/TurnstileVerification.svelte';
	import { loadThemeStyles } from '#lib/themeLoader';
	import { refreshPageData } from '#lib/client/navigation';
	import { isNonShallowNavigation, navigateAfterMutation } from '#lib/client/navigation';
	import {
		allowServerSessionToken,
		beginServerSessionSignOut,
		createSessionReconciler,
		hasServerSessionMismatch,
		isTransientAuthError,
		onCrossTabSessionSignOut,
		resolveSafeAuthRedirect,
		syncServerSessionWithStatus
	} from '#lib/security/session';
	import {
		clearMembershipAutoJoinHandoff,
		clearMembershipHandoff,
		extractMembershipReturnGroupSlug,
		extractMembershipSlugFromPath,
		hasMembershipAutoJoinParam,
		parseMembershipHandoffParams,
		stashMembershipAutoJoinHandoff,
		stashMembershipContactHandoff
	} from '#lib/groups/membershipHandoff';
	import {
		isSafeInternalPath,
		resolveRegisteredLoginMembershipContact,
		resolveRegisteredLoginReturnPath
	} from '#lib/security/navigation.js';
	import { setAssistantContext } from '#lib/ai/assistantContext.svelte.js';
	import { focusScrollTarget, observeFocusEviction } from '#lib/client/focusTarget.js';
	import { acquireDocumentScrollLock, restoreDialogFocus } from '#lib/components/ui/modalDialog.js';
	import { resolveRootLayoutWrapperMode } from '#lib/microsites/host';
	import { resolveAppShellFallbackTitle } from '#lib/seo';
	import LazyGlobalAssistant from '#lib/components/ai/LazyGlobalAssistant.svelte';
	// Nav icons
	import IconMenu from '@lucide/svelte/icons/menu';
	import IconContact from '@lucide/svelte/icons/contact';
	import IconHome from '@lucide/svelte/icons/house';
	import IconUsers from '@lucide/svelte/icons/users';
	import IconHandHeart from '@lucide/svelte/icons/hand-heart';
	import IconMessageCircle from '@lucide/svelte/icons/message-circle';
	import IconBike from '@lucide/svelte/icons/bike';
	import IconBookOpen from '@lucide/svelte/icons/book-open';
	import IconShoppingBag from '@lucide/svelte/icons/shopping-bag';
	import IconLogOut from '@lucide/svelte/icons/log-out';
	import IconUserCircle2 from '@lucide/svelte/icons/circle-user-round';
	import IconChevronDown from '@lucide/svelte/icons/chevron-down';
	import IconChevronRight from '@lucide/svelte/icons/chevron-right';
	import IconCheck from '@lucide/svelte/icons/check';
	import IconMoon from '@lucide/svelte/icons/moon';
	import IconSun from '@lucide/svelte/icons/sun';
	// Branding / social icons
	import IconHeart from '@lucide/svelte/icons/heart';
	import BrandFacebook from '#lib/icons/BrandFacebook.svelte';
	import BrandInstagram from '#lib/icons/BrandInstagram.svelte';
	import IconMail from '@lucide/svelte/icons/mail';

	const themeStorageKey = '3fp-theme';
	const colorModeStorageKey = '3fp-color-mode';
	const defaultTheme = '3fp';
	const defaultColorMode = 'dark';
	function getInitialLayoutData() {
		return data ?? {};
	}
	const initialLayoutData = getInitialLayoutData();
	const initialUser = initialLayoutData.user ?? null;
	const initialUserProfile = initialLayoutData.userProfile ?? null;
	function normalizeOwnedGroups(value) {
		if (!Array.isArray(value)) return [];
		return value
			.map((group) => ({
				id: group?.id ?? null,
				slug: group?.slug ?? null,
				name: group?.name ?? 'Untitled group',
				is_published: group?.is_published !== false,
				is_owner: group?.is_owner !== false
			}))
			.filter((group) => group.slug);
	}
	const initialOwnedGroups = normalizeOwnedGroups(initialLayoutData.ownedGroups);
	const initialClaimedCodes = Array.isArray(initialLayoutData.claimedCodes)
		? initialLayoutData.claimedCodes.filter(Boolean)
		: [];
	const themeOptions = [
		{ value: '3fp', label: '3FP' },
		{ value: 'mint', label: 'Mint' },
		{ value: 'cerberus', label: 'Cerberus' },
		{ value: 'catppuccin', label: 'Catppuccin' },
		{ value: 'legacy', label: 'Legacy' },
		{ value: 'nouveau', label: 'Nouveau' },
		{ value: 'rose', label: 'Rose' },
		{ value: 'sahara', label: 'Sahara' },
		{ value: 'seafoam', label: 'Seafoam' },
		{ value: 'wintry', label: 'Wintry' }
	];

	let user = $state(initialUser);
	let userProfile = $state(initialUserProfile);
	let claimedCodes = $state(initialClaimedCodes);
	let ownedGroups = $state(initialOwnedGroups);
	/** @type {boolean | null} */
	let profileCanManageSms = $state(null);
	let showLogin = $state(false);
	let headerHeight = $state(73);
	/** @type {any} */
	let loginIntent = $state(null);
	const activeLoginIntent = $derived(
		loginIntent?.sourcePath === page.url.pathname ? loginIntent : null
	);
	let showUserMenu = $state(false);
	let showThemePicker = $state(false);
	let userMenuFocusIndex = $state(0);
	let email = $state('');
	let mobileLoginBusy = $state(false);
	let desktopLoginBusy = $state(false);
	/** @type {any} */
	let mobileLoginTurnstile = $state(null);
	/** @type {any} */
	let desktopLoginTurnstile = $state(null);
	const loading = $derived(mobileLoginBusy || desktopLoginBusy);
	let error = $state('');
	let success = $state('');
	let honeypot = $state('');
	/** @type {any} */
	let loginBtnEl = $state(null);
	/** @type {any} */
	let userMenuBtnEl = $state(null);
	/** @type {any} */
	let userMenuEl = $state(null);
	/** @type {HTMLButtonElement | null} */
	let themePickerBtnEl = $state(null);
	/** @type {HTMLDivElement | null} */
	let themePickerGroupEl = $state(null);
	/** @type {any} */
	let mobileMenuBtnEl = $state(null);
	/** @type {any} */
	let mobileMenuEl = $state(null);
	let showMobileMenu = $state(false);
	/** @type {any} */
	let loginContainerEl = $state(null);
	let theme = $state(defaultTheme);
	let colorMode = $state(defaultColorMode);
	const activeThemeLabel = $derived(
		themeOptions.find((option) => option.value === theme)?.label ?? '3FP'
	);
	/** @type {any} */
	let supabaseClient = null;
	/** @type {any} */
	let authSubscription = null;
	let emailValid = $derived(/^\S+@\S+\.[^\s@]+$/.test(email));
	const isAdmin = $derived(data.isAdmin || userProfile?.admin === true);
	const canManageSms = $derived(
		Boolean(user) &&
			(userProfile?.admin === true ||
				ownedGroups.length > 0 ||
				(profileCanManageSms ?? (data?.user?.id === user?.id && Boolean(data?.canManageSms))))
	);
	const profileImageUrl = $derived(
		userProfile?.avatar_url ??
			user?.user_metadata?.avatar_url ??
			user?.user_metadata?.picture ??
			user?.user_metadata?.image ??
			null
	);
	const profileDisplayName = $derived(
		userProfile?.full_name ?? user?.user_metadata?.full_name ?? user?.email ?? 'Profile'
	);
	const profileInitials = $derived.by(() => {
		const value = String(profileDisplayName || '').trim();
		if (!value) return 'U';
		const parts = value.split(/\s+/).filter(Boolean);
		if (!parts.length) return 'U';
		return parts
			.slice(0, 2)
			.map((part) => part.charAt(0).toUpperCase())
			.join('');
	});
	const visibleClaimedCodes = $derived(claimedCodes.slice(0, 3));
	const myGroupsMenuHref = $derived(
		ownedGroups.length === 1 && ownedGroups[0]?.slug
			? ownedGroups[0].is_published === false
				? `/groups/${ownedGroups[0].slug}/manage`
				: `/groups/${ownedGroups[0].slug}`
			: '/groups/my'
	);
	const myGroupsMenuLabel = $derived(ownedGroups.length === 1 ? 'My Group' : 'My Groups');
	const navigationItems = [
		{ href: '/', label: 'Home', icon: IconHome, match: (pathname) => pathname === '/' },
		{
			href: '/ride',
			label: 'Ride',
			icon: IconBike,
			match: (pathname) => pathname.startsWith('/ride')
		},
		{
			href: '/groups',
			label: 'Groups',
			icon: IconUsers,
			match: (pathname) => pathname.startsWith('/groups')
		},
		{
			href: '/volunteer',
			label: 'Volunteer',
			icon: IconHandHeart,
			match: (pathname) => pathname.startsWith('/volunteer')
		},
		{
			href: '/learn',
			label: 'Learn',
			icon: IconBookOpen,
			match: (pathname) => pathname.startsWith('/learn')
		},
		{
			href: '/get-involved',
			label: 'Get involved',
			icon: IconHeart,
			match: (pathname) => pathname.startsWith('/get-involved')
		},
		{
			href: '/merch',
			label: 'Merch',
			icon: IconShoppingBag,
			match: (pathname) => pathname.startsWith('/merch')
		}
	];

	/** @returns {HTMLElement[]} */
	function getVisibleLoginControls() {
		/** @type {HTMLElement[]} */
		const controls = [];
		for (const el of loginContainerEl?.querySelectorAll(
			'input:not([tabindex="-1"]), button:not(:disabled), a[href], [data-turnstile-interactive="true"]'
		) || []) {
			if (el instanceof HTMLElement && el.getClientRects().length > 0) {
				controls.push(el);
			}
		}
		return controls;
	}

	function focusVisibleLoginDialog() {
		const controls = getVisibleLoginControls();
		if (!controls.length) return;
		const emailInput = controls.find((el) => el instanceof HTMLInputElement && el.type === 'email');
		(emailInput ?? controls[0]).focus();
	}

	$effect(() => {
		if (!showLogin) return;
		const returnFocus = document.activeElement;
		let cancelled = false;
		let wasMobile = window.innerWidth < 768;
		/** @type {(() => void) | null} */
		let releaseScrollLock = null;
		const syncLoginViewportState = () => {
			const isMobile = window.innerWidth < 768;
			if (isMobile) {
				if (!releaseScrollLock) {
					releaseScrollLock = acquireDocumentScrollLock();
				}
			} else if (releaseScrollLock) {
				releaseScrollLock();
				releaseScrollLock = null;
			}
			if (isMobile !== wasMobile) {
				wasMobile = isMobile;
				const active = document.activeElement;
				const activeInsideVisibleDialog =
					active instanceof HTMLElement &&
					Boolean(loginContainerEl?.contains(active)) &&
					active.getClientRects().length > 0;
				if (!activeInsideVisibleDialog) {
					focusVisibleLoginDialog();
				}
			}
		};
		syncLoginViewportState();
		window.addEventListener('resize', syncLoginViewportState);
		void tick().then(() => {
			if (cancelled) return;
			focusVisibleLoginDialog();
		});
		return () => {
			cancelled = true;
			window.removeEventListener('resize', syncLoginViewportState);
			releaseScrollLock?.();
			releaseScrollLock = null;
			if (returnFocus instanceof HTMLElement && returnFocus.isConnected) returnFocus.focus();
		};
	});

	$effect(() => {
		if (!showMobileMenu) return;
		const releaseScrollLock = acquireDocumentScrollLock();
		let cancelled = false;
		void tick().then(() => {
			if (!cancelled) mobileMenuEl?.querySelector('button, select, a')?.focus();
		});
		const onResize = () => {
			if (window.innerWidth >= 768) showMobileMenu = false;
		};
		window.addEventListener('resize', onResize);
		return () => {
			cancelled = true;
			releaseScrollLock();
			window.removeEventListener('resize', onResize);
			restoreDialogFocus(
				mobileMenuBtnEl?.getClientRects().length ? mobileMenuBtnEl : null,
				'#main-content'
			);
		};
	});

	function getUserMenuItems() {
		return Array.from(userMenuEl?.querySelectorAll('[role^="menuitem"]') || []);
	}

	function syncUserMenuTabIndices(targetIndex = userMenuFocusIndex) {
		const items = getUserMenuItems();
		if (!items.length) return -1;
		const nextIndex = ((targetIndex % items.length) + items.length) % items.length;
		userMenuFocusIndex = nextIndex;
		items.forEach((item, idx) => {
			item.setAttribute('tabindex', idx === nextIndex ? '0' : '-1');
		});
		return nextIndex;
	}

	function focusUserMenuItem(targetIndex, shouldScroll = true) {
		const items = getUserMenuItems();
		if (!items.length) return;
		const nextIndex = syncUserMenuTabIndices(targetIndex);
		if (nextIndex === -1) return;
		const activeItem = items[nextIndex];
		activeItem?.focus();
		if (shouldScroll) {
			activeItem?.scrollIntoView({ block: 'nearest' });
		}
	}

	function toggleThemePicker() {
		showThemePicker = !showThemePicker;
		void tick().then(() => {
			if (!showUserMenu || !themePickerBtnEl?.isConnected) return;
			const idx = getUserMenuItems().indexOf(themePickerBtnEl);
			if (idx !== -1) {
				syncUserMenuTabIndices(idx);
			}
		});
	}

	function onUserMenuTriggerKeydown(event) {
		if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
		event.preventDefault();
		event.stopPropagation();
		const targetIndex = event.key === 'ArrowDown' ? 0 : -1;
		userMenuFocusIndex = targetIndex;
		if (showUserMenu) {
			focusUserMenuItem(targetIndex);
		} else {
			showUserMenu = true;
		}
	}

	function onUserMenuFocusIn(event) {
		const item =
			event.target instanceof Element ? event.target.closest('[role^="menuitem"]') : null;
		if (!item) return;
		const idx = getUserMenuItems().indexOf(item);
		if (idx !== -1) {
			syncUserMenuTabIndices(idx);
		}
	}

	$effect(() => {
		if (!showUserMenu) {
			showThemePicker = false;
			return;
		}
		let cancelled = false;
		void tick().then(() => {
			if (cancelled) return;
			focusUserMenuItem(userMenuFocusIndex);
		});
		return () => {
			cancelled = true;
		};
	});

	function onMobileMenuKeydown(event) {
		if (event.key === 'Escape') {
			event.preventDefault();
			showMobileMenu = false;
		}
		if (event.key !== 'Tab') return;
		const controls = mobileMenuEl?.querySelectorAll('a[href], button, select');
		if (!controls?.length) return;
		const first = controls[0];
		const last = controls[controls.length - 1];
		if (event.shiftKey && document.activeElement === first) {
			event.preventDefault();
			last.focus();
		} else if (!event.shiftKey && document.activeElement === last) {
			event.preventDefault();
			first.focus();
		}
	}

	function normalizeTheme(value) {
		return themeOptions.some((option) => option.value === value) ? value : defaultTheme;
	}

	function normalizeColorMode(value) {
		return value === 'light' ? 'light' : defaultColorMode;
	}

	async function loadCurrentProfile(nextUser = user) {
		if (!nextUser?.id) {
			userProfile = null;
			claimedCodes = [];
			profileCanManageSms = false;
			return;
		}
		try {
			const response = await fetch('/api/profile');
			if (!response.ok) {
				userProfile = null;
				claimedCodes = [];
				profileCanManageSms = false;
				return;
			}
			const payload = await response.json().catch(() => ({}));
			userProfile = payload?.profile ?? null;
			claimedCodes = Array.isArray(payload?.claimedCodes)
				? payload.claimedCodes.filter(Boolean)
				: [];
			if (typeof payload?.canManageSms === 'boolean') {
				profileCanManageSms = payload.canManageSms;
			}
		} catch {
			userProfile = null;
			claimedCodes = [];
			profileCanManageSms = false;
		}
	}

	async function loadOwnedGroups(nextUser = user) {
		if (!nextUser?.id) {
			ownedGroups = [];
			return;
		}
		try {
			const membershipQuery = new URLSearchParams({
				select: 'group_id,role',
				user_id: `eq.${nextUser.id}`,
				role: 'in.(owner,admin)'
			});
			const membershipRes = await fetch(`/api/v1/group-members?${membershipQuery.toString()}`);
			if (!membershipRes.ok) {
				ownedGroups = [];
				return;
			}
			const membershipPayload = await membershipRes.json().catch(() => ({}));
			const ownerGroupIds = new Set();
			const groupIds = [];
			const seenGroupIds = new Set();
			for (const row of membershipPayload?.data ?? []) {
				const groupId = row?.group_id;
				if (groupId === null || groupId === undefined) continue;
				const key = String(groupId);
				if (row?.role === 'owner' || row?.role === undefined) {
					ownerGroupIds.add(key);
				}
				if (!seenGroupIds.has(key)) {
					seenGroupIds.add(key);
					groupIds.push(groupId);
				}
			}
			if (!groupIds.length) {
				ownedGroups = [];
				return;
			}
			const groupsQuery = new URLSearchParams({
				select: 'id,slug,name,is_published',
				id: `in.(${groupIds.join(',')})`,
				order: 'name.asc'
			});
			const groupsRes = await fetch(`/api/v1/groups?${groupsQuery.toString()}`);
			if (!groupsRes.ok) {
				ownedGroups = [];
				return;
			}
			const groupsPayload = await groupsRes.json().catch(() => ({}));
			ownedGroups = normalizeOwnedGroups(
				(groupsPayload?.data ?? []).map((row) => ({
					...row,
					is_owner: ownerGroupIds.has(String(row?.id))
				}))
			);
		} catch {
			ownedGroups = [];
		}
	}

	async function getSupabaseClient() {
		if (!supabaseClient) {
			supabaseClient = (await import('#lib/supabaseClient')).supabase;
		}
		return supabaseClient;
	}

	/**
	 * @param {{ access_token?: string | null } | null | undefined} session
	 * @param {{ broadcast?: boolean }} [options]
	 */
	async function syncSessionCookie(session, options = undefined) {
		const result = await syncServerSessionWithStatus(session, undefined, options);
		if (session && !result.ok && result.outcome !== 'skipped') {
			console.warn(
				result.outcome === 'rejected'
					? 'Server rejected authenticated browser session.'
					: 'Unable to sync authenticated session with the server; retaining browser session for retry.'
			);
		}
		return result;
	}

	function clearClientAuthState() {
		user = null;
		userProfile = null;
		claimedCodes = [];
		ownedGroups = [];
		profileCanManageSms = false;
	}

	function hasServerAuthenticatedState() {
		return hasServerSessionMismatch({
			sessionUserId: '__signed_out_probe__',
			layoutUserId: data?.user?.id ?? null,
			pageData: page.data
		})
			? Boolean(
					data?.user?.id ||
					page.data?.currentUser?.id ||
					page.data?.user?.id ||
					page.data?.groupsNavUser?.id ||
					page.data?.volunteerNavUser?.id ||
					page.data?.session_user_id ||
					page.data?.current_user_id
				)
			: false;
	}

	let isLoggingOut = false;
	let isClearingRejectedSession = false;
	let suppressAuthSignOutUntil = 0;
	let signOutEpoch = 0;
	let hasAuthenticatedSinceSignOut = Boolean(initialUser?.id);
	let lastExternalSignOutCompletedAt = 0;
	/** @type {{ userId: string; promise: Promise<void> } | null} */
	let inFlightAuxLoad = null;

	const sessionReconciler = createSessionReconciler({
		syncSessionCookie,
		refreshPageData,
		navigateAfterMutation,
		getCurrentUrl: () => page.url,
		hasMismatch: (sessionUserId) =>
			hasServerSessionMismatch({
				sessionUserId,
				layoutUserId: data?.user?.id ?? null,
				pageData: page.data
			}),
		isSafeInternalPathImpl: isSafeInternalPath,
		onTransientRetry: () => {
			void retryTransientSessionSync(true);
		}
	});

	async function loadAuthenticatedHeaderState(nextUser) {
		const userId = typeof nextUser?.id === 'string' ? nextUser.id.trim() : '';
		if (!userId) {
			clearClientAuthState();
			return;
		}
		const activeAuxLoad = inFlightAuxLoad;
		if (activeAuxLoad && activeAuxLoad.userId === userId) {
			await activeAuxLoad.promise;
			return;
		}
		const promise = Promise.all([loadCurrentProfile(nextUser), loadOwnedGroups(nextUser)]).then(
			() => undefined
		);
		const entry = { userId, promise };
		inFlightAuxLoad = entry;
		try {
			await promise;
		} finally {
			if (inFlightAuxLoad === entry) {
				inFlightAuxLoad = null;
			}
		}
	}

	async function clearRejectedClientSession(client, rejectedToken = '') {
		if (isClearingRejectedSession) return;
		isClearingRejectedSession = true;
		hasAuthenticatedSinceSignOut = false;
		suppressAuthSignOutUntil = Date.now() + 2000;
		beginServerSessionSignOut(rejectedToken);
		sessionReconciler.cancel();
		clearClientAuthState();
		try {
			await client.auth
				.signOut({ scope: 'local' })
				.catch(() => client.auth.signOut().catch(() => {}));
			await syncSessionCookie(null, { broadcast: false });
			if (hasServerAuthenticatedState()) {
				await refreshPageData();
			}
			lastExternalSignOutCompletedAt = Date.now();
		} finally {
			suppressAuthSignOutUntil = Date.now() + 250;
			isClearingRejectedSession = false;
		}
	}

	async function reconcileAuthenticatedSession(session, client, options = {}) {
		const epochAtStart = signOutEpoch;
		if (isMicrositeRoute || isLoggingOut) {
			return {
				status: 'cancelled',
				synced: false,
				didRedirect: false,
				didRefresh: false,
				target: ''
			};
		}
		showUserMenu = false;
		const result = await sessionReconciler.reconcile(session, options);
		if (
			result.status === 'cancelled' ||
			result.status === 'unauthenticated' ||
			isLoggingOut ||
			epochAtStart !== signOutEpoch
		) {
			return result;
		}
		if (result.status === 'rejected') {
			const { session: latestSession, transientError } = await readActiveBrowserSession(client);
			if (isLoggingOut || epochAtStart !== signOutEpoch) {
				return {
					status: 'cancelled',
					synced: false,
					didRedirect: false,
					didRefresh: false,
					target: ''
				};
			}
			const rejectedToken =
				typeof session?.access_token === 'string' ? session.access_token.trim() : '';
			const latestToken =
				typeof latestSession?.access_token === 'string' ? latestSession.access_token.trim() : '';
			if (latestSession?.user && latestToken && latestToken !== rejectedToken) {
				return reconcileAuthenticatedSession(latestSession, client, options);
			}
			if (transientError) {
				user = session?.user || user || null;
				if (user?.id) {
					hasAuthenticatedSinceSignOut = true;
					lastExternalSignOutCompletedAt = 0;
				}
				showLogin = false;
				sessionReconciler.scheduleTransientRetry({
					userId: session?.user?.id ?? user?.id ?? null,
					forceRefresh: Boolean(options?.forceRefresh)
				});
				return {
					status: 'transient_error',
					synced: false,
					didRedirect: false,
					didRefresh: false,
					target: ''
				};
			}
			await clearRejectedClientSession(client, rejectedToken);
			return result;
		}
		user = session?.user || null;
		if (user?.id) {
			hasAuthenticatedSinceSignOut = true;
			lastExternalSignOutCompletedAt = 0;
		}
		showLogin = false;
		if (result.synced) {
			await loadAuthenticatedHeaderState(user);
		}
		return result;
	}

	function clearTransientSupabaseRefreshCooldown(client) {
		const cachedFailure = client?.auth?.lastRefreshFailure;
		if (cachedFailure && isTransientAuthError(cachedFailure?.result?.error)) {
			client.auth.lastRefreshFailure = null;
		}
	}

	async function readActiveBrowserSession(client, { clearTransientRefreshCooldown = false } = {}) {
		if (clearTransientRefreshCooldown) {
			clearTransientSupabaseRefreshCooldown(client);
		}
		try {
			const { data: sessionData, error: sessionError } = await client.auth.getSession();
			return {
				session: sessionData?.session ?? null,
				transientError: isTransientAuthError(sessionError)
			};
		} catch (err) {
			return {
				session: null,
				transientError: isTransientAuthError(err) || err instanceof TypeError
			};
		}
	}

	async function retryTransientSessionSync(isScheduledRetry = false) {
		if (isMicrositeRoute || isLoggingOut || isClearingRejectedSession) return;
		if (!sessionReconciler.needsRetry()) return;
		const epochAtStart = signOutEpoch;
		const client = await ensureAuthSubscription();
		if (epochAtStart !== signOutEpoch || isLoggingOut) return;
		const { session: activeSession, transientError } = await readActiveBrowserSession(client, {
			clearTransientRefreshCooldown: true
		});
		if (epochAtStart !== signOutEpoch || isLoggingOut) return;
		if (transientError) {
			sessionReconciler.scheduleTransientRetry({
				userId: user?.id ?? null,
				isScheduledRetry
			});
			return;
		}
		if (!activeSession?.user) {
			sessionReconciler.cancel();
			const hadAuthenticatedState = Boolean(user?.id) || hasServerAuthenticatedState();
			clearClientAuthState();
			if (hadAuthenticatedState) {
				await syncSessionCookie(null);
				await refreshPageData();
			}
			return;
		}
		await reconcileAuthenticatedSession(
			activeSession,
			client,
			isScheduledRetry ? { _isScheduledRetry: true } : {}
		);
	}

	/** @type {Promise<void> | null} */
	let externalSignOutPromise = null;

	function handleExternalSignOut() {
		if (isMicrositeRoute || isLoggingOut || isClearingRejectedSession) return;
		const hadLocalOrServerAuth =
			hasAuthenticatedSinceSignOut || Boolean(user?.id) || hasServerAuthenticatedState();
		signOutEpoch += 1;
		beginServerSessionSignOut('', { broadcast: false, revokeStoredTokens: false });
		sessionReconciler.cancel();
		showUserMenu = false;
		showMobileMenu = false;
		clearClientAuthState();
		if (externalSignOutPromise) return;
		if (!hadLocalOrServerAuth && Date.now() - lastExternalSignOutCompletedAt < 2000) {
			return;
		}
		hasAuthenticatedSinceSignOut = false;
		externalSignOutPromise = (async () => {
			try {
				await syncSessionCookie(null, { broadcast: false });
				if (!isMicrositeRoute) {
					await refreshPageData();
				}
				lastExternalSignOutCompletedAt = Date.now();
			} finally {
				externalSignOutPromise = null;
			}
		})();
	}

	async function ensureAuthSubscription() {
		const client = await getSupabaseClient();
		if (authSubscription) return client;
		const { data: subscriptionData } = client.auth.onAuthStateChange((authEvent, session) => {
			if (isMicrositeRoute || isLoggingOut) return;
			if (session?.user) {
				suppressAuthSignOutUntil = 0;
				if (isClearingRejectedSession) return;
				showUserMenu = false;
				if (authEvent === 'SIGNED_IN') {
					hasAuthenticatedSinceSignOut = true;
					lastExternalSignOutCompletedAt = 0;
					allowServerSessionToken(session.access_token);
				} else if (authEvent === 'TOKEN_REFRESHED') {
					if (externalSignOutPromise) return;
					allowServerSessionToken(session.access_token);
				}
				void reconcileAuthenticatedSession(session, client);
				return;
			}
			if (
				isClearingRejectedSession ||
				Date.now() < suppressAuthSignOutUntil ||
				authEvent !== 'SIGNED_OUT'
			) {
				return;
			}
			showUserMenu = false;
			handleExternalSignOut();
		});
		authSubscription = subscriptionData?.subscription ?? null;
		return client;
	}

	async function initSession() {
		if (isMicrositeRoute || isLoggingOut) return;
		const epochAtStart = signOutEpoch;
		const client = await ensureAuthSubscription();
		if (epochAtStart !== signOutEpoch || isLoggingOut) return;
		const { session: activeSession, transientError } = await readActiveBrowserSession(client);
		if (epochAtStart !== signOutEpoch || isLoggingOut) return;
		if (activeSession?.user) {
			await reconcileAuthenticatedSession(activeSession, client);
			return;
		}
		if (transientError) {
			sessionReconciler.scheduleTransientRetry({ userId: user?.id ?? null });
			return;
		}
		const hadAuthenticatedState = Boolean(user?.id) || hasServerAuthenticatedState();
		clearClientAuthState();
		if (hadAuthenticatedState) {
			await syncSessionCookie(null);
			await refreshPageData();
		}
	}

	async function reconcileLoginPrompt() {
		if (isMicrositeRoute || isLoggingOut) return;
		const epochAtStart = signOutEpoch;
		const client = await ensureAuthSubscription();
		if (epochAtStart !== signOutEpoch || isLoggingOut) return;
		const { session: activeSession, transientError } = await readActiveBrowserSession(client, {
			clearTransientRefreshCooldown: true
		});
		if (epochAtStart !== signOutEpoch || isLoggingOut) return;
		if (activeSession?.user) {
			const result = await reconcileAuthenticatedSession(activeSession, client, {
				forceRefresh: true
			});
			if (isLoggingOut) return;
			if (epochAtStart !== signOutEpoch) {
				if (!user) {
					showLogin = true;
				}
				return;
			}
			if (result.status === 'rejected') {
				showLogin = true;
			} else if (result.status === 'transient_error') {
				toaster.error({
					title: 'Unable to reach the server to verify your session. Retrying automatically…'
				});
			}
			return;
		}
		if (transientError) {
			sessionReconciler.scheduleTransientRetry({
				userId: user?.id ?? null,
				forceRefresh: true
			});
			toaster.error({
				title: 'Unable to reach the server to verify your session. Retrying automatically…'
			});
			return;
		}
		const hadAuthenticatedState = Boolean(user?.id) || hasServerAuthenticatedState();
		clearClientAuthState();
		if (hadAuthenticatedState) {
			await syncSessionCookie(null);
			await refreshPageData();
		}
		showLogin = true;
	}

	let didMountClient = $state(false);
	let lastReconciledHref = '';

	$effect(() => {
		const currentHref = page.url.href;
		const currentUserId = user?.id ?? null;
		if (!didMountClient || isMicrositeRoute || isLoggingOut || isClearingRejectedSession) {
			return;
		}
		if (!currentUserId || currentHref === lastReconciledHref) {
			return;
		}
		lastReconciledHref = currentHref;
		const needsRedirect = Boolean(
			resolveSafeAuthRedirect(page.url, { isSafeInternalPathImpl: isSafeInternalPath })
		);
		const needsMismatchSync = hasServerSessionMismatch({
			sessionUserId: currentUserId,
			layoutUserId: data?.user?.id ?? null,
			pageData: page.data
		});
		if (
			(!needsRedirect && !needsMismatchSync) ||
			sessionReconciler.isReconciling(currentUserId) ||
			sessionReconciler.hasPendingRetry(currentUserId)
		) {
			return;
		}
		void initSession();
	});

	let isNonShallowRouteChange = false;

	beforeNavigate((navigation) => {
		if (
			isNonShallowNavigation(navigation) &&
			navigation?.from?.url?.pathname !== navigation?.to?.url?.pathname
		) {
			isNonShallowRouteChange = true;
			void Promise.resolve(navigation.complete).finally(() => {
				isNonShallowRouteChange = false;
			});
		}
	});

	afterNavigate(() => {
		isNonShallowRouteChange = false;
	});

	onMount(() => {
		return observeFocusEviction(document, {
			shouldSkip: () => isNonShallowRouteChange
		});
	});

	onMount(() => {
		if (isMicrositeRoute) {
			return;
		}
		didMountClient = true;
		lastReconciledHref = page.url.href;
		try {
			const storedTheme = window.localStorage.getItem(themeStorageKey);
			const initialTheme = normalizeTheme(storedTheme || document.documentElement.dataset.theme);
			void applyTheme(initialTheme);
			const storedColorMode = window.localStorage.getItem(colorModeStorageKey);
			applyColorMode(normalizeColorMode(storedColorMode), false);
		} catch {
			void applyTheme(defaultTheme, false);
			applyColorMode(defaultColorMode, false);
		}

		void initSession();
		function onDocClick(e) {
			if (!showLogin) return;
			const t = e.target;
			if (loginContainerEl?.contains?.(t) || loginBtnEl?.contains?.(t)) return;
			showLogin = false;
		}
		function openLogin(event) {
			const intent = event.detail;
			loginIntent = isSafeInternalPath(intent?.returnTo)
				? { returnTo: intent.returnTo, message: intent.message, sourcePath: page.url.pathname }
				: null;
			error = '';
			success = '';
			mobileLoginTurnstile?.clearError();
			desktopLoginTurnstile?.clearError();
			showMobileMenu = false;
			if (!user) {
				showLogin = true;
			}
			void reconcileLoginPrompt();
		}
		window.addEventListener('open-login', openLogin);
		function onKey(e) {
			if (!showLogin) return;
			if (e.key === 'Escape') showLogin = false;
			if (e.key === 'Tab') {
				const controls = getVisibleLoginControls();
				const first = controls[0];
				const last = controls.at(-1);
				if (!first || !last) return;
				const active = document.activeElement;
				const activeInsideVisibleDialog =
					active instanceof HTMLElement &&
					Boolean(loginContainerEl?.contains(active)) &&
					active.getClientRects().length > 0;
				if (!activeInsideVisibleDialog) {
					e.preventDefault();
					(e.shiftKey ? last : first).focus();
				} else if (e.shiftKey && active === first) {
					e.preventDefault();
					last.focus();
				} else if (!e.shiftKey && active === last) {
					e.preventDefault();
					first.focus();
				}
			}
		}
		function onDocClickUserMenu(e) {
			if (!showUserMenu) return;
			const t = e.target;
			if (userMenuEl?.contains?.(t) || userMenuBtnEl?.contains?.(t)) return;
			showUserMenu = false;
		}
		function onKeyUserMenu(e) {
			if (!showUserMenu || e.defaultPrevented) return;
			if (e.key === 'Escape') {
				e.preventDefault();
				if (showThemePicker && themePickerGroupEl?.contains(document.activeElement)) {
					showThemePicker = false;
					void tick().then(() => {
						if (!showUserMenu || !themePickerBtnEl?.isConnected) return;
						const idx = getUserMenuItems().indexOf(themePickerBtnEl);
						if (idx !== -1) {
							focusUserMenuItem(idx, false);
						} else {
							themePickerBtnEl.focus();
						}
					});
					return;
				}
				showUserMenu = false;
				if (userMenuBtnEl?.isConnected && userMenuBtnEl.getClientRects().length) {
					userMenuBtnEl.focus();
				}
				return;
			}
			if (e.key === 'Tab') {
				showUserMenu = false;
				return;
			}
			const items = getUserMenuItems();
			if (!items.length) return;
			const activeIdx = items.indexOf(document.activeElement);
			const currentIdx = activeIdx !== -1 ? activeIdx : userMenuFocusIndex;
			if (e.key === 'ArrowDown') {
				e.preventDefault();
				focusUserMenuItem(currentIdx + 1);
			} else if (e.key === 'ArrowUp') {
				e.preventDefault();
				focusUserMenuItem(currentIdx - 1);
			} else if (e.key === 'Home') {
				e.preventDefault();
				focusUserMenuItem(0);
			} else if (e.key === 'End') {
				e.preventDefault();
				focusUserMenuItem(items.length - 1);
			} else if (
				e.key === ' ' &&
				document.activeElement instanceof HTMLAnchorElement &&
				userMenuEl?.contains(document.activeElement)
			) {
				e.preventDefault();
				document.activeElement.click();
			}
		}
		function onProfileUpdated(event) {
			const profile = event?.detail?.profile;
			if (Array.isArray(event?.detail?.claimedCodes)) {
				claimedCodes = event.detail.claimedCodes.filter(Boolean);
			}
			if (!profile) {
				void loadCurrentProfile(user);
				return;
			}
			if (profile?.user_id && user?.id && String(profile.user_id) !== String(user.id)) return;
			userProfile = profile;
			if (typeof event?.detail?.canManageSms === 'boolean') {
				profileCanManageSms = event.detail.canManageSms;
			}
		}
		// Also close mobile menu on outside click / escape
		const onDocClickMenu = (e) => {
			if (!showMobileMenu) return;
			const t = e.target;
			if (mobileMenuEl?.contains?.(t) || mobileMenuBtnEl?.contains?.(t)) return;
			showMobileMenu = false;
		};
		const onKeyMenu = (e) => {
			if (e.key === 'Escape') showMobileMenu = false;
		};
		const onOnlineRecovery = () => {
			if (sessionReconciler.needsRetry()) {
				void retryTransientSessionSync(false);
			}
		};
		const onVisibilityRecovery = () => {
			if (document.visibilityState === 'visible' && sessionReconciler.needsRetry()) {
				void retryTransientSessionSync(false);
			}
		};
		const removeCrossTabSignOut = onCrossTabSessionSignOut(() => {
			handleExternalSignOut();
		});
		// Dismiss before page buttons can request sign-in during the same click.
		document.addEventListener('click', onDocClick, true);
		document.addEventListener('keydown', onKey);
		document.addEventListener('click', onDocClickUserMenu);
		document.addEventListener('keydown', onKeyUserMenu);
		document.addEventListener('click', onDocClickMenu);
		document.addEventListener('keydown', onKeyMenu);
		document.addEventListener('visibilitychange', onVisibilityRecovery);
		window.addEventListener('online', onOnlineRecovery);
		window.addEventListener('profile-updated', onProfileUpdated);
		return () => {
			sessionReconciler.cancel();
			removeCrossTabSignOut();
			window.removeEventListener('open-login', openLogin);
			window.removeEventListener('online', onOnlineRecovery);
			authSubscription?.unsubscribe?.();
			authSubscription = null;
			document.removeEventListener('click', onDocClick, true);
			document.removeEventListener('keydown', onKey);
			document.removeEventListener('click', onDocClickUserMenu);
			document.removeEventListener('keydown', onKeyUserMenu);
			document.removeEventListener('click', onDocClickMenu);
			document.removeEventListener('keydown', onKeyMenu);
			document.removeEventListener('visibilitychange', onVisibilityRecovery);
			window.removeEventListener('profile-updated', onProfileUpdated);
		};
	});

	async function doLogin(e, turnstileControl) {
		e.preventDefault();
		if (loading || !turnstileControl) return;
		error = '';
		success = '';
		mobileLoginTurnstile?.clearError();
		desktopLoginTurnstile?.clearError();
		const intent = activeLoginIntent;
		let loginSucceeded = false;
		let targetMembershipSlug = extractMembershipSlugFromPath(
			intent?.returnTo || page?.url?.pathname || ''
		);
		try {
			await turnstileControl.submit({
				validate: () => {
					void initSession();
					if (honeypot.trim()) {
						error = 'Invalid submission.';
						return false;
					}
					if (!emailValid) {
						error = 'Enter a valid email address.';
						return false;
					}
					return true;
				},
				onSubmit: async (turnstileToken) => {
					try {
						let rt = '/';
						let activeGroupSlug = '';
						let membershipContact = null;
						if (typeof window !== 'undefined') {
							const currentUrl = new URL(window.location.href);
							const customReturnTo = resolveRegisteredLoginReturnPath(currentUrl.pathname, {
								email
							});
							const requestedReturnTo = currentUrl.searchParams.get('returnTo') || '';
							rt =
								currentUrl.searchParams.get('auth') === 'required' &&
								isSafeInternalPath(requestedReturnTo)
									? requestedReturnTo
									: customReturnTo || currentUrl.pathname + currentUrl.search + currentUrl.hash;
							const effectiveReturnTo = intent?.returnTo ?? rt;
							activeGroupSlug = extractMembershipReturnGroupSlug(currentUrl.pathname);
							targetMembershipSlug =
								extractMembershipReturnGroupSlug(effectiveReturnTo) ||
								extractMembershipSlugFromPath(effectiveReturnTo) ||
								targetMembershipSlug;
							if (activeGroupSlug && activeGroupSlug === targetMembershipSlug) {
								membershipContact = resolveRegisteredLoginMembershipContact(currentUrl.pathname, {
									email
								});
							}
						}
						const finalReturnTo = intent?.returnTo ?? rt;
						targetMembershipSlug =
							extractMembershipSlugFromPath(finalReturnTo) || targetMembershipSlug;
						const res = await fetch('/api/v1/auth/login', {
							method: 'POST',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify({
								email,
								createProfile: true,
								returnTo: finalReturnTo,
								...(membershipContact ? { membershipContact } : {}),
								honeypot,
								turnstileToken
							})
						});
						if (!res.ok) {
							const j = await res.json().catch(() => ({}));
							throw new Error(j.error || 'Failed to send magic link');
						}
						if (activeGroupSlug && activeGroupSlug === targetMembershipSlug) {
							if (membershipContact) {
								stashMembershipContactHandoff(targetMembershipSlug, {
									...membershipContact,
									authEmail: email
								});
							}
							if (hasMembershipAutoJoinParam(finalReturnTo)) {
								const parsedHandoff = parseMembershipHandoffParams(finalReturnTo);
								if (parsedHandoff.tier) {
									stashMembershipAutoJoinHandoff(targetMembershipSlug, {
										tierId: parsedHandoff.tier,
										email
									});
								}
							} else {
								clearMembershipAutoJoinHandoff(targetMembershipSlug);
							}
						}
						loginSucceeded = true;
						success = `We sent a login link to ${email}.`;
						honeypot = '';
					} catch (err) {
						error = err.message || 'Login failed.';
					}
				}
			});
		} finally {
			if (!loginSucceeded && targetMembershipSlug) {
				clearMembershipHandoff(targetMembershipSlug);
			}
		}
	}

	async function doLogout() {
		if (isLoggingOut) return;
		isLoggingOut = true;
		signOutEpoch += 1;
		hasAuthenticatedSinceSignOut = false;
		beginServerSessionSignOut();
		sessionReconciler.cancel();
		showLogin = false;
		showUserMenu = false;
		showMobileMenu = false;
		email = '';
		clearClientAuthState();
		try {
			const client = await ensureAuthSubscription();
			await client.auth.signOut().catch(() => {});
			await syncSessionCookie(null);
			if (!isMicrositeRoute) {
				await refreshPageData();
			}
			lastExternalSignOutCompletedAt = Date.now();
		} finally {
			isLoggingOut = false;
		}
	}

	function toggleLogin() {
		if (showLogin) {
			showLogin = false;
			return;
		}
		loginIntent = null;
		error = '';
		success = '';
		mobileLoginTurnstile?.clearError();
		desktopLoginTurnstile?.clearError();
		if (!user) {
			showLogin = true;
		}
		void reconcileLoginPrompt();
	}

	async function applyTheme(value, persist = true) {
		const nextTheme = normalizeTheme(value);
		await loadThemeStyles(nextTheme);
		theme = nextTheme;
		if (typeof document !== 'undefined') {
			document.documentElement.dataset.theme = nextTheme;
		}
		if (persist && typeof window !== 'undefined') {
			try {
				window.localStorage.setItem(themeStorageKey, nextTheme);
			} catch {
				// ignore
			}
		}
	}

	function applyColorMode(value, persist = true) {
		const nextMode = normalizeColorMode(value);
		colorMode = nextMode;
		if (typeof document !== 'undefined') {
			document.documentElement.classList.toggle('dark', nextMode === 'dark');
		}
		if (persist && typeof window !== 'undefined') {
			try {
				window.localStorage.setItem(colorModeStorageKey, nextMode);
			} catch {
				// ignore
			}
		}
	}

	function toggleColorMode() {
		applyColorMode(colorMode === 'dark' ? 'light' : 'dark');
	}

	function isActiveNav(item) {
		return item.match(page.url.pathname);
	}

	let isMicrositeRoute = $derived(Boolean(data?.isMicrosite));
	let layoutWrapperMode = $derived(
		resolveRootLayoutWrapperMode({
			isMicrosite: isMicrositeRoute,
			pathname: page.url.pathname,
			hasError: page.error !== null && page.error !== undefined
		})
	);
	const rootFallbackTitle = $derived(resolveAppShellFallbackTitle(page.url.pathname));
	const isRoadIdScanRoute = $derived(/^\/roadid\/[^/]+/.test(page.url.pathname));
	const assistantContext = setAssistantContext();

	$effect(() => {
		assistantContext.setPathname(page.url.pathname);
	});
</script>

<svelte:head>
	<title>{page.url.pathname ? rootFallbackTitle : rootFallbackTitle}</title>
</svelte:head>

<div
	class="min-h-dvh {isMicrositeRoute ? '' : 'app-shell'}"
	style:--app-header-height={`${headerHeight}px`}
>
	<a href="#main-content" class="skip-link">Skip to main content</a>
	<Toast.Group {toaster} />
	{#if layoutWrapperMode === 'microsite'}
		<div class="min-h-dvh min-w-0">
			{@render children()}
		</div>
	{:else if layoutWrapperMode === 'standalone-shell'}
		<div class="min-h-dvh min-w-0 p-0">
			{@render children()}
		</div>
	{:else if layoutWrapperMode === 'standalone-main'}
		<main id="main-content" tabindex="-1" class="min-h-dvh min-w-0 p-0">
			{@render children()}
		</main>
	{:else}
		<header
			class="app-header border-b-primary-500/25 sticky top-0 z-[60] border-b"
			bind:offsetHeight={headerHeight}
		>
			<div class="flex items-center justify-between gap-2 p-4 sm:gap-4">
				<div class="flex min-w-0 items-center gap-2">
					<button
						class="border-surface-950-50/10 text-surface-950-50 hover:bg-surface-950-50/10 inline-flex items-center justify-center rounded-lg border p-2 md:hidden pointer-coarse:min-h-11 pointer-coarse:min-w-11"
						bind:this={mobileMenuBtnEl}
						onclick={() => (showMobileMenu = !showMobileMenu)}
						aria-label="Menu"
						aria-expanded={showMobileMenu}
						aria-controls="mobile-navigation-dialog"
					>
						<IconMenu class="h-5 w-5" />
					</button>
					<a
						href="/"
						aria-label="3 Feet Please"
						class="text-surface-950-50 flex min-w-0 items-center justify-center gap-2 sm:justify-start sm:gap-3 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
					>
						<img
							src="/3fp-64.webp"
							alt=""
							class="size-9 shrink-0 rounded-md object-contain"
							width="36"
							height="36"
							decoding="async"
						/>
						<div class="min-w-0 max-sm:hidden">
							<p class="text-surface-950-50 m-0 truncate text-lg font-bold tracking-wide">
								3 Feet Please
							</p>
						</div>
					</a>
				</div>

				<div class="flex shrink-0 items-center gap-2 sm:gap-3">
					{#if !isRoadIdScanRoute}
						<LazyGlobalAssistant userId={user?.id ?? null} pathname={page.url.pathname} />
					{/if}
					{#if !user}
						<button
							type="button"
							class="border-surface-950-50/10 text-surface-950-50 hover:bg-surface-950-50/10 grid size-9 place-items-center rounded-lg border pointer-coarse:size-11"
							aria-label={`Switch to ${colorMode === 'dark' ? 'light' : 'dark'} mode`}
							onclick={toggleColorMode}
						>
							{#if colorMode === 'dark'}
								<IconSun class="size-4" />
							{:else}
								<IconMoon class="size-4" />
							{/if}
						</button>
					{/if}
					<div class="relative" class:hidden={!user && isRoadIdScanRoute}>
						{#if user}
							<div class="relative flex items-center gap-2">
								<button
									type="button"
									class="profile-trigger hover:border-primary-500/45 border-surface-500/30 bg-surface-100-900/65 flex items-center justify-center gap-2 rounded-full border px-2 py-1 transition pointer-coarse:min-h-11 pointer-coarse:min-w-11"
									bind:this={userMenuBtnEl}
									onclick={() => {
										if (!showUserMenu) userMenuFocusIndex = 0;
										showUserMenu = !showUserMenu;
									}}
									onkeydown={onUserMenuTriggerKeydown}
									aria-expanded={showUserMenu}
									aria-haspopup="menu"
									aria-controls="header-profile-menu"
								>
									<span class="profile-avatar" aria-hidden="true">
										{#if profileImageUrl}
											<img src={profileImageUrl} alt="" class="h-full w-full object-cover" />
										{:else}
											<span>{profileInitials}</span>
										{/if}
									</span>
									<span class="text-sm font-semibold max-md:sr-only">
										{profileDisplayName}
									</span>
									<span class="sr-only">, open profile menu</span>
									<IconChevronDown class="h-4 w-4 opacity-70 max-md:hidden" aria-hidden="true" />
								</button>
								{#if showUserMenu}
									<div
										id="header-profile-menu"
										class="profile-menu border-surface-300-700 bg-surface-100-900 absolute top-[calc(100%+0.55rem)] right-0 z-50 max-h-[calc(100dvh-var(--app-header-height)-1rem)] w-56 overflow-y-auto rounded-xl border p-1.5 shadow-xl"
										bind:this={userMenuEl}
										role="menu"
										aria-label="Profile menu"
										tabindex="-1"
										onfocusin={onUserMenuFocusIn}
									>
										<a
											href="/profile"
											class="profile-menu-item"
											role="menuitem"
											tabindex="0"
											onclick={() => (showUserMenu = false)}
										>
											<IconUserCircle2 class="h-4 w-4 shrink-0" aria-hidden="true" />
											Profile
										</a>
										<a
											href="/profile#road-id"
											class="profile-menu-item"
											role="menuitem"
											tabindex="-1"
											onclick={() => {
												showUserMenu = false;
												if (page.url.pathname === '/profile' && typeof document !== 'undefined') {
													requestAnimationFrame(() => {
														focusScrollTarget('road-id');
													});
												}
											}}
										>
											<IconContact class="h-4 w-4 shrink-0" aria-hidden="true" />
											Emergency ID
										</a>
										{#each visibleClaimedCodes as braceletCode (braceletCode)}
											<a
												href={`/roadid/${encodeURIComponent(braceletCode)}`}
												class="profile-menu-item text-xs"
												role="menuitem"
												tabindex="-1"
												onclick={() => (showUserMenu = false)}
											>
												<IconContact class="h-3.5 w-3.5 shrink-0 opacity-80" aria-hidden="true" />
												Bracelet: {braceletCode}
											</a>
										{/each}
										<a
											href={myGroupsMenuHref}
											class="profile-menu-item"
											role="menuitem"
											tabindex="-1"
											onclick={() => (showUserMenu = false)}
										>
											<IconUsers class="h-4 w-4 shrink-0" aria-hidden="true" />
											{myGroupsMenuLabel}
										</a>
										<a
											href="/volunteer/shifts"
											class="profile-menu-item"
											role="menuitem"
											tabindex="-1"
											onclick={() => (showUserMenu = false)}
										>
											<IconHandHeart class="h-4 w-4 shrink-0" aria-hidden="true" />
											Volunteer shifts
										</a>
										{#if canManageSms}
											<a
												href="/messages"
												class="profile-menu-item"
												role="menuitem"
												tabindex="-1"
												onclick={() => (showUserMenu = false)}
											>
												<IconMessageCircle class="h-4 w-4 shrink-0" aria-hidden="true" />
												SMS inbox
											</a>
										{/if}
										<div class="border-surface-500/15 my-1 border-t" role="separator"></div>
										<button
											type="button"
											class="profile-menu-item w-full justify-between"
											role="menuitemcheckbox"
											aria-checked={colorMode === 'light'}
											tabindex="-1"
											onclick={toggleColorMode}
										>
											<span class="flex items-center gap-2">
												<IconSun class="h-4 w-4 shrink-0" aria-hidden="true" />
												<span>Light mode</span>
											</span>
											{#if colorMode === 'light'}
												<IconCheck class="h-4 w-4 shrink-0" aria-hidden="true" />
											{/if}
										</button>
										<button
											type="button"
											class="profile-menu-item w-full justify-between"
											role="menuitem"
											aria-expanded={showThemePicker}
											aria-controls="profile-menu-theme-list"
											tabindex="-1"
											bind:this={themePickerBtnEl}
											onclick={toggleThemePicker}
										>
											<span id="profile-menu-theme-label">Color theme</span>
											<span class="flex items-center gap-1 text-xs">
												<span class="profile-menu-theme-value font-semibold"
													>{activeThemeLabel}</span
												>
												<IconChevronRight
													class={`h-4 w-4 shrink-0 transition-transform ${showThemePicker ? 'rotate-90' : ''}`}
													aria-hidden="true"
												/>
											</span>
										</button>
										{#if showThemePicker}
											<div
												id="profile-menu-theme-list"
												bind:this={themePickerGroupEl}
												role="group"
												aria-labelledby="profile-menu-theme-label"
												class="border-surface-500/15 mt-0.5 ml-2 space-y-0.5 border-l pl-1.5"
											>
												{#each themeOptions as option}
													<button
														type="button"
														class="profile-menu-item w-full justify-between"
														role="menuitemradio"
														aria-checked={theme === option.value}
														tabindex="-1"
														onclick={() => applyTheme(option.value)}
													>
														<span>{option.label}</span>
														{#if theme === option.value}
															<IconCheck class="h-4 w-4 shrink-0" aria-hidden="true" />
														{/if}
													</button>
												{/each}
											</div>
										{/if}
										<div class="border-surface-500/15 my-1 border-t" role="separator"></div>
										<button
											type="button"
											class="profile-menu-item w-full"
											onclick={doLogout}
											role="menuitem"
											tabindex="-1"
										>
											<IconLogOut class="h-4 w-4 shrink-0" aria-hidden="true" />
											Log out
										</button>
									</div>
								{/if}
							</div>
						{:else if !isRoadIdScanRoute}
							<button
								type="button"
								class="chip preset-filled-primary-500"
								aria-expanded={showLogin}
								aria-haspopup="dialog"
								aria-controls="login-dialog-container"
								bind:this={loginBtnEl}
								onclick={toggleLogin}
							>
								<span class="sm:hidden">Log in</span><span class="hidden sm:inline"
									>Log in / Register</span
								>
							</button>
							{#if showLogin}
								<button
									type="button"
									tabindex="-1"
									aria-label="Close login"
									class="bg-surface-50-950/50 fixed inset-0 z-40 md:hidden"
									onclick={() => (showLogin = false)}
								></button>

								<div id="login-dialog-container" bind:this={loginContainerEl}>
									<div
										role="dialog"
										aria-modal="true"
										aria-labelledby="login-dialog-title-mobile"
										class="pointer-events-none fixed inset-0 z-50 flex items-center justify-center py-4 md:hidden"
									>
										<form
											class="border-surface-300-700 bg-surface-100-900 pointer-events-auto relative max-h-[calc(100dvh-2rem)] w-[92vw] max-w-sm overflow-y-auto overscroll-contain rounded-xl border p-4 shadow-2xl"
											onsubmit={(e) => doLogin(e, mobileLoginTurnstile)}
										>
											<input
												type="text"
												name="website"
												bind:value={honeypot}
												autocomplete="off"
												tabindex="-1"
												aria-hidden="true"
												style="position: absolute; left: -10000px; width: 1px; height: 1px; opacity: 0;"
											/>
											<div class="mb-2 flex items-center justify-between">
												<h3 id="login-dialog-title-mobile" class="text-base font-semibold">
													Log in / Register
												</h3>
												<button
													type="button"
													class="btn preset-tonal-warning btn-sm px-3 text-sm"
													onclick={() => (showLogin = false)}>Close</button
												>
											</div>
											{#if activeLoginIntent?.message}
												<p class="text-surface-700-300 mb-2 text-sm">
													{activeLoginIntent.message}
												</p>
											{/if}
											<label for="login-email-m" class="text-surface-700-300 mb-1 block text-xs"
												>Email</label
											>
											<input
												id="login-email-m"
												type="email"
												autocomplete="email"
												bind:value={email}
												placeholder="you@example.com"
												class="input bg-primary-50-950/30 text-surface-950-50 w-full pointer-coarse:min-h-11"
												required
											/>
											<TurnstileVerification
												bind:this={mobileLoginTurnstile}
												bind:busy={mobileLoginBusy}
												variant="modal"
												enabled={data.turnstileEnabled !== false}
											/>
											{#if error}
												<div role="alert" class="text-error-800 dark:text-error-400 mt-2 text-xs">
													{error}
												</div>
											{/if}
											{#if success}
												<div
													role="status"
													aria-live="polite"
													aria-atomic="true"
													class="text-success-900 dark:text-success-400 mt-2 text-xs"
												>
													{success}
												</div>
											{/if}
											<button
												type="submit"
												class="btn preset-filled-primary-500 mt-3 w-full {loading
													? 'animate-pulse'
													: ''} {!emailValid || loading ? 'cursor-not-allowed opacity-50' : ''}"
												disabled={loading || !emailValid}
											>
												Send Magic Link
											</button>
											<div class="text-surface-700-300 mt-2 text-center text-[11px]">
												Use the same form to log in or create an account.
											</div>
										</form>
									</div>

									<div
										role="dialog"
										aria-modal="false"
										aria-labelledby="login-dialog-title-desktop"
										class="border-surface-300-700 bg-surface-100-900 absolute right-0 z-50 mt-3 hidden w-80 rounded-xl border p-4 shadow-lg md:block"
									>
										<form onsubmit={(e) => doLogin(e, desktopLoginTurnstile)}>
											<input
												type="text"
												name="website"
												bind:value={honeypot}
												autocomplete="off"
												tabindex="-1"
												aria-hidden="true"
												style="position: absolute; left: -10000px; width: 1px; height: 1px; opacity: 0;"
											/>
											<div class="mb-2 flex items-center justify-between">
												<h3 id="login-dialog-title-desktop" class="text-base font-semibold">
													Log in / Register
												</h3>
												<button
													type="button"
													class="btn preset-tonal-warning btn-sm px-3 text-sm"
													onclick={() => (showLogin = false)}>Close</button
												>
											</div>
											{#if activeLoginIntent?.message}
												<p class="text-surface-700-300 mb-2 text-sm">{activeLoginIntent.message}</p>
											{/if}
											<label for="login-email" class="text-surface-700-300 mb-1 block text-xs"
												>Email</label
											>
											<input
												id="login-email"
												type="email"
												autocomplete="email"
												bind:value={email}
												placeholder="you@example.com"
												class="input bg-primary-50-950/30 text-surface-950-50 w-full"
												required
											/>
											<TurnstileVerification
												bind:this={desktopLoginTurnstile}
												bind:busy={desktopLoginBusy}
												variant="modal"
												enabled={data.turnstileEnabled !== false}
											/>
											{#if error}
												<div role="alert" class="text-error-800 dark:text-error-400 mt-2 text-xs">
													{error}
												</div>
											{/if}
											{#if success}
												<div
													role="status"
													aria-live="polite"
													aria-atomic="true"
													class="text-success-900 dark:text-success-400 mt-2 text-xs"
												>
													{success}
												</div>
											{/if}
											<button
												type="submit"
												class="btn preset-filled-primary-500 mt-3 w-full {loading
													? 'animate-pulse'
													: ''} {!emailValid || loading ? 'cursor-not-allowed opacity-50' : ''}"
												disabled={loading || !emailValid}
											>
												Send Magic Link
											</button>
											<div class="text-surface-700-300 mt-2 text-center text-[11px]">
												Use the same form to log in or create an account.
											</div>
										</form>
									</div>
								</div>
							{/if}
						{/if}
					</div>
				</div>
			</div>
		</header>

		<div
			class="grid min-h-[calc(100dvh-var(--app-header-height))] grid-cols-1 md:grid-cols-[6.5rem_minmax(0,1fr)]"
		>
			<div class="app-rail hidden md:block">
				<div
					class="app-rail__scroll sticky top-[var(--app-header-height)] flex h-[calc(100dvh-var(--app-header-height))] flex-col overflow-y-auto"
				>
					<nav aria-label="Primary" class="app-rail__nav flex w-full flex-col">
						{#each navigationItems as item}
							<a
								href={item.href}
								title={item.label}
								aria-label={item.label}
								aria-current={isActiveNav(item) ? 'page' : undefined}
								class={`app-rail__link flex w-full flex-col items-center justify-center gap-2 text-center transition ${
									isActiveNav(item) ? 'is-active' : ''
								}`}
							>
								<item.icon class="h-6 w-6 shrink-0" />
								<span class="text-[0.72rem] leading-tight font-semibold">{item.label}</span>
							</a>
						{/each}
					</nav>
					<footer class="app-rail__footer mt-auto flex w-full flex-col items-center">
						<div class="app-rail__socials grid w-full grid-cols-3">
							<a
								href="https://www.facebook.com/3FeetPlease/"
								target="_blank"
								rel="noopener noreferrer"
								title="3FP on Facebook"
								aria-label="3 Feet Please on Facebook"
								class="rail-social-btn"
							>
								<BrandFacebook class="h-3.5 w-3.5" />
							</a>
							<a
								href="https://www.instagram.com/3feetplease"
								target="_blank"
								rel="noopener noreferrer"
								title="3FP on Instagram"
								aria-label="3 Feet Please on Instagram"
								class="rail-social-btn"
							>
								<BrandInstagram class="h-3.5 w-3.5" />
							</a>
							<a
								href="mailto:hi@3fp.org"
								title="Email 3FP"
								aria-label="Email 3 Feet Please"
								class="rail-social-btn"
							>
								<IconMail class="h-3.5 w-3.5" />
							</a>
						</div>
						<a
							href="/donate"
							title="Donate"
							aria-label="Donate"
							class="rail-donate-btn flex w-full items-center justify-center gap-1.5 px-2 py-2 text-[0.7rem] font-black tracking-wide"
						>
							<IconHeart class="h-3.5 w-3.5 fill-current" />
							Donate
						</a>
						<div
							class="rail-legal flex w-full flex-col items-center justify-center gap-1 px-1 py-2 text-[0.62rem] font-semibold"
						>
							<div class="flex flex-wrap items-center justify-center gap-1">
								<a href="/privacy" class="rail-footer-link transition">Privacy</a>
								<span aria-hidden="true">|</span>
								<a href="/terms" class="rail-footer-link transition">Terms</a>
							</div>
							{#if isAdmin}
								<a href="/admin" class="rail-footer-link transition">Admin</a>
							{/if}
						</div>
					</footer>
				</div>
			</div>

			<main id="main-content" tabindex="-1" class="min-w-0 p-4">
				{@render children()}
			</main>
		</div>

		<!-- Mobile dropdown menu (AppBar hamburger) -->
		{#if showMobileMenu}
			<button
				type="button"
				aria-label="Close navigation"
				tabindex="-1"
				class="fixed inset-0 z-40 bg-black/50 md:hidden"
				onclick={() => (showMobileMenu = false)}
			></button>
			<div
				id="mobile-navigation-dialog"
				role="dialog"
				aria-modal="true"
				aria-label="Navigation"
				tabindex="-1"
				onkeydown={onMobileMenuKeydown}
				class="fixed top-[var(--app-header-height)] right-4 left-4 z-50 max-h-[calc(100dvh-var(--app-header-height)-1rem)] overflow-y-auto md:hidden"
				bind:this={mobileMenuEl}
			>
				<div class="mobile-menu-panel shadow-2xl">
					<button
						type="button"
						class="mobile-menu-close w-full px-3 py-3"
						onclick={() => (showMobileMenu = false)}>Close menu</button
					>
					<nav aria-label="Mobile" class="mobile-menu-nav flex flex-col">
						{#each navigationItems as item}
							<a
								href={item.href}
								aria-current={isActiveNav(item) ? 'page' : undefined}
								class={`mobile-menu-link flex items-center gap-3 px-3 py-3 ${
									isActiveNav(item) ? 'is-active' : ''
								}`}
								onclick={() => (showMobileMenu = false)}
							>
								<item.icon class="h-5 w-5 shrink-0" />
								<span>{item.label}</span>
							</a>
						{/each}
					</nav>
					<footer class="mobile-menu-footer mt-2 space-y-1">
						<!-- Social + Donate row -->
						<div class="mobile-menu-actions grid items-center gap-2 px-3 py-2">
							<a
								href="https://www.facebook.com/3FeetPlease/"
								target="_blank"
								rel="noopener noreferrer"
								aria-label="Facebook"
								class="mob-social-btn"
							>
								<BrandFacebook class="h-4 w-4" />
							</a>
							<a
								href="https://www.instagram.com/3feetplease"
								target="_blank"
								rel="noopener noreferrer"
								aria-label="Instagram"
								class="mob-social-btn"
							>
								<BrandInstagram class="h-4 w-4" />
							</a>
							<a href="mailto:hi@3fp.org" aria-label="Email" class="mob-social-btn">
								<IconMail class="h-4 w-4" />
							</a>
							<a
								href="/donate"
								class="mob-donate-btn flex min-w-0 items-center justify-center gap-1.5 px-2 py-2 text-xs font-black"
								onclick={() => (showMobileMenu = false)}
							>
								<IconHeart class="h-3.5 w-3.5 fill-current" />
								Donate
							</a>
						</div>
						<div class="mobile-menu-legal flex flex-wrap items-center gap-4 px-3 pb-2 text-xs">
							<a
								href="/privacy"
								class="mobile-menu-legal-link transition"
								onclick={() => (showMobileMenu = false)}
							>
								Privacy
							</a>
							<a
								href="/terms"
								class="mobile-menu-legal-link transition"
								onclick={() => (showMobileMenu = false)}
							>
								Terms
							</a>
							{#if isAdmin}
								<a
									href="/admin"
									class="mobile-menu-legal-link transition"
									onclick={() => (showMobileMenu = false)}
								>
									Admin
								</a>
							{/if}
						</div>
					</footer>
				</div>
			</div>
		{/if}
	{/if}
</div>

<style>
	.skip-link {
		position: fixed;
		top: 0.5rem;
		left: 0.5rem;
		z-index: 100;
		transform: translateY(-200%);
		background: var(--color-surface-950);
		color: var(--color-surface-50);
		padding: 0.75rem 1rem;
	}
	.skip-link:focus {
		transform: translateY(0);
	}

	.profile-avatar {
		display: inline-flex;
		width: 2rem;
		height: 2rem;
		border-radius: 9999px;
		overflow: hidden;
		align-items: center;
		justify-content: center;
		font-size: 0.78rem;
		font-weight: 700;
		background: color-mix(
			in oklab,
			var(--color-primary-500) 16%,
			light-dark(var(--color-surface-100), var(--color-surface-900)) 84%
		);
		border: 1px solid color-mix(in oklab, var(--color-primary-500) 35%, transparent);
	}

	.profile-menu {
		backdrop-filter: blur(10px);
	}

	.profile-menu-item {
		display: flex;
		align-items: center;
		gap: 0.55rem;
		border: 0;
		border-radius: 0.65rem;
		padding: 0.55rem 0.6rem;
		font-size: 0.9rem;
		text-align: left;
		cursor: pointer;
		color: inherit;
		text-decoration: none;
		background: transparent;
		transition:
			background-color 150ms ease,
			color 150ms ease;
	}

	.profile-menu-item:hover {
		background: color-mix(in oklab, var(--color-primary-500) 14%, transparent);
		color: light-dark(var(--color-surface-950), var(--color-primary-300));
	}

	.profile-menu-theme-value {
		color: light-dark(var(--color-surface-900), var(--color-primary-400));
	}

	.profile-trigger:focus-visible,
	.profile-menu-item:focus-visible {
		outline: 2px solid light-dark(var(--color-surface-950), var(--color-surface-50));
		outline-offset: -2px;
		box-shadow: inset 0 0 0 1px var(--color-primary-500);
	}

	.profile-trigger:focus-visible {
		outline-offset: 2px;
	}

	@media (pointer: coarse) {
		.profile-menu-item {
			min-height: 2.75rem;
		}
	}

	/* ── Rail: Get Involved link ── */
	:global(.rail-brand-link) {
		text-decoration: none;
	}
	:global(.rail-brand-link:hover) {
		text-decoration: none;
	}

	.app-header {
		--header-ground: light-dark(var(--color-surface-50), var(--color-surface-950));
		background: linear-gradient(
			110deg,
			color-mix(in oklab, var(--color-primary-500) 28%, var(--header-ground)) 0%,
			color-mix(in oklab, var(--color-tertiary-500) 24%, var(--header-ground)) 52%,
			color-mix(in oklab, var(--color-secondary-500) 42%, var(--header-ground)) 100%
		);
	}

	.app-rail,
	.mobile-menu-panel {
		--rail-ground: light-dark(var(--color-surface-50), var(--color-surface-950));
		--rail-ink: light-dark(var(--color-surface-950), var(--color-surface-50));
		--rail-divider: color-mix(in oklab, var(--rail-ink) 12%, transparent);
		--rail-gradient: linear-gradient(
			165deg,
			color-mix(in oklab, var(--color-secondary-500) 58%, var(--rail-ground)) 0%,
			color-mix(in oklab, var(--color-secondary-500) 24%, var(--rail-ground)) 38%,
			color-mix(in oklab, var(--color-tertiary-500) 38%, var(--rail-ground)) 72%,
			color-mix(in oklab, var(--color-secondary-500) 52%, var(--rail-ground)) 100%
		);
		color: var(--rail-ink);
		background-color: var(--rail-ground);
		background-image: var(--rail-gradient);
	}

	.app-rail {
		background-image: none;
		border-right: 1px solid var(--rail-divider);
	}

	.app-rail__scroll {
		background-image: var(--rail-gradient);
		scrollbar-width: thin;
		scrollbar-color: color-mix(in oklab, var(--rail-ink) 28%, transparent) transparent;
	}

	.app-rail__nav,
	.mobile-menu-nav {
		min-width: 0;
	}

	.app-rail__link,
	.mobile-menu-link {
		box-sizing: border-box;
		min-width: 0;
		border-radius: 0;
		border: 0;
		border-bottom: 1px solid var(--rail-divider);
		color: color-mix(in oklab, var(--rail-ink) 88%, transparent);
		text-decoration: none;
		transition:
			background-color 150ms ease,
			color 150ms ease;
	}

	.app-rail__link {
		min-height: 4.35rem;
		padding: 0.7rem 0.2rem;
	}

	.app-rail__link span {
		max-width: 100%;
		overflow-wrap: anywhere;
	}

	.app-rail__link:hover,
	.mobile-menu-link:hover {
		background: color-mix(in oklab, var(--color-primary-500) 8%, var(--rail-ground));
		color: var(--rail-ink);
	}

	.app-rail__link.is-active,
	.mobile-menu-link.is-active {
		background: color-mix(in oklab, var(--color-primary-500) 16%, var(--rail-ground));
		box-shadow: inset 3px 0 0 var(--color-primary-500);
		color: var(--rail-ink);
		font-weight: 700;
	}

	.app-rail__footer,
	.mobile-menu-footer {
		color: var(--rail-ink);
		background: color-mix(in oklab, var(--rail-ground) 94%, var(--rail-ink));
	}

	.rail-legal {
		border-top: 1px solid var(--rail-divider);
	}

	.rail-footer-link,
	.mobile-menu-legal-link {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-width: 1.5rem;
		min-height: 1.5rem;
		padding-inline: 0.25rem;
		color: color-mix(in oklab, var(--rail-ink) 78%, transparent);
	}

	@media (pointer: coarse) {
		.rail-footer-link,
		.mobile-menu-legal-link {
			min-width: 2.75rem;
			min-height: 2.75rem;
			padding-inline: 0.5rem;
		}
	}

	.rail-footer-link:hover,
	.mobile-menu-legal-link:hover {
		text-decoration: underline;
	}

	/* ── Square social icon buttons ── */
	:global(.rail-social-btn),
	:global(.mob-social-btn) {
		display: flex;
		box-sizing: border-box;
		align-items: center;
		justify-content: center;
		width: 100%;
		min-width: 0;
		border-radius: 0;
		color: var(--rail-ink);
		border: 1px solid var(--rail-divider);
		background: color-mix(in oklab, var(--rail-ground) 90%, var(--color-primary-500));
		text-decoration: none;
		transition: background 150ms;
	}

	:global(.rail-social-btn) {
		height: 2rem;
	}

	:global(.mob-social-btn) {
		min-height: 2.75rem;
	}

	@media (pointer: coarse) {
		:global(.rail-social-btn),
		:global(.rail-donate-btn) {
			min-height: 2.75rem;
		}
	}

	:global(.rail-social-btn:hover),
	:global(.mob-social-btn:hover) {
		background: color-mix(in oklab, var(--rail-ground) 84%, var(--color-primary-500));
	}

	:global(.rail-donate-btn),
	:global(.mob-donate-btn) {
		box-sizing: border-box;
		border-radius: 0;
		color: var(--rail-ink);
		border: 1px solid color-mix(in oklab, var(--color-primary-500) 30%, var(--rail-divider));
		background: color-mix(in oklab, var(--rail-ground) 82%, var(--color-primary-500));
		text-decoration: none;
		transition: background 150ms ease;
	}

	:global(.mob-donate-btn) {
		min-height: 2.75rem;
	}

	:global(.rail-donate-btn:hover),
	:global(.mob-donate-btn:hover) {
		background: color-mix(in oklab, var(--rail-ground) 74%, var(--color-primary-500));
	}

	.mobile-menu-panel {
		box-sizing: border-box;
		max-width: 100%;
		border-radius: 0;
		border: 1px solid var(--rail-divider);
		box-shadow: 0 8px 24px color-mix(in oklab, var(--color-surface-950) 18%, transparent);
	}

	.mobile-menu-close {
		min-height: 2.75rem;
		border-radius: 0;
		border: 1px solid var(--rail-divider);
		color: var(--rail-ink);
		background: color-mix(in oklab, var(--rail-ground) 94%, var(--rail-ink));
		font-weight: 700;
		text-align: left;
		text-transform: uppercase;
	}

	.mobile-menu-actions {
		grid-template-columns: repeat(3, minmax(0, 2.75rem)) minmax(0, 1fr);
		border-top: 1px solid var(--rail-divider);
	}

	.mobile-menu-link {
		min-height: 3.25rem;
		font-weight: 600;
	}

	.mobile-menu-legal {
		border-top: 1px solid var(--rail-divider);
	}

	.app-rail a:focus-visible,
	.mobile-menu-panel a:focus-visible,
	.mobile-menu-panel button:focus-visible {
		outline: 2px solid var(--rail-ink);
		outline-offset: -4px;
		box-shadow: inset 0 0 0 1px var(--color-primary-500);
	}
</style>
