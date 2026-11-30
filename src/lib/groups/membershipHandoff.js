import { isSafeInternalPath } from '#lib/security/navigation.js';

export const MEMBERSHIP_CONTACT_HANDOFF_TTL_MS = 30 * 60 * 1000;
const MEMBERSHIP_CONTACT_STORAGE_PREFIX = '3fp:membership_handoff_contact:';
const MEMBERSHIP_AUTO_JOIN_STORAGE_PREFIX = '3fp:membership_handoff_auto_join:';

/**
 * @typedef {{
 *   getItem: (key: string) => string | null;
 *   setItem: (key: string, value: string) => void;
 *   removeItem: (key: string) => void;
 * }} StorageLike
 */

/**
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string}
 */
function sanitizeParamText(value, maxLength = 120) {
	if (value === null || value === undefined) return '';
	let cleaned = '';
	for (const ch of String(value)) {
		const code = ch.charCodeAt(0);
		if (ch === '\\' || code < 0x20 || code === 0x7f) continue;
		cleaned += ch;
	}
	cleaned = cleaned.trim();
	return maxLength > 0 ? cleaned.slice(0, maxLength) : cleaned;
}

/**
 * Resolves browser storage buckets for short-lived handoffs.
 * When `storageOverride` is omitted, prefers `localStorage` with `sessionStorage`
 * fallback so magic links opened in a new browser tab preserve stashed club details.
 *
 * @param {StorageLike | null | undefined} [storageOverride]
 * @returns {StorageLike[]}
 */
function resolveHandoffStorages(storageOverride) {
	if (storageOverride !== undefined) {
		return storageOverride ? [storageOverride] : [];
	}
	if (typeof window === 'undefined') return [];
	/** @type {StorageLike[]} */
	const list = [];
	try {
		if (window.localStorage) list.push(window.localStorage);
	} catch {
		// Ignore restricted localStorage access.
	}
	try {
		if (window.sessionStorage && !list.includes(window.sessionStorage)) {
			list.push(window.sessionStorage);
		}
	} catch {
		// Ignore restricted sessionStorage access.
	}
	return list;
}

/**
 * @param {StorageLike[]} storages
 * @param {string} key
 */
function removeKeyFromStorages(storages, key) {
	for (const storage of storages) {
		try {
			storage.removeItem(key);
		} catch {
			// Ignore storage cleanup errors.
		}
	}
}

/**
 * @param {unknown} slug
 * @returns {string}
 */
export function buildMembershipContactStorageKey(slug) {
	const cleanSlug = sanitizeParamText(slug, 120);
	return cleanSlug ? `${MEMBERSHIP_CONTACT_STORAGE_PREFIX}${cleanSlug}` : '';
}

/**
 * @param {unknown} slug
 * @returns {string}
 */
export function buildMembershipAutoJoinStorageKey(slug) {
	const cleanSlug = sanitizeParamText(slug, 120);
	return cleanSlug ? `${MEMBERSHIP_AUTO_JOIN_STORAGE_PREFIX}${cleanSlug}` : '';
}

/**
 * @param {unknown} slug
 * @param {{
 *   fullName?: unknown;
 *   full_name?: unknown;
 *   email?: unknown;
 *   phone?: unknown;
 *   authEmail?: unknown;
 *   auth_email?: unknown;
 * }} [contact]
 * @param {{
 *   storage?: StorageLike | null;
 *   now?: number;
 *   ttlMs?: number;
 * }} [options]
 * @returns {boolean}
 */
export function stashMembershipContactHandoff(slug, contact = {}, options = {}) {
	const key = buildMembershipContactStorageKey(slug);
	const storages = resolveHandoffStorages(options.storage);
	if (!key || !storages.length) return false;

	const full_name = sanitizeParamText(contact?.fullName ?? contact?.full_name ?? '', 120);
	const email = sanitizeParamText(contact?.email ?? '', 254).toLowerCase();
	const phone = sanitizeParamText(contact?.phone ?? '', 40);
	const auth_email = sanitizeParamText(
		contact?.authEmail ?? contact?.auth_email ?? '',
		254
	).toLowerCase();

	if (!full_name && !email && !phone) {
		removeKeyFromStorages(storages, key);
		return false;
	}

	const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
	const ttlMs =
		Number.isFinite(options.ttlMs) && Number(options.ttlMs) > 0
			? Number(options.ttlMs)
			: MEMBERSHIP_CONTACT_HANDOFF_TTL_MS;
	const serialized = JSON.stringify({
		full_name,
		email,
		phone,
		...(auth_email ? { auth_email } : {}),
		expires_at: now + ttlMs
	});

	let wrote = false;
	for (const storage of storages) {
		try {
			storage.setItem(key, serialized);
			wrote = true;
		} catch {
			// Try remaining storage candidates.
		}
	}
	return wrote;
}

/**
 * @param {unknown} slug
 * @param {{
 *   storage?: StorageLike | null;
 *   now?: number;
 *   consume?: boolean;
 *   expectedEmail?: unknown;
 *   clearOnMismatch?: boolean;
 * }} [options]
 * @returns {{ full_name: string; email: string; phone: string } | null}
 */
export function consumeMembershipContactHandoff(slug, options = {}) {
	const key = buildMembershipContactStorageKey(slug);
	const storages = resolveHandoffStorages(options.storage);
	if (!key || !storages.length) return null;

	try {
		let raw = null;
		for (const storage of storages) {
			try {
				raw = storage.getItem(key);
				if (raw) break;
			} catch {
				// Try next storage candidate.
			}
		}
		if (!raw) return null;

		const parsed = JSON.parse(raw);
		const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
		const expiresAt = Number(parsed?.expires_at || 0);
		if (!parsed || typeof parsed !== 'object' || !Number.isFinite(expiresAt) || expiresAt <= now) {
			removeKeyFromStorages(storages, key);
			return null;
		}

		const full_name = sanitizeParamText(parsed.full_name, 120);
		const email = sanitizeParamText(parsed.email, 254).toLowerCase();
		const phone = sanitizeParamText(parsed.phone, 40);
		const boundEmail = sanitizeParamText(parsed.auth_email || parsed.email, 254).toLowerCase();

		if (options.expectedEmail !== undefined) {
			const expectedEmail = sanitizeParamText(options.expectedEmail ?? '', 254).toLowerCase();
			if (boundEmail && (!expectedEmail || expectedEmail !== boundEmail)) {
				if (options.clearOnMismatch === true) {
					removeKeyFromStorages(storages, key);
				}
				return null;
			}
		}

		if (options.consume !== false) {
			removeKeyFromStorages(storages, key);
		}

		if (!full_name && !email && !phone) return null;

		return { full_name, email, phone };
	} catch {
		removeKeyFromStorages(storages, key);
		return null;
	}
}

/**
 * @param {unknown} slug
 * @param {{ storage?: StorageLike | null }} [options]
 */
export function clearMembershipContactHandoff(slug, options = {}) {
	const key = buildMembershipContactStorageKey(slug);
	const storages = resolveHandoffStorages(options.storage);
	if (!key || !storages.length) return;
	removeKeyFromStorages(storages, key);
}

/**
 * Determines whether a program and tier qualify for automatic free public membership activation
 * after magic-link verification, modeled on `groupSnapshots.js` auto-follow rules.
 *
 * @param {Record<string, any> | null | undefined} program
 * @param {Record<string, any> | null | undefined} tier
 * @returns {boolean}
 */
export function canAutoJoinFreeMembershipTier(program, tier) {
	if (!program || program.enabled !== true) return false;
	if (program.access_mode === 'private_request') return false;
	const normalizedContributionMode =
		program.contribution_mode === 'required_fee'
			? 'paid'
			: String(program.contribution_mode || 'donation')
					.trim()
					.toLowerCase();
	if (normalizedContributionMode === 'paid') return false;
	if (!tier || tier.is_active === false) return false;
	if (tier.allow_custom_amount === true) return false;

	const monthlyAmount = Number(tier.monthly_amount_cents ?? tier.amount_cents ?? 0);
	const annualAmount = Number(tier.annual_amount_cents ?? 0);
	return monthlyAmount <= 0 && annualAmount <= 0;
}

/**
 * Returns true when a tier is a one-time or zero-dollar non-custom tier that should be
 * labeled `Free` without `/month` or `Monthly` copy.
 *
 * @param {Record<string, any> | null | undefined} tier
 * @returns {boolean}
 */
export function isFreeOrOneTimeMembershipTier(tier) {
	if (!tier || tier.allow_custom_amount === true) return false;
	if (tier.billing_type === 'one_time') {
		const amount = Number(tier.monthly_amount_cents ?? tier.amount_cents ?? 0);
		const annual = Number(tier.annual_amount_cents ?? 0);
		return amount <= 0 && annual <= 0;
	}
	const monthlyAmount = Number(tier.monthly_amount_cents ?? tier.amount_cents ?? 0);
	const annualAmount = Number(tier.annual_amount_cents ?? 0);
	return monthlyAmount <= 0 && annualAmount <= 0;
}

/**
 * Stashes a short-lived `auto_join` intent record in browser storage (never PII in URLs)
 * so returning from a magic link in the same browser can verify and complete a free join.
 *
 * @param {unknown} slug
 * @param {{
 *   tierId?: unknown;
 *   tier_id?: unknown;
 *   email?: unknown;
 * }} [intent]
 * @param {{
 *   storage?: StorageLike | null;
 *   now?: number;
 *   ttlMs?: number;
 * }} [options]
 * @returns {boolean}
 */
export function stashMembershipAutoJoinHandoff(slug, intent = {}, options = {}) {
	const cleanSlug = sanitizeParamText(slug, 120);
	const key = buildMembershipAutoJoinStorageKey(cleanSlug);
	const storages = resolveHandoffStorages(options.storage);
	if (!key || !storages.length) return false;

	const tier_id = sanitizeParamText(intent?.tierId ?? intent?.tier_id ?? '', 64);
	const email = sanitizeParamText(intent?.email ?? '', 254).toLowerCase();
	if (!tier_id) {
		removeKeyFromStorages(storages, key);
		return false;
	}

	const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
	const ttlMs =
		Number.isFinite(options.ttlMs) && Number(options.ttlMs) > 0
			? Number(options.ttlMs)
			: MEMBERSHIP_CONTACT_HANDOFF_TTL_MS;
	const serialized = JSON.stringify({
		auto_join: true,
		slug: cleanSlug,
		tier_id,
		email,
		expires_at: now + ttlMs
	});

	let wrote = false;
	for (const storage of storages) {
		try {
			storage.setItem(key, serialized);
			wrote = true;
		} catch {
			// Try remaining storage candidates.
		}
	}
	return wrote;
}

/**
 * Consumes and validates a stashed `auto_join` record for `slug`.
 *
 * @param {unknown} slug
 * @param {{
 *   storage?: StorageLike | null;
 *   now?: number;
 *   consume?: boolean;
 *   clearOnMismatch?: boolean;
 *   expectedTierId?: unknown;
 *   expectedEmail?: unknown;
 * }} [options]
 * @returns {{ tier_id: string; email: string } | null}
 */
export function consumeMembershipAutoJoinHandoff(slug, options = {}) {
	const cleanSlug = sanitizeParamText(slug, 120);
	const key = buildMembershipAutoJoinStorageKey(cleanSlug);
	const storages = resolveHandoffStorages(options.storage);
	if (!key || !storages.length) return null;

	try {
		let raw = null;
		for (const storage of storages) {
			try {
				raw = storage.getItem(key);
				if (raw) break;
			} catch {
				// Try next storage candidate.
			}
		}
		if (!raw) return null;

		const parsed = JSON.parse(raw);
		const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
		const expiresAt = Number(parsed?.expires_at || 0);
		if (
			!parsed ||
			typeof parsed !== 'object' ||
			parsed.auto_join !== true ||
			!Number.isFinite(expiresAt) ||
			expiresAt <= now
		) {
			removeKeyFromStorages(storages, key);
			return null;
		}

		const storedSlug = sanitizeParamText(parsed.slug, 120);
		const tier_id = sanitizeParamText(parsed.tier_id, 64);
		const email = sanitizeParamText(parsed.email, 254).toLowerCase();
		if (!tier_id || (storedSlug && storedSlug !== cleanSlug)) {
			removeKeyFromStorages(storages, key);
			return null;
		}

		const expectedTierId = sanitizeParamText(options.expectedTierId ?? '', 64);
		if (expectedTierId && expectedTierId !== tier_id) {
			if (options.clearOnMismatch === true) {
				removeKeyFromStorages(storages, key);
			}
			return null;
		}

		const expectedEmail = sanitizeParamText(options.expectedEmail ?? '', 254).toLowerCase();
		if (email && (!expectedEmail || expectedEmail !== email)) {
			if (options.clearOnMismatch === true) {
				removeKeyFromStorages(storages, key);
			}
			return null;
		}

		if (options.consume !== false) {
			removeKeyFromStorages(storages, key);
		}

		return {
			tier_id,
			email
		};
	} catch {
		removeKeyFromStorages(storages, key);
		return null;
	}
}

/**
 * @param {unknown} slug
 * @param {{ storage?: StorageLike | null }} [options]
 */
export function clearMembershipAutoJoinHandoff(slug, options = {}) {
	const key = buildMembershipAutoJoinStorageKey(slug);
	const storages = resolveHandoffStorages(options.storage);
	if (!key || !storages.length) return;
	removeKeyFromStorages(storages, key);
}

/**
 * Disposes both stashed contact PII and `auto_join` handoff entries for `slug`.
 *
 * @param {unknown} slug
 * @param {{ storage?: StorageLike | null }} [options]
 */
export function clearMembershipHandoff(slug, options = {}) {
	clearMembershipContactHandoff(slug, options);
	clearMembershipAutoJoinHandoff(slug, options);
}

/**
 * Extracts `<slug>` when `path` targets `/groups/<slug>/membership` (with optional query/hash).
 *
 * @param {unknown} path
 * @returns {string}
 */
export function extractMembershipSlugFromPath(path) {
	if (typeof path !== 'string') return '';
	const trimmed = path.trim();
	if (!trimmed.startsWith('/groups/')) return '';
	const pathname = trimmed.split(/[?#]/, 1)[0] || '';
	const match = /^\/groups\/([^/]+)\/membership\/?$/.exec(pathname);
	if (!match?.[1]) return '';
	try {
		return sanitizeParamText(decodeURIComponent(match[1]), 120);
	} catch {
		return '';
	}
}

/**
 * Submits the guest magic-link login request and stashes short-lived contact + `auto_join`
 * handoff state ONLY after `/api/v1/auth/login` succeeds. Any validation, network, or HTTP
 * failure disposes previously stashed handoff records so failed submissions never retain PII.
 *
 * @param {{
 *   slug?: unknown;
 *   tierId?: unknown;
 *   billingInterval?: unknown;
 *   customAmount?: unknown;
 *   autoJoin?: boolean;
 *   contact?: {
 *     full_name?: unknown;
 *     fullName?: unknown;
 *     email?: unknown;
 *     phone?: unknown;
 *   };
 *   honeypot?: string;
 *   turnstileToken?: string;
 *   fetchImpl?: typeof fetch;
 *   storage?: StorageLike | null;
 *   now?: number;
 *   ttlMs?: number;
 * }} [params]
 * @returns {Promise<{ ok: true; email: string; returnTo: string } | { ok: false; error: string }>}
 */
export async function submitMembershipMagicLinkHandoff({
	slug = '',
	tierId = '',
	billingInterval = '',
	customAmount = '',
	autoJoin = false,
	contact = {},
	honeypot = '',
	turnstileToken = '',
	fetchImpl = typeof fetch === 'function' ? fetch : undefined,
	storage,
	now,
	ttlMs
} = {}) {
	const cleanSlug = sanitizeParamText(slug, 120);
	const storageOptions = storage !== undefined ? { storage } : {};
	const normalizedEmail = sanitizeParamText(contact?.email ?? '', 254).toLowerCase();
	if (!cleanSlug || !normalizedEmail || !/^\S+@\S+\.\S+$/.test(normalizedEmail)) {
		if (cleanSlug) clearMembershipHandoff(cleanSlug, storageOptions);
		return { ok: false, error: 'Enter a valid email address.' };
	}

	const returnTo = buildMembershipReturnPath({
		slug: cleanSlug,
		tierId,
		billingInterval,
		customAmount,
		autoJoin
	});
	if (!isSafeInternalPath(returnTo) || returnTo === '/') {
		clearMembershipHandoff(cleanSlug, storageOptions);
		return {
			ok: false,
			error: 'Unable to prepare return link. Please reload and try again.'
		};
	}

	if (typeof fetchImpl !== 'function') {
		clearMembershipHandoff(cleanSlug, storageOptions);
		return { ok: false, error: 'Unable to send magic link right now.' };
	}

	try {
		const response = await fetchImpl('/api/v1/auth/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				email: normalizedEmail,
				createProfile: true,
				returnTo,
				honeypot,
				turnstileToken
			})
		});
		const payload = await response.json().catch(() => ({}));
		if (!response.ok) {
			clearMembershipHandoff(cleanSlug, storageOptions);
			return {
				ok: false,
				error: payload?.error || 'Unable to send magic link.'
			};
		}

		stashMembershipContactHandoff(
			cleanSlug,
			{
				fullName: contact?.fullName ?? contact?.full_name ?? '',
				email: normalizedEmail,
				phone: contact?.phone ?? '',
				authEmail: normalizedEmail
			},
			{
				...(storage !== undefined ? { storage } : {}),
				...(now !== undefined ? { now } : {}),
				...(ttlMs !== undefined ? { ttlMs } : {})
			}
		);
		if (autoJoin) {
			stashMembershipAutoJoinHandoff(
				cleanSlug,
				{
					tierId,
					email: normalizedEmail
				},
				{
					...(storage !== undefined ? { storage } : {}),
					...(now !== undefined ? { now } : {}),
					...(ttlMs !== undefined ? { ttlMs } : {})
				}
			);
		} else {
			clearMembershipAutoJoinHandoff(cleanSlug, storageOptions);
		}

		return {
			ok: true,
			email: normalizedEmail,
			returnTo
		};
	} catch (/** @type {any} */ err) {
		clearMembershipHandoff(cleanSlug, storageOptions);
		return {
			ok: false,
			error: err?.message || 'Unable to send magic link right now.'
		};
	}
}

/**
 * @param {unknown} value
 * @returns {'' | 'month' | 'year'}
 */
export function normalizeHandoffInterval(value) {
	const raw = sanitizeParamText(value, 16).toLowerCase();
	if (raw === 'year' || raw === 'annual' || raw === 'yearly') return 'year';
	if (raw === 'month' || raw === 'monthly') return 'month';
	return '';
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeHandoffAmount(value) {
	if (value === null || value === undefined) return '';
	const raw = sanitizeParamText(value, 24);
	if (!raw) return '';
	if (!/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(raw)) return '';
	const parsed = Number.parseFloat(raw);
	if (!Number.isFinite(parsed) || parsed < 0) return '';
	return raw;
}

/**
 * Builds the magic-link / sign-in return URL for a club membership page.
 * Intentionally includes ONLY non-PII selection params (`tier`, `interval`, `amount`, `auto_join`);
 * contact details (`name`, `email`, `phone`) must never be placed in URL query strings.
 *
 * @param {{
 *   slug?: unknown;
 *   tierId?: unknown;
 *   billingInterval?: unknown;
 *   customAmount?: unknown;
 *   autoJoin?: unknown;
 * }} [options]
 * @returns {string}
 */
export function buildMembershipReturnPath({
	slug = '',
	tierId = '',
	billingInterval = '',
	customAmount = '',
	autoJoin = false
} = {}) {
	const cleanSlug = sanitizeParamText(slug, 120);
	if (!cleanSlug) return '/';

	const basePath = `/groups/${encodeURIComponent(cleanSlug)}/membership`;
	if (!isSafeInternalPath(basePath)) return '/';

	const params = new URLSearchParams();
	const cleanTier = sanitizeParamText(tierId, 64);
	const cleanInterval = normalizeHandoffInterval(billingInterval);
	const cleanAmount = normalizeHandoffAmount(customAmount);
	const shouldAutoJoin = autoJoin === true || autoJoin === '1' || autoJoin === 1;

	if (cleanTier) params.set('tier', cleanTier);
	if (cleanInterval) params.set('interval', cleanInterval);
	if (cleanAmount) params.set('amount', cleanAmount);
	if (shouldAutoJoin) params.set('auto_join', '1');

	const query = params.toString();
	const candidate = query ? `${basePath}?${query}` : basePath;
	return isSafeInternalPath(candidate) ? candidate : basePath;
}

/**
 * @param {unknown} input
 * @returns {{ get: (key: string) => string | null } | null}
 */
function coerceSearchParamsLike(input) {
	if (input instanceof URLSearchParams) {
		return input;
	}
	if (typeof input === 'string') {
		const trimmed = input.trim();
		const queryIndex = trimmed.indexOf('?');
		const query = queryIndex >= 0 ? trimmed.slice(queryIndex + 1) : trimmed;
		return new URLSearchParams(query);
	}
	if (input && typeof input === 'object' && 'get' in input && typeof input.get === 'function') {
		return /** @type {{ get: (key: string) => string | null }} */ (input);
	}
	return null;
}

/**
 * @param {unknown} input
 * @returns {boolean}
 */
export function hasMembershipAutoJoinParam(input) {
	const params = coerceSearchParamsLike(input);
	if (!params) return false;
	const raw = sanitizeParamText(params.get('auto_join') || '', 8).toLowerCase();
	return raw === '1' || raw === 'true';
}

/**
 * Parses non-PII membership selection query parameters (`tier`, `interval`, `amount`, and optional `auto_join`).
 *
 * @param {unknown} input
 * @returns {{ tier: string; interval: '' | 'month' | 'year'; amount: string; auto_join?: true }}
 */
export function parseMembershipHandoffParams(input) {
	const params = coerceSearchParamsLike(input);
	if (!params) {
		return {
			tier: '',
			interval: '',
			amount: ''
		};
	}

	/** @type {{ tier: string; interval: '' | 'month' | 'year'; amount: string; auto_join?: true }} */
	const parsed = {
		tier: sanitizeParamText(params.get('tier') || '', 64),
		interval: normalizeHandoffInterval(params.get('interval') || ''),
		amount: normalizeHandoffAmount(params.get('amount') ?? params.get('custom_amount') ?? '')
	};
	if (hasMembershipAutoJoinParam(params)) {
		parsed.auto_join = true;
	}
	return parsed;
}

/**
 * @param {unknown} value
 * @returns {'' | 'program' | 'members'}
 */
export function normalizeMembershipManageViewParam(value) {
	const raw = sanitizeParamText(value, 32).toLowerCase();
	if (raw === 'program' || raw === 'setup' || raw === 'tiers' || raw === 'program-and-tiers') {
		return 'program';
	}
	if (raw === 'members' || raw === 'roster') {
		return 'members';
	}
	return '';
}

/**
 * @param {{ requestedView?: unknown; tiers?: Array<Record<string, any>> }} [options]
 * @returns {'program' | 'members'}
 */
export function resolveInitialMembershipManageView({ requestedView = '', tiers = [] } = {}) {
	const explicit = normalizeMembershipManageViewParam(requestedView);
	if (explicit) return explicit;
	const activeTiers = (Array.isArray(tiers) ? tiers : []).filter(
		(tier) => tier && tier.is_active !== false
	);
	return activeTiers.length === 0 ? 'program' : 'members';
}
