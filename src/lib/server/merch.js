import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import * as env from '$app/env/private';
import { normalizeUsStateCode } from '#lib/geo/usStates.js';
import { summarizeMerchOrderStatus } from '#lib/merch/status.js';
import { sendServerEmail as sendEmail } from '#lib/server/email';
import {
	calculatePrintfulShippingRatesV2,
	listPrintfulProductsWithVariantsV2,
	listPrintfulStoresV2,
	refreshPrintfulAccessToken,
	resolvePrintfulErrorMessage,
	sendPrintfulRequest
} from '#lib/server/printful';
import { createServiceSupabaseClient } from '#lib/server/supabaseClient';
import { getStripeClient, resolvePublicBaseUrl } from '#lib/server/stripe';
import { timingSafeStringEqual } from '#lib/server/security';

const MAIN_STORE_SLUG = 'main';
const MAX_CART_LINES = 30;
const MAX_QTY_PER_LINE = 20;
const MERCH_IMAGE_BUCKET = 'merch-media';
const MAX_PRODUCT_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_PRODUCT_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const PRINTFUL_PROVIDER = 'printful';
const PRINTFUL_ACCESS_TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const PRINTFUL_REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const GUEST_ORDER_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const QUOTE_TTL_MS = 15 * 60 * 1000;
const GUEST_ORDER_TOKEN_PREFIX = 'mgt_';
export const US_FALLBACK_SHIPPING_OPTION_ID = 'US_STANDARD_FALLBACK';
const US_FALLBACK_SHIPPING_BASE_CENTS = 599;
const US_FALLBACK_SHIPPING_EXTRA_ITEM_CENTS = 200;
const UNIFORM_GUEST_LOOKUP_MISS_ERROR = 'No matching order could be verified with those details.';
const UNIFORM_CONFIRMATION_AUTH_ERROR =
	'Unable to verify access to this order. Use the link from your confirmation email or look up your order below.';
export const PRINTFUL_PAUSED_SHOPPER_MESSAGE =
	'Apparel print fulfillment is temporarily paused while our team reconnects our print partner. Your cart and address are saved on this device.';
const MERCH_DB_PAGE_SIZE = 1000;
const MERCH_DB_MAX_PAGES = 100;

function escapeHtml(value) {
	return String(value ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

/**
 * Paginates a Supabase/PostgREST query across 1,000-row windows so aggregate
 * calculations (`refunded_cents`, `pending_refund_cents`, `refund_records`, and
 * `orderItemsByOrderId`) are never silently truncated by PostgREST's default 1,000-row cap.
 *
 * @param {(offset: number, endInclusive: number) => any} buildPageQuery
 * @returns {Promise<{ data: any[] | null, error: any }>}
 */
async function selectAllPostgrestPages(buildPageQuery) {
	/** @type {any[]} */
	const allRows = [];
	for (let page = 0; page < MERCH_DB_MAX_PAGES; page += 1) {
		const offset = page * MERCH_DB_PAGE_SIZE;
		const endInclusive = offset + MERCH_DB_PAGE_SIZE - 1;
		const query = buildPageQuery(offset, endInclusive);
		const supportsRange = typeof query?.range === 'function';
		const res = await (supportsRange ? query.range(offset, endInclusive) : query);
		if (res?.error) {
			return { data: null, error: res.error };
		}
		const batch = Array.isArray(res?.data) ? res.data : [];
		allRows.push(...batch);
		if (!supportsRange || batch.length < MERCH_DB_PAGE_SIZE) {
			return { data: allRows, error: null };
		}
	}
	return {
		data: null,
		error: { message: 'Exceeded maximum pagination depth while loading merch records.' }
	};
}

function normalizeEmail(value) {
	if (!value || typeof value !== 'string') return '';
	const cleaned = value.trim().toLowerCase();
	return /^\S+@\S+\.\S+$/.test(cleaned) ? cleaned : '';
}

function cleanText(value, maxLength = 0) {
	if (value === null || value === undefined) return '';
	const cleaned = String(value).trim();
	if (!maxLength) return cleaned;
	return cleaned.slice(0, maxLength);
}

/**
 * @template [T=number]
 * @param {any} value
 * @param {T} [fallback]
 * @returns {number | T}
 */
function normalizePositiveInt(value, fallback = /** @type {any} */ (0)) {
	const parsed = Number.parseInt(String(value ?? ''), 10);
	if (!Number.isFinite(parsed) || parsed < 0) return fallback;
	return parsed;
}

function toCents(value, fallback = 0) {
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.max(0, Math.round(parsed));
}

function formatCurrency(cents, currency = 'usd') {
	const amount = Number(cents || 0) / 100;
	try {
		return new Intl.NumberFormat('en-US', {
			style: 'currency',
			currency: String(currency || 'usd').toUpperCase()
		}).format(amount);
	} catch {
		return `$${amount.toFixed(2)}`;
	}
}

function normalizeCartItems(items) {
	if (!Array.isArray(items)) return [];
	const out = [];
	for (const raw of items.slice(0, MAX_CART_LINES)) {
		const variantId = cleanText(raw?.variantId || raw?.variant_id, 64);
		const quantity = normalizePositiveInt(raw?.quantity, 0);
		if (!variantId || quantity <= 0) continue;
		out.push({ variantId, quantity: Math.min(quantity, MAX_QTY_PER_LINE) });
	}
	return out;
}

function createOrderNumber() {
	const ts = Date.now().toString(36).toUpperCase();
	const suffix = randomBytes(3).toString('hex').toUpperCase();
	return `M-${ts}-${suffix}`;
}

/** @param {Record<string, any>} [address] */
function sanitizeAddress(address = {}) {
	const rawCountry = cleanText(address?.country || 'US', 32).toUpperCase();
	const country =
		rawCountry === 'US' || rawCountry === 'USA' || rawCountry === 'UNITED STATES'
			? 'US'
			: rawCountry.slice(0, 2);
	const rawState = cleanText(address?.state, 80);
	const normalizedUsState = country === 'US' ? normalizeUsStateCode(rawState) : '';
	return {
		line1: cleanText(address?.line1, 120),
		line2: cleanText(address?.line2, 120),
		city: cleanText(address?.city, 80),
		state: normalizedUsState || rawState,
		postal_code: cleanText(address?.postal_code, 20),
		country
	};
}

function inferImageExtension(contentType) {
	if (contentType.includes('jpeg')) return 'jpg';
	if (contentType.includes('png')) return 'png';
	if (contentType.includes('webp')) return 'webp';
	if (contentType.includes('gif')) return 'gif';
	return 'img';
}

function normalizeMerchImageFile(input) {
	if (!input || typeof input !== 'object') return null;
	if (typeof input.arrayBuffer !== 'function') return null;
	const size = Number(input.size || 0);
	if (size <= 0) return null;
	return input;
}

function summarizeOptionValues(optionValues) {
	if (!optionValues || typeof optionValues !== 'object') return '';
	return Object.entries(optionValues)
		.map(([k, v]) => `${k}: ${v}`)
		.join(' · ');
}

/** @param {any} [supabaseOverride] */
async function getServiceSupabase(supabaseOverride = null) {
	if (supabaseOverride) return supabaseOverride;
	const supabase = createServiceSupabaseClient();
	if (!supabase) {
		throw new Error('SUPABASE_SERVICE_ROLE_KEY is not configured.');
	}
	return supabase;
}

/**
 * @param {string} [slug]
 * @param {{ supabase?: any }} [options]
 */
export async function getMerchStoreBySlug(slug = MAIN_STORE_SLUG, options = {}) {
	const supabase = await getServiceSupabase(options?.supabase);
	const storeSlug = cleanText(slug || MAIN_STORE_SLUG, 64) || MAIN_STORE_SLUG;
	const { data: store, error } = await supabase
		.from('merch_stores')
		.select('*')
		.eq('slug', storeSlug)
		.maybeSingle();
	if (error) throw new Error(error.message);
	if (!store) throw new Error('Merch store not found.');
	return store;
}

async function getMerchStoreById(supabase, storeId) {
	const id = cleanText(storeId, 64);
	if (!id) return null;
	const { data: store, error } = await supabase
		.from('merch_stores')
		.select('*')
		.eq('id', id)
		.maybeSingle();
	if (error) throw new Error(error.message);
	return store ?? null;
}

async function getMerchStoreByGroupId(supabase, groupId) {
	if (!groupId) return null;
	const { data: store, error } = await supabase
		.from('merch_stores')
		.select('*')
		.eq('group_id', groupId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	return store ?? null;
}

function summarizePartnerAccount(account) {
	if (!account) return null;
	return {
		id: account.id,
		store_id: account.store_id,
		partner_provider: account.partner_provider,
		account_label: account.account_label || null,
		external_account_id: account.external_account_id || null,
		token_type: account.token_type || null,
		scopes: Array.isArray(account.scopes) ? account.scopes : [],
		access_token_expires_at: account.access_token_expires_at || null,
		refresh_token_expires_at: account.refresh_token_expires_at || null,
		connected_at: account.connected_at || null,
		disconnected_at: account.disconnected_at || null,
		last_refreshed_at: account.last_refreshed_at || null,
		last_error: account.last_error || null,
		updated_at: account.updated_at || null
	};
}

async function getMerchPartnerAccountRecord(
	supabase,
	storeId,
	partnerProvider = PRINTFUL_PROVIDER
) {
	const { data, error } = await supabase
		.from('merch_partner_accounts')
		.select('*')
		.eq('store_id', storeId)
		.eq('partner_provider', partnerProvider)
		.maybeSingle();
	if (error) throw new Error(error.message);
	return data ?? null;
}

function buildPrintfulRefreshExpiry() {
	return new Date(Date.now() + PRINTFUL_REFRESH_TOKEN_TTL_MS).toISOString();
}

function parsePrintfulPartnerRef(value) {
	const cleaned = cleanText(value, 2000);
	if (!cleaned) return null;

	if (cleaned.startsWith('{')) {
		try {
			const parsed = JSON.parse(cleaned);
			const productId = cleanText(parsed?.product_id || parsed?.productId, 120);
			const variantId = cleanText(parsed?.variant_id || parsed?.variantId, 120);
			const catalogVariantId = cleanText(
				parsed?.catalog_variant_id || parsed?.catalogVariantId,
				120
			);
			if ((!productId || !variantId) && !catalogVariantId) return null;
			return {
				productId,
				variantId,
				catalogVariantId,
				placements: normalizePrintfulPlacements(parsed?.placements)
			};
		} catch {
			return null;
		}
	}

	const [productId, variantId] = cleaned.split(':').map((entry) => cleanText(entry, 120));
	if (!productId || !variantId) return null;
	return { productId, variantId };
}

function normalizePrintfulPlacements(placements) {
	if (!Array.isArray(placements)) return [];
	const normalized = [];
	for (const placement of placements) {
		const layers = [];
		for (const layer of Array.isArray(placement?.layers) ? placement.layers : []) {
			const layerId = cleanText(layer?.id, 120);
			const layerUrl = cleanText(layer?.url, 2000);
			if (!layerId && !layerUrl) continue;

			const normalizedLayer = {};
			if (layerId) normalizedLayer.id = layerId;
			if (layerUrl) normalizedLayer.url = layerUrl;

			const layerType = cleanText(layer?.type, 40);
			if (layerType) normalizedLayer.type = layerType;
			if (layer?.position && typeof layer.position === 'object')
				normalizedLayer.position = layer.position;
			if (Array.isArray(layer?.layer_options) && layer.layer_options.length) {
				normalizedLayer.layer_options = layer.layer_options;
			}
			layers.push(normalizedLayer);
		}
		if (!layers.length) continue;

		const normalizedPlacement = { layers };
		const placementName = cleanText(placement?.placement, 120);
		if (placementName) normalizedPlacement.placement = placementName;
		const technique = cleanText(placement?.technique, 120);
		if (technique) normalizedPlacement.technique = technique;
		if (Array.isArray(placement?.placement_options) && placement.placement_options.length) {
			normalizedPlacement.placement_options = placement.placement_options;
		}
		normalized.push(normalizedPlacement);
	}
	return normalized;
}

function buildPrintfulItemPayload(item) {
	const printfulRef = parsePrintfulPartnerRef(item.partner_variant_ref || '');
	if (!printfulRef?.catalogVariantId && (!printfulRef?.productId || !printfulRef?.variantId)) {
		throw new Error('Printful v2 items require product/variant ids or a catalog variant id.');
	}

	const catalogVariantId = normalizePositiveInt(printfulRef.catalogVariantId, null);
	const productTemplateId = normalizePositiveInt(printfulRef.productId, null);
	const templateVariantId = normalizePositiveInt(printfulRef.variantId, null);
	/** @type {Record<string, any> | null} */
	let payload = null;

	if (catalogVariantId) {
		payload = {
			source: 'catalog',
			catalog_variant_id: catalogVariantId,
			quantity: item.quantity,
			retail_price: (item.unit_price_cents / 100).toFixed(2),
			name: `${item.product_name} - ${item.variant_name}`
		};
	} else if (productTemplateId && templateVariantId) {
		payload = {
			source: 'product_template',
			product_template_id: productTemplateId,
			variant_id: templateVariantId,
			quantity: item.quantity,
			retail_price: (item.unit_price_cents / 100).toFixed(2),
			name: `${item.product_name} - ${item.variant_name}`
		};
	} else {
		throw new Error(
			'Printful order item is missing a numeric catalog variant id. Re-sync the catalog and try again.'
		);
	}

	const placements = normalizePrintfulPlacements(printfulRef.placements);
	if (placements.length) {
		payload.placements = placements;
	}
	return payload;
}

/** @param {any} message */
function isPrintfulPartnerAuthFailureMessage(message) {
	const cleaned = cleanText(message, 400);
	if (!cleaned) return false;
	return /refresh[_\s-]*token|invalid_grant|not connected for this merch store|re-?authorize|authorization[_\s-]*code|client_id|client_secret/i.test(
		cleaned
	);
}

/** @param {any} error */
function isTransientPrintfulOAuthError(error) {
	if (!error) return false;
	if (error?.code === 'timeout') return true;
	const status = Number(error?.status || 0);
	if (status === 429 || status >= 500) return true;
	return false;
}

/** @param {any} error */
export function isPrintfulReconnectRequiredError(error) {
	if (!error) return false;
	if (error?.printfulReconnectRequired === true || error?.code === 'printful_auth_required') {
		return true;
	}
	if (isTransientPrintfulOAuthError(error)) return false;
	return isPrintfulPartnerAuthFailureMessage(error?.message);
}

/**
 * @param {any} store
 * @param {any} account
 * @param {number} [nowMs]
 */
export function isPrintfulPartnerHealthy(store, account, nowMs = Date.now()) {
	if (normalizePositiveInt(store?.printful_store_id, 0) <= 0) return false;
	if (!account || account.disconnected_at) return false;
	if (!cleanText(account.refresh_token, 4000)) return false;
	if (account.refresh_token_expires_at) {
		const expMs = Date.parse(account.refresh_token_expires_at);
		if (Number.isFinite(expMs) && expMs <= nowMs) return false;
	}
	const metadata =
		account.metadata && typeof account.metadata === 'object' && !Array.isArray(account.metadata)
			? account.metadata
			: {};
	if (metadata.auth_reconnect_required === true) return false;
	if (isPrintfulPartnerAuthFailureMessage(account.last_error)) return false;
	return true;
}

/**
 * @param {any} supabase
 * @param {any} store
 * @param {any} tokenSet
 * @param {{ connectedAt?: string | null, disconnectedAt?: string | null, lastError?: string | null }} [options]
 */
async function upsertPrintfulPartnerAccountRecord(
	supabase,
	store,
	tokenSet,
	{ connectedAt = null, disconnectedAt = null, lastError = null } = {}
) {
	const storeLabel = cleanText(store?.name, 160) || 'Printful';
	const nowIso = new Date().toISOString();
	const payload = {
		store_id: store.id,
		partner_provider: PRINTFUL_PROVIDER,
		account_label: storeLabel,
		external_account_id: cleanText(store?.slug, 160) || null,
		access_token: cleanText(tokenSet?.accessToken, 4000) || null,
		refresh_token: cleanText(tokenSet?.refreshToken, 4000) || null,
		token_type: cleanText(tokenSet?.tokenType, 40) || 'Bearer',
		scopes: Array.isArray(tokenSet?.scopes) ? tokenSet.scopes : [],
		access_token_expires_at: tokenSet?.accessTokenExpiresAt || null,
		refresh_token_expires_at:
			tokenSet?.refreshTokenExpiresAt ||
			(tokenSet?.refreshToken ? buildPrintfulRefreshExpiry() : null),
		connected_at: connectedAt || nowIso,
		disconnected_at: disconnectedAt,
		last_refreshed_at: nowIso,
		last_error: lastError,
		metadata: {
			store_slug: store.slug,
			recipient_type: store.recipient_type
		},
		updated_at: nowIso
	};

	const { data, error } = await supabase
		.from('merch_partner_accounts')
		.upsert(payload, { onConflict: 'store_id,partner_provider' })
		.select('*')
		.single();
	if (error) throw new Error(error.message);
	return data ?? null;
}

/**
 * @param {any} supabase
 * @param {string} storeId
 * @param {string | null} message
 * @param {{ authReconnectRequired?: boolean, existingAccount?: any }} [options]
 */
async function setPrintfulPartnerError(
	supabase,
	storeId,
	message,
	{ authReconnectRequired = false, existingAccount = undefined } = {}
) {
	const nowIso = new Date().toISOString();
	/** @type {Record<string, any>} */
	const patch = {
		last_error: cleanText(message, 1000) || null,
		updated_at: nowIso
	};
	if (authReconnectRequired) {
		const account =
			existingAccount !== undefined
				? existingAccount
				: await getMerchPartnerAccountRecord(supabase, storeId, PRINTFUL_PROVIDER).catch(
						() => null
					);
		if (account) {
			const baseMeta =
				account.metadata && typeof account.metadata === 'object' && !Array.isArray(account.metadata)
					? account.metadata
					: {};
			patch.metadata = {
				...baseMeta,
				auth_reconnect_required: true,
				auth_failed_at: baseMeta.auth_failed_at || nowIso
			};
		}
	}
	const { error } = await supabase
		.from('merch_partner_accounts')
		.update(patch)
		.eq('store_id', storeId)
		.eq('partner_provider', PRINTFUL_PROVIDER);
	if (error) throw new Error(error.message);
}

/**
 * Sends one deduplicated email per Printful authorization outage to store administrators.
 *
 * @param {any} supabase
 * @param {any} store
 * @param {string} [reason]
 * @param {{ fetchImpl?: typeof fetch }} [options]
 */
async function notifyAdminsOfPrintfulAuthFailure(
	supabase,
	store,
	reason = '',
	{ fetchImpl = undefined } = {}
) {
	if (!store?.id) return { sent: false, reason: 'missing_store' };
	try {
		const account = await getMerchPartnerAccountRecord(supabase, store.id, PRINTFUL_PROVIDER);
		if (!account) return { sent: false, reason: 'no_partner_account' };
		const baseMeta =
			account.metadata && typeof account.metadata === 'object' && !Array.isArray(account.metadata)
				? account.metadata
				: {};
		if (cleanText(baseMeta.auth_alert_sent_at, 64)) {
			return { sent: false, deduplicated: true };
		}
		const adminEmails = await getAdminEmails(supabase);
		if (!adminEmails.length) {
			return { sent: false, reason: 'no_admin_emails' };
		}

		const nowIso = new Date().toISOString();
		const claimedMeta = {
			...baseMeta,
			auth_reconnect_required: true,
			auth_failed_at: baseMeta.auth_failed_at || nowIso,
			auth_alert_sent_at: nowIso,
			auth_alert_error: cleanText(reason, 300) || null
		};
		const { error: claimError } = await supabase
			.from('merch_partner_accounts')
			.update({
				metadata: claimedMeta,
				updated_at: nowIso
			})
			.eq('store_id', store.id)
			.eq('partner_provider', PRINTFUL_PROVIDER);
		if (claimError) {
			return { sent: false, reason: claimError.message };
		}

		const baseUrl = resolvePublicBaseUrl().replace(/\/+$/, '');
		const managePath =
			store.recipient_type === 'group' && store.slug
				? `/groups/${encodeURIComponent(store.slug)}/manage/presence`
				: '/merch/manage?tab=settings&section=printful';
		const manageUrl = `${baseUrl}${managePath}`;
		const storeName = cleanText(store.name, 160) || '3 Feet Please Merch';
		const detail = cleanText(reason, 300) || 'Printful authorization expired or was revoked.';

		try {
			await sendEmail(
				{
					to: adminEmails,
					subject: `Action Required: Reconnect Printful for ${storeName}`,
					html: [
						`<p>Printful authorization failed for <strong>${escapeHtml(storeName)}</strong>, so Printful apparel checkout has been temporarily paused.</p>`,
						`<p><strong>Reported error:</strong> ${escapeHtml(detail)}</p>`,
						`<p><a href="${escapeHtml(manageUrl)}">Open Merch Settings to reconnect Printful</a></p>`
					].join(''),
					text: [
						`Printful authorization failed for ${storeName}, so Printful apparel checkout has been temporarily paused.`,
						`Reported error: ${detail}`,
						`Reconnect Printful: ${manageUrl}`
					].join('\n\n'),
					tags: [{ Name: 'context', Value: 'merch-printful-auth-alert' }]
				},
				fetchImpl ? { fetch: fetchImpl } : undefined
			);
			return { sent: true, recipients: adminEmails };
		} catch (sendErr) {
			await supabase
				.from('merch_partner_accounts')
				.update({
					metadata: {
						...baseMeta,
						auth_reconnect_required: true,
						auth_failed_at: baseMeta.auth_failed_at || nowIso,
						auth_alert_sent_at: null
					},
					updated_at: new Date().toISOString()
				})
				.eq('store_id', store.id)
				.eq('partner_provider', PRINTFUL_PROVIDER)
				.catch(() => {});
			return { sent: false, reason: sendErr?.message || 'email_send_failed' };
		}
	} catch (err) {
		return { sent: false, reason: err?.message || 'alert_failed' };
	}
}

/**
 * @param {any} supabase
 * @param {any} store
 * @param {{ forceRefresh?: boolean, fetchImpl?: typeof fetch }} [options]
 */
async function getValidPrintfulAccessToken(
	supabase,
	store,
	{ forceRefresh = false, fetchImpl = undefined } = {}
) {
	const account = await getMerchPartnerAccountRecord(supabase, store.id, PRINTFUL_PROVIDER);
	if (!account || !account.refresh_token || account.disconnected_at) {
		const missingError =
			/** @type {Error & { code?: string, printfulReconnectRequired?: boolean }} */ (
				new Error('Printful is not connected for this merch store.')
			);
		missingError.code = 'printful_auth_required';
		missingError.printfulReconnectRequired = true;
		if (account && !account.disconnected_at) {
			await setPrintfulPartnerError(supabase, store.id, missingError.message, {
				authReconnectRequired: true,
				existingAccount: account
			}).catch(() => {});
			await notifyAdminsOfPrintfulAuthFailure(supabase, store, missingError.message, { fetchImpl });
		}
		throw missingError;
	}

	const accessToken = cleanText(account.access_token, 4000);
	const expiresAtMs = Date.parse(account.access_token_expires_at || '');
	const refreshExpiresAtMs = Date.parse(account.refresh_token_expires_at || '');
	const refreshTokenExpired =
		Number.isFinite(refreshExpiresAtMs) && refreshExpiresAtMs <= Date.now();
	if (
		!forceRefresh &&
		!refreshTokenExpired &&
		accessToken &&
		(!Number.isFinite(expiresAtMs) ||
			expiresAtMs > Date.now() + PRINTFUL_ACCESS_TOKEN_REFRESH_BUFFER_MS)
	) {
		return accessToken;
	}

	try {
		const refreshed = await refreshPrintfulAccessToken({ refreshToken: account.refresh_token });
		const updatedAccount = await upsertPrintfulPartnerAccountRecord(supabase, store, refreshed, {
			connectedAt: account.connected_at || new Date().toISOString()
		});
		return cleanText(updatedAccount?.access_token, 4000);
	} catch (error) {
		const authReconnectRequired = !isTransientPrintfulOAuthError(error);
		if (authReconnectRequired && error && typeof error === 'object') {
			error.code = 'printful_auth_required';
			error.printfulReconnectRequired = true;
		}
		await setPrintfulPartnerError(
			supabase,
			store.id,
			error?.message || 'Failed to refresh token.',
			{
				authReconnectRequired,
				existingAccount: account
			}
		).catch(() => {});
		if (authReconnectRequired) {
			await notifyAdminsOfPrintfulAuthFailure(
				supabase,
				store,
				error?.message || 'Failed to refresh Printful OAuth token.',
				{ fetchImpl }
			);
		}
		throw error;
	}
}

function isPrintfulAuthenticationError(error) {
	if (Number(error?.status) === 401) return true;
	const message = cleanText(error?.message, 400);
	return /\b401\b|unauthorized|invalid[_\s-]*token|expired[_\s-]*token/i.test(message);
}

/**
 * @template T
 * @param {any} supabase
 * @param {any} store
 * @param {(accessToken: string) => Promise<T>} operation
 * @param {{ forceInitialRefresh?: boolean, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<T>}
 */
async function withPrintfulTokenRefreshRetry(
	supabase,
	store,
	operation,
	{ forceInitialRefresh = false, fetchImpl = undefined } = {}
) {
	let accessToken = await getValidPrintfulAccessToken(supabase, store, {
		forceRefresh: forceInitialRefresh,
		fetchImpl
	});
	try {
		return await operation(accessToken);
	} catch (error) {
		if (!forceInitialRefresh && isPrintfulAuthenticationError(error)) {
			accessToken = await getValidPrintfulAccessToken(supabase, store, {
				forceRefresh: true,
				fetchImpl
			});
			return await operation(accessToken);
		}
		throw error;
	}
}

function normalizePrintfulStoreSummary(rawStore) {
	if (!rawStore || typeof rawStore !== 'object') return null;
	const id = cleanText(rawStore?.id || rawStore?.store_id, 120);
	if (!id) return null;
	return {
		id,
		name:
			cleanText(rawStore?.name || rawStore?.store_name || rawStore?.label, 200) || `Store ${id}`,
		type: cleanText(rawStore?.type || rawStore?.kind, 120) || null,
		status: cleanText(rawStore?.status, 120) || null,
		isDefault: rawStore?.is_default === true
	};
}

function parseMoneyStringToCents(value, fallback = 0) {
	if (typeof value === 'number' && Number.isFinite(value)) {
		return Math.max(0, Math.round(value * 100));
	}
	const cleaned = cleanText(value, 120).replace(/[^0-9.-]/g, '');
	if (!cleaned) return fallback;
	const parsed = Number(cleaned);
	return Number.isFinite(parsed) ? Math.max(0, Math.round(parsed * 100)) : fallback;
}

function extractPrintfulProductName(product) {
	return (
		cleanText(
			product?.name ||
				product?.display_name ||
				product?.title ||
				product?.external_data?.name ||
				product?.sync_product?.name,
			160
		) || 'Printful Product'
	);
}

function extractPrintfulProductDescription(product) {
	return (
		cleanText(
			product?.description ||
				product?.external_data?.description ||
				product?.sync_product?.description ||
				product?.product?.description,
			3000
		) || null
	);
}

function extractPrintfulProductImageUrl(product) {
	return (
		cleanText(
			product?.thumbnail_url ||
				product?.image ||
				product?.image_url ||
				product?.product?.image ||
				product?.external_data?.image_url,
			2000
		) || null
	);
}

function resolveMerchProductImages(product) {
	const seen = new Set();
	const ordered = [];
	const push = (value) => {
		const url = cleanText(value, 2000);
		if (!url || seen.has(url)) return;
		seen.add(url);
		ordered.push(url);
	};

	const metadataImages = Array.isArray(product?.metadata?.printful_images)
		? product.metadata.printful_images
		: [];
	for (const image of metadataImages) push(image);
	push(product?.image_url);

	return ordered;
}

async function collectPrintfulProductImageGallery({ accessToken, storeId, product }) {
	const seen = new Set();
	const images = [];
	const details = [];
	const addImage = (url, source, extra = {}) => {
		const cleanUrl = cleanText(url, 2000);
		if (!cleanUrl || seen.has(cleanUrl)) return;
		seen.add(cleanUrl);
		images.push(cleanUrl);
		details.push({
			url: cleanUrl,
			source,
			placement: cleanText(extra?.placement, 120) || null,
			catalog_variant_id: cleanText(extra?.catalogVariantId, 120) || null
		});
	};

	// Only ingest store-synced visuals. Catalog-variant image endpoints return generic/full mockup sets
	// that do not respect a merchant's selected mockups and can omit artwork overlays.
	const featuredImageUrl = extractPrintfulProductImageUrl(product);
	if (featuredImageUrl) addImage(featuredImageUrl, 'sync_product_thumbnail');
	addImage(product?.thumbnail_url, 'sync_product_thumbnail');
	addImage(product?.preview_url, 'sync_product_preview');
	addImage(product?.image_url, 'sync_product_image');

	for (const variant of Array.isArray(product?.variants) ? product.variants : []) {
		addImage(variant?.thumbnail_url, 'sync_variant_thumbnail');
		addImage(variant?.preview_url, 'sync_variant_preview');
		addImage(variant?.image_url, 'sync_variant_image');

		for (const file of Array.isArray(variant?.files) ? variant.files : []) {
			addImage(file?.preview_url, 'sync_variant_file_preview');
			addImage(file?.thumbnail_url, 'sync_variant_file_thumbnail');
			addImage(file?.url, 'sync_variant_file');
		}

		for (const placement of Array.isArray(variant?.placements) ? variant.placements : []) {
			for (const layer of Array.isArray(placement?.layers) ? placement.layers : []) {
				addImage(layer?.url, 'sync_variant_layer', { placement: placement?.placement || null });
			}
		}
	}

	return {
		featuredImageUrl: images[0] || featuredImageUrl || null,
		images,
		details
	};
}

function collectPrintfulOptionValues(variant) {
	const optionValues = {};
	const explicitColor = cleanText(
		variant?.color ||
			variant?.color_name ||
			variant?.catalog_color ||
			variant?.external_data?.color,
		80
	);
	const explicitSize = cleanText(
		variant?.size || variant?.size_name || variant?.catalog_size || variant?.external_data?.size,
		80
	);
	if (explicitColor) optionValues.color = explicitColor;
	if (explicitSize) optionValues.size = explicitSize;

	for (const option of Array.isArray(variant?.options) ? variant.options : []) {
		const key = cleanText(option?.id || option?.name || option?.option || option?.title, 80)
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '_');
		const value = cleanText(option?.value || option?.display_value || option?.name, 80);
		if (!key || !value) continue;
		if (key.includes('color') && !optionValues.color) optionValues.color = value;
		else if (key.includes('size') && !optionValues.size) optionValues.size = value;
		else optionValues[key] = value;
	}

	return optionValues;
}

function extractPrintfulVariantName(variant) {
	return (
		cleanText(
			variant?.name || variant?.display_name || variant?.title || variant?.variant_name,
			160
		) || 'Variant'
	);
}

function buildPrintfulPartnerVariantRef({ productId, variantId, catalogVariantId, placements }) {
	const payload = {
		product_id: cleanText(productId, 120),
		variant_id: cleanText(variantId, 120)
	};
	const cleanCatalogVariantId = cleanText(catalogVariantId, 120);
	if (cleanCatalogVariantId) payload.catalog_variant_id = cleanCatalogVariantId;
	const normalizedPlacements = normalizePrintfulPlacements(placements);
	if (normalizedPlacements.length) payload.placements = normalizedPlacements;
	return JSON.stringify(payload);
}

function parseStrictPositiveUsdCents(value) {
	if (typeof value === 'number') {
		if (!Number.isFinite(value) || value <= 0) return null;
		const cents = Math.round(value * 100);
		if (cents <= 0 || Math.abs(value * 100 - cents) > 1e-6) return null;
		return cents;
	}
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (!/^\$?\d+(?:\.\d{1,2})?$/.test(trimmed)) return null;
		const numeric = Number(trimmed.replace(/^\$/, ''));
		if (!Number.isFinite(numeric) || numeric <= 0) return null;
		const cents = Math.round(numeric * 100);
		return cents > 0 ? cents : null;
	}
	return null;
}

function parseOptionalDeliveryDays(value) {
	if (value === undefined || value === null || value === '') return { ok: true, days: null };
	if (typeof value === 'number') {
		if (!Number.isInteger(value) || value < 0 || value > 365) return { ok: false, days: null };
		return { ok: true, days: value };
	}
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (!/^\d+$/.test(trimmed)) return { ok: false, days: null };
		const parsed = Number.parseInt(trimmed, 10);
		if (!Number.isFinite(parsed) || parsed < 0 || parsed > 365) return { ok: false, days: null };
		return { ok: true, days: parsed };
	}
	return { ok: false, days: null };
}

function parseProviderExpiryTimestampMs(rawExpiry) {
	if (rawExpiry === undefined || rawExpiry === null) return { present: false, expiresAtMs: null };
	if (typeof rawExpiry === 'string' && rawExpiry.trim() === '') {
		return { present: false, expiresAtMs: null };
	}
	if (typeof rawExpiry === 'number') {
		if (!Number.isFinite(rawExpiry) || rawExpiry <= 0) return { present: true, expiresAtMs: null };
		const ms = rawExpiry < 1e12 ? Math.round(rawExpiry * 1000) : Math.round(rawExpiry);
		return { present: true, expiresAtMs: ms };
	}
	if (typeof rawExpiry === 'string') {
		const trimmed = rawExpiry.trim();
		if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
			const numeric = Number(trimmed);
			if (!Number.isFinite(numeric) || numeric <= 0) return { present: true, expiresAtMs: null };
			const ms = numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric);
			return { present: true, expiresAtMs: ms };
		}
		const parsedMs = Date.parse(trimmed);
		return { present: true, expiresAtMs: Number.isFinite(parsedMs) ? parsedMs : null };
	}
	return { present: true, expiresAtMs: null };
}

export function normalizePrintfulShippingOption(option, { now = Date.now() } = {}) {
	if (!option || typeof option !== 'object' || Array.isArray(option)) return null;
	const id = cleanText(
		option?.id || option?.shipping || option?.shipping_id || option?.rate_id,
		120
	);
	if (!id || id.toUpperCase() === US_FALLBACK_SHIPPING_OPTION_ID) return null;

	const rawCurrency =
		typeof option?.currency === 'string' ? option.currency.trim().toUpperCase() : '';
	if (rawCurrency !== 'USD') return null;

	const rawRate = option?.rate ?? option?.price ?? option?.shipping_rate ?? option?.amount;
	const amountCents = parseStrictPositiveUsdCents(rawRate);
	if (!amountCents || amountCents <= 0) return null;

	const minDelivery = parseOptionalDeliveryDays(option?.min_delivery_days);
	const maxDelivery = parseOptionalDeliveryDays(option?.max_delivery_days);
	if (!minDelivery.ok || !maxDelivery.ok) return null;
	if (
		minDelivery.days !== null &&
		maxDelivery.days !== null &&
		maxDelivery.days < minDelivery.days
	) {
		return null;
	}

	const rawExpiry =
		option?.expires_at ??
		option?.expiresAt ??
		option?.expiration ??
		option?.valid_until ??
		option?.validUntil ??
		option?.quote_expires_at;
	const parsedExpiry = parseProviderExpiryTimestampMs(rawExpiry);
	if (parsedExpiry.present) {
		if (!parsedExpiry.expiresAtMs || parsedExpiry.expiresAtMs <= now) {
			return null;
		}
	}

	return {
		id,
		name: cleanText(option?.name || option?.shipping_name || option?.shipping, 160) || 'Shipping',
		amountCents,
		currency: 'USD',
		minDeliveryDays: minDelivery.days,
		maxDeliveryDays: maxDelivery.days,
		expiresAt: parsedExpiry.expiresAtMs ? new Date(parsedExpiry.expiresAtMs).toISOString() : null,
		isFallback: false,
		raw: option
	};
}

function buildPrintfulRecipient(address, order = {}) {
	return {
		full_name: cleanText(order?.customer_name, 160) || 'Customer',
		address1: address.line1,
		address2: address.line2 || undefined,
		city: address.city,
		state_code: address.state,
		country_code: address.country,
		zip: address.postal_code,
		email: cleanText(order?.customer_email, 200) || undefined,
		phone_number: cleanText(order?.customer_phone, 60) || undefined
	};
}

function buildPrintfulShippingRecipient(address) {
	/** @type {Record<string, any>} */
	const recipient = {
		address1: address.line1,
		city: address.city,
		state_code: normalizeUsStateCode(address.state) || address.state,
		country_code: 'US',
		zip: address.postal_code
	};
	if (address.line2) recipient.address2 = address.line2;
	return recipient;
}

export function buildUsFallbackPrintfulShippingOptions(printfulLines) {
	const totalQuantity = (Array.isArray(printfulLines) ? printfulLines : []).reduce(
		(sum, line) => sum + Math.max(1, toCents(line?.quantity, 1)),
		0
	);
	const amountCents =
		US_FALLBACK_SHIPPING_BASE_CENTS +
		Math.max(0, totalQuantity - 1) * US_FALLBACK_SHIPPING_EXTRA_ITEM_CENTS;
	return [
		{
			id: US_FALLBACK_SHIPPING_OPTION_ID,
			name: 'Standard US Shipping (Estimated)',
			amountCents,
			currency: 'USD',
			minDeliveryDays: 5,
			maxDeliveryDays: 8,
			isFallback: true,
			requiresAcceptance: true
		}
	];
}

function buildPrintfulShippingItemPayload(item) {
	const directCatalogVariantId = normalizePositiveInt(
		item?.catalog_variant_id ?? item?.catalogVariantId,
		null
	);
	const printfulRef = parsePrintfulPartnerRef(item?.partner_variant_ref || '');
	const placements = normalizePrintfulPlacements(printfulRef?.placements);

	const catalogVariantId =
		directCatalogVariantId || normalizePositiveInt(printfulRef?.catalogVariantId, null);
	if (catalogVariantId) {
		/** @type {Record<string, any>} */
		const payload = {
			source: 'catalog',
			catalog_variant_id: catalogVariantId,
			quantity: item.quantity
		};
		if (placements.length) payload.placements = placements;
		return payload;
	}

	if (!printfulRef) {
		throw new Error('Printful item reference is missing or invalid.');
	}

	const fallbackCatalogVariantId = normalizePositiveInt(printfulRef.variantId, null);
	if (fallbackCatalogVariantId) {
		/** @type {Record<string, any>} */
		const payload = {
			source: 'catalog',
			catalog_variant_id: fallbackCatalogVariantId,
			quantity: item.quantity
		};
		if (placements.length) payload.placements = placements;
		return payload;
	}

	throw new Error(
		'Printful shipping item is missing a numeric catalog variant id. Re-sync the catalog and try again.'
	);
}

export async function getOrCreateGroupMerchStore(group) {
	const supabase = await getServiceSupabase();
	if (!group?.id) throw new Error('Group is required.');

	const existing = await getMerchStoreByGroupId(supabase, group.id);
	if (existing) return existing;

	const payload = {
		slug: cleanText(group.slug, 64),
		name: `${cleanText(group.name, 120) || 'Group'} Merch`,
		description: `Official merch from ${cleanText(group.name, 120) || 'this group'}.`,
		group_id: group.id,
		recipient_type: 'group',
		is_active: false,
		updated_at: new Date().toISOString()
	};

	const { data, error } = await supabase.from('merch_stores').insert(payload).select('*').single();
	if (error) throw new Error(error.message);
	return data ?? null;
}

export async function getExistingGroupMerchStore(groupId) {
	const supabase = await getServiceSupabase();
	return getMerchStoreByGroupId(supabase, groupId);
}

export async function getPrintfulConnectionSummaryForStoreSlug(storeSlug = MAIN_STORE_SLUG) {
	const supabase = await getServiceSupabase();
	const store = await getMerchStoreBySlug(storeSlug);
	const account = await getMerchPartnerAccountRecord(supabase, store.id, PRINTFUL_PROVIDER);
	return summarizePartnerAccount(account);
}

export async function getPrintfulConnectionSummaryForGroup(groupId) {
	const supabase = await getServiceSupabase();
	const store = await getMerchStoreByGroupId(supabase, groupId);
	if (!store) return null;
	const account = await getMerchPartnerAccountRecord(supabase, store.id, PRINTFUL_PROVIDER);
	return summarizePartnerAccount(account);
}

export async function connectPrintfulForStore({
	store,
	tokenSet,
	supabase: supabaseOverride = null
}) {
	const supabase = await getServiceSupabase(supabaseOverride);
	const account = await upsertPrintfulPartnerAccountRecord(supabase, store, tokenSet);
	const summary = summarizePartnerAccount(account);
	let resolvedPrintfulStoreId = normalizePositiveInt(store?.printful_store_id, 0);

	try {
		const availableStores = (await listPrintfulStoresV2({ accessToken: tokenSet?.accessToken }))
			.map(normalizePrintfulStoreSummary)
			.filter(Boolean);
		const matchingExisting =
			resolvedPrintfulStoreId > 0
				? availableStores.find((entry) => Number(entry?.id) === resolvedPrintfulStoreId)
				: null;
		const selectedStore =
			matchingExisting ||
			availableStores.find((entry) => entry?.isDefault) ||
			(availableStores.length === 1 ? availableStores[0] : null);

		if (selectedStore?.id) {
			resolvedPrintfulStoreId = normalizePositiveInt(selectedStore.id, 0);
			await updateMerchStorePrintfulSettings(supabase, store.id, {
				printfulStoreId: selectedStore.id,
				printfulSyncEnabled: true,
				printfulLastSyncError: null
			});
		} else {
			await updateMerchStorePrintfulSettings(supabase, store.id, {
				printfulLastSyncError: null
			});
		}
	} catch (storeError) {
		await updateMerchStorePrintfulSettings(supabase, store.id, {
			printfulLastSyncError: storeError?.message || 'Unable to determine authorized Printful store.'
		}).catch(() => {});
	}

	return {
		...summary,
		printful_store_id: resolvedPrintfulStoreId > 0 ? resolvedPrintfulStoreId : null
	};
}

export async function disconnectPrintfulForStore(storeId) {
	const supabase = await getServiceSupabase();
	const store = cleanText(storeId, 64);
	if (!store) throw new Error('Store id is required.');

	const { error } = await supabase
		.from('merch_partner_accounts')
		.update({
			access_token: null,
			refresh_token: null,
			access_token_expires_at: null,
			refresh_token_expires_at: null,
			disconnected_at: new Date().toISOString(),
			last_error: null,
			updated_at: new Date().toISOString()
		})
		.eq('store_id', store)
		.eq('partner_provider', PRINTFUL_PROVIDER);
	if (error) throw new Error(error.message);

	await supabase
		.from('merch_stores')
		.update({
			printful_store_id: null,
			printful_sync_enabled: false,
			printful_last_sync_error: null,
			updated_at: new Date().toISOString()
		})
		.eq('id', store);
}

async function updateMerchStorePrintfulSettings(supabase, storeId, changes) {
	/** @type {Record<string, any>} */
	const payload = { updated_at: new Date().toISOString() };
	if (changes.printfulStoreId !== undefined) {
		const storeIdValue = normalizePositiveInt(changes.printfulStoreId, 0);
		payload.printful_store_id = storeIdValue > 0 ? storeIdValue : null;
	}
	if (changes.printfulSyncEnabled !== undefined) {
		payload.printful_sync_enabled = changes.printfulSyncEnabled === true;
	}
	if (changes.printfulLastSyncedAt !== undefined) {
		payload.printful_last_synced_at = changes.printfulLastSyncedAt || null;
	}
	if (changes.printfulLastSyncError !== undefined) {
		payload.printful_last_sync_error = cleanText(changes.printfulLastSyncError, 1000) || null;
	}

	const { data, error } = await supabase
		.from('merch_stores')
		.update(payload)
		.eq('id', storeId)
		.select('*')
		.single();
	if (error) throw new Error(error.message);
	return data ?? null;
}

async function listPrintfulStoresForStore(supabase, store) {
	if (!store?.id) return [];
	const stores = await withPrintfulTokenRefreshRetry(supabase, store, (accessToken) =>
		listPrintfulStoresV2({ accessToken })
	);
	return stores.map(normalizePrintfulStoreSummary).filter((entry) => entry !== null);
}

function buildImportedProductSlug(name, externalProductId) {
	const base = slugifyName(name) || 'printful-product';
	const suffix = cleanText(externalProductId, 40)
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
	return `${base}-${suffix || 'pf'}`.slice(0, 80);
}

async function syncPrintfulCatalogForStoreInternal(
	supabase,
	store,
	{ accessToken, printfulStoreId }
) {
	const syncedAt = new Date().toISOString();
	const products = await listPrintfulProductsWithVariantsV2({
		accessToken,
		storeId: printfulStoreId
	});

	if (!products.length) {
		throw new Error(
			'Printful returned no synced products for the selected store. Confirm the selected Printful store has synced products, then retry Import / Sync.'
		);
	}

	const seenProductIds = new Set();
	const seenVariantIdsByProductId = new Map();
	let syncedProducts = 0;
	let syncedVariants = 0;

	for (const product of products) {
		const externalProductId = cleanText(product?.id, 120);
		if (!externalProductId) continue;
		seenProductIds.add(externalProductId);
		const imageGallery = await collectPrintfulProductImageGallery({
			accessToken,
			storeId: printfulStoreId,
			product
		});

		const productPayload = {
			store_id: store.id,
			name: extractPrintfulProductName(product),
			slug: buildImportedProductSlug(extractPrintfulProductName(product), externalProductId),
			description: extractPrintfulProductDescription(product),
			image_url: imageGallery.featuredImageUrl || extractPrintfulProductImageUrl(product),
			status: 'active',
			default_partner: PRINTFUL_PROVIDER,
			source_of_truth: 'printful',
			external_provider: PRINTFUL_PROVIDER,
			external_product_id: externalProductId,
			external_store_id: normalizePositiveInt(printfulStoreId, 0) || null,
			external_synced_at: syncedAt,
			metadata: {
				printful_product: product,
				printful_featured_image: imageGallery.featuredImageUrl || null,
				printful_images: imageGallery.images,
				printful_image_details: imageGallery.details
			},
			updated_at: syncedAt
		};

		const { data: productRows, error: productError } = await supabase
			.from('merch_products')
			.upsert(productPayload, { onConflict: 'store_id,external_provider,external_product_id' })
			.select('*')
			.single();
		if (productError) throw new Error(productError.message);
		const localProduct = productRows;
		if (!localProduct?.id) continue;
		syncedProducts += 1;

		const seenVariantIds = new Set();
		for (const variant of Array.isArray(product?.variants) ? product.variants : []) {
			const externalVariantId = cleanText(variant?.id, 120);
			if (!externalVariantId) continue;
			seenVariantIds.add(externalVariantId);

			const priceCents = parseMoneyStringToCents(
				variant?.retail_price ?? variant?.price ?? variant?.price_data?.retail_price,
				0
			);
			if (priceCents <= 0) continue;

			const costCents = parseMoneyStringToCents(
				variant?.price ?? variant?.cost ?? variant?.price_data?.price,
				0
			);
			const optionValues = collectPrintfulOptionValues(variant);
			const catalogVariantId = cleanText(
				variant?.catalog_variant_id || variant?.catalogVariantId,
				120
			);
			const variantPayload = {
				product_id: localProduct.id,
				name: extractPrintfulVariantName(variant),
				sku: cleanText(variant?.sku || variant?.external_id, 120) || null,
				option_values: optionValues,
				partner_provider: PRINTFUL_PROVIDER,
				partner_variant_ref: buildPrintfulPartnerVariantRef({
					productId: externalProductId,
					variantId: externalVariantId,
					catalogVariantId,
					placements: Array.isArray(variant?.placements) ? variant.placements : undefined
				}),
				price_cents: priceCents,
				cost_cents: costCents || null,
				is_active:
					variant?.is_enabled === false || variant?.availability_status === 'discontinued'
						? false
						: true,
				catalog_variant_id: normalizePositiveInt(catalogVariantId, null),
				external_variant_id: externalVariantId,
				external_synced_at: syncedAt,
				inventory_count:
					variant?.in_stock === false
						? 0
						: Number.isFinite(Number(variant?.stock))
							? Number(variant.stock)
							: null,
				updated_at: syncedAt
			};

			const { error: variantError } = await supabase
				.from('merch_product_variants')
				.upsert(variantPayload, { onConflict: 'product_id,external_variant_id' });
			if (variantError) throw new Error(variantError.message);
			syncedVariants += 1;
		}

		seenVariantIdsByProductId.set(localProduct.id, seenVariantIds);
	}

	const { data: existingImportedProducts, error: existingImportedProductsError } = await supabase
		.from('merch_products')
		.select('id, external_product_id')
		.eq('store_id', store.id)
		.eq('external_provider', PRINTFUL_PROVIDER);
	if (existingImportedProductsError) throw new Error(existingImportedProductsError.message);

	for (const localProduct of existingImportedProducts ?? []) {
		if (!seenProductIds.has(cleanText(localProduct.external_product_id, 120))) {
			const { error } = await supabase
				.from('merch_products')
				.update({ status: 'archived', updated_at: syncedAt })
				.eq('id', localProduct.id);
			if (error) throw new Error(error.message);
			continue;
		}

		const seenVariantIds = seenVariantIdsByProductId.get(localProduct.id) || new Set();
		const { data: localVariants, error: localVariantsError } = await supabase
			.from('merch_product_variants')
			.select('id, external_variant_id')
			.eq('product_id', localProduct.id)
			.eq('partner_provider', PRINTFUL_PROVIDER);
		if (localVariantsError) throw new Error(localVariantsError.message);
		for (const localVariant of localVariants ?? []) {
			if (seenVariantIds.has(cleanText(localVariant.external_variant_id, 120))) continue;
			const { error } = await supabase
				.from('merch_product_variants')
				.update({ is_active: false, updated_at: syncedAt })
				.eq('id', localVariant.id);
			if (error) throw new Error(error.message);
		}
	}

	await updateMerchStorePrintfulSettings(supabase, store.id, {
		printfulStoreId,
		printfulLastSyncedAt: syncedAt,
		printfulLastSyncError: null
	});

	return {
		syncedAt,
		productCount: syncedProducts,
		variantCount: syncedVariants
	};
}

export async function updatePrintfulStoreSelection({
	storeSlug = MAIN_STORE_SLUG,
	printfulStoreId,
	syncEnabled = true
}) {
	const supabase = await getServiceSupabase();
	const store = await getMerchStoreBySlug(storeSlug);
	const selectedStoreId = normalizePositiveInt(printfulStoreId, 0);
	if (selectedStoreId <= 0) throw new Error('Select a Printful store.');

	const availableStores = await listPrintfulStoresForStore(supabase, store);
	if (!availableStores.some((entry) => Number(entry?.id) === selectedStoreId)) {
		throw new Error('The selected Printful store is not available for this connection.');
	}

	return updateMerchStorePrintfulSettings(supabase, store.id, {
		printfulStoreId: selectedStoreId,
		printfulSyncEnabled: syncEnabled === true
	});
}

/**
 * Rotates the Printful OAuth access and refresh tokens for a store, extending the 90-day refresh TTL.
 *
 * @param {{ storeSlug?: string, storeId?: string | null, supabase?: any, fetchImpl?: typeof fetch }} [options]
 */
export async function rotatePrintfulTokensForStore({
	storeSlug = MAIN_STORE_SLUG,
	storeId = null,
	supabase: supabaseOverride = null,
	fetchImpl = undefined
} = {}) {
	const supabase = await getServiceSupabase(supabaseOverride);
	const store = storeId
		? await getMerchStoreById(supabase, storeId)
		: await getMerchStoreBySlug(storeSlug, { supabase });
	if (!store?.id) throw new Error('Merch store not found.');

	await getValidPrintfulAccessToken(supabase, store, {
		forceRefresh: true,
		fetchImpl
	});
	const account = await getMerchPartnerAccountRecord(supabase, store.id, PRINTFUL_PROVIDER);
	return summarizePartnerAccount(account);
}

/**
 * @param {{
 *   storeSlug?: string,
 *   storeId?: string | null,
 *   forceTokenRefresh?: boolean,
 *   supabase?: any,
 *   fetchImpl?: typeof fetch
 * }} [options]
 */
export async function syncPrintfulCatalogForStore({
	storeSlug = MAIN_STORE_SLUG,
	storeId = null,
	forceTokenRefresh = false,
	supabase: supabaseOverride = null,
	fetchImpl = undefined
} = {}) {
	const supabase = await getServiceSupabase(supabaseOverride);
	const store = storeId
		? await getMerchStoreById(supabase, storeId)
		: await getMerchStoreBySlug(storeSlug, { supabase });
	if (!store?.id) throw new Error('Merch store not found.');
	const printfulStoreId = normalizePositiveInt(store.printful_store_id, 0);
	if (printfulStoreId <= 0) throw new Error('Choose a Printful store before importing products.');

	try {
		const result = await withPrintfulTokenRefreshRetry(
			supabase,
			store,
			(accessToken) =>
				syncPrintfulCatalogForStoreInternal(supabase, store, {
					accessToken,
					printfulStoreId
				}),
			{ forceInitialRefresh: forceTokenRefresh, fetchImpl }
		);
		await setPrintfulPartnerError(supabase, store.id, null).catch(() => {});
		return result;
	} catch (error) {
		await updateMerchStorePrintfulSettings(supabase, store.id, {
			printfulLastSyncError: error?.message || 'Printful sync failed.'
		}).catch(() => {});
		throw error;
	}
}

/**
 * Rotates Printful OAuth tokens and syncs catalog products/variants for scheduled cron runs.
 *
 * @param {{
 *   storeSlug?: string | null,
 *   storeId?: string | null,
 *   supabase?: any,
 *   fetchImpl?: typeof fetch
 * }} [options]
 */
export async function runScheduledPrintfulSync({
	storeSlug = null,
	storeId = null,
	supabase: supabaseOverride = null,
	fetchImpl = undefined
} = {}) {
	const supabase = await getServiceSupabase(supabaseOverride);
	const targetStoreId = cleanText(storeId, 64);
	const targetStoreSlug = cleanText(storeSlug, 64);

	let query = supabase
		.from('merch_stores')
		.select('id, slug, name, recipient_type, printful_store_id, printful_sync_enabled');
	if (targetStoreId) {
		query = query.eq('id', targetStoreId);
	} else if (targetStoreSlug) {
		query = query.eq('slug', targetStoreSlug);
	} else {
		query = query.eq('printful_sync_enabled', true).not('printful_store_id', 'is', null);
	}

	const { data: stores, error: storesError } = await query;
	if (storesError) throw new Error(storesError.message);

	const results = [];
	for (const store of stores ?? []) {
		try {
			await rotatePrintfulTokensForStore({
				storeId: store.id,
				supabase,
				fetchImpl
			});
			const syncSummary = await syncPrintfulCatalogForStore({
				storeId: store.id,
				supabase,
				fetchImpl
			});
			results.push({
				storeId: store.id,
				slug: store.slug,
				ok: true,
				tokensRotated: true,
				...syncSummary
			});
		} catch (error) {
			const message = cleanText(error?.message, 1000) || 'Printful sync failed.';
			await updateMerchStorePrintfulSettings(supabase, store.id, {
				printfulLastSyncError: message
			}).catch(() => {});
			results.push({
				storeId: store.id,
				slug: store.slug,
				ok: false,
				authReconnectRequired: isPrintfulReconnectRequiredError(error),
				error: message
			});
		}
	}

	const syncedCount = results.filter((entry) => entry.ok).length;
	const failedCount = results.length - syncedCount;
	return {
		ok: failedCount === 0,
		syncedCount,
		failedCount,
		results
	};
}

async function getStoreTaxSettings(supabase, storeId) {
	const { data, error } = await supabase
		.from('merch_tax_settings')
		.select('*')
		.eq('store_id', storeId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	return data ?? { mode: 'none', flat_rate_bps: 0, notes: '' };
}

async function getStoreStripeAccount(supabase, store) {
	if (!store) return null;
	let query = supabase.from('donation_accounts').select('*');
	if (store.recipient_type === 'group' && store.group_id) {
		query = query.eq('group_id', store.group_id);
	} else {
		query = query.eq('id', 'main');
	}
	const { data, error } = await query.maybeSingle();
	if (error) throw new Error(error.message);
	return data ?? null;
}

async function getMerchProductsWithVariants(supabase, storeId, includeInactive = false) {
	const productQuery = supabase
		.from('merch_products')
		.select('*')
		.eq('store_id', storeId)
		.order('created_at', { ascending: false });
	if (!includeInactive) productQuery.eq('status', 'active');

	const { data: products, error: productError } = await productQuery;
	if (productError) throw new Error(productError.message);

	const productIds = Array.from(
		new Set((products ?? []).map((product) => product.id).filter(Boolean))
	);
	if (!productIds.length) return [];

	const variantQuery = supabase
		.from('merch_product_variants')
		.select('*')
		.in('product_id', productIds)
		.order('sort_order', { ascending: true })
		.order('created_at', { ascending: true });
	if (!includeInactive) variantQuery.eq('is_active', true);

	const { data: variants, error: variantError } = await variantQuery;
	if (variantError) throw new Error(variantError.message);

	const productMap = new Map(
		(products ?? []).map((product) => {
			const images = resolveMerchProductImages(product);
			return [
				product.id,
				{
					...product,
					images,
					featured_image_url: images[0] || null,
					variants: []
				}
			];
		})
	);
	for (const variant of variants ?? []) {
		const target = productMap.get(variant.product_id);
		if (!target) continue;
		target.variants.push(variant);
	}
	return Array.from(productMap.values());
}

async function getStoreFulfillmentMethods(supabase, storeId, includeInactive = false) {
	const methodsQuery = supabase
		.from('merch_fulfillment_methods')
		.select('*')
		.eq('store_id', storeId)
		.order('sort_order', { ascending: true })
		.order('created_at', { ascending: true });
	if (!includeInactive) methodsQuery.eq('is_active', true);

	const { data: methods, error: methodsError } = await methodsQuery;
	if (methodsError) throw new Error(methodsError.message);

	const methodIds = (methods ?? []).map((method) => method.id);
	if (!methodIds.length) return [];

	const { data: rules, error: rulesError } = await supabase
		.from('merch_shipping_rules')
		.select('*')
		.in('fulfillment_method_id', methodIds)
		.order('sort_order', { ascending: true })
		.order('created_at', { ascending: true });
	if (
		rulesError &&
		!String(rulesError.message || '').includes(
			'relation "public.merch_shipping_rules" does not exist'
		)
	) {
		throw new Error(rulesError.message);
	}

	const ruleMap = new Map();
	for (const rule of rules ?? []) {
		const list = ruleMap.get(rule.fulfillment_method_id) || [];
		list.push(rule);
		ruleMap.set(rule.fulfillment_method_id, list);
	}

	return (methods ?? []).map((method) => ({
		...method,
		shipping_rules: ruleMap.get(method.id) || []
	}));
}

export function sanitizePublicMerchProduct(product) {
	if (!product || typeof product !== 'object') return product;
	const rawMetadata =
		product.metadata && typeof product.metadata === 'object' && !Array.isArray(product.metadata)
			? product.metadata
			: {};
	const {
		printful_product: _omitPrintfulProduct,
		printful_image_details: _omitPrintfulImageDetails,
		...publicMetadata
	} = rawMetadata;

	const publicVariants = Array.isArray(product.variants)
		? product.variants.map((variant) => {
				if (!variant || typeof variant !== 'object') return variant;
				const {
					cost_cents: _omitCostCents,
					partner_variant_ref: _omitPartnerVariantRef,
					...publicVariant
				} = variant;
				return publicVariant;
			})
		: [];

	return {
		...product,
		metadata: publicMetadata,
		variants: publicVariants
	};
}

/**
 * @param {string} [storeSlug]
 * @param {{ supabase?: any }} [options]
 */
export async function getPublicMerchCatalog(storeSlug = MAIN_STORE_SLUG, options = {}) {
	const supabase = await getServiceSupabase(options?.supabase);
	const store = await getMerchStoreBySlug(storeSlug, { supabase });
	const [products, taxSettings, fulfillmentMethods, stripeAccount, printfulAccount] =
		await Promise.all([
			getMerchProductsWithVariants(supabase, store.id, false),
			getStoreTaxSettings(supabase, store.id),
			getStoreFulfillmentMethods(supabase, store.id, false),
			getStoreStripeAccount(supabase, store),
			getMerchPartnerAccountRecord(supabase, store.id, PRINTFUL_PROVIDER).catch(() => null)
		]);
	const sellableProducts = (products ?? []).filter(
		(product) =>
			Array.isArray(product?.variants) &&
			product.variants.some((variant) => Number(variant?.price_cents || 0) > 0)
	);
	const sanitizedProducts = sellableProducts.map(sanitizePublicMerchProduct);
	return {
		store,
		taxSettings,
		fulfillmentMethods,
		products: sanitizedProducts,
		canCheckout: Boolean(stripeAccount?.stripe_account_id && stripeAccount?.charges_enabled),
		printfulFulfillmentAvailable: isPrintfulPartnerHealthy(store, printfulAccount),
		stripeAccount
	};
}

function extractAddressFromPayload(payload = {}) {
	return sanitizeAddress({
		line1: payload?.line1 || payload?.address1,
		line2: payload?.line2 || payload?.address2,
		city: payload?.city,
		state: payload?.state,
		postal_code: payload?.postalCode || payload?.postal_code,
		country: payload?.country || 'US'
	});
}

function validateAddress(address) {
	return Boolean(
		address.line1 && address.city && address.state && address.postal_code && address.country
	);
}

function isUnitedStatesCountry(value) {
	const country = cleanText(value || 'US', 32).toUpperCase();
	return country === 'US' || country === 'USA' || country === 'UNITED STATES';
}

export function isValidUsPostalCode(value) {
	return /^\d{5}(?:-\d{4})?$/.test(cleanText(value, 20));
}

export function validateUsShippingAddress(address) {
	if (!address || typeof address !== 'object') return false;
	return Boolean(
		validateAddress(address) &&
		isUnitedStatesCountry(address.country) &&
		normalizeUsStateCode(address.state) &&
		isValidUsPostalCode(address.postal_code)
	);
}

function calculateManualFulfillmentFee(method, lines) {
	if (!method) return { feeCents: 0, matchedRule: null };
	if (method.method_type !== 'shipping') {
		return { feeCents: toCents(method.base_fee_cents, 0), matchedRule: null };
	}

	const mode = cleanText(method.rate_rule_mode, 20) || 'flat';
	if (mode === 'flat') {
		return { feeCents: toCents(method.base_fee_cents, 0), matchedRule: null };
	}

	const quantity = lines.reduce((sum, line) => sum + toCents(line.quantity, 0), 0);
	const subtotalCents = lines.reduce((sum, line) => sum + toCents(line.lineTotalCents, 0), 0);
	const metricValue = mode === 'subtotal' ? subtotalCents : quantity;
	const matchedRule = (Array.isArray(method.shipping_rules) ? method.shipping_rules : []).find(
		(rule) => {
			if (cleanText(rule.metric_type, 20) !== mode) return false;
			const min = toCents(rule.min_value, 0);
			const max = rule.max_value === null ? null : toCents(rule.max_value, 0);
			return metricValue >= min && (max === null || metricValue <= max);
		}
	);

	return {
		feeCents: matchedRule ? toCents(matchedRule.rate_cents, 0) : toCents(method.base_fee_cents, 0),
		matchedRule: matchedRule || null
	};
}

export function getMerchGuestOrderTokenSecret(explicitSecret = '') {
	return (
		cleanText(explicitSecret, 400) ||
		cleanText(env.MERCH_GUEST_TOKEN_SECRET, 400) ||
		cleanText(env.STRIPE_CONNECT_STATE_SECRET, 400)
	);
}

function isMissingMerchMigrationRpcError(error) {
	const code = cleanText(error?.code, 40).toUpperCase();
	if (
		code === 'PGRST202' ||
		code === 'PGRST204' ||
		code === 'PGRST205' ||
		code === '42883' ||
		code === '42P01' ||
		code === '42703'
	) {
		return true;
	}
	const message = cleanText(error?.message, 400).toLowerCase();
	return (
		message.includes('could not find the function') ||
		message.includes('could not find the') ||
		message.includes('does not exist') ||
		message.includes('schema cache')
	);
}

function computeMerchQuoteVersion({
	storeId,
	lines,
	manualMethod,
	manualFeeCents,
	printfulLinesCount,
	selectedPrintfulOption,
	printfulShippingFeeCents,
	usingFallbackRates,
	fallbackAccepted,
	needsShippingAddress,
	address,
	subtotalCents,
	taxCents,
	fulfillmentFeeCents,
	donationCents,
	totalCents
}) {
	const canonicalItems = (Array.isArray(lines) ? lines : [])
		.map((line) => ({
			variantId: cleanText(line.variantId, 64),
			quantity: toCents(line.quantity, 0),
			unitPriceCents: toCents(line.unitPriceCents, 0),
			lineTotalCents: toCents(line.lineTotalCents, 0),
			partnerProvider: cleanText(line.partnerProvider, 24),
			partnerVariantRef: cleanText(line.partnerVariantRef, 240)
		}))
		.sort((a, b) => a.variantId.localeCompare(b.variantId));

	const payload = {
		v: 1,
		storeId: cleanText(storeId, 64),
		currency: 'usd',
		items: canonicalItems,
		manual: {
			methodId: manualMethod?.id || null,
			feeCents: toCents(manualFeeCents, 0),
			requiresAddress: Boolean(manualMethod?.requires_address)
		},
		printful: {
			present: printfulLinesCount > 0,
			optionId: selectedPrintfulOption?.id || null,
			feeCents: toCents(printfulShippingFeeCents, 0),
			usingFallbackRates: Boolean(usingFallbackRates),
			isFallback: Boolean(selectedPrintfulOption?.isFallback),
			fallbackAccepted: Boolean(fallbackAccepted)
		},
		destination: needsShippingAddress
			? {
					state: normalizeUsStateCode(address?.state) || '',
					postalCode: cleanText(address?.postal_code, 20),
					country: cleanText(address?.country, 8)
				}
			: null,
		totals: {
			subtotalCents: toCents(subtotalCents, 0),
			taxCents: toCents(taxCents, 0),
			fulfillmentFeeCents: toCents(fulfillmentFeeCents, 0),
			donationCents: toCents(donationCents, 0),
			totalCents: toCents(totalCents, 0)
		}
	};

	const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 32);
	return `mqv1_${digest}`;
}

export function createMerchQuoteToken({
	storeId,
	quoteVersion,
	totalCents,
	currency = 'usd',
	issuedAtMs = Date.now(),
	expiresAtMs = Date.now() + QUOTE_TTL_MS,
	secret = ''
}) {
	const signingSecret = getMerchGuestOrderTokenSecret(secret);
	if (!signingSecret) return null;
	const cleanStoreId = cleanText(storeId, 64);
	const cleanQuoteVersion = cleanText(quoteVersion, 120);
	const normalizedTotal = toCents(totalCents, 0);
	if (!cleanStoreId || !cleanQuoteVersion || normalizedTotal <= 0) return null;

	const body = {
		v: 1,
		purpose: 'merch_quote',
		storeId: cleanStoreId,
		quoteVersion: cleanQuoteVersion,
		totalCents: normalizedTotal,
		currency: cleanText(currency, 12).toLowerCase() || 'usd',
		iat: Math.floor(issuedAtMs),
		exp: Math.floor(expiresAtMs)
	};
	const encoded = Buffer.from(JSON.stringify(body)).toString('base64url');
	const signature = createHmac('sha256', signingSecret)
		.update(`merch_quote_v1:${encoded}`)
		.digest('base64url');
	return `mqt_${encoded}.${signature}`;
}

export function verifyMerchQuoteToken(
	token,
	{ secret = '', now = Date.now(), ignoreExpiry = false } = {}
) {
	if (!token || typeof token !== 'string') return null;
	const trimmed = token.trim();
	if (!trimmed.startsWith('mqt_')) return null;
	const raw = trimmed.slice(4);
	const parts = raw.split('.');
	if (parts.length !== 2) return null;
	const [encoded, receivedSig] = parts;
	if (!encoded || !receivedSig) return null;

	const signingSecret = getMerchGuestOrderTokenSecret(secret);
	if (!signingSecret) return null;

	const expectedSig = createHmac('sha256', signingSecret)
		.update(`merch_quote_v1:${encoded}`)
		.digest('base64url');
	const receivedBuf = Buffer.from(receivedSig);
	const expectedBuf = Buffer.from(expectedSig);
	if (receivedBuf.length !== expectedBuf.length || !timingSafeEqual(receivedBuf, expectedBuf)) {
		return null;
	}

	/** @type {any} */
	let parsed = null;
	try {
		parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
	} catch {
		return null;
	}
	if (!parsed || parsed.v !== 1 || parsed.purpose !== 'merch_quote') return null;
	const storeId = cleanText(parsed.storeId, 64);
	const quoteVersion = cleanText(parsed.quoteVersion, 120);
	const currency = cleanText(parsed.currency, 12).toLowerCase();
	const totalCents = Number(parsed.totalCents);
	const exp = Number(parsed.exp);
	const iat = Number(parsed.iat || 0);
	if (
		!storeId ||
		!quoteVersion ||
		currency !== 'usd' ||
		!Number.isInteger(totalCents) ||
		totalCents <= 0 ||
		!Number.isFinite(exp)
	) {
		return null;
	}
	const expired = exp <= now;
	if (expired && !ignoreExpiry) return null;
	return {
		storeId,
		quoteVersion,
		totalCents,
		currency,
		iat,
		exp,
		expired
	};
}

/** @returns {Promise<{ ok: false, status: number, code?: string, retryable?: boolean, error: string, quote?: any } | { ok: true, quote: any }>} */
export async function calculateMerchQuote({
	storeId,
	items,
	manualFulfillmentMethodId = /** @type {string | null} */ (null),
	printfulShippingOptionId = /** @type {string | null} */ (null),
	shippingAddress = {},
	donationCents = 0,
	requireExplicitShippingSelection = false,
	acceptFallbackShipping = false,
	acceptedFallbackAmountCents = /** @type {number | string | null} */ (null),
	now = Date.now(),
	quoteTtlMs = QUOTE_TTL_MS,
	secret = ''
}) {
	const supabase = await getServiceSupabase();
	const cartItems = normalizeCartItems(items);
	if (!cartItems.length) {
		return { ok: false, status: 400, error: 'Cart is empty.' };
	}

	const address = extractAddressFromPayload(shippingAddress || {});
	if (cleanText(address.country, 8) && !isUnitedStatesCountry(address.country)) {
		return {
			ok: false,
			status: 400,
			error: 'Merch shipping is currently limited to the United States.'
		};
	}

	const variantIds = Array.from(new Set(cartItems.map((item) => item.variantId)));
	const [{ data: variants, error: variantError }, store, taxSettings, fulfillmentMethods] =
		await Promise.all([
			supabase.from('merch_product_variants').select('*').in('id', variantIds),
			getMerchStoreById(supabase, storeId),
			getStoreTaxSettings(supabase, storeId),
			getStoreFulfillmentMethods(supabase, storeId, false)
		]);
	if (variantError) return { ok: false, status: 500, error: variantError.message };
	if (!store?.id) return { ok: false, status: 404, error: 'Merch store not found.' };

	const productIds = Array.from(
		new Set((variants ?? []).map((variant) => variant.product_id).filter(Boolean))
	);
	const { data: products, error: productError } = await supabase
		.from('merch_products')
		.select('*')
		.in('id', productIds);
	if (productError) return { ok: false, status: 500, error: productError.message };

	const variantMap = new Map((variants ?? []).map((variant) => [variant.id, variant]));
	const productMap = new Map((products ?? []).map((product) => [product.id, product]));

	const lines = [];
	let subtotalCents = 0;
	for (const cartLine of cartItems) {
		const variant = variantMap.get(cartLine.variantId);
		if (!variant || variant.is_active !== true) {
			return { ok: false, status: 400, error: 'A product variation in your cart is unavailable.' };
		}
		const product = productMap.get(variant.product_id);
		if (!product || product.store_id !== storeId || product.status !== 'active') {
			return { ok: false, status: 400, error: 'A product in your cart is unavailable.' };
		}
		const unitPriceCents = toCents(variant.price_cents, 0);
		if (unitPriceCents <= 0) {
			return { ok: false, status: 400, error: `Variant "${variant.name}" has an invalid price.` };
		}
		const lineTotalCents = unitPriceCents * cartLine.quantity;
		subtotalCents += lineTotalCents;
		lines.push({
			variantId: variant.id,
			productId: product.id,
			productName: product.name,
			productSlug: product.slug,
			productImageUrl: product.image_url,
			variantName: variant.name,
			sku: variant.sku,
			optionValues: variant.option_values ?? {},
			partnerProvider:
				variant.partner_provider === PRINTFUL_PROVIDER ? PRINTFUL_PROVIDER : 'manual',
			partnerVariantRef: variant.partner_variant_ref || '',
			catalogVariantId: normalizePositiveInt(variant.catalog_variant_id, null),
			quantity: cartLine.quantity,
			unitPriceCents,
			lineTotalCents
		});
	}

	const manualLines = lines.filter((line) => line.partnerProvider !== PRINTFUL_PROVIDER);
	const printfulLines = lines.filter((line) => line.partnerProvider === PRINTFUL_PROVIDER);
	const activeFulfillmentMethods = fulfillmentMethods ?? [];

	let manualMethod = null;
	let manualFeeCents = 0;
	let manualMatchedRule = null;
	if (manualLines.length) {
		if (!activeFulfillmentMethods.length) {
			return {
				ok: false,
				status: 400,
				error: 'No fulfillment methods are available for manual items.'
			};
		}
		manualMethod = manualFulfillmentMethodId
			? activeFulfillmentMethods.find((method) => method.id === manualFulfillmentMethodId) || null
			: activeFulfillmentMethods[0];
		if (!manualMethod) {
			return { ok: false, status: 400, error: 'Selected fulfillment method is not available.' };
		}
		const manualFee = calculateManualFulfillmentFee(manualMethod, manualLines);
		manualFeeCents = manualFee.feeCents;
		manualMatchedRule = manualFee.matchedRule;
	}

	const needsShippingAddress = Boolean(printfulLines.length || manualMethod?.requires_address);
	if (
		needsShippingAddress &&
		cleanText(address.country, 8) &&
		!isUnitedStatesCountry(address.country)
	) {
		return {
			ok: false,
			status: 400,
			error: 'Merch shipping is currently limited to the United States.'
		};
	}

	/** @type {any[]} */
	let printfulShippingOptions = [];
	/** @type {any} */
	let selectedPrintfulOption = null;
	let printfulShippingFeeCents = 0;
	let usingFallbackRates = false;
	let fallbackAccepted = false;
	let printfulRateWarning = '';
	let staleShippingRejection = null;
	const requestedPrintfulOptionId = cleanText(printfulShippingOptionId, 120);
	const shippingAddressReady = validateUsShippingAddress(address);

	if (printfulLines.length && shippingAddressReady) {
		const printfulStoreId = normalizePositiveInt(store.printful_store_id, 0);
		if (printfulStoreId <= 0) {
			return {
				ok: false,
				status: 503,
				code: 'printful_unavailable',
				retryable: false,
				error: PRINTFUL_PAUSED_SHOPPER_MESSAGE
			};
		}

		try {
			const recipient = buildPrintfulShippingRecipient(address);
			const orderItems = printfulLines.map((line) =>
				buildPrintfulShippingItemPayload({
					partner_variant_ref: line.partnerVariantRef,
					catalog_variant_id: line.catalogVariantId,
					quantity: line.quantity
				})
			);
			const rates = await withPrintfulTokenRefreshRetry(supabase, store, (accessToken) =>
				calculatePrintfulShippingRatesV2({
					accessToken,
					storeId: printfulStoreId,
					recipient,
					orderItems
				})
			);
			const rawList = Array.isArray(rates) ? rates : [];
			printfulShippingOptions = rawList
				.map((option) => normalizePrintfulShippingOption(option, { now }))
				.filter((option) => option !== null);
			if (!printfulShippingOptions.length) {
				const emptyError =
					rawList.length > 0
						? 'Printful returned no valid USD shipping rates for this address. Please retry in a moment.'
						: 'Printful returned no shipping rates for this address.';
				await setPrintfulPartnerError(supabase, store.id, emptyError).catch(() => {});
				return {
					ok: false,
					status: 503,
					code: 'service_unavailable',
					retryable: true,
					error: emptyError
				};
			}
		} catch (error) {
			const reconnectRequired = isPrintfulReconnectRequiredError(error);
			if (!reconnectRequired) {
				await setPrintfulPartnerError(
					supabase,
					store.id,
					error?.message || 'Unable to retrieve Printful shipping rates.'
				).catch(() => {});
			}
			if (reconnectRequired) {
				return {
					ok: false,
					status: 503,
					code: 'printful_unavailable',
					retryable: false,
					error: PRINTFUL_PAUSED_SHOPPER_MESSAGE
				};
			}
			return {
				ok: false,
				status: 503,
				code: 'service_unavailable',
				retryable: true,
				error:
					cleanText(error?.message, 400) ||
					'Live Printful shipping rates are temporarily unavailable. Please retry in a moment.'
			};
		}

		if (requestedPrintfulOptionId) {
			selectedPrintfulOption =
				printfulShippingOptions.find((option) => option.id === requestedPrintfulOptionId) || null;
			if (!selectedPrintfulOption) {
				staleShippingRejection = {
					status: 409,
					code: 'shipping_option_unavailable',
					error: 'Selected Printful shipping option is no longer available.'
				};
			}
		} else if (!requireExplicitShippingSelection) {
			selectedPrintfulOption = printfulShippingOptions[0] || null;
		} else {
			staleShippingRejection = {
				status: 400,
				code: 'shipping_selection_required',
				error: 'Select a Printful shipping option.'
			};
		}

		if (selectedPrintfulOption) {
			printfulShippingFeeCents = selectedPrintfulOption.amountCents;
		}
	}

	const normalizedDonationCents = Math.max(0, toCents(donationCents, 0));
	const rateBps = taxSettings?.mode === 'flat_rate' ? toCents(taxSettings?.flat_rate_bps, 0) : 0;
	const taxCents = rateBps > 0 ? Math.round((subtotalCents * rateBps) / 10000) : 0;
	const fulfillmentFeeCents = manualFeeCents + printfulShippingFeeCents;
	const totalCents = subtotalCents + taxCents + fulfillmentFeeCents + normalizedDonationCents;

	const manualBreakdown =
		manualLines.length > 0
			? {
					present: true,
					items: manualLines,
					methods: activeFulfillmentMethods,
					selectedMethod: manualMethod,
					feeCents: manualFeeCents,
					matchedRule: manualMatchedRule,
					requiresAddress: Boolean(manualMethod?.requires_address),
					shippingSpeedLabel: cleanText(manualMethod?.shipping_speed_label, 120) || null
				}
			: {
					present: false,
					items: [],
					methods: [],
					selectedMethod: null,
					feeCents: 0,
					matchedRule: null,
					requiresAddress: false,
					shippingSpeedLabel: null
				};

	const fallbackEstimateCents =
		usingFallbackRates && printfulShippingOptions[0]
			? toCents(printfulShippingOptions[0].amountCents, 0)
			: null;

	const printfulBreakdown =
		printfulLines.length > 0
			? {
					present: true,
					items: printfulLines,
					storeId: normalizePositiveInt(store.printful_store_id, 0) || null,
					addressReady: shippingAddressReady,
					options: printfulShippingOptions,
					selectedOption: selectedPrintfulOption,
					feeCents: printfulShippingFeeCents,
					requiresAddress: true,
					usingFallbackRates,
					requiresFallbackAcceptance: usingFallbackRates,
					fallbackAccepted,
					fallbackEstimateCents,
					rateWarning: printfulRateWarning || null
				}
			: {
					present: false,
					items: [],
					storeId: null,
					addressReady: false,
					options: [],
					selectedOption: null,
					feeCents: 0,
					requiresAddress: false,
					usingFallbackRates: false,
					requiresFallbackAcceptance: false,
					fallbackAccepted: false,
					fallbackEstimateCents: null,
					rateWarning: null
				};

	const issuedAtMs = Number.isFinite(now) ? Math.floor(now) : Date.now();
	const expiresAtMs = issuedAtMs + Math.max(5_000, Math.floor(Number(quoteTtlMs) || QUOTE_TTL_MS));
	const isCheckoutCompleteQuote =
		(!manualLines.length || Boolean(manualMethod)) &&
		(!needsShippingAddress || shippingAddressReady) &&
		(!printfulLines.length ||
			(shippingAddressReady &&
				Boolean(selectedPrintfulOption) &&
				(!usingFallbackRates || fallbackAccepted))) &&
		!staleShippingRejection;

	const quoteVersion = computeMerchQuoteVersion({
		storeId: store.id,
		lines,
		manualMethod,
		manualFeeCents,
		printfulLinesCount: printfulLines.length,
		selectedPrintfulOption,
		printfulShippingFeeCents,
		usingFallbackRates,
		fallbackAccepted,
		needsShippingAddress,
		address,
		subtotalCents,
		taxCents,
		fulfillmentFeeCents,
		donationCents: normalizedDonationCents,
		totalCents
	});

	const signingSecret = getMerchGuestOrderTokenSecret(secret);
	if (isCheckoutCompleteQuote && !signingSecret) {
		return {
			ok: false,
			status: 503,
			code: 'signing_secret_missing',
			retryable: true,
			error: 'Merch checkout signing secret is not configured.'
		};
	}

	const quoteToken = isCheckoutCompleteQuote
		? createMerchQuoteToken({
				storeId: store.id,
				quoteVersion,
				totalCents,
				currency: 'usd',
				issuedAtMs,
				expiresAtMs,
				secret: signingSecret
			})
		: null;

	const quotePayload = {
		currency: 'usd',
		quoteVersion,
		quoteIssuedAt: new Date(issuedAtMs).toISOString(),
		quoteExpiresAt: new Date(expiresAtMs).toISOString(),
		quoteToken,
		checkoutReady: isCheckoutCompleteQuote,
		items: lines,
		subtotalCents,
		taxCents,
		manualShippingFeeCents: manualFeeCents,
		printfulShippingFeeCents,
		fulfillmentFeeCents,
		donationCents: normalizedDonationCents,
		totalCents,
		taxSettings,
		requiresShippingAddress: needsShippingAddress,
		shippingAddressReady,
		rateWarning: printfulRateWarning || null,
		manual: manualBreakdown,
		printful: printfulBreakdown,
		shippingBreakdown: {
			manual: {
				methodId: manualMethod?.id || null,
				methodName: manualMethod?.name || null,
				methodType: manualMethod?.method_type || null,
				shippingSpeedLabel: cleanText(manualMethod?.shipping_speed_label, 120) || null,
				feeCents: manualFeeCents
			},
			printful: {
				storeId: normalizePositiveInt(store.printful_store_id, 0) || null,
				optionId: selectedPrintfulOption?.id || null,
				optionName: selectedPrintfulOption?.name || null,
				feeCents: printfulShippingFeeCents,
				isFallback: Boolean(selectedPrintfulOption?.isFallback),
				fallbackAccepted: Boolean(usingFallbackRates && fallbackAccepted)
			}
		}
	};

	if (staleShippingRejection) {
		return {
			ok: false,
			status: staleShippingRejection.status,
			code: staleShippingRejection.code,
			error: staleShippingRejection.error,
			quote: quotePayload
		};
	}

	return {
		ok: true,
		quote: quotePayload
	};
}

function sleepMs(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @template T
 * @param {() => Promise<T>} operation
 * @returns {Promise<T>}
 */
async function callStripeWithIdempotencyRetry(operation) {
	let lastError = null;
	for (let attempt = 1; attempt <= 4; attempt += 1) {
		try {
			return await operation();
		} catch (error) {
			lastError = error;
			const code = cleanText(/** @type {any} */ (error)?.code, 80);
			const statusCode = Number(/** @type {any} */ (error)?.statusCode || 0);
			if ((code === 'idempotency_key_in_use' || statusCode === 409) && attempt < 4) {
				await sleepMs(80 * attempt);
				continue;
			}
			throw error;
		}
	}
	throw lastError;
}

function isDeterministicStripeClientError(error) {
	const statusCode = Number(error?.statusCode || 0);
	const code = cleanText(error?.code, 80);
	return (
		statusCode >= 400 &&
		statusCode < 500 &&
		statusCode !== 409 &&
		statusCode !== 429 &&
		code !== 'idempotency_key_in_use'
	);
}

function buildOrderPayloadFromQuote({
	orderNumber,
	storeId,
	customerUserId = null,
	customerEmail,
	customerName,
	customerPhone,
	address,
	notes,
	quote,
	connectedAccountId
}) {
	return {
		order_number: orderNumber,
		store_id: storeId,
		customer_user_id: customerUserId || null,
		customer_email: customerEmail,
		customer_name: customerName || null,
		customer_phone: customerPhone || null,
		fulfillment_method_id: quote.manual.selectedMethod?.id || null,
		fulfillment_snapshot: quote.shippingBreakdown,
		shipping_address: quote.requiresShippingAddress ? address : {},
		notes: cleanText(notes, 1000) || null,
		donation_cents: quote.donationCents,
		subtotal_cents: quote.subtotalCents,
		tax_cents: quote.taxCents,
		fulfillment_fee_cents: quote.fulfillmentFeeCents,
		total_cents: quote.totalCents,
		currency: 'usd',
		stripe_connected_account_id: connectedAccountId || null,
		manual_shipping_method_id: quote.manual.selectedMethod?.id || null,
		manual_shipping_snapshot: quote.manual.selectedMethod
			? {
					...quote.manual.selectedMethod,
					shipping_speed_label: quote.manual.shippingSpeedLabel,
					matched_rule: quote.manual.matchedRule
				}
			: {},
		manual_shipping_fee_cents: quote.manualShippingFeeCents,
		printful_shipping_option_id: quote.printful.selectedOption?.id || null,
		printful_shipping_snapshot: quote.printful.selectedOption || {},
		printful_shipping_fee_cents: quote.printfulShippingFeeCents,
		shipping_breakdown: quote.shippingBreakdown,
		quote_version: quote.quoteVersion,
		quote_expires_at: quote.quoteExpiresAt
	};
}

function buildOrderItemsPayloadFromQuote(quote) {
	return (Array.isArray(quote?.items) ? quote.items : []).map((item) => ({
		product_id: item.productId,
		variant_id: item.variantId,
		product_name: item.productName,
		variant_name: item.variantName,
		sku: item.sku || null,
		quantity: item.quantity,
		unit_price_cents: item.unitPriceCents,
		line_total_cents: item.lineTotalCents,
		partner_provider: item.partnerProvider,
		partner_variant_ref: item.partnerVariantRef || null,
		option_values: item.optionValues || {}
	}));
}

/**
 * @returns {{ ok: false, status: number, code: string, error: string, quote: any } | { ok: true }}
 */
function validateCheckoutQuoteBinding({
	quote,
	quoteToken,
	expectedQuoteVersion = '',
	expectedTotalCents = /** @type {number | string | null} */ (null),
	expectedCurrency = '',
	storeId,
	now = Date.now(),
	secret = ''
}) {
	const cleanedQuoteToken = cleanText(quoteToken, 2000);
	const parsedToken = verifyMerchQuoteToken(cleanedQuoteToken, {
		secret,
		now,
		ignoreExpiry: true
	});
	if (!parsedToken || parsedToken.storeId !== storeId) {
		return {
			ok: false,
			status: 409,
			code: 'quote_invalid',
			error:
				'Your checkout quote is missing or invalid. Review the updated order total and submit again.',
			quote
		};
	}
	if (parsedToken.expired) {
		return {
			ok: false,
			status: 409,
			code: 'quote_expired',
			error: 'Your price and shipping quote expired. Review the refreshed total and submit again.',
			quote
		};
	}

	const cleanExpectedVersion = cleanText(expectedQuoteVersion, 120);
	const hasExpectedTotal =
		expectedTotalCents !== null && expectedTotalCents !== undefined && expectedTotalCents !== '';
	const cleanExpectedCurrency = cleanText(expectedCurrency, 12).toLowerCase();

	if (
		parsedToken.quoteVersion !== quote.quoteVersion ||
		parsedToken.totalCents !== quote.totalCents ||
		parsedToken.currency !== 'usd' ||
		(cleanExpectedVersion && cleanExpectedVersion !== quote.quoteVersion) ||
		(hasExpectedTotal && Number(expectedTotalCents) !== quote.totalCents) ||
		(cleanExpectedCurrency && cleanExpectedCurrency !== 'usd')
	) {
		return {
			ok: false,
			status: 409,
			code: 'quote_changed',
			error:
				'Item prices or shipping rates changed since your quote was calculated. Review the updated total and submit again.',
			quote
		};
	}

	return { ok: true };
}

function hashMerchGuestOrderToken(token, secret = '') {
	const signingSecret = getMerchGuestOrderTokenSecret(secret);
	if (!signingSecret) {
		throw new Error('Merch guest order signing secret is not configured.');
	}
	const cleaned = cleanText(token, 240);
	if (!/^mgt_[A-Za-z0-9_-]{32,128}$/.test(cleaned)) {
		return null;
	}
	return createHmac('sha256', signingSecret)
		.update(`merch_guest_token_v2:${cleaned}`)
		.digest('hex');
}

function hashMerchGuestEmail(email, secret = '') {
	const signingSecret = getMerchGuestOrderTokenSecret(secret);
	if (!signingSecret) {
		throw new Error('Merch guest order signing secret is not configured.');
	}
	const normalized = normalizeEmail(email);
	return createHmac('sha256', signingSecret)
		.update(`merch_guest_email_v2:${normalized}`)
		.digest('hex');
}

function prepareMerchGuestOrderTokenRecord({
	email,
	ttlMs = GUEST_ORDER_TOKEN_TTL_MS,
	now = Date.now(),
	secret = ''
}) {
	const signingSecret = getMerchGuestOrderTokenSecret(secret);
	if (!signingSecret) {
		throw new Error('Merch guest order signing secret is not configured.');
	}
	const normalizedEmail = normalizeEmail(email);
	if (!normalizedEmail) {
		throw new Error('A valid email is required to issue a guest order token.');
	}
	const issuedAt = Number.isFinite(now) ? Math.floor(now) : Date.now();
	const expiresAtMs =
		issuedAt + Math.max(60_000, Math.floor(Number(ttlMs) || GUEST_ORDER_TOKEN_TTL_MS));
	const token = `${GUEST_ORDER_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
	const tokenHash = hashMerchGuestOrderToken(token, signingSecret);
	const emailHash = hashMerchGuestEmail(normalizedEmail, signingSecret);
	if (!tokenHash || !emailHash) {
		throw new Error('Unable to generate guest order token hashes.');
	}
	return {
		token,
		tokenHash,
		emailHash,
		expiresAt: new Date(expiresAtMs).toISOString(),
		expiresAtMs
	};
}

/** @returns {Promise<{ ok: false, status: number, code?: string, retryable?: boolean, error: string, quote?: any } | { ok: true, checkoutUrl: string, orderNumber: string }>} */
export async function createMerchCheckoutSession({
	requestUrl,
	storeSlug = MAIN_STORE_SLUG,
	checkoutAttemptKey = '',
	items,
	manualFulfillmentMethodId,
	printfulShippingOptionId,
	acceptFallbackShipping = false,
	acceptedFallbackAmountCents = /** @type {number | string | null} */ (null),
	quoteToken = '',
	expectedQuoteVersion = '',
	expectedTotalCents = /** @type {number | string | null} */ (null),
	expectedCurrency = 'usd',
	donationAmount,
	customer,
	shippingAddress,
	notes,
	customerUserId,
	now = Date.now(),
	secret = ''
}) {
	const cleanedAttemptKey = typeof checkoutAttemptKey === 'string' ? checkoutAttemptKey.trim() : '';
	if (!/^[A-Za-z0-9._:-]{8,160}$/.test(cleanedAttemptKey)) {
		return {
			ok: false,
			status: 400,
			code: 'invalid_checkout_attempt_key',
			error: 'A valid checkoutAttemptKey is required.'
		};
	}

	const signingSecret = getMerchGuestOrderTokenSecret(secret);
	if (!signingSecret) {
		return {
			ok: false,
			status: 503,
			code: 'signing_secret_missing',
			retryable: true,
			error: 'Merch checkout signing secret is not configured.'
		};
	}

	const baseUrl = resolvePublicBaseUrl(requestUrl);
	if (!baseUrl) return { ok: false, status: 500, error: 'PUBLIC_URL_BASE is not configured.' };

	const supabase = await getServiceSupabase();
	const store = await getMerchStoreBySlug(storeSlug);
	const donationCents = Math.max(0, Math.round(Number(donationAmount || 0) * 100));

	const quoteResult = await calculateMerchQuote({
		storeId: store.id,
		items,
		manualFulfillmentMethodId,
		printfulShippingOptionId,
		shippingAddress,
		donationCents,
		requireExplicitShippingSelection: true,
		acceptFallbackShipping,
		acceptedFallbackAmountCents,
		now,
		secret: signingSecret
	});
	if (!quoteResult.ok) return quoteResult;
	const quote = quoteResult.quote;

	if (quoteToken) {
		const quoteCheck = validateCheckoutQuoteBinding({
			quote,
			quoteToken,
			expectedQuoteVersion,
			expectedTotalCents,
			expectedCurrency,
			storeId: store.id,
			now,
			secret: signingSecret
		});
		if (!quoteCheck.ok) return quoteCheck;
	}

	const customerEmail = normalizeEmail(customer?.email);
	const customerName = cleanText(customer?.name, 140);
	const customerPhone = cleanText(customer?.phone, 40);
	if (!customerEmail) {
		return { ok: false, status: 400, error: 'A valid customer email is required.' };
	}
	if (quote.manual.present && !quote.manual.selectedMethod) {
		return { ok: false, status: 400, error: 'Select a fulfillment method for manual items.' };
	}
	if (quote.printful.present && !quote.printful.addressReady) {
		return { ok: false, status: 400, error: 'Enter a valid United States shipping address.' };
	}
	if (quote.printful.present && !quote.printful.selectedOption) {
		return { ok: false, status: 400, error: 'Select a Printful shipping option.' };
	}

	const address = extractAddressFromPayload(shippingAddress || {});
	if (quote.requiresShippingAddress && !validateUsShippingAddress(address)) {
		return {
			ok: false,
			status: 400,
			error: 'A complete United States shipping address is required for this order.'
		};
	}

	const stripeAccount = await getStoreStripeAccount(supabase, store);
	if (!stripeAccount?.stripe_account_id) {
		return { ok: false, status: 409, error: 'This merch store has not connected Stripe yet.' };
	}
	if (stripeAccount?.charges_enabled !== true) {
		return {
			ok: false,
			status: 409,
			error: 'Stripe account is connected but not ready for charges yet.'
		};
	}

	const initialOrderNumber = createOrderNumber();
	const stripeIdempotencyKey = `merch-cs:${store.id}:${cleanedAttemptKey}`;

	const { data: admitData, error: admitError } = await supabase.rpc(
		'admit_merch_checkout_attempt',
		{
			p_payload: {
				store_id: store.id,
				checkout_attempt_key: cleanedAttemptKey,
				stripe_idempotency_key: stripeIdempotencyKey,
				order: buildOrderPayloadFromQuote({
					orderNumber: initialOrderNumber,
					storeId: store.id,
					customerUserId,
					customerEmail,
					customerName,
					customerPhone,
					address,
					notes,
					quote,
					connectedAccountId: stripeAccount.stripe_account_id
				}),
				items: buildOrderItemsPayloadFromQuote(quote)
			}
		}
	);
	if (admitError) {
		if (isMissingMerchMigrationRpcError(admitError)) {
			return {
				ok: false,
				status: 503,
				code: 'migration_pending',
				retryable: true,
				error: 'Merch checkout database migration is still deploying. Please try again shortly.'
			};
		}
		return { ok: false, status: 500, error: admitError.message };
	}

	const admittedOrder = admitData?.order;
	if (!admittedOrder?.id) {
		return { ok: false, status: 500, error: 'Failed to create order.' };
	}
	if (admitData?.action === 'already_paid') {
		return { ok: false, status: 409, error: 'This order has already been completed.' };
	}

	const stripe = getStripeClient();
	if (admittedOrder.stripe_checkout_session_id) {
		try {
			const existingSession = await stripe.checkout.sessions.retrieve(
				admittedOrder.stripe_checkout_session_id,
				{},
				{ stripeAccount: stripeAccount.stripe_account_id }
			);
			if (existingSession?.url) {
				return {
					ok: true,
					checkoutUrl: existingSession.url,
					orderNumber: admittedOrder.order_number
				};
			}
		} catch {
			// Fall through to recreate/recover session via idempotency key.
		}
	}

	const lineItems = [];
	for (const item of quote.items) {
		const optionLabel = summarizeOptionValues(item.optionValues);
		lineItems.push({
			quantity: item.quantity,
			price_data: {
				currency: 'usd',
				unit_amount: item.unitPriceCents,
				product_data: {
					name: `${item.productName} · ${item.variantName}`,
					description: optionLabel || undefined,
					images: item.productImageUrl ? [item.productImageUrl] : undefined
				}
			}
		});
	}
	if (quote.manualShippingFeeCents > 0) {
		lineItems.push({
			quantity: 1,
			price_data: {
				currency: 'usd',
				unit_amount: quote.manualShippingFeeCents,
				product_data: {
					name: `Manual ${quote.manual.selectedMethod?.name || 'Fulfillment'}`
				}
			}
		});
	}
	if (quote.printfulShippingFeeCents > 0) {
		lineItems.push({
			quantity: 1,
			price_data: {
				currency: 'usd',
				unit_amount: quote.printfulShippingFeeCents,
				product_data: {
					name: `Printful Shipping: ${quote.printful.selectedOption?.name || 'Shipping'}`
				}
			}
		});
	}
	if (quote.taxCents > 0) {
		lineItems.push({
			quantity: 1,
			price_data: {
				currency: 'usd',
				unit_amount: quote.taxCents,
				product_data: { name: 'Sales Tax' }
			}
		});
	}
	if (quote.donationCents > 0) {
		lineItems.push({
			quantity: 1,
			price_data: {
				currency: 'usd',
				unit_amount: quote.donationCents,
				product_data: { name: 'Additional Donation' }
			}
		});
	}

	const preparedGuestToken = prepareMerchGuestOrderTokenRecord({
		email: customerEmail,
		now,
		secret: signingSecret
	});
	const activeIdempotencyKey =
		cleanText(admittedOrder?.checkout_metadata?.stripe_idempotency_key, 240) ||
		stripeIdempotencyKey;
	const sessionSuccessUrl = `${baseUrl}/merch/confirmation?session_id={CHECKOUT_SESSION_ID}&token=${encodeURIComponent(preparedGuestToken.token)}`;

	let session = null;
	try {
		session = await callStripeWithIdempotencyRetry(() =>
			stripe.checkout.sessions.create(
				{
					mode: 'payment',
					submit_type: 'pay',
					customer_email: customerEmail,
					success_url: sessionSuccessUrl,
					cancel_url: `${baseUrl}/merch/checkout?canceled=1`,
					line_items: lineItems,
					metadata: {
						context: 'merch_order',
						order_id: admittedOrder.id,
						order_number: admittedOrder.order_number,
						store_id: store.id,
						store_slug: store.slug,
						quote_version: quote.quoteVersion,
						quoted_total_cents: String(quote.totalCents)
					},
					payment_intent_data: {
						metadata: {
							context: 'merch_order',
							order_id: admittedOrder.id,
							order_number: admittedOrder.order_number,
							store_id: store.id,
							store_slug: store.slug,
							quote_version: quote.quoteVersion,
							quoted_total_cents: String(quote.totalCents)
						}
					}
				},
				{
					stripeAccount: stripeAccount.stripe_account_id,
					idempotencyKey: activeIdempotencyKey
				}
			)
		);
	} catch (error) {
		if (isDeterministicStripeClientError(error)) {
			await supabase
				.from('merch_orders')
				.update({
					status: 'failed',
					payment_status: 'failed',
					checkout_state: 'failed',
					updated_at: new Date().toISOString()
				})
				.eq('id', admittedOrder.id);
		}
		return {
			ok: false,
			status: 503,
			code: 'service_unavailable',
			retryable: true,
			error: cleanText(error?.message, 400) || 'Unable to create Stripe checkout session.'
		};
	}

	const { error: bindError } = await supabase.rpc('bind_merch_order_payment_reference', {
		p_payload: {
			order_id: admittedOrder.id,
			stripe_checkout_session_id: session.id,
			stripe_connected_account_id: stripeAccount.stripe_account_id,
			guest_token: {
				token_hash: preparedGuestToken.tokenHash,
				email_hash: preparedGuestToken.emailHash,
				expires_at: preparedGuestToken.expiresAt
			}
		}
	});
	if (bindError) {
		if (isMissingMerchMigrationRpcError(bindError)) {
			return {
				ok: false,
				status: 503,
				code: 'migration_pending',
				retryable: true,
				error: 'Merch checkout database migration is still deploying. Please try again shortly.'
			};
		}
		return { ok: false, status: 500, error: bindError.message };
	}

	return { ok: true, checkoutUrl: session.url, orderNumber: admittedOrder.order_number };
}

/** @returns {Promise<{ ok: false, status: number, code?: string, retryable?: boolean, error: string, quote?: any } | { ok: true, [key: string]: any }>} */
export async function createMerchPaymentIntent({
	requestUrl,
	storeSlug = MAIN_STORE_SLUG,
	checkoutAttemptKey,
	items,
	manualFulfillmentMethodId,
	printfulShippingOptionId,
	acceptFallbackShipping = false,
	acceptedFallbackAmountCents = /** @type {number | string | null} */ (null),
	quoteToken,
	expectedQuoteVersion = '',
	expectedTotalCents = /** @type {number | string | null} */ (null),
	expectedCurrency = 'usd',
	donationAmount,
	customer,
	shippingAddress,
	notes,
	customerUserId,
	now = Date.now(),
	secret = ''
}) {
	const cleanedAttemptKey = cleanText(checkoutAttemptKey, 160);
	if (!cleanedAttemptKey || !/^[A-Za-z0-9._:-]{8,160}$/.test(cleanedAttemptKey)) {
		return {
			ok: false,
			status: 400,
			code: 'invalid_checkout_attempt_key',
			error: 'A valid checkoutAttemptKey is required.'
		};
	}

	const signingSecret = getMerchGuestOrderTokenSecret(secret);
	if (!signingSecret) {
		return {
			ok: false,
			status: 503,
			code: 'signing_secret_missing',
			retryable: true,
			error: 'Merch checkout signing secret is not configured.'
		};
	}

	const baseUrl = resolvePublicBaseUrl(requestUrl);
	if (!baseUrl) return { ok: false, status: 500, error: 'PUBLIC_URL_BASE is not configured.' };

	const supabase = await getServiceSupabase();
	const store = await getMerchStoreBySlug(storeSlug);
	const donationCents = Math.max(0, Math.round(Number(donationAmount || 0) * 100));

	const quoteResult = await calculateMerchQuote({
		storeId: store.id,
		items,
		manualFulfillmentMethodId,
		printfulShippingOptionId,
		shippingAddress,
		donationCents,
		requireExplicitShippingSelection: true,
		acceptFallbackShipping,
		acceptedFallbackAmountCents,
		now,
		secret: signingSecret
	});
	if (!quoteResult.ok) return quoteResult;
	const quote = quoteResult.quote;

	const quoteCheck = validateCheckoutQuoteBinding({
		quote,
		quoteToken,
		expectedQuoteVersion,
		expectedTotalCents,
		expectedCurrency,
		storeId: store.id,
		now,
		secret: signingSecret
	});
	if (!quoteCheck.ok) return quoteCheck;

	const customerEmail = normalizeEmail(customer?.email);
	const customerName = cleanText(customer?.name, 140);
	const customerPhone = cleanText(customer?.phone, 40);
	if (!customerEmail) {
		return { ok: false, status: 400, error: 'A valid customer email is required.' };
	}
	if (quote.manual.present && !quote.manual.selectedMethod) {
		return { ok: false, status: 400, error: 'Select a fulfillment method for manual items.' };
	}
	if (quote.printful.present && !quote.printful.addressReady) {
		return { ok: false, status: 400, error: 'Enter a valid United States shipping address.' };
	}
	if (quote.printful.present && !quote.printful.selectedOption) {
		return { ok: false, status: 400, error: 'Select a Printful shipping option.' };
	}

	const address = extractAddressFromPayload(shippingAddress || {});
	if (quote.requiresShippingAddress && !validateUsShippingAddress(address)) {
		return {
			ok: false,
			status: 400,
			error: 'A complete United States shipping address is required for this order.'
		};
	}

	const stripeAccount = await getStoreStripeAccount(supabase, store);
	if (!stripeAccount?.stripe_account_id) {
		return { ok: false, status: 409, error: 'This merch store has not connected Stripe yet.' };
	}
	if (stripeAccount?.charges_enabled !== true) {
		return {
			ok: false,
			status: 409,
			error: 'Stripe account is connected but not ready for charges yet.'
		};
	}

	const initialOrderNumber = createOrderNumber();
	const defaultStripeIdempotencyKey = `merch-pi:${store.id}:${cleanedAttemptKey}:1`;

	const { data: admitData, error: admitError } = await supabase.rpc(
		'admit_merch_checkout_attempt',
		{
			p_payload: {
				store_id: store.id,
				checkout_attempt_key: cleanedAttemptKey,
				stripe_idempotency_key: defaultStripeIdempotencyKey,
				order: buildOrderPayloadFromQuote({
					orderNumber: initialOrderNumber,
					storeId: store.id,
					customerUserId,
					customerEmail,
					customerName,
					customerPhone,
					address,
					notes,
					quote,
					connectedAccountId: stripeAccount.stripe_account_id
				}),
				items: buildOrderItemsPayloadFromQuote(quote)
			}
		}
	);
	if (admitError) {
		if (isMissingMerchMigrationRpcError(admitError)) {
			return {
				ok: false,
				status: 503,
				code: 'migration_pending',
				retryable: true,
				error: 'Merch checkout database migration is still deploying. Please try again shortly.'
			};
		}
		return { ok: false, status: 500, error: admitError.message };
	}

	const admittedOrder = admitData?.order;
	if (!admittedOrder?.id) {
		return { ok: false, status: 500, error: 'Failed to create order.' };
	}
	if (admitData?.action === 'already_paid') {
		return { ok: false, status: 409, error: 'This order has already been completed.' };
	}

	const stripe = getStripeClient();
	const activeStripeIdempotencyKey =
		cleanText(admittedOrder?.checkout_metadata?.stripe_idempotency_key, 240) ||
		defaultStripeIdempotencyKey;

	let paymentIntent = null;
	if (admittedOrder.stripe_payment_intent_id) {
		try {
			paymentIntent = await stripe.paymentIntents.retrieve(
				admittedOrder.stripe_payment_intent_id,
				{},
				{ stripeAccount: stripeAccount.stripe_account_id }
			);
		} catch (error) {
			return {
				ok: false,
				status: 503,
				code: 'service_unavailable',
				retryable: true,
				error: error?.message || 'Unable to verify existing Stripe payment intent.'
			};
		}
	} else {
		// Use the admitted order's persisted totals/metadata when replaying an uncommitted idempotent
		// create so Stripe never sees mismatched parameters for the same idempotency key; if the caller's
		// current quote has changed since initial admission, updateMerchPaymentIntent reconciles it next.
		const createAmountCents = toCents(admittedOrder.total_cents, quote.totalCents);
		const createEmail = normalizeEmail(admittedOrder.customer_email) || customerEmail;
		const createQuoteVersion = cleanText(admittedOrder.quote_version, 120) || quote.quoteVersion;
		const createQuoteExpiresAt =
			cleanText(admittedOrder.quote_expires_at, 80) || quote.quoteExpiresAt;

		try {
			paymentIntent = await callStripeWithIdempotencyRetry(() =>
				stripe.paymentIntents.create(
					{
						amount: createAmountCents,
						currency: 'usd',
						automatic_payment_methods: { enabled: true },
						description: `Merch order ${admittedOrder.order_number}`,
						receipt_email: createEmail,
						metadata: {
							context: 'merch_order',
							order_id: admittedOrder.id,
							order_number: admittedOrder.order_number,
							store_id: store.id,
							store_slug: store.slug,
							checkout_attempt_key: cleanedAttemptKey,
							quote_version: createQuoteVersion,
							quote_expires_at: createQuoteExpiresAt,
							quoted_total_cents: String(createAmountCents),
							customer_email: createEmail
						}
					},
					{
						stripeAccount: stripeAccount.stripe_account_id,
						idempotencyKey: activeStripeIdempotencyKey
					}
				)
			);
		} catch (error) {
			if (isDeterministicStripeClientError(error)) {
				await supabase
					.from('merch_orders')
					.update({
						status: 'failed',
						payment_status: 'failed',
						checkout_state: 'failed',
						updated_at: new Date().toISOString()
					})
					.eq('id', admittedOrder.id);
			}
			return {
				ok: false,
				status: 503,
				code: 'service_unavailable',
				retryable: true,
				error: error?.message || 'Unable to create Stripe payment intent.'
			};
		}
	}

	if (!paymentIntent?.id || !paymentIntent?.client_secret) {
		return {
			ok: false,
			status: 503,
			code: 'service_unavailable',
			retryable: true,
			error: 'Stripe did not return a payment intent.'
		};
	}

	const preparedGuestToken = prepareMerchGuestOrderTokenRecord({
		email: normalizeEmail(admittedOrder.customer_email) || customerEmail,
		now,
		secret: signingSecret
	});

	const { error: bindError } = await supabase.rpc('bind_merch_order_payment_reference', {
		p_payload: {
			order_id: admittedOrder.id,
			stripe_payment_intent_id: paymentIntent.id,
			stripe_connected_account_id: stripeAccount.stripe_account_id,
			guest_token: {
				token_hash: preparedGuestToken.tokenHash,
				email_hash: preparedGuestToken.emailHash,
				expires_at: preparedGuestToken.expiresAt
			}
		}
	});
	if (bindError) {
		if (isMissingMerchMigrationRpcError(bindError)) {
			return {
				ok: false,
				status: 503,
				code: 'migration_pending',
				retryable: true,
				error: 'Merch checkout database migration is still deploying. Please try again shortly.'
			};
		}
		return { ok: false, status: 500, error: bindError.message };
	}

	const needsRepriceSync =
		cleanText(admittedOrder.quote_version, 120) !== quote.quoteVersion ||
		toCents(admittedOrder.total_cents, 0) !== quote.totalCents ||
		normalizeEmail(admittedOrder.customer_email) !== customerEmail ||
		paymentIntent.status === 'canceled';

	if (needsRepriceSync) {
		const repriceResult = await updateMerchPaymentIntent({
			requestUrl,
			paymentIntentId: paymentIntent.id,
			clientSecret: paymentIntent.client_secret,
			checkoutAttemptKey: cleanedAttemptKey,
			items,
			manualFulfillmentMethodId,
			printfulShippingOptionId,
			acceptFallbackShipping,
			acceptedFallbackAmountCents,
			quoteToken,
			expectedQuoteVersion,
			expectedTotalCents,
			expectedCurrency,
			donationAmount,
			customer,
			shippingAddress,
			notes,
			now,
			secret: signingSecret
		});
		if (!repriceResult.ok) return repriceResult;
		return {
			ok: true,
			clientSecret: repriceResult.clientSecret || paymentIntent.client_secret,
			paymentIntentId: repriceResult.paymentIntentId || paymentIntent.id,
			connectedAccountId: stripeAccount.stripe_account_id,
			amountCents: repriceResult.amountCents,
			currency: 'usd',
			quoteVersion: repriceResult.quoteVersion,
			quoteExpiresAt: repriceResult.quoteExpiresAt,
			quoteToken: repriceResult.quoteToken,
			returnUrl: repriceResult.returnUrl,
			orderNumber: admittedOrder.order_number,
			guestOrderToken: repriceResult.guestOrderToken || preparedGuestToken.token
		};
	}

	const returnUrl = `${baseUrl}/merch/confirmation?token=${encodeURIComponent(preparedGuestToken.token)}`;

	return {
		ok: true,
		clientSecret: paymentIntent.client_secret,
		paymentIntentId: paymentIntent.id,
		connectedAccountId: stripeAccount.stripe_account_id,
		amountCents: quote.totalCents,
		currency: 'usd',
		quoteVersion: quote.quoteVersion,
		quoteExpiresAt: quote.quoteExpiresAt,
		quoteToken: quote.quoteToken,
		returnUrl,
		orderNumber: admittedOrder.order_number,
		guestOrderToken: preparedGuestToken.token
	};
}

/** @returns {Promise<{ ok: false, status: number, code?: string, retryable?: boolean, error: string, quote?: any } | { ok: true, [key: string]: any }>} */
export async function updateMerchPaymentIntent({
	requestUrl,
	paymentIntentId,
	clientSecret,
	checkoutAttemptKey = '',
	items,
	manualFulfillmentMethodId,
	printfulShippingOptionId,
	acceptFallbackShipping = false,
	acceptedFallbackAmountCents = /** @type {number | string | null} */ (null),
	quoteToken,
	expectedQuoteVersion = '',
	expectedTotalCents = /** @type {number | string | null} */ (null),
	expectedCurrency = 'usd',
	donationAmount,
	customer,
	shippingAddress,
	notes,
	now = Date.now(),
	secret = ''
}) {
	const cleanedPaymentIntentId = cleanText(paymentIntentId, 255);
	if (!cleanedPaymentIntentId) {
		return { ok: false, status: 400, error: 'Missing payment intent id.' };
	}

	const signingSecret = getMerchGuestOrderTokenSecret(secret);
	if (!signingSecret) {
		return {
			ok: false,
			status: 503,
			code: 'signing_secret_missing',
			retryable: true,
			error: 'Merch checkout signing secret is not configured.'
		};
	}

	const supabase = await getServiceSupabase();
	let { data: order, error: orderError } = await supabase
		.from('merch_orders')
		.select('*')
		.eq('stripe_payment_intent_id', cleanedPaymentIntentId)
		.maybeSingle();
	if (orderError) return { ok: false, status: 500, error: orderError.message };

	const cleanedAttemptKey = cleanText(checkoutAttemptKey, 160);
	if (!order && cleanedAttemptKey) {
		const fallbackLookup = await supabase
			.from('merch_orders')
			.select('*')
			.eq('checkout_attempt_key', cleanedAttemptKey)
			.maybeSingle();
		if (fallbackLookup.error) {
			return { ok: false, status: 500, error: fallbackLookup.error.message };
		}
		order = fallbackLookup.data ?? null;
	}

	if (!order) return { ok: false, status: 404, error: 'Order record not found.' };
	if (
		order.payment_status === 'paid' ||
		order.payment_status === 'refunded' ||
		['paid', 'processing', 'fulfilled', 'refunded', 'canceled'].includes(
			cleanText(order.status, 40).toLowerCase()
		)
	) {
		return { ok: false, status: 409, error: 'This order has already been completed.' };
	}

	const stripe = getStripeClient();
	let existingPaymentIntent = null;
	try {
		existingPaymentIntent = await stripe.paymentIntents.retrieve(
			cleanedPaymentIntentId,
			{},
			{ stripeAccount: order.stripe_connected_account_id }
		);
	} catch (error) {
		return {
			ok: false,
			status: 503,
			code: 'service_unavailable',
			retryable: true,
			error: error?.message || 'Unable to verify Stripe payment.'
		};
	}

	if (
		!existingPaymentIntent?.client_secret ||
		!timingSafeStringEqual(clientSecret, existingPaymentIntent.client_secret)
	) {
		return { ok: false, status: 403, error: 'Payment authorization failed.' };
	}
	if (
		existingPaymentIntent.metadata?.order_id &&
		existingPaymentIntent.metadata.order_id !== order.id
	) {
		return { ok: false, status: 403, error: 'Payment authorization failed.' };
	}
	if (existingPaymentIntent.status === 'succeeded') {
		return { ok: false, status: 409, error: 'This order has already been completed.' };
	}

	const donationCents = Math.max(0, Math.round(Number(donationAmount || 0) * 100));
	const quoteResult = await calculateMerchQuote({
		storeId: order.store_id,
		items,
		manualFulfillmentMethodId,
		printfulShippingOptionId,
		shippingAddress,
		donationCents,
		requireExplicitShippingSelection: true,
		acceptFallbackShipping,
		acceptedFallbackAmountCents,
		now,
		secret: signingSecret
	});
	if (!quoteResult.ok) return quoteResult;
	const quote = quoteResult.quote;

	const quoteCheck = validateCheckoutQuoteBinding({
		quote,
		quoteToken,
		expectedQuoteVersion,
		expectedTotalCents,
		expectedCurrency,
		storeId: order.store_id,
		now,
		secret: signingSecret
	});
	if (!quoteCheck.ok) return quoteCheck;

	const customerEmail = normalizeEmail(customer?.email);
	const customerName = cleanText(customer?.name, 140);
	const customerPhone = cleanText(customer?.phone, 40);
	if (!customerEmail) {
		return { ok: false, status: 400, error: 'A valid customer email is required.' };
	}
	if (quote.manual.present && !quote.manual.selectedMethod) {
		return { ok: false, status: 400, error: 'Select a fulfillment method for manual items.' };
	}
	if (quote.printful.present && !quote.printful.addressReady) {
		return { ok: false, status: 400, error: 'Enter a valid United States shipping address.' };
	}
	if (quote.printful.present && !quote.printful.selectedOption) {
		return { ok: false, status: 400, error: 'Select a Printful shipping option.' };
	}

	const address = extractAddressFromPayload(shippingAddress || {});
	if (quote.requiresShippingAddress && !validateUsShippingAddress(address)) {
		return {
			ok: false,
			status: 400,
			error: 'A complete United States shipping address is required for this order.'
		};
	}

	const baseUrl = resolvePublicBaseUrl(requestUrl);
	const preparedGuestToken = prepareMerchGuestOrderTokenRecord({
		email: customerEmail,
		now,
		secret: signingSecret
	});

	const cleanedNotes = cleanText(notes, 1000) || null;
	const unchangedReadyOrder =
		order.checkout_state === 'ready' &&
		cleanText(order.quote_version, 120) === quote.quoteVersion &&
		toCents(order.total_cents, 0) === quote.totalCents &&
		normalizeEmail(order.customer_email) === customerEmail &&
		(cleanText(order.customer_name, 140) || null) === (customerName || null) &&
		(cleanText(order.customer_phone, 40) || null) === (customerPhone || null) &&
		(cleanText(order.notes, 1000) || null) === cleanedNotes &&
		existingPaymentIntent.status !== 'canceled' &&
		existingPaymentIntent.id === order.stripe_payment_intent_id &&
		Number(existingPaymentIntent.amount) === quote.totalCents &&
		cleanText(existingPaymentIntent.currency, 12).toLowerCase() === 'usd';

	if (unchangedReadyOrder) {
		const { error: bindTokenError } = await supabase.rpc('bind_merch_order_payment_reference', {
			p_payload: {
				order_id: order.id,
				stripe_payment_intent_id: existingPaymentIntent.id,
				stripe_connected_account_id: order.stripe_connected_account_id,
				guest_token: {
					token_hash: preparedGuestToken.tokenHash,
					email_hash: preparedGuestToken.emailHash,
					expires_at: preparedGuestToken.expiresAt
				}
			}
		});
		if (bindTokenError) {
			if (isMissingMerchMigrationRpcError(bindTokenError)) {
				return {
					ok: false,
					status: 503,
					code: 'migration_pending',
					retryable: true,
					error: 'Merch checkout database migration is still deploying. Please try again shortly.'
				};
			}
			return { ok: false, status: 500, error: bindTokenError.message };
		}

		return {
			ok: true,
			paymentIntentId: existingPaymentIntent.id,
			clientSecret: existingPaymentIntent.client_secret,
			amountCents: quote.totalCents,
			currency: 'usd',
			quoteVersion: quote.quoteVersion,
			quoteExpiresAt: quote.quoteExpiresAt,
			quoteToken: quote.quoteToken,
			returnUrl: baseUrl
				? `${baseUrl}/merch/confirmation?token=${encodeURIComponent(preparedGuestToken.token)}`
				: null,
			guestOrderToken: preparedGuestToken.token
		};
	}

	const orderPatch = buildOrderPayloadFromQuote({
		orderNumber: order.order_number,
		storeId: order.store_id,
		customerUserId: order.customer_user_id || null,
		customerEmail,
		customerName,
		customerPhone,
		address,
		notes,
		quote,
		connectedAccountId: order.stripe_connected_account_id
	});
	const stagedItems = buildOrderItemsPayloadFromQuote(quote);
	const repriceDigest = createHash('sha256')
		.update(
			JSON.stringify({
				quoteVersion: quote.quoteVersion,
				email: customerEmail,
				name: customerName,
				phone: customerPhone,
				notes: cleanedNotes,
				address: quote.requiresShippingAddress ? address : {},
				sourceIntentId: existingPaymentIntent.id,
				sourceStatus: existingPaymentIntent.status
			})
		)
		.digest('hex')
		.slice(0, 24);
	const repriceIdempotencyKey = `merch-reprice:${order.id}:${repriceDigest}`;

	const { data: stageData, error: stageError } = await supabase.rpc('stage_merch_order_reprice', {
		p_payload: {
			order_id: order.id,
			reprice_idempotency_key: repriceIdempotencyKey,
			quote_version: quote.quoteVersion,
			quote_expires_at: quote.quoteExpiresAt,
			order_patch: orderPatch,
			items: stagedItems
		}
	});
	if (stageError) {
		if (isMissingMerchMigrationRpcError(stageError)) {
			return {
				ok: false,
				status: 503,
				code: 'migration_pending',
				retryable: true,
				error: 'Merch checkout database migration is still deploying. Please try again shortly.'
			};
		}
		return { ok: false, status: 500, error: stageError.message };
	}
	if (stageData?.action === 'already_paid') {
		return { ok: false, status: 409, error: 'This order has already been completed.' };
	}

	let activePaymentIntent = existingPaymentIntent;
	try {
		if (existingPaymentIntent.status === 'canceled') {
			activePaymentIntent = await callStripeWithIdempotencyRetry(() =>
				stripe.paymentIntents.create(
					{
						amount: quote.totalCents,
						currency: 'usd',
						automatic_payment_methods: { enabled: true },
						description: `Merch order ${order.order_number}`,
						receipt_email: customerEmail,
						metadata: {
							context: 'merch_order',
							order_id: order.id,
							order_number: order.order_number,
							store_id: order.store_id,
							checkout_attempt_key: cleanText(order.checkout_attempt_key, 160),
							quote_version: quote.quoteVersion,
							quote_expires_at: quote.quoteExpiresAt,
							quoted_total_cents: String(quote.totalCents),
							customer_email: customerEmail
						}
					},
					{
						stripeAccount: order.stripe_connected_account_id,
						idempotencyKey: `${repriceIdempotencyKey}:replace`
					}
				)
			);
		} else {
			activePaymentIntent = await callStripeWithIdempotencyRetry(() =>
				stripe.paymentIntents.update(
					existingPaymentIntent.id,
					{
						amount: quote.totalCents,
						receipt_email: customerEmail,
						description: `Merch order ${order.order_number}`,
						metadata: {
							context: 'merch_order',
							order_id: order.id,
							order_number: order.order_number,
							store_id: order.store_id,
							checkout_attempt_key: cleanText(order.checkout_attempt_key, 160),
							quote_version: quote.quoteVersion,
							quote_expires_at: quote.quoteExpiresAt,
							quoted_total_cents: String(quote.totalCents),
							customer_email: customerEmail
						}
					},
					{
						stripeAccount: order.stripe_connected_account_id,
						idempotencyKey: `${repriceIdempotencyKey}:update`
					}
				)
			);
		}
	} catch (error) {
		return {
			ok: false,
			status: 503,
			code: 'service_unavailable',
			retryable: true,
			error: error?.message || 'Unable to update Stripe payment.'
		};
	}

	if (!activePaymentIntent?.id || !activePaymentIntent?.client_secret) {
		return {
			ok: false,
			status: 503,
			code: 'service_unavailable',
			retryable: true,
			error: 'Stripe did not return an updated payment intent.'
		};
	}

	const { error: commitError } = await supabase.rpc('commit_merch_order_reprice', {
		p_payload: {
			order_id: order.id,
			expected_quote_version: quote.quoteVersion,
			stripe_payment_intent_id: activePaymentIntent.id,
			guest_token: {
				token_hash: preparedGuestToken.tokenHash,
				email_hash: preparedGuestToken.emailHash,
				expires_at: preparedGuestToken.expiresAt
			},
			revoke_other_email_tokens: true
		}
	});
	if (commitError) {
		// Prevent any usable PaymentIntent from remaining confirmable against stale/uncommitted order rows.
		try {
			await stripe.paymentIntents.cancel(
				activePaymentIntent.id,
				{},
				{ stripeAccount: order.stripe_connected_account_id }
			);
		} catch (cancelError) {
			console.error(
				'Failed to cancel repriced Stripe payment intent after DB commit failure',
				cancelError
			);
		}
		if (isMissingMerchMigrationRpcError(commitError)) {
			return {
				ok: false,
				status: 503,
				code: 'migration_pending',
				retryable: true,
				error: 'Merch checkout database migration is still deploying. Please try again shortly.'
			};
		}
		return { ok: false, status: 500, error: commitError.message };
	}

	const returnUrl = baseUrl
		? `${baseUrl}/merch/confirmation?token=${encodeURIComponent(preparedGuestToken.token)}`
		: null;

	return {
		ok: true,
		paymentIntentId: activePaymentIntent.id,
		clientSecret: activePaymentIntent.client_secret,
		amountCents: quote.totalCents,
		currency: 'usd',
		quoteVersion: quote.quoteVersion,
		quoteExpiresAt: quote.quoteExpiresAt,
		quoteToken: quote.quoteToken,
		returnUrl,
		guestOrderToken: preparedGuestToken.token
	};
}

async function getAdminEmails(supabase) {
	const { data, error } = await supabase.from('profiles').select('email').eq('admin', true);
	if (error || !data?.length) return [];
	return Array.from(new Set(data.map((row) => normalizeEmail(row.email)).filter(Boolean)));
}

function buildOrderSummaryLines(order, orderItems) {
	const lines = orderItems.map((item) => {
		const options = summarizeOptionValues(item.option_values);
		const optionSuffix = options ? ` (${options})` : '';
		return `${item.quantity} × ${item.product_name} — ${item.variant_name}${optionSuffix}: ${formatCurrency(item.line_total_cents, order.currency)}`;
	});
	lines.push(`Subtotal: ${formatCurrency(order.subtotal_cents, order.currency)}`);
	if (order.tax_cents > 0) lines.push(`Tax: ${formatCurrency(order.tax_cents, order.currency)}`);
	if (toCents(order.manual_shipping_fee_cents, 0) > 0) {
		const label =
			cleanText(order?.manual_shipping_snapshot?.name, 160) ||
			cleanText(order?.shipping_breakdown?.manual?.methodName, 160) ||
			'Manual Fulfillment';
		lines.push(`${label}: ${formatCurrency(order.manual_shipping_fee_cents, order.currency)}`);
	}
	if (toCents(order.printful_shipping_fee_cents, 0) > 0) {
		const label =
			cleanText(order?.printful_shipping_snapshot?.name, 160) ||
			cleanText(order?.shipping_breakdown?.printful?.optionName, 160) ||
			'Printful Shipping';
		lines.push(`${label}: ${formatCurrency(order.printful_shipping_fee_cents, order.currency)}`);
	}
	if (
		toCents(order.manual_shipping_fee_cents, 0) === 0 &&
		toCents(order.printful_shipping_fee_cents, 0) === 0 &&
		order.fulfillment_fee_cents > 0
	) {
		lines.push(`Fulfillment: ${formatCurrency(order.fulfillment_fee_cents, order.currency)}`);
	}
	if (order.donation_cents > 0) {
		lines.push(`Donation: ${formatCurrency(order.donation_cents, order.currency)}`);
	}
	lines.push(`Total: ${formatCurrency(order.total_cents, order.currency)}`);
	return lines;
}

/**
 * Issues an opaque random guest order lookup token (`mgt_...`) and persists only its
 * HMAC-SHA256 digest in `public.merch_guest_order_tokens` so URLs never contain email or PII.
 *
 * @param {{
 *   supabase?: any,
 *   orderId?: string,
 *   orderNumber?: string,
 *   email?: string,
 *   storeSlug?: string,
 *   ttlMs?: number,
 *   now?: number,
 *   secret?: string
 * }} [options]
 * @returns {Promise<string>}
 */
export async function createMerchGuestOrderToken({
	supabase: explicitSupabase = null,
	orderId = '',
	orderNumber = '',
	email = '',
	storeSlug = MAIN_STORE_SLUG,
	ttlMs = GUEST_ORDER_TOKEN_TTL_MS,
	now = Date.now(),
	secret = ''
} = {}) {
	const signingSecret = getMerchGuestOrderTokenSecret(secret);
	if (!signingSecret) {
		throw new Error('Merch guest order signing secret is not configured.');
	}

	const cleanEmail = normalizeEmail(email);
	if (!cleanEmail) {
		throw new Error('A valid checkout email is required to issue a guest order token.');
	}

	const supabase = explicitSupabase || (await getServiceSupabase());
	let resolvedOrderId = cleanText(orderId, 64);
	if (!resolvedOrderId) {
		const cleanOrderNumber = cleanText(orderNumber, 80).toUpperCase();
		if (!cleanOrderNumber) {
			throw new Error('orderId or orderNumber is required to issue a guest order token.');
		}
		const store = await getMerchStoreBySlug(storeSlug);
		const { data: foundOrder, error: lookupError } = await supabase
			.from('merch_orders')
			.select('id,customer_email')
			.eq('store_id', store.id)
			.eq('order_number', cleanOrderNumber)
			.maybeSingle();
		if (lookupError) throw new Error(lookupError.message);
		if (!foundOrder?.id) {
			throw new Error('Order not found for guest token issuance.');
		}
		const storedEmail = normalizeEmail(foundOrder.customer_email);
		if (!storedEmail || !timingSafeStringEqual(storedEmail, cleanEmail)) {
			throw new Error('Order email mismatch for guest token issuance.');
		}
		resolvedOrderId = foundOrder.id;
	}

	const prepared = prepareMerchGuestOrderTokenRecord({
		email: cleanEmail,
		ttlMs,
		now,
		secret: signingSecret
	});

	const { error: insertError } = await supabase.from('merch_guest_order_tokens').insert({
		token_hash: prepared.tokenHash,
		order_id: resolvedOrderId,
		email_hash: prepared.emailHash,
		expires_at: prepared.expiresAt,
		created_at: new Date(Number.isFinite(now) ? Math.floor(now) : Date.now()).toISOString()
	});
	if (insertError) {
		throw new Error(insertError.message || 'Unable to store guest order token.');
	}

	return prepared.token;
}

function createMerchStorageError(error, fallbackMessage = 'Database error.') {
	const missingSchema = isMissingMerchMigrationRpcError(error);
	const wrapped = /** @type {Error & { status?: number, code?: string }} */ (
		new Error(
			missingSchema
				? 'Merch checkout database migration is still deploying. Please try again shortly.'
				: cleanText(error?.message, 400) || fallbackMessage
		)
	);
	wrapped.status = missingSchema ? 503 : 500;
	wrapped.code = missingSchema ? 'migration_pending' : 'database_error';
	return wrapped;
}

/**
 * Verifies an opaque guest order token against `public.merch_guest_order_tokens`.
 *
 * @param {string | null | undefined} token
 * @param {{ supabase?: any, secret?: string, now?: number, throwOnDbError?: boolean }} [options]
 */
export async function verifyMerchGuestOrderToken(
	token,
	{ supabase: explicitSupabase = null, secret = '', now = Date.now(), throwOnDbError = false } = {}
) {
	if (!token || typeof token !== 'string') return null;
	const signingSecret = getMerchGuestOrderTokenSecret(secret);
	if (!signingSecret) return null;

	let tokenHash = null;
	try {
		tokenHash = hashMerchGuestOrderToken(token, signingSecret);
	} catch {
		return null;
	}
	if (!tokenHash) return null;

	const supabase = explicitSupabase || (await getServiceSupabase());
	const { data: tokenRow, error: tokenError } = await supabase
		.from('merch_guest_order_tokens')
		.select('*')
		.eq('token_hash', tokenHash)
		.maybeSingle();
	if (tokenError) {
		if (throwOnDbError) {
			throw createMerchStorageError(tokenError, 'Unable to verify guest order token.');
		}
		return null;
	}
	if (!tokenRow) return null;
	if (!timingSafeStringEqual(cleanText(tokenRow.token_hash, 160), tokenHash)) return null;
	if (tokenRow.revoked_at) return null;

	const expiresAtMs = Date.parse(String(tokenRow.expires_at || ''));
	if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) return null;

	const { data: order, error: orderError } = await supabase
		.from('merch_orders')
		.select('*')
		.eq('id', tokenRow.order_id)
		.maybeSingle();
	if (orderError) {
		if (throwOnDbError) {
			throw createMerchStorageError(orderError, 'Unable to load guest order record.');
		}
		return null;
	}
	if (!order?.id) return null;

	const storedEmail = normalizeEmail(order.customer_email);
	if (!storedEmail) return null;
	const expectedEmailHash = hashMerchGuestEmail(storedEmail, signingSecret);
	if (!timingSafeStringEqual(cleanText(tokenRow.email_hash, 160), expectedEmailHash)) {
		return null;
	}

	return {
		orderId: order.id,
		orderNumber: cleanText(order.order_number, 80).toUpperCase(),
		expiresAt: expiresAtMs,
		order
	};
}

/**
 * Sanitizes an order for guest status views, omitting street address, postal code,
 * phone number, customer email, notes, and internal Stripe/partner identifiers.
 *
 * @param {any} order
 * @param {any[]} [orderItems]
 */
export function sanitizeGuestMerchOrder(order, orderItems = []) {
	if (!order || typeof order !== 'object') return null;
	const currency = cleanText(order.currency, 12) || 'usd';
	const city = cleanText(order.shipping_address?.city, 80) || null;
	const state =
		normalizeUsStateCode(order.shipping_address?.state) ||
		cleanText(order.shipping_address?.state, 40) ||
		null;
	const country = cleanText(order.shipping_address?.country, 8) || null;
	const shippingMethod =
		cleanText(order?.printful_shipping_snapshot?.name, 160) ||
		cleanText(order?.manual_shipping_snapshot?.name, 160) ||
		cleanText(order?.shipping_breakdown?.printful?.optionName, 160) ||
		cleanText(order?.shipping_breakdown?.manual?.methodName, 160) ||
		null;

	return {
		id: order.id,
		orderNumber: order.order_number,
		status: order.status,
		paymentStatus: order.payment_status,
		fulfillmentStatus: order.fulfillment_status,
		statusSummary: summarizeMerchOrderStatus(order),
		currency,
		subtotalCents: toCents(order.subtotal_cents, 0),
		taxCents: toCents(order.tax_cents, 0),
		fulfillmentFeeCents: toCents(order.fulfillment_fee_cents, 0),
		donationCents: toCents(order.donation_cents, 0),
		totalCents: toCents(order.total_cents, 0),
		total: formatCurrency(order.total_cents, currency),
		createdAt: order.created_at || null,
		paidAt: order.paid_at || null,
		shippingMethod,
		shippingDestination:
			city || state
				? {
						city,
						state,
						country
					}
				: null,
		items: (Array.isArray(orderItems) ? orderItems : []).map((item) => ({
			id: item.id,
			productName: item.product_name,
			variantName: item.variant_name,
			quantity: toCents(item.quantity, 1),
			lineTotalCents: toCents(item.line_total_cents, 0),
			lineTotal: formatCurrency(item.line_total_cents, currency)
		}))
	};
}

/**
 * Looks up a sanitized guest merch order via opaque hashed token or (orderNumber + email)
 * with uniform lookup miss responses so callers cannot enumerate orders or emails.
 *
 * @param {{
 *   orderNumber?: string,
 *   email?: string,
 *   token?: string,
 *   storeSlug?: string,
 *   secret?: string,
 *   now?: number
 * }} [options]
 * @returns {Promise<{ ok: false, status: number, code?: string, error: string } | { ok: true, paid: boolean, order: any, guestToken: string }>}
 */
export async function lookupGuestMerchOrder({
	orderNumber = '',
	email = '',
	token = '',
	storeSlug = MAIN_STORE_SLUG,
	secret = '',
	now = Date.now()
} = {}) {
	const signingSecret = getMerchGuestOrderTokenSecret(secret);
	if (!signingSecret) {
		return {
			ok: false,
			status: 503,
			code: 'guest_lookup_unavailable',
			error: 'Guest order lookup is temporarily unavailable.'
		};
	}

	const cleanedToken = cleanText(token, 240);
	const supabase = await getServiceSupabase();
	const store = await getMerchStoreBySlug(storeSlug);

	let order = null;
	let activeToken = '';

	if (cleanedToken) {
		let verified = null;
		try {
			verified = await verifyMerchGuestOrderToken(cleanedToken, {
				supabase,
				secret: signingSecret,
				now,
				throwOnDbError: true
			});
		} catch (dbErr) {
			const status = Number(/** @type {any} */ (dbErr)?.status) || 500;
			return {
				ok: false,
				status,
				code: /** @type {any} */ (dbErr)?.code || 'guest_lookup_unavailable',
				error: 'Guest order lookup is temporarily unavailable.'
			};
		}
		if (!verified?.order || verified.order.store_id !== store.id) {
			return {
				ok: false,
				status: 404,
				code: 'order_not_found',
				error: UNIFORM_GUEST_LOOKUP_MISS_ERROR
			};
		}
		order = verified.order;
		activeToken = cleanedToken;
	} else {
		const resolvedOrderNumber = cleanText(orderNumber, 80).toUpperCase();
		const resolvedEmail = normalizeEmail(email);
		if (!resolvedOrderNumber || !resolvedEmail) {
			return {
				ok: false,
				status: 400,
				code: 'missing_lookup_fields',
				error: 'Enter both your order number and checkout email address.'
			};
		}

		const candidateEmailHash = hashMerchGuestEmail(resolvedEmail, signingSecret);
		const { data: foundOrder, error: orderError } = await supabase
			.from('merch_orders')
			.select('*')
			.eq('store_id', store.id)
			.eq('order_number', resolvedOrderNumber)
			.neq('payment_status', 'unpaid')
			.maybeSingle();
		if (orderError) {
			const missingSchema = isMissingMerchMigrationRpcError(orderError);
			return {
				ok: false,
				status: missingSchema ? 503 : 500,
				code: missingSchema ? 'migration_pending' : 'database_error',
				error: 'Guest order lookup is temporarily unavailable.'
			};
		}

		const storedEmail = normalizeEmail(foundOrder?.customer_email);
		const storedEmailHash = storedEmail
			? hashMerchGuestEmail(storedEmail, signingSecret)
			: hashMerchGuestEmail('nobody@invalid.local', signingSecret);
		const emailMatches = Boolean(
			foundOrder &&
			storedEmail &&
			timingSafeStringEqual(storedEmailHash, candidateEmailHash) &&
			timingSafeStringEqual(storedEmail, resolvedEmail)
		);
		const isUnpaid = cleanText(foundOrder?.payment_status, 40).toLowerCase() === 'unpaid';

		if (!foundOrder || isUnpaid || !emailMatches) {
			return {
				ok: false,
				status: 404,
				code: 'order_not_found',
				error: UNIFORM_GUEST_LOOKUP_MISS_ERROR
			};
		}

		order = foundOrder;
		try {
			const prepared = prepareMerchGuestOrderTokenRecord({
				email: storedEmail,
				now,
				secret: signingSecret
			});
			const { error: tokenInsertErr } = await supabase.from('merch_guest_order_tokens').insert({
				token_hash: prepared.tokenHash,
				order_id: order.id,
				email_hash: prepared.emailHash,
				expires_at: prepared.expiresAt,
				created_at: new Date(Number.isFinite(now) ? Math.floor(now) : Date.now()).toISOString()
			});
			if (tokenInsertErr) {
				const missingSchema = isMissingMerchMigrationRpcError(tokenInsertErr);
				return {
					ok: false,
					status: missingSchema ? 503 : 500,
					code: missingSchema ? 'migration_pending' : 'database_error',
					error: 'Guest order lookup is temporarily unavailable.'
				};
			}
			activeToken = prepared.token;
		} catch {
			return {
				ok: false,
				status: 500,
				code: 'guest_lookup_unavailable',
				error: 'Guest order lookup is temporarily unavailable.'
			};
		}
	}

	const { data: orderItems, error: itemsError } = await supabase
		.from('merch_order_items')
		.select('*')
		.eq('order_id', order.id)
		.order('created_at', { ascending: true });
	if (itemsError) return { ok: false, status: 500, error: itemsError.message };

	const paid =
		cleanText(order.payment_status, 40).toLowerCase() === 'paid' ||
		['paid', 'processing', 'fulfilled'].includes(cleanText(order.status, 40).toLowerCase());

	return {
		ok: true,
		paid,
		order: sanitizeGuestMerchOrder(order, orderItems ?? []),
		guestToken: activeToken
	};
}

function isUserAuthorizedForOrder(order, user, isAdmin = false) {
	if (!order || !user) return false;
	if (isAdmin === true) return true;
	const userId = cleanText(user.id, 64);
	if (order.customer_user_id) {
		return Boolean(userId && order.customer_user_id === userId);
	}
	const userEmail = normalizeEmail(user.email);
	const orderEmail = normalizeEmail(order.customer_email);
	if (userEmail && orderEmail && timingSafeStringEqual(userEmail, orderEmail)) {
		return true;
	}
	return false;
}

/**
 * Authorizes `/merch/confirmation` before returning order details or any guest status link.
 * Rejects bare `payment_intent` or `session_id` query parameters unless accompanied by a valid
 * opaque guest token, a constant-time verified `payment_intent_client_secret`, or a verified
 * matching user/admin session.
 *
 * @param {{
 *   paymentIntentId?: string,
 *   paymentIntentClientSecret?: string,
 *   sessionId?: string,
 *   token?: string,
 *   user?: any,
 *   isAdmin?: boolean,
 *   fetchImpl?: typeof globalThis.fetch,
 *   now?: number,
 *   secret?: string
 * }} [options]
 */
export async function authorizeAndLoadMerchConfirmation({
	paymentIntentId = '',
	paymentIntentClientSecret = '',
	sessionId = '',
	token = '',
	user = null,
	isAdmin = false,
	fetchImpl,
	now = Date.now(),
	secret = ''
} = {}) {
	const cleanedToken = cleanText(token, 240);
	const cleanedPiId = cleanText(paymentIntentId, 255);
	const cleanedClientSecret = cleanText(paymentIntentClientSecret, 512);
	const cleanedSessionId = cleanText(sessionId, 255);

	if (!cleanedToken && !cleanedPiId && !cleanedSessionId) {
		return {
			ok: false,
			status: 400,
			error: 'Missing payment confirmation credentials.',
			orderStatusHref: '/merch/orders'
		};
	}

	const supabase = await getServiceSupabase();

	if (cleanedToken) {
		if (!getMerchGuestOrderTokenSecret(secret)) {
			return {
				ok: false,
				status: 503,
				code: 'signing_secret_missing',
				error: 'Order confirmation is temporarily unavailable.',
				orderStatusHref: '/merch/orders'
			};
		}
		let verified = null;
		try {
			verified = await verifyMerchGuestOrderToken(cleanedToken, {
				supabase,
				secret,
				now,
				throwOnDbError: true
			});
		} catch (dbErr) {
			const status = Number(/** @type {any} */ (dbErr)?.status) || 500;
			return {
				ok: false,
				status,
				code: /** @type {any} */ (dbErr)?.code || 'confirmation_unavailable',
				error: 'Order confirmation is temporarily unavailable.',
				orderStatusHref: '/merch/orders'
			};
		}
		if (!verified?.order) {
			return {
				ok: false,
				status: 403,
				error: UNIFORM_CONFIRMATION_AUTH_ERROR,
				orderStatusHref: '/merch/orders'
			};
		}

		let currentOrder = verified.order;
		if (cleanedPiId && currentOrder.stripe_payment_intent_id !== cleanedPiId) {
			return {
				ok: false,
				status: 403,
				error: UNIFORM_CONFIRMATION_AUTH_ERROR,
				orderStatusHref: '/merch/orders'
			};
		}
		if (cleanedSessionId && currentOrder.stripe_checkout_session_id !== cleanedSessionId) {
			return {
				ok: false,
				status: 403,
				error: UNIFORM_CONFIRMATION_AUTH_ERROR,
				orderStatusHref: '/merch/orders'
			};
		}

		const isAlreadySettled =
			['paid', 'refunded'].includes(cleanText(currentOrder.payment_status, 40).toLowerCase()) ||
			['paid', 'processing', 'fulfilled', 'refunded'].includes(
				cleanText(currentOrder.status, 40).toLowerCase()
			);

		/** @type {any[] | null} */
		let orderItems = null;
		if (!isAlreadySettled && currentOrder.stripe_payment_intent_id) {
			let finalized;
			try {
				finalized = await finalizeMerchOrderByPaymentIntentId(
					currentOrder.stripe_payment_intent_id,
					fetchImpl
				);
			} catch (err) {
				if (Number(/** @type {any} */ (err)?.status) === 503) {
					return {
						ok: false,
						status: 503,
						code: /** @type {any} */ (err)?.code || 'service_unavailable',
						error:
							/** @type {any} */ (err)?.message || 'Order confirmation is temporarily unavailable.',
						orderStatusHref: '/merch/orders'
					};
				}
				throw err;
			}
			if (finalized.ok) {
				currentOrder = finalized.order ?? currentOrder;
				orderItems = finalized.orderItems ?? null;
			} else if (finalized.retryable === false) {
				return {
					ok: false,
					status: finalized.status || 409,
					code: finalized.code,
					error: finalized.error || 'Unable to confirm your order.',
					orderStatusHref: '/merch/orders'
				};
			}
		} else if (!isAlreadySettled && currentOrder.stripe_checkout_session_id) {
			let finalized;
			try {
				finalized = await finalizeMerchOrderBySessionId(
					currentOrder.stripe_checkout_session_id,
					fetchImpl
				);
			} catch (err) {
				if (Number(/** @type {any} */ (err)?.status) === 503) {
					return {
						ok: false,
						status: 503,
						code: /** @type {any} */ (err)?.code || 'service_unavailable',
						error:
							/** @type {any} */ (err)?.message || 'Order confirmation is temporarily unavailable.',
						orderStatusHref: '/merch/orders'
					};
				}
				throw err;
			}
			if (finalized.ok) {
				currentOrder = finalized.order ?? currentOrder;
				orderItems = finalized.orderItems ?? null;
			} else if (finalized.retryable === false) {
				return {
					ok: false,
					status: finalized.status || 409,
					code: finalized.code,
					error: finalized.error || 'Unable to confirm your order.',
					orderStatusHref: '/merch/orders'
				};
			}
		}

		if (!orderItems) {
			const { data: loadedItems, error: itemsError } = await supabase
				.from('merch_order_items')
				.select('*')
				.eq('order_id', currentOrder.id)
				.order('created_at', { ascending: true });
			if (itemsError) {
				return {
					ok: false,
					status: 500,
					error: 'Unable to load order items right now.',
					orderStatusHref: '/merch/orders'
				};
			}
			orderItems = loadedItems ?? [];
		}

		const sanitized = sanitizeGuestMerchOrder(currentOrder, orderItems ?? []);
		const paid =
			cleanText(currentOrder.payment_status, 40).toLowerCase() === 'paid' ||
			['paid', 'processing', 'fulfilled'].includes(
				cleanText(currentOrder.status, 40).toLowerCase()
			);
		return {
			ok: true,
			paid,
			order: sanitized,
			items: sanitized?.items ?? [],
			orderStatusHref: `/merch/orders?token=${encodeURIComponent(cleanedToken)}`
		};
	}

	if (cleanedPiId) {
		const { data: order, error: orderError } = await supabase
			.from('merch_orders')
			.select('*')
			.eq('stripe_payment_intent_id', cleanedPiId)
			.maybeSingle();
		if (orderError) {
			const missingSchema = isMissingMerchMigrationRpcError(orderError);
			return {
				ok: false,
				status: missingSchema ? 503 : 500,
				code: missingSchema ? 'migration_pending' : 'database_error',
				error: 'Order confirmation is temporarily unavailable.',
				orderStatusHref: '/merch/orders'
			};
		}
		if (!order) {
			return {
				ok: false,
				status: 403,
				error: UNIFORM_CONFIRMATION_AUTH_ERROR,
				orderStatusHref: '/merch/orders'
			};
		}

		let authorizedViaSession = isUserAuthorizedForOrder(order, user, isAdmin);
		let authorizedViaClientSecret = false;
		if (!authorizedViaSession && cleanedClientSecret && order.stripe_connected_account_id) {
			try {
				const stripe = getStripeClient();
				const pi = await stripe.paymentIntents.retrieve(
					cleanedPiId,
					{},
					{ stripeAccount: order.stripe_connected_account_id }
				);
				if (pi?.client_secret && timingSafeStringEqual(cleanedClientSecret, pi.client_secret)) {
					authorizedViaClientSecret = true;
				}
			} catch {
				authorizedViaClientSecret = false;
			}
		}

		if (!authorizedViaSession && !authorizedViaClientSecret) {
			return {
				ok: false,
				status: 403,
				error: UNIFORM_CONFIRMATION_AUTH_ERROR,
				orderStatusHref: '/merch/orders'
			};
		}

		let finalized;
		try {
			finalized = await finalizeMerchOrderByPaymentIntentId(cleanedPiId, fetchImpl);
		} catch (err) {
			if (Number(/** @type {any} */ (err)?.status) === 503) {
				return {
					ok: false,
					status: 503,
					code: /** @type {any} */ (err)?.code || 'service_unavailable',
					error:
						/** @type {any} */ (err)?.message || 'Order confirmation is temporarily unavailable.',
					orderStatusHref: '/merch/orders'
				};
			}
			throw err;
		}
		if (!finalized.ok) {
			return {
				ok: false,
				status: finalized.status || 500,
				error: finalized.error || 'Unable to confirm your order right now.',
				orderStatusHref: '/merch/orders'
			};
		}

		const sanitized = sanitizeGuestMerchOrder(finalized.order, finalized.orderItems ?? []);
		let orderStatusHref = '/merch/orders';
		if (!authorizedViaSession && getMerchGuestOrderTokenSecret(secret)) {
			const storedEmail = normalizeEmail(finalized.order?.customer_email);
			if (storedEmail) {
				try {
					const issuedToken = await createMerchGuestOrderToken({
						supabase,
						orderId: finalized.order.id,
						email: storedEmail,
						now,
						secret
					});
					orderStatusHref = `/merch/orders?token=${encodeURIComponent(issuedToken)}`;
				} catch {
					orderStatusHref = '/merch/orders';
				}
			}
		}

		return {
			ok: true,
			paid: finalized.paid === true,
			order: sanitized,
			items: sanitized?.items ?? [],
			orderStatusHref
		};
	}

	const { data: sessionOrder, error: sessionOrderError } = await supabase
		.from('merch_orders')
		.select('*')
		.eq('stripe_checkout_session_id', cleanedSessionId)
		.maybeSingle();
	if (sessionOrderError) {
		const missingSchema = isMissingMerchMigrationRpcError(sessionOrderError);
		return {
			ok: false,
			status: missingSchema ? 503 : 500,
			code: missingSchema ? 'migration_pending' : 'database_error',
			error: 'Order confirmation is temporarily unavailable.',
			orderStatusHref: '/merch/orders'
		};
	}
	if (!sessionOrder || !isUserAuthorizedForOrder(sessionOrder, user, isAdmin)) {
		return {
			ok: false,
			status: 403,
			error: UNIFORM_CONFIRMATION_AUTH_ERROR,
			orderStatusHref: '/merch/orders'
		};
	}

	let finalizedSession;
	try {
		finalizedSession = await finalizeMerchOrderBySessionId(cleanedSessionId, fetchImpl);
	} catch (err) {
		if (Number(/** @type {any} */ (err)?.status) === 503) {
			return {
				ok: false,
				status: 503,
				code: /** @type {any} */ (err)?.code || 'service_unavailable',
				error:
					/** @type {any} */ (err)?.message || 'Order confirmation is temporarily unavailable.',
				orderStatusHref: '/merch/orders'
			};
		}
		throw err;
	}
	if (!finalizedSession.ok) {
		return {
			ok: false,
			status: finalizedSession.status || 500,
			error: finalizedSession.error || 'Unable to confirm your order right now.',
			orderStatusHref: '/merch/orders'
		};
	}

	const sanitizedSessionOrder = sanitizeGuestMerchOrder(
		finalizedSession.order,
		finalizedSession.orderItems ?? []
	);
	return {
		ok: true,
		paid: finalizedSession.paid === true,
		order: sanitizedSessionOrder,
		items: sanitizedSessionOrder?.items ?? [],
		orderStatusHref: '/merch/orders'
	};
}

async function buildGuestOrderStatusUrl(supabase, order, requestUrl = null) {
	const baseUrl = resolvePublicBaseUrl(requestUrl) || 'https://3fp.org';
	const storedEmail = normalizeEmail(order?.customer_email);
	if (!order?.id || !storedEmail) {
		return `${baseUrl}/merch/orders`;
	}
	if (!getMerchGuestOrderTokenSecret()) {
		throw new Error('Merch guest order signing secret is not configured.');
	}
	const token = await createMerchGuestOrderToken({
		supabase,
		orderId: order.id,
		email: storedEmail
	});
	if (!token) {
		throw new Error('Unable to issue guest order token for customer receipt email.');
	}
	return `${baseUrl}/merch/orders?token=${encodeURIComponent(token)}`;
}

async function claimSideEffectLease(supabase, orderId, effectKey, leaseSeconds = 120) {
	const { data, error } = await supabase.rpc('claim_merch_order_side_effect', {
		p_payload: {
			order_id: orderId,
			effect_key: effectKey,
			operation: 'claim',
			lease_seconds: leaseSeconds
		}
	});
	if (error) {
		throw new Error(error.message || `Failed to claim side-effect lease (${effectKey}).`);
	}
	return data || { claimed: false, reason: 'unknown' };
}

async function completeSideEffectLease(supabase, orderId, effectKey) {
	const { error } = await supabase.rpc('claim_merch_order_side_effect', {
		p_payload: {
			order_id: orderId,
			effect_key: effectKey,
			operation: 'complete'
		}
	});
	if (error) {
		throw new Error(error.message || `Failed to complete side-effect lease (${effectKey}).`);
	}
}

async function releaseSideEffectLease(supabase, orderId, effectKey, errorMessage = '') {
	await supabase
		.rpc('claim_merch_order_side_effect', {
			p_payload: {
				order_id: orderId,
				effect_key: effectKey,
				operation: 'release',
				error_message: cleanText(errorMessage, 500)
			}
		})
		.catch(() => {});
}

async function sendOrderEmails({ supabase, order, orderItems, fetchImpl }) {
	const summaryLines = buildOrderSummaryLines(order, orderItems);
	const summaryHtml = summaryLines.map((line) => `<li>${line}</li>`).join('');
	const errors = [];

	const customerEmail = normalizeEmail(order.customer_email);
	if (!order.email_customer_sent_at && customerEmail) {
		try {
			const claim = await claimSideEffectLease(supabase, order.id, 'email_customer');
			if (claim.claimed === true) {
				try {
					const statusUrl = await buildGuestOrderStatusUrl(supabase, order);
					const customerHtml = [
						`<p>Thanks for your order <strong>${order.order_number}</strong> with 3 Feet Please.</p>`,
						`<p>We received your payment and started processing your order.</p>`,
						`<ul>${summaryHtml}</ul>`,
						`<p><a href="${statusUrl}">Check your order and fulfillment status</a></p>`
					].join('');
					const customerText = [
						`Thanks for your order ${order.order_number} with 3 Feet Please.`,
						'We received your payment and started processing your order.',
						'',
						...summaryLines,
						'',
						`Check your order and fulfillment status: ${statusUrl}`
					].join('\n');

					await sendEmail(
						{
							to: customerEmail,
							subject: `Order Confirmation ${order.order_number}`,
							html: customerHtml,
							text: customerText,
							tags: [{ Name: 'context', Value: 'merch-order-customer' }]
						},
						{ fetch: fetchImpl }
					);
					await completeSideEffectLease(supabase, order.id, 'email_customer');
				} catch (sendErr) {
					await releaseSideEffectLease(
						supabase,
						order.id,
						'email_customer',
						sendErr?.message || 'Failed to send customer receipt email.'
					);
					console.error('Failed to send merch customer email', sendErr);
					errors.push(sendErr?.message || 'Failed to send customer receipt email.');
				}
			} else if (claim.reason !== 'already_completed') {
				errors.push('Customer receipt email delivery is still in progress.');
			}
		} catch (leaseErr) {
			console.error('Failed to coordinate merch customer email lease', leaseErr);
			errors.push(leaseErr?.message || 'Failed to coordinate customer receipt email.');
		}
	}

	if (!order.email_admin_sent_at) {
		try {
			const claim = await claimSideEffectLease(supabase, order.id, 'email_admin');
			if (claim.claimed === true) {
				try {
					const adminEmails = await getAdminEmails(supabase);
					if (adminEmails.length) {
						const adminHtml = [
							`<p>New merch order received: <strong>${order.order_number}</strong></p>`,
							`<p>Customer: ${order.customer_name || 'N/A'} (${order.customer_email})</p>`,
							`<ul>${summaryHtml}</ul>`
						].join('');
						const adminText = [
							`New merch order received: ${order.order_number}`,
							`Customer: ${order.customer_name || 'N/A'} (${order.customer_email})`,
							'',
							...summaryLines
						].join('\n');

						await sendEmail(
							{
								to: adminEmails,
								subject: `New Merch Order ${order.order_number}`,
								html: adminHtml,
								text: adminText,
								tags: [{ Name: 'context', Value: 'merch-order-admin' }]
							},
							{ fetch: fetchImpl }
						);
					}
					await completeSideEffectLease(supabase, order.id, 'email_admin');
				} catch (sendErr) {
					await releaseSideEffectLease(
						supabase,
						order.id,
						'email_admin',
						sendErr?.message || 'Failed to send admin notification email.'
					);
					console.error('Failed to send merch admin email', sendErr);
					errors.push(sendErr?.message || 'Failed to send admin notification email.');
				}
			} else if (claim.reason !== 'already_completed') {
				errors.push('Admin notification email delivery is still in progress.');
			}
		} catch (leaseErr) {
			console.error('Failed to coordinate merch admin email lease', leaseErr);
			errors.push(leaseErr?.message || 'Failed to coordinate admin notification email.');
		}
	}

	return {
		ok: errors.length === 0,
		error: errors[0] || null
	};
}

async function dispatchManualItem(supabase, order, item) {
	const effectKey = `dispatch_manual:${item.id}`;
	const claim = await claimSideEffectLease(supabase, order.id, effectKey);
	if (claim.claimed !== true) {
		if (claim.reason === 'already_completed') {
			return { ok: true, provider: 'manual', status: 'sent', skipped: true };
		}
		return {
			ok: false,
			provider: 'manual',
			status: 'in_progress',
			error: 'Manual fulfillment dispatch is currently in progress.'
		};
	}

	try {
		const payload = {
			order_number: order.order_number,
			order_item_id: item.id,
			partner_provider: 'manual'
		};
		const { error } = await supabase.from('merch_dispatch_jobs').upsert(
			{
				order_id: order.id,
				order_item_id: item.id,
				partner_provider: 'manual',
				status: 'sent',
				external_reference: `manual-${order.order_number}`,
				request_payload: payload,
				response_payload: { queued_for_manual_fulfillment: true },
				attempts: 1,
				dispatched_at: new Date().toISOString(),
				updated_at: new Date().toISOString()
			},
			{ onConflict: 'order_item_id,partner_provider' }
		);
		if (error) throw new Error(error.message);
		await completeSideEffectLease(supabase, order.id, effectKey);
		return { ok: true, provider: 'manual', status: 'sent' };
	} catch (error) {
		await releaseSideEffectLease(supabase, order.id, effectKey, error?.message || '');
		throw error;
	}
}

/**
 * @param {any} supabase
 * @param {any} order
 * @param {any[]} items
 * @param {{
 *   status: string,
 *   externalReference?: string | null,
 *   requestPayload?: Record<string, any>,
 *   responsePayload?: Record<string, any>,
 *   errorMessage?: string | null,
 *   attempts?: number
 * }} details
 */
async function upsertPrintfulDispatchJobs(
	supabase,
	order,
	items,
	{
		status,
		externalReference = null,
		requestPayload = {},
		responsePayload = {},
		errorMessage = null,
		attempts = 1
	}
) {
	const nowIso = new Date().toISOString();
	for (const item of items) {
		const { error } = await supabase.from('merch_dispatch_jobs').upsert(
			{
				order_id: order.id,
				order_item_id: item.id,
				partner_provider: PRINTFUL_PROVIDER,
				status,
				external_reference: externalReference || null,
				request_payload: requestPayload,
				response_payload: responsePayload,
				error_message: errorMessage || null,
				attempts: Math.max(1, toCents(attempts, 1)),
				dispatched_at: status === 'sent' ? nowIso : null,
				updated_at: nowIso
			},
			{ onConflict: 'order_item_id,partner_provider' }
		);
		if (error) throw new Error(error.message);
	}
}

async function dispatchPrintfulItems(supabase, order, items, existingPrintfulJobs = []) {
	if (!items.length) return { ok: true, provider: 'printful', status: 'sent', skipped: true };

	const effectKey = 'dispatch_printful';
	const claim = await claimSideEffectLease(supabase, order.id, effectKey, 180);
	if (claim.claimed !== true) {
		if (claim.reason === 'already_completed') {
			return { ok: true, provider: 'printful', status: 'sent', skipped: true };
		}
		return {
			ok: false,
			provider: 'printful',
			status: 'in_progress',
			error: 'Printful fulfillment dispatch is currently in progress.'
		};
	}

	const priorAttempts = Math.max(
		0,
		...existingPrintfulJobs.map((row) => toCents(row?.attempts, 0))
	);
	const nextAttemptCount = priorAttempts + 1;
	const existingDraftOrderId =
		existingPrintfulJobs.map((row) => cleanText(row?.external_reference, 120)).find(Boolean) || '';

	try {
		const store = order?.store_id
			? await getMerchStoreById(supabase, order.store_id).catch(() => null)
			: await getMerchStoreBySlug(MAIN_STORE_SLUG).catch(() => null);
		if (!store?.id) {
			const msg = 'Merch store could not be resolved for Printful fulfillment.';
			await upsertPrintfulDispatchJobs(supabase, order, items, {
				status: 'failed',
				externalReference: existingDraftOrderId || null,
				errorMessage: msg,
				attempts: nextAttemptCount
			});
			await releaseSideEffectLease(supabase, order.id, effectKey, msg);
			return { ok: false, provider: 'printful', status: 'failed', error: msg };
		}

		const address = order.shipping_address || {};
		if (!validateUsShippingAddress(address)) {
			const msg = 'Shipping address is incomplete for Printful fulfillment.';
			await upsertPrintfulDispatchJobs(supabase, order, items, {
				status: 'failed',
				externalReference: existingDraftOrderId || null,
				errorMessage: msg,
				attempts: nextAttemptCount
			});
			await releaseSideEffectLease(supabase, order.id, effectKey, msg);
			return { ok: false, provider: 'printful', status: 'failed', error: msg };
		}

		let printfulItems = [];
		try {
			printfulItems = items.map((item) => buildPrintfulItemPayload(item));
		} catch (error) {
			const msg = error?.message || 'Printful item reference is missing or invalid.';
			await upsertPrintfulDispatchJobs(supabase, order, items, {
				status: 'failed',
				externalReference: existingDraftOrderId || null,
				errorMessage: msg,
				attempts: nextAttemptCount
			});
			await releaseSideEffectLease(supabase, order.id, effectKey, msg);
			return { ok: false, provider: 'printful', status: 'failed', error: msg };
		}

		const usesProductSource = printfulItems.some(
			(entry) => cleanText(entry?.source, 24) === 'product'
		);
		const usesFallbackShipping = Boolean(
			order?.printful_shipping_snapshot?.isFallback ||
			order?.shipping_breakdown?.printful?.isFallback
		);

		/** @type {Record<string, any>} */
		const requestPayload = {
			external_id: order.order_number,
			status: 'draft',
			shipping: usesFallbackShipping
				? undefined
				: cleanText(order.printful_shipping_option_id, 120) ||
					cleanText(order?.shipping_breakdown?.printful?.optionId, 120) ||
					undefined,
			recipient: buildPrintfulRecipient(address, order)
		};
		if (usesProductSource) requestPayload.items = printfulItems;
		else requestPayload.order_items = printfulItems;

		/** @type {Record<string, any>} */
		const responsePayload = {
			...(existingPrintfulJobs[0]?.response_payload || {})
		};
		let status = 'failed';
		let externalReference = existingDraftOrderId || null;
		let errorMessage = '';

		try {
			let accessToken = await getValidPrintfulAccessToken(supabase, store);
			let orderId = existingDraftOrderId;

			if (!orderId) {
				let createOrderResult = await sendPrintfulRequest({
					path: '/v2/orders',
					method: 'POST',
					accessToken,
					storeId: store.printful_store_id,
					body: requestPayload
				});
				if (createOrderResult.status === 401 || createOrderResult.status === 403) {
					accessToken = await getValidPrintfulAccessToken(supabase, store, {
						forceRefresh: true
					});
					createOrderResult = await sendPrintfulRequest({
						path: '/v2/orders',
						method: 'POST',
						accessToken,
						storeId: store.printful_store_id,
						body: requestPayload
					});
				}

				responsePayload.create_order = createOrderResult.payload;

				if (!createOrderResult.ok) {
					const detail = resolvePrintfulErrorMessage(
						createOrderResult.payload,
						createOrderResult.status
					);
					errorMessage = `Printful v2 order create failed (${createOrderResult.status}): ${detail}`;
				} else {
					orderId = String(
						createOrderResult?.payload?.result?.id ??
							createOrderResult?.payload?.data?.id ??
							createOrderResult?.payload?.id ??
							''
					).trim();
					if (!orderId) {
						errorMessage = 'Printful v2 create order response did not include an order id.';
					} else {
						externalReference = orderId;
						// Persist the draft orderId BEFORE calling /confirm so any retry after a failed
						// confirmation confirms this exact draft rather than creating a duplicate order.
						await upsertPrintfulDispatchJobs(supabase, order, items, {
							status: 'queued',
							externalReference: orderId,
							requestPayload,
							responsePayload,
							errorMessage: null,
							attempts: nextAttemptCount
						});
					}
				}
			}

			if (orderId && !errorMessage) {
				let confirmOrderResult = await sendPrintfulRequest({
					path: `/v2/orders/${encodeURIComponent(orderId)}/confirm`,
					method: 'POST',
					accessToken,
					storeId: store.printful_store_id
				});
				if (confirmOrderResult.status === 401 || confirmOrderResult.status === 403) {
					accessToken = await getValidPrintfulAccessToken(supabase, store, {
						forceRefresh: true
					});
					confirmOrderResult = await sendPrintfulRequest({
						path: `/v2/orders/${encodeURIComponent(orderId)}/confirm`,
						method: 'POST',
						accessToken,
						storeId: store.printful_store_id
					});
				}
				responsePayload.confirm_order = confirmOrderResult.payload;
				const confirmDetail = resolvePrintfulErrorMessage(
					confirmOrderResult.payload,
					confirmOrderResult.status
				);
				const alreadyConfirmed =
					confirmOrderResult.status === 409 && confirmDetail.toLowerCase().includes('already');

				if (!confirmOrderResult.ok && !alreadyConfirmed) {
					errorMessage = `Printful v2 order confirmation failed (${confirmOrderResult.status}): ${confirmDetail}`;
				} else {
					status = 'sent';
					externalReference = orderId;
					await setPrintfulPartnerError(supabase, store.id, null).catch(() => {});
				}
			}
		} catch (error) {
			errorMessage = error?.message || 'Failed to call Printful API.';
		}

		await upsertPrintfulDispatchJobs(supabase, order, items, {
			status,
			externalReference,
			requestPayload,
			responsePayload,
			errorMessage,
			attempts: nextAttemptCount
		});

		if (status === 'sent') {
			await completeSideEffectLease(supabase, order.id, effectKey);
			return { ok: true, provider: 'printful', status: 'sent' };
		}

		await releaseSideEffectLease(supabase, order.id, effectKey, errorMessage);
		return { ok: false, provider: 'printful', status: 'failed', error: errorMessage };
	} catch (unexpectedError) {
		await releaseSideEffectLease(
			supabase,
			order.id,
			effectKey,
			unexpectedError?.message || 'Printful dispatch error.'
		);
		throw unexpectedError;
	}
}

async function dispatchOrderItems(supabase, order, orderItems) {
	if (
		order.payment_status === 'refunded' ||
		order.status === 'refunded' ||
		order.checkout_state === 'refunded'
	) {
		return { ok: true, skippedRefunded: true, error: null };
	}

	const { data: existingJobs, error: jobsError } = await supabase
		.from('merch_dispatch_jobs')
		.select('*')
		.eq('order_id', order.id);
	if (jobsError) throw new Error(jobsError.message);

	const sentMap = new Map(
		(existingJobs ?? [])
			.filter((row) => row.status === 'sent')
			.map((row) => [`${row.order_item_id}:${row.partner_provider}`, true])
	);
	const existingPrintfulJobs = (existingJobs ?? []).filter(
		(row) => row.partner_provider === PRINTFUL_PROVIDER
	);

	const results = [];
	const pendingPrintfulItems = [];
	for (const item of orderItems) {
		const provider = item.partner_provider === 'printful' ? 'printful' : 'manual';
		if (sentMap.get(`${item.id}:${provider}`)) {
			results.push({ ok: true, provider, status: 'sent', skipped: true });
			continue;
		}
		if (provider === 'printful') {
			pendingPrintfulItems.push(item);
		} else {
			results.push(await dispatchManualItem(supabase, order, item));
		}
	}
	if (pendingPrintfulItems.length) {
		results.push(
			await dispatchPrintfulItems(supabase, order, pendingPrintfulItems, existingPrintfulJobs)
		);
	}

	const sentCount = results.filter((result) => result.status === 'sent').length;
	const failedCount = results.filter((result) => result.status === 'failed').length;
	const inProgressCount = results.filter((result) => result.status === 'in_progress').length;
	let fulfillmentStatus = order.fulfillment_status || 'not_started';
	if (order.fulfillment_status !== 'fulfilled') {
		if (sentCount > 0 && failedCount === 0 && inProgressCount === 0) fulfillmentStatus = 'queued';
		else if (sentCount > 0 && (failedCount > 0 || inProgressCount > 0))
			fulfillmentStatus = 'in_progress';
		else if (sentCount === 0 && failedCount > 0) fulfillmentStatus = 'failed';
	}

	const nextOrderStatus =
		order.status === 'fulfilled' || order.status === 'refunded'
			? order.status
			: sentCount > 0 && failedCount === 0 && inProgressCount === 0
				? 'processing'
				: order.status;

	const { error: orderUpdateError } = await supabase
		.from('merch_orders')
		.update({
			status: nextOrderStatus,
			fulfillment_status: fulfillmentStatus,
			updated_at: new Date().toISOString()
		})
		.eq('id', order.id);
	if (orderUpdateError) throw new Error(orderUpdateError.message);

	const firstError = results.map((result) => cleanText(result?.error, 400)).find(Boolean) || null;
	return {
		ok: failedCount === 0 && inProgressCount === 0,
		error: firstError
	};
}

function validateOrderItemsIntegrity(order, orderItems) {
	if (!Array.isArray(orderItems) || orderItems.length === 0) {
		return {
			ok: false,
			error: 'Order items are missing for merch order reconciliation.'
		};
	}
	const itemsSubtotal = orderItems.reduce(
		(sum, item) => sum + toCents(item?.line_total_cents, 0),
		0
	);
	const expectedSubtotal = toCents(order?.subtotal_cents, 0);
	const expectedTotal = toCents(order?.total_cents, 0);
	const computedTotal =
		expectedSubtotal +
		toCents(order?.tax_cents, 0) +
		toCents(order?.fulfillment_fee_cents, 0) +
		toCents(order?.donation_cents, 0);

	if (itemsSubtotal !== expectedSubtotal || expectedTotal <= 0 || computedTotal !== expectedTotal) {
		return {
			ok: false,
			error: 'Order item totals do not match quoted order totals.'
		};
	}
	return { ok: true, error: null };
}

async function recordMerchReconciliationMismatch(supabase, order, details) {
	const nowIso = new Date().toISOString();
	const { error } = await supabase
		.from('merch_orders')
		.update({
			checkout_metadata: {
				...(order?.checkout_metadata && typeof order.checkout_metadata === 'object'
					? order.checkout_metadata
					: {}),
				reconciliation_mismatch: {
					...details,
					recorded_at: nowIso
				}
			},
			updated_at: nowIso
		})
		.eq('id', order.id);
	return { ok: !error, error };
}

/**
 * Resolves monotonic `merch_orders` status and payment_status transitions during
 * checkout session / payment intent finalization so replayed payment events can
 * never regress `refunded`, `fulfilled`, `processing`, or `canceled` orders.
 *
 * @param {any} order
 * @param {{ paid?: boolean, failed?: boolean, nowIso?: string }} [options]
 */
export function resolveMonotonicMerchOrderPaymentState(
	order,
	{ paid = false, failed = false, nowIso = new Date().toISOString() } = {}
) {
	const currentStatus = cleanText(order?.status, 40).toLowerCase() || 'pending';
	const currentPaymentStatus = cleanText(order?.payment_status, 40).toLowerCase() || 'unpaid';
	const existingPaidAt = order?.paid_at || null;

	if (currentPaymentStatus === 'refunded' || currentStatus === 'refunded') {
		return {
			status: 'refunded',
			paymentStatus: 'refunded',
			paidAt: existingPaidAt,
			shouldRunPostPaymentSideEffects: false
		};
	}

	if (currentStatus === 'canceled') {
		return {
			status: 'canceled',
			paymentStatus: currentPaymentStatus === 'paid' ? 'paid' : currentPaymentStatus,
			paidAt: existingPaidAt,
			shouldRunPostPaymentSideEffects: false
		};
	}

	if (paid) {
		const nextStatus = ['paid', 'processing', 'fulfilled'].includes(currentStatus)
			? currentStatus
			: 'paid';
		return {
			status: nextStatus,
			paymentStatus: 'paid',
			paidAt: existingPaidAt || nowIso,
			shouldRunPostPaymentSideEffects: true
		};
	}

	if (failed) {
		if (
			currentPaymentStatus === 'paid' ||
			['paid', 'processing', 'fulfilled'].includes(currentStatus)
		) {
			return {
				status: currentStatus,
				paymentStatus: 'paid',
				paidAt: existingPaidAt,
				shouldRunPostPaymentSideEffects: false
			};
		}
		return {
			status: 'failed',
			paymentStatus: 'failed',
			paidAt: existingPaidAt,
			shouldRunPostPaymentSideEffects: false
		};
	}

	return {
		status: currentStatus,
		paymentStatus: currentPaymentStatus,
		paidAt: existingPaidAt,
		shouldRunPostPaymentSideEffects: false
	};
}

/**
 * @param {any} sessionId
 * @param {any} [fetchImpl]
 * @param {{ supabase?: any, stripeClient?: any }} [options]
 * @returns {Promise<{ ok: false, status: number, matched?: boolean, retryable?: boolean, code?: string, error: string } | { ok: true, matched: boolean, paid: boolean, refunded?: boolean, sideEffectsComplete: boolean, retryable?: boolean, sideEffectError?: string | null, order: any, orderItems: any[], dispatchJobs: any[] }>}
 */
export async function finalizeMerchOrderBySessionId(sessionId, fetchImpl, options = {}) {
	const cleanedSessionId = cleanText(sessionId, 255);
	if (!cleanedSessionId) {
		return {
			ok: false,
			status: 400,
			matched: false,
			retryable: false,
			error: 'Missing checkout session id.'
		};
	}

	const supabase = await getServiceSupabase(options?.supabase);
	const { data: order, error: orderError } = await supabase
		.from('merch_orders')
		.select('*')
		.eq('stripe_checkout_session_id', cleanedSessionId)
		.maybeSingle();
	if (orderError) {
		return {
			ok: false,
			status: isMissingMerchMigrationRpcError(orderError) ? 503 : 500,
			matched: true,
			retryable: true,
			error: orderError.message
		};
	}
	if (!order) {
		return {
			ok: false,
			status: 404,
			matched: false,
			retryable: false,
			error: 'Order record not found.'
		};
	}

	const stripe = options?.stripeClient || getStripeClient();
	let session = null;
	try {
		session = await stripe.checkout.sessions.retrieve(
			cleanedSessionId,
			{ expand: ['payment_intent.latest_charge.refunds'] },
			{ stripeAccount: order.stripe_connected_account_id }
		);
	} catch {
		return {
			ok: false,
			status: 503,
			matched: true,
			retryable: true,
			error: 'Unable to verify Stripe session.'
		};
	}

	const { data: orderItems, error: orderItemsError } = await supabase
		.from('merch_order_items')
		.select('*')
		.eq('order_id', order.id)
		.order('created_at', { ascending: true });
	if (orderItemsError) {
		return {
			ok: false,
			status: 500,
			matched: true,
			retryable: true,
			error: orderItemsError.message
		};
	}

	const itemsIntegrity = validateOrderItemsIntegrity(order, orderItems ?? []);
	if (!itemsIntegrity.ok) {
		return {
			ok: false,
			status: 500,
			matched: true,
			retryable: true,
			code: 'order_items_incomplete',
			error: itemsIntegrity.error || 'Order items are incomplete.'
		};
	}

	const paymentIntentId =
		typeof session.payment_intent === 'string'
			? session.payment_intent
			: session.payment_intent?.id || order.stripe_payment_intent_id || null;
	const alreadyRefunded =
		order.payment_status === 'refunded' ||
		order.status === 'refunded' ||
		order.checkout_state === 'refunded';
	const alreadyPaid =
		alreadyRefunded ||
		order.payment_status === 'paid' ||
		['paid', 'processing', 'fulfilled'].includes(order.status);

	if (session.payment_status === 'paid') {
		const sessionCurrency = cleanText(session.currency, 12).toLowerCase();
		const sessionAmountTotal = Number(session.amount_total);
		const expectedTotal = toCents(order.total_cents, 0);
		const sessionQuoteVersion = cleanText(session?.metadata?.quote_version, 120);
		const orderQuoteVersion = cleanText(order.quote_version, 120);
		if (
			sessionCurrency !== 'usd' ||
			sessionAmountTotal !== expectedTotal ||
			(sessionQuoteVersion && orderQuoteVersion && sessionQuoteVersion !== orderQuoteVersion)
		) {
			const rec = await recordMerchReconciliationMismatch(supabase, order, {
				source: 'checkout_session',
				session_id: cleanedSessionId,
				expected_total_cents: expectedTotal,
				expected_currency: 'usd',
				expected_quote_version: orderQuoteVersion || null,
				received_amount_total: sessionAmountTotal,
				received_currency: sessionCurrency,
				received_quote_version: sessionQuoteVersion || null
			});
			if (!rec.ok) {
				return {
					ok: false,
					status: 500,
					matched: true,
					retryable: true,
					error: rec.error?.message || 'Unable to record checkout session mismatch.'
				};
			}
			return {
				ok: false,
				status: 409,
				matched: true,
				retryable: false,
				code: 'amount_mismatch',
				error: 'Paid Stripe Checkout Session amount or currency does not match quoted order total.'
			};
		}

		const sessionPiLatestCharge =
			typeof session.payment_intent === 'object' &&
			session.payment_intent?.latest_charge &&
			typeof session.payment_intent.latest_charge === 'object'
				? session.payment_intent.latest_charge
				: null;
		const isFullyRefundedOnStripe = Boolean(
			sessionPiLatestCharge?.refunded === true ||
			(expectedTotal > 0 && toCents(sessionPiLatestCharge?.amount_refunded, 0) >= expectedTotal)
		);

		let activeOrder = order;
		let refundSideEffectsComplete = true;
		/** @type {string | null} */
		let refundSideEffectError = null;

		if ((isFullyRefundedOnStripe || alreadyRefunded) && paymentIntentId) {
			if (!activeOrder.stripe_payment_intent_id) {
				const { data: boundData, error: bindErr } = await supabase.rpc(
					'bind_merch_order_payment_reference',
					{
						p_payload: {
							order_id: activeOrder.id,
							stripe_payment_intent_id: paymentIntentId,
							stripe_connected_account_id: activeOrder.stripe_connected_account_id
						}
					}
				);
				if (bindErr) {
					return {
						ok: false,
						status: 500,
						matched: true,
						retryable: true,
						error: bindErr.message
					};
				}
				if (boundData?.order) activeOrder = boundData.order;
			}

			/** @type {MerchRefundReconciliationResult} */
			let refundRes;
			try {
				refundRes = await reconcileMerchRefundByPaymentIntentId(paymentIntentId, {
					charge: sessionPiLatestCharge,
					account: activeOrder.stripe_connected_account_id,
					fetchImpl,
					supabase,
					stripeClient: stripe
				});
			} catch (refundErr) {
				if (Number(/** @type {any} */ (refundErr)?.status) === 503) {
					throw refundErr;
				}
				return {
					ok: false,
					status: 503,
					matched: true,
					retryable: true,
					error: refundErr?.message || 'Unable to reconcile Stripe refund state.'
				};
			}
			if (!refundRes.ok) {
				return {
					ok: false,
					status: refundRes.status || 500,
					matched: refundRes.matched !== false,
					retryable: refundRes.retryable !== false,
					error: refundRes.error || 'Unable to reconcile Stripe refund state.'
				};
			}
			refundSideEffectsComplete = refundRes.sideEffectsComplete !== false;
			refundSideEffectError = refundRes.sideEffectError || refundRes.error || null;

			const { data: refreshedAfterRefund, error: refreshRefundErr } = await supabase
				.from('merch_orders')
				.select('*')
				.eq('id', activeOrder.id)
				.maybeSingle();
			if (refreshRefundErr) {
				return {
					ok: false,
					status: 500,
					matched: true,
					retryable: true,
					error: refreshRefundErr.message
				};
			}
			if (refreshedAfterRefund) activeOrder = refreshedAfterRefund;

			const effectiveRefunded = Boolean(
				refundRes.refunded ||
				alreadyRefunded ||
				activeOrder.payment_status === 'refunded' ||
				activeOrder.status === 'refunded'
			);
			if (effectiveRefunded) {
				const { data: dispatchJobs } = await supabase
					.from('merch_dispatch_jobs')
					.select('*')
					.eq('order_id', activeOrder.id)
					.order('created_at', { ascending: true });
				return {
					ok: true,
					matched: true,
					paid: false,
					refunded: true,
					sideEffectsComplete: refundSideEffectsComplete,
					retryable: Boolean(refundRes.retryable || !refundSideEffectsComplete),
					sideEffectError: refundSideEffectError,
					order: activeOrder,
					orderItems: orderItems ?? [],
					dispatchJobs: dispatchJobs ?? []
				};
			}
		} else if (alreadyRefunded) {
			return {
				ok: true,
				matched: true,
				paid: false,
				refunded: true,
				sideEffectsComplete: true,
				retryable: false,
				order: activeOrder,
				orderItems: orderItems ?? [],
				dispatchJobs: []
			};
		}

		const nowIso = new Date().toISOString();
		const nextStatus =
			activeOrder.status === 'processing' || activeOrder.status === 'fulfilled'
				? activeOrder.status
				: 'paid';
		const { data: updatedRows, error: updateError } = await supabase
			.from('merch_orders')
			.update({
				status: nextStatus,
				payment_status: 'paid',
				checkout_state: 'paid',
				stripe_payment_intent_id: paymentIntentId,
				paid_at: activeOrder.paid_at || nowIso,
				updated_at: nowIso
			})
			.eq('id', activeOrder.id)
			.select('*')
			.single();
		if (updateError) {
			return {
				ok: false,
				status: 500,
				matched: true,
				retryable: true,
				error: updateError.message
			};
		}
		const currentOrder = updatedRows ?? activeOrder;

		const emailResult = await sendOrderEmails({
			supabase,
			order: currentOrder,
			orderItems: orderItems ?? [],
			fetchImpl
		});
		/** @type {{ ok: boolean, error: string | null, skippedRefunded?: boolean }} */
		let dispatchResult = { ok: false, error: 'Fulfillment dispatch failed.' };
		try {
			dispatchResult = await dispatchOrderItems(supabase, currentOrder, orderItems ?? []);
		} catch (dispatchErr) {
			dispatchResult = {
				ok: false,
				error: dispatchErr?.message || 'Fulfillment dispatch failed.'
			};
		}

		const sideEffectsComplete = Boolean(
			emailResult.ok && dispatchResult.ok && refundSideEffectsComplete
		);
		const { data: reloadedOrder } = await supabase
			.from('merch_orders')
			.select('*')
			.eq('id', activeOrder.id)
			.maybeSingle();
		const { data: dispatchJobs } = await supabase
			.from('merch_dispatch_jobs')
			.select('*')
			.eq('order_id', activeOrder.id)
			.order('created_at', { ascending: true });

		return {
			ok: true,
			matched: true,
			paid: true,
			sideEffectsComplete,
			retryable: !sideEffectsComplete,
			sideEffectError: emailResult.error || dispatchResult.error || refundSideEffectError || null,
			order: reloadedOrder ?? currentOrder,
			orderItems: orderItems ?? [],
			dispatchJobs: dispatchJobs ?? []
		};
	}

	if (session.status === 'expired' && !alreadyPaid) {
		const { data: expiredRow, error: expiredErr } = await supabase
			.from('merch_orders')
			.update({
				status: 'canceled',
				checkout_state: 'canceled',
				stripe_payment_intent_id: paymentIntentId,
				updated_at: new Date().toISOString()
			})
			.eq('id', order.id)
			.select('*')
			.single();
		if (expiredErr) {
			return {
				ok: false,
				status: 500,
				matched: true,
				retryable: true,
				error: expiredErr.message
			};
		}
		return {
			ok: true,
			matched: true,
			paid: false,
			sideEffectsComplete: true,
			retryable: false,
			order: expiredRow ?? order,
			orderItems: orderItems ?? [],
			dispatchJobs: []
		};
	}

	return {
		ok: true,
		matched: true,
		paid: alreadyPaid && !alreadyRefunded,
		sideEffectsComplete: true,
		retryable: false,
		order,
		orderItems: orderItems ?? [],
		dispatchJobs: []
	};
}

const MERCH_REFUND_CLAIM_TTL_SECONDS = 120;
const MERCH_REFUND_EMAIL_CLAIM_TTL_SECONDS = 600;
const STRIPE_REFUND_LIST_PAGE_SIZE = 100;
const STRIPE_REFUND_LIST_MAX_PAGES = 100;
export const STRIPE_REFUND_IDEMPOTENCY_SAFE_WINDOW_MS = 23 * 60 * 60 * 1000;

const MERCH_REFUND_CLAIM_COLUMNS = [
	'idempotency_key',
	'caller_supplied_key',
	'request_fingerprint',
	'claimed_at',
	'stripe_requested_at',
	'completed_at',
	'email_status',
	'email_claimed_at',
	'email_sent_at',
	'email_message_id',
	'email_error',
	'error_message',
	'updated_at'
];

const MERCH_REFUND_RPCS = [
	'claim_merch_order_refund',
	'mark_merch_refund_stripe_requested',
	'finalize_merch_order_refund',
	'release_merch_order_refund_claim',
	'reconcile_merch_stripe_refund',
	'claim_merch_refund_email',
	'complete_merch_refund_email'
];

const UUID_SIMPLE_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @param {string} orderId
 * @param {string} claimKey
 */
export function buildStripeRefundIdempotencyKey(orderId, claimKey) {
	const raw = `merch-refund:${cleanText(orderId, 64)}:${cleanText(claimKey, 160)}`;
	if (raw.length <= 255) return raw;
	const digest = createHash('sha256').update(raw).digest('hex');
	return `merch-refund:${cleanText(orderId, 64)}:${digest}`;
}

/**
 * @param {any} amountDollars
 * @returns {number | null}
 */
function parseRequestedRefundAmountCents(amountDollars) {
	if (
		amountDollars === null ||
		amountDollars === undefined ||
		(typeof amountDollars === 'string' && amountDollars.trim() === '')
	) {
		return null;
	}
	const raw = String(amountDollars).trim();
	if (!raw) return null;
	const numeric = Number(raw);
	if (!Number.isFinite(numeric) || numeric <= 0) {
		throw new Error('Refund amount is invalid.');
	}
	const cents = Math.round(numeric * 100);
	if (!Number.isSafeInteger(cents) || cents <= 0) {
		throw new Error('Refund amount is invalid.');
	}
	return cents;
}

/**
 * @param {any} reason
 * @returns {'fraudulent' | 'requested_by_customer' | 'duplicate' | undefined}
 */
function normalizeStripeRefundReason(reason) {
	if (reason === 'fraudulent' || reason === 'requested_by_customer' || reason === 'duplicate') {
		return reason;
	}
	return undefined;
}

/**
 * @param {any} rawStatus
 * @returns {'succeeded' | 'failed' | 'pending'}
 */
function normalizeStripeRefundStatus(rawStatus) {
	const cleaned = cleanText(rawStatus, 40).toLowerCase();
	if (cleaned === 'succeeded') return 'succeeded';
	if (cleaned === 'failed' || cleaned === 'canceled' || cleaned === 'cancelled') return 'failed';
	return 'pending';
}

/**
 * @param {number | null} requestedAmountCents
 * @param {string | null} normalizedReason
 */
function buildRefundRequestFingerprint(requestedAmountCents, normalizedReason) {
	return `${requestedAmountCents === null ? 'full' : String(requestedAmountCents)}:${normalizedReason || ''}`;
}

/** @param {any} value */
function normalizeOptionalUuid(value) {
	const cleaned = cleanText(value, 64);
	return UUID_SIMPLE_REGEX.test(cleaned) ? cleaned : null;
}

/** @param {any} error */
function isMissingMerchRefundColumnError(error) {
	if (!error) return false;
	const code = cleanText(error?.code || '', 32).toUpperCase();
	const text = [error?.message, error?.details, error?.hint]
		.filter((part) => typeof part === 'string' && part.trim())
		.join(' ')
		.toLowerCase();
	const mentionsClaimColumn = MERCH_REFUND_CLAIM_COLUMNS.some((column) => text.includes(column));
	if (!mentionsClaimColumn) return false;
	if (code === 'PGRST204' || code === '42703') return true;
	return (
		text.includes('schema cache') ||
		text.includes('does not exist') ||
		text.includes('could not find')
	);
}

/** @param {any} error */
function isMissingMerchRefundRpcOrSchemaError(error) {
	if (!error) return false;
	if (isMissingMerchRefundColumnError(error)) return true;
	const code = cleanText(error?.code || '', 32).toUpperCase();
	if (
		code === 'PGRST202' ||
		code === '42883' ||
		code === 'PGRST204' ||
		code === '42703' ||
		code === 'PGRST205' ||
		code === '42P01' ||
		code === 'PGRST000'
	) {
		return true;
	}
	const text = [error?.message, error?.details, error?.hint]
		.filter((part) => typeof part === 'string' && part.trim())
		.join(' ')
		.toLowerCase();
	const mentionsTarget =
		MERCH_REFUND_RPCS.some((rpcName) => text.includes(rpcName)) ||
		text.includes('merch_refunds') ||
		text.includes('merch_orders') ||
		text.includes('email_delivery_idempotency');
	if (!mentionsTarget) return false;
	return (
		text.includes('schema cache') ||
		text.includes('does not exist') ||
		text.includes('could not find')
	);
}

/** @param {any} [cause] */
function createMerchRefundCoordinationUnavailableError(cause) {
	const err = /** @type {Error & { status?: number, code?: string, cause?: any }} */ (
		new Error(
			'Durable refund coordination is temporarily unavailable. Apply database migrations and retry.'
		)
	);
	err.status = 503;
	err.code = 'MERCH_REFUND_COORDINATION_UNAVAILABLE';
	if (cause !== undefined) err.cause = cause;
	return err;
}

/**
 * @param {any} supabase
 * @param {string} fnName
 * @param {Record<string, any>} params
 */
async function callMerchRefundRpc(supabase, fnName, params) {
	if (!supabase || typeof supabase.rpc !== 'function') {
		throw createMerchRefundCoordinationUnavailableError();
	}
	const rpcRes = await supabase.rpc(fnName, params);
	if (rpcRes?.error) {
		if (isMissingMerchRefundRpcOrSchemaError(rpcRes.error)) {
			throw createMerchRefundCoordinationUnavailableError(rpcRes.error);
		}
		throw new Error(rpcRes.error.message || `Refund RPC ${fnName} failed.`);
	}
	return Array.isArray(rpcRes?.data) ? rpcRes.data[0] : rpcRes?.data;
}

/** @param {any} error */
function isDefinitivePreCreationStripeRefundError(error) {
	if (!error || typeof error !== 'object') return false;
	const type = cleanText(error.type, 80);
	const code = cleanText(error.code, 80).toLowerCase();
	const statusCode = Number(error.statusCode || 0);
	if (code === 'lock_timeout' || statusCode === 409 || statusCode === 429 || statusCode >= 500) {
		return false;
	}
	return type === 'StripeCardError' || type === 'StripeInvalidRequestError';
}

function validateStripeRefundBatch(items) {
	if (!Array.isArray(items)) return null;
	const seenIds = new Set();
	/** @type {any[]} */
	const validated = [];
	for (const refund of items) {
		const refundId = cleanText(refund?.id, 255);
		const hasExplicitAmount = refund?.amount !== undefined && refund?.amount !== null;
		const rawAmount = hasExplicitAmount ? Number(refund.amount) : 0;
		if (!refundId || seenIds.has(refundId) || !Number.isFinite(rawAmount) || rawAmount < 0) {
			return null;
		}
		seenIds.add(refundId);
		validated.push(refund);
	}
	return validated;
}

/**
 * Reads every Stripe refund page for a PaymentIntent, failing closed (`complete: false`)
 * when pagination is malformed, stalled, or capped. Uses an embedded `charge.refunds`
 * list directly only when `has_more === false` and all entries are valid (or when a
 * test double omits `stripe.refunds.list` and `has_more !== true`).
 *
 * @param {{ stripe: any, paymentIntentId: any, charge?: any, stripeAccountId?: any }} params
 * @returns {Promise<{ refunds: any[], complete: boolean }>}
 */
export async function listCompleteStripeRefunds({
	stripe,
	paymentIntentId,
	charge = null,
	stripeAccountId = null
}) {
	if (charge?.refunds?.has_more === false && Array.isArray(charge.refunds.data)) {
		const embedded = validateStripeRefundBatch(charge.refunds.data);
		if (embedded) {
			return { refunds: embedded, complete: true };
		}
		if (typeof stripe?.refunds?.list !== 'function') {
			return { refunds: [], complete: false };
		}
	}

	const cleanPaymentIntentId = cleanText(paymentIntentId, 255);
	if (typeof stripe?.refunds?.list !== 'function') {
		if (Array.isArray(charge?.refunds?.data) && charge?.refunds?.has_more !== true) {
			const fallbackEmbedded = validateStripeRefundBatch(charge.refunds.data);
			if (fallbackEmbedded) {
				return { refunds: fallbackEmbedded, complete: true };
			}
		}
		return { refunds: [], complete: false };
	}
	if (!cleanPaymentIntentId) {
		return { refunds: [], complete: false };
	}

	/** @type {any[]} */
	const refunds = [];
	const seenRefundIds = new Set();
	let startingAfter = '';

	for (let page = 0; page < STRIPE_REFUND_LIST_MAX_PAGES; page += 1) {
		/** @type {Record<string, any>} */
		const listParams = {
			payment_intent: cleanPaymentIntentId,
			limit: STRIPE_REFUND_LIST_PAGE_SIZE
		};
		if (startingAfter) listParams.starting_after = startingAfter;

		const pageResult = await stripe.refunds.list(
			listParams,
			stripeAccountId ? { stripeAccount: stripeAccountId } : {}
		);
		if (
			!pageResult ||
			!Array.isArray(pageResult.data) ||
			typeof pageResult.has_more !== 'boolean' ||
			pageResult.data.length > STRIPE_REFUND_LIST_PAGE_SIZE
		) {
			return { refunds, complete: false };
		}

		for (const refund of pageResult.data) {
			const refundId = cleanText(refund?.id, 255);
			const hasExplicitAmount = refund?.amount !== undefined && refund?.amount !== null;
			const rawAmount = hasExplicitAmount ? Number(refund.amount) : 0;
			if (
				!refundId ||
				seenRefundIds.has(refundId) ||
				!Number.isFinite(rawAmount) ||
				rawAmount < 0
			) {
				return { refunds, complete: false };
			}
			seenRefundIds.add(refundId);
			refunds.push(refund);
		}

		if (!pageResult.has_more) {
			return { refunds, complete: true };
		}

		const nextStartingAfter = cleanText(pageResult.data.at(-1)?.id, 255);
		if (!nextStartingAfter || nextStartingAfter === startingAfter) {
			return { refunds, complete: false };
		}
		startingAfter = nextStartingAfter;
	}

	return { refunds, complete: false };
}

/**
 * @param {any} paymentIntentId
 * @param {any} [fetchImpl]
 * @param {{ fallbackOrderId?: string, supabase?: any, stripeClient?: any }} [options]
 * @returns {Promise<{ ok: false, status: number, matched?: boolean, retryable?: boolean, code?: string, error: string } | { ok: true, matched: boolean, paid: boolean, refunded?: boolean, ignoredOutOfOrder?: boolean, sideEffectsComplete: boolean, retryable?: boolean, sideEffectError?: string | null, order: any, orderItems: any[], dispatchJobs: any[] }>}
 */
export async function finalizeMerchOrderByPaymentIntentId(
	paymentIntentId,
	fetchImpl,
	{
		fallbackOrderId = '',
		supabase: supabaseOverride = null,
		stripeClient: stripeOverride = null
	} = {}
) {
	const cleanedPaymentIntentId = cleanText(paymentIntentId, 255);
	if (!cleanedPaymentIntentId) {
		return {
			ok: false,
			status: 400,
			matched: false,
			retryable: false,
			error: 'Missing payment intent id.'
		};
	}

	const supabase = await getServiceSupabase(supabaseOverride);
	let { data: order, error: orderError } = await supabase
		.from('merch_orders')
		.select('*')
		.eq('stripe_payment_intent_id', cleanedPaymentIntentId)
		.maybeSingle();
	if (orderError) {
		return {
			ok: false,
			status: isMissingMerchMigrationRpcError(orderError) ? 503 : 500,
			matched: true,
			retryable: true,
			error: orderError.message
		};
	}

	const cleanedFallbackOrderId = cleanText(fallbackOrderId, 64);
	if (!order && cleanedFallbackOrderId) {
		const fallbackLookup = await supabase
			.from('merch_orders')
			.select('*')
			.eq('id', cleanedFallbackOrderId)
			.maybeSingle();
		if (fallbackLookup.error) {
			return {
				ok: false,
				status: isMissingMerchMigrationRpcError(fallbackLookup.error) ? 503 : 500,
				matched: true,
				retryable: true,
				error: fallbackLookup.error.message
			};
		}
		if (
			fallbackLookup.data &&
			(!fallbackLookup.data.stripe_payment_intent_id ||
				fallbackLookup.data.stripe_payment_intent_id === cleanedPaymentIntentId)
		) {
			order = fallbackLookup.data;
		}
	}

	if (!order) {
		return {
			ok: false,
			status: 404,
			matched: false,
			retryable: false,
			error: 'Order record not found.'
		};
	}

	const stripe = stripeOverride || getStripeClient();
	let paymentIntent = null;
	try {
		paymentIntent = await stripe.paymentIntents.retrieve(
			cleanedPaymentIntentId,
			{ expand: ['latest_charge.refunds'] },
			{ stripeAccount: order.stripe_connected_account_id }
		);
	} catch {
		return {
			ok: false,
			status: 503,
			matched: true,
			retryable: true,
			error: 'Unable to verify Stripe payment intent.'
		};
	}

	if (paymentIntent?.metadata?.order_id && paymentIntent.metadata.order_id !== order.id) {
		return {
			ok: false,
			status: 409,
			matched: true,
			retryable: false,
			code: 'order_metadata_mismatch',
			error: 'PaymentIntent metadata order_id does not match merch order record.'
		};
	}

	if (!order.stripe_payment_intent_id && paymentIntent.metadata?.order_id === order.id) {
		const { data: boundData, error: bindErr } = await supabase.rpc(
			'bind_merch_order_payment_reference',
			{
				p_payload: {
					order_id: order.id,
					stripe_payment_intent_id: cleanedPaymentIntentId,
					stripe_connected_account_id: order.stripe_connected_account_id
				}
			}
		);
		if (bindErr) {
			return {
				ok: false,
				status: 500,
				matched: true,
				retryable: true,
				error: bindErr.message
			};
		}
		if (boundData?.order) order = boundData.order;
	}

	// Recover a staged atomic reprice if the PaymentIntent carries the staged quote_version and total.
	if (
		order.checkout_state === 'repricing' &&
		order.checkout_metadata?.pending_reprice &&
		paymentIntent?.metadata?.quote_version ===
			order.checkout_metadata.pending_reprice.quote_version &&
		Number(paymentIntent.amount) ===
			Number(order.checkout_metadata.pending_reprice?.order_patch?.total_cents)
	) {
		const { data: committedData, error: commitErr } = await supabase.rpc(
			'commit_merch_order_reprice',
			{
				p_payload: {
					order_id: order.id,
					expected_quote_version: paymentIntent.metadata.quote_version,
					stripe_payment_intent_id: cleanedPaymentIntentId
				}
			}
		);
		if (commitErr) {
			return {
				ok: false,
				status: 500,
				matched: true,
				retryable: true,
				error: commitErr.message
			};
		}
		if (committedData?.order) {
			order = committedData.order;
		}
	}

	const { data: orderItems, error: orderItemsError } = await supabase
		.from('merch_order_items')
		.select('*')
		.eq('order_id', order.id)
		.order('created_at', { ascending: true });
	if (orderItemsError) {
		return {
			ok: false,
			status: 500,
			matched: true,
			retryable: true,
			error: orderItemsError.message
		};
	}

	const itemsIntegrity = validateOrderItemsIntegrity(order, orderItems ?? []);
	if (!itemsIntegrity.ok) {
		return {
			ok: false,
			status: 500,
			matched: true,
			retryable: true,
			code: 'order_items_incomplete',
			error: itemsIntegrity.error || 'Order items are incomplete.'
		};
	}

	const alreadyRefunded =
		order.payment_status === 'refunded' ||
		order.status === 'refunded' ||
		order.checkout_state === 'refunded';
	const alreadyPaid =
		alreadyRefunded ||
		order.payment_status === 'paid' ||
		['paid', 'processing', 'fulfilled'].includes(order.status);

	const latestCharge =
		paymentIntent.latest_charge && typeof paymentIntent.latest_charge === 'object'
			? paymentIntent.latest_charge
			: null;
	const expectedTotal = toCents(order.total_cents, 0);
	const chargeRefundedCents = toCents(latestCharge?.amount_refunded, 0);
	const isFullyRefundedOnStripe = Boolean(
		latestCharge?.refunded === true || (expectedTotal > 0 && chargeRefundedCents >= expectedTotal)
	);

	if (paymentIntent.status === 'succeeded') {
		const stripeCurrency = cleanText(paymentIntent.currency, 12).toLowerCase();
		const stripeAmount = Number(paymentIntent.amount);
		const stripeAmountReceived =
			paymentIntent.amount_received === undefined || paymentIntent.amount_received === null
				? stripeAmount
				: Number(paymentIntent.amount_received);
		const metadataQuoteVersion = cleanText(paymentIntent?.metadata?.quote_version, 120);
		const orderQuoteVersion = cleanText(order.quote_version, 120);

		if (
			order.checkout_state === 'repricing' ||
			(metadataQuoteVersion && orderQuoteVersion && metadataQuoteVersion !== orderQuoteVersion) ||
			stripeCurrency !== 'usd' ||
			stripeAmount !== expectedTotal ||
			stripeAmountReceived !== expectedTotal
		) {
			const rec = await recordMerchReconciliationMismatch(supabase, order, {
				source: 'payment_intent',
				payment_intent_id: cleanedPaymentIntentId,
				order_checkout_state: order.checkout_state || null,
				expected_total_cents: expectedTotal,
				expected_currency: 'usd',
				expected_quote_version: orderQuoteVersion || null,
				stripe_amount: stripeAmount,
				stripe_amount_received: stripeAmountReceived,
				stripe_currency: stripeCurrency,
				stripe_quote_version: metadataQuoteVersion || null
			});
			if (!rec.ok) {
				return {
					ok: false,
					status: 500,
					matched: true,
					retryable: true,
					error: rec.error?.message || 'Unable to record payment reconciliation mismatch.'
				};
			}
			return {
				ok: false,
				status: 409,
				matched: true,
				retryable: false,
				code: 'amount_mismatch',
				error: 'Paid Stripe amount or currency does not match quoted order total.'
			};
		}

		let refundSideEffectsComplete = true;
		/** @type {string | null} */
		let refundSideEffectError = null;

		if (isFullyRefundedOnStripe || alreadyRefunded) {
			/** @type {MerchRefundReconciliationResult} */
			let refundRes;
			try {
				refundRes = await reconcileMerchRefundByPaymentIntentId(cleanedPaymentIntentId, {
					charge: latestCharge,
					account: order.stripe_connected_account_id,
					fetchImpl,
					supabase,
					stripeClient: stripe
				});
			} catch (refundErr) {
				if (Number(/** @type {any} */ (refundErr)?.status) === 503) {
					throw refundErr;
				}
				return {
					ok: false,
					status: 503,
					matched: true,
					retryable: true,
					error: refundErr?.message || 'Unable to reconcile Stripe refund state.'
				};
			}
			if (!refundRes.ok) {
				return {
					ok: false,
					status: refundRes.status || 500,
					matched: refundRes.matched !== false,
					retryable: refundRes.retryable !== false,
					error: refundRes.error || 'Unable to reconcile Stripe refund state.'
				};
			}
			refundSideEffectsComplete = refundRes.sideEffectsComplete !== false;
			refundSideEffectError = refundRes.sideEffectError || refundRes.error || null;

			const { data: refreshedAfterRefund, error: refreshRefundErr } = await supabase
				.from('merch_orders')
				.select('*')
				.eq('id', order.id)
				.maybeSingle();
			if (refreshRefundErr) {
				return {
					ok: false,
					status: 500,
					matched: true,
					retryable: true,
					error: refreshRefundErr.message
				};
			}
			if (refreshedAfterRefund) {
				order = refreshedAfterRefund;
			}

			const effectiveRefunded = Boolean(
				refundRes.refunded ||
				alreadyRefunded ||
				order.payment_status === 'refunded' ||
				order.status === 'refunded'
			);
			if (effectiveRefunded) {
				const { data: dispatchJobs } = await supabase
					.from('merch_dispatch_jobs')
					.select('*')
					.eq('order_id', order.id)
					.order('created_at', { ascending: true });
				return {
					ok: true,
					matched: true,
					paid: false,
					refunded: true,
					sideEffectsComplete: refundSideEffectsComplete,
					retryable: Boolean(refundRes.retryable || !refundSideEffectsComplete),
					sideEffectError: refundSideEffectError,
					order,
					orderItems: orderItems ?? [],
					dispatchJobs: dispatchJobs ?? []
				};
			}
		}

		const nowIso = new Date().toISOString();
		const nextStatus =
			order.status === 'processing' || order.status === 'fulfilled' ? order.status : 'paid';
		const { data: updatedRows, error: updateError } = await supabase
			.from('merch_orders')
			.update({
				customer_email:
					normalizeEmail(order.customer_email) || normalizeEmail(paymentIntent.receipt_email),
				status: nextStatus,
				payment_status: 'paid',
				checkout_state: 'paid',
				paid_at: order.paid_at || nowIso,
				updated_at: nowIso
			})
			.eq('id', order.id)
			.select('*')
			.single();
		if (updateError) {
			return {
				ok: false,
				status: 500,
				matched: true,
				retryable: true,
				error: updateError.message
			};
		}
		const currentOrder = updatedRows ?? order;

		const emailResult = await sendOrderEmails({
			supabase,
			order: currentOrder,
			orderItems: orderItems ?? [],
			fetchImpl
		});
		/** @type {{ ok: boolean, error: string | null, skippedRefunded?: boolean }} */
		let dispatchResult = { ok: false, error: 'Fulfillment dispatch failed.' };
		try {
			dispatchResult = await dispatchOrderItems(supabase, currentOrder, orderItems ?? []);
		} catch (dispatchErr) {
			dispatchResult = {
				ok: false,
				error: dispatchErr?.message || 'Fulfillment dispatch failed.'
			};
		}

		const sideEffectsComplete = Boolean(
			emailResult.ok && dispatchResult.ok && refundSideEffectsComplete
		);
		const { data: reloadedOrder } = await supabase
			.from('merch_orders')
			.select('*')
			.eq('id', order.id)
			.maybeSingle();
		const { data: dispatchJobs } = await supabase
			.from('merch_dispatch_jobs')
			.select('*')
			.eq('order_id', order.id)
			.order('created_at', { ascending: true });

		return {
			ok: true,
			matched: true,
			paid: true,
			sideEffectsComplete,
			retryable: !sideEffectsComplete,
			sideEffectError: emailResult.error || dispatchResult.error || refundSideEffectError || null,
			order: reloadedOrder ?? currentOrder,
			orderItems: orderItems ?? [],
			dispatchJobs: dispatchJobs ?? []
		};
	}

	const isCanceled = paymentIntent.status === 'canceled';
	const isDeclined =
		paymentIntent.status === 'requires_payment_method' && Boolean(paymentIntent.last_payment_error);

	if (isCanceled || isDeclined) {
		if (alreadyPaid) {
			const { data: dispatchJobs } = await supabase
				.from('merch_dispatch_jobs')
				.select('*')
				.eq('order_id', order.id)
				.order('created_at', { ascending: true });
			return {
				ok: true,
				matched: true,
				paid: !alreadyRefunded,
				ignoredOutOfOrder: true,
				sideEffectsComplete: true,
				retryable: false,
				order,
				orderItems: orderItems ?? [],
				dispatchJobs: dispatchJobs ?? []
			};
		}

		const { data: failedRow, error: failedErr } = await supabase
			.from('merch_orders')
			.update({
				status: isCanceled ? 'canceled' : 'failed',
				payment_status: 'failed',
				checkout_state: isCanceled ? 'canceled' : 'failed',
				updated_at: new Date().toISOString()
			})
			.eq('id', order.id)
			.select('*')
			.single();
		if (failedErr) {
			return {
				ok: false,
				status: 500,
				matched: true,
				retryable: true,
				error: failedErr.message
			};
		}
		return {
			ok: true,
			matched: true,
			paid: false,
			sideEffectsComplete: true,
			retryable: false,
			order: failedRow ?? order,
			orderItems: orderItems ?? [],
			dispatchJobs: []
		};
	}

	const { data: dispatchJobs } = await supabase
		.from('merch_dispatch_jobs')
		.select('*')
		.eq('order_id', order.id)
		.order('created_at', { ascending: true });

	return {
		ok: true,
		matched: true,
		paid: alreadyPaid && !alreadyRefunded,
		sideEffectsComplete: true,
		retryable: false,
		order,
		orderItems: orderItems ?? [],
		dispatchJobs: dispatchJobs ?? []
	};
}

/**
 * @param {{
 *   userId?: string | null,
 *   userEmail?: string | null,
 *   isAdmin?: boolean,
 *   includeUnpaid?: boolean,
 *   storeSlug?: string,
 *   supabase?: any
 * }} [options]
 */
export async function listMerchOrdersForUser({
	userId,
	userEmail,
	isAdmin = false,
	includeUnpaid,
	storeSlug = MAIN_STORE_SLUG,
	supabase: supabaseOverride = null
} = {}) {
	const supabase = await getServiceSupabase(supabaseOverride);
	const store = await getMerchStoreBySlug(storeSlug, { supabase });
	const normalizedUserEmail = normalizeEmail(userEmail);
	const resolvedIncludeUnpaid =
		typeof includeUnpaid === 'boolean'
			? includeUnpaid
			: Boolean(isAdmin && !userId && !normalizedUserEmail);

	let orderQuery = supabase
		.from('merch_orders')
		.select('*')
		.eq('store_id', store.id)
		.order('created_at', { ascending: false })
		.limit(100);
	if (!resolvedIncludeUnpaid) {
		orderQuery = orderQuery.neq('payment_status', 'unpaid');
	}
	if (!isAdmin) {
		if (!userId && !normalizedUserEmail) {
			return { store, orders: [], orderItemsByOrderId: new Map() };
		}
		if (userId && normalizedUserEmail) {
			orderQuery = orderQuery.or(
				`customer_user_id.eq.${userId},customer_email.eq.${normalizedUserEmail}`
			);
		} else if (userId) {
			orderQuery = orderQuery.eq('customer_user_id', userId);
		} else {
			orderQuery = orderQuery.eq('customer_email', normalizedUserEmail);
		}
	}
	const { data: rawOrders, error } = await orderQuery;
	if (error) throw new Error(error.message);

	const orders = (rawOrders ?? []).filter(
		(order) =>
			resolvedIncludeUnpaid || cleanText(order?.payment_status, 40).toLowerCase() !== 'unpaid'
	);
	const orderIds = orders.map((order) => order.id);
	if (!orderIds.length) return { store, orders: [], orderItemsByOrderId: new Map() };
	const orderItemsPromise = selectAllPostgrestPages(() =>
		supabase
			.from('merch_order_items')
			.select('*')
			.in('order_id', orderIds)
			.order('created_at', { ascending: true })
			.order('id', { ascending: true })
	);
	let refundQueryRes = await selectAllPostgrestPages(() =>
		supabase
			.from('merch_refunds')
			.select(
				'id,order_id,stripe_refund_id,amount_cents,reason,status,idempotency_key,caller_supplied_key,request_fingerprint,claimed_at,completed_at,error_message,created_at,updated_at'
			)
			.in('order_id', orderIds)
			.order('created_at', { ascending: false })
			.order('id', { ascending: false })
	);
	if (refundQueryRes.error && isMissingMerchRefundColumnError(refundQueryRes.error)) {
		refundQueryRes = await selectAllPostgrestPages(() =>
			supabase
				.from('merch_refunds')
				.select('id,order_id,stripe_refund_id,amount_cents,reason,status,created_at')
				.in('order_id', orderIds)
				.order('created_at', { ascending: false })
				.order('id', { ascending: false })
		);
	}
	const { data: orderItems, error: itemError } = await orderItemsPromise;
	if (itemError) throw new Error(itemError.message);
	if (refundQueryRes.error) {
		if (isMissingMerchRefundRpcOrSchemaError(refundQueryRes.error)) {
			throw createMerchRefundCoordinationUnavailableError(refundQueryRes.error);
		}
		throw new Error(refundQueryRes.error.message || 'Unable to load merch refund records.');
	}

	/** @type {Map<string, number>} */
	const refundedCentsByOrderId = new Map();
	/** @type {Map<string, number>} */
	const pendingRefundCentsByOrderId = new Map();
	/** @type {Map<string, any[]>} */
	const refundRecordsByOrderId = new Map();
	let rowOrderSeq = 0;
	for (const row of refundQueryRes.data ?? []) {
		if (!row?.order_id) continue;
		rowOrderSeq += 1;
		const amount = toCents(row.amount_cents, 0);
		if (row.status === 'succeeded') {
			refundedCentsByOrderId.set(
				row.order_id,
				(refundedCentsByOrderId.get(row.order_id) || 0) + amount
			);
		} else if (row.status === 'pending') {
			pendingRefundCentsByOrderId.set(
				row.order_id,
				(pendingRefundCentsByOrderId.get(row.order_id) || 0) + amount
			);
		}
		const list = refundRecordsByOrderId.get(row.order_id) || [];
		list.push({
			id: row.id || null,
			stripe_refund_id: row.stripe_refund_id || null,
			amount_cents: amount,
			reason: row.reason || null,
			status: row.status || 'pending',
			idempotency_key: row.idempotency_key || null,
			caller_supplied_key: Boolean(row.caller_supplied_key),
			request_fingerprint: row.request_fingerprint || null,
			claimed_at: row.claimed_at || null,
			completed_at: row.completed_at || null,
			error_message: row.error_message || null,
			created_at: row.created_at || null,
			updated_at: row.updated_at || row.created_at || null,
			_seq: rowOrderSeq
		});
		refundRecordsByOrderId.set(row.order_id, list);
	}
	for (const list of refundRecordsByOrderId.values()) {
		list.sort((a, b) => {
			const aCreated = Date.parse(String(a.created_at || '')) || 0;
			const bCreated = Date.parse(String(b.created_at || '')) || 0;
			if (bCreated !== aCreated) return bCreated - aCreated;
			const aUpdated = Date.parse(String(a.updated_at || '')) || 0;
			const bUpdated = Date.parse(String(b.updated_at || '')) || 0;
			if (bUpdated !== aUpdated) return bUpdated - aUpdated;
			return (b._seq || 0) - (a._seq || 0);
		});
		for (const entry of list) {
			delete entry._seq;
		}
	}

	const orderItemsByOrderId = new Map();
	for (const item of orderItems ?? []) {
		const list = orderItemsByOrderId.get(item.order_id) || [];
		list.push(item);
		orderItemsByOrderId.set(item.order_id, list);
	}
	const enrichedOrders = orders.map((order) => ({
		...order,
		refunded_cents: refundedCentsByOrderId.get(order.id) ?? 0,
		pending_refund_cents: pendingRefundCentsByOrderId.get(order.id) ?? 0,
		refund_records: isAdmin ? (refundRecordsByOrderId.get(order.id) ?? []) : undefined
	}));
	return { store, orders: enrichedOrders, orderItemsByOrderId };
}

/**
 * @param {string} [storeSlug]
 * @param {{ supabase?: any }} [options]
 */
export async function getMerchAdminDashboard(storeSlug = MAIN_STORE_SLUG, options = {}) {
	const supabase = await getServiceSupabase(options?.supabase);
	const store = await getMerchStoreBySlug(storeSlug, { supabase });
	const [taxSettings, fulfillmentMethods, products, ordersResult, initialPrintfulAccount] =
		await Promise.all([
			getStoreTaxSettings(supabase, store.id),
			getStoreFulfillmentMethods(supabase, store.id, true),
			getMerchProductsWithVariants(supabase, store.id, true),
			listMerchOrdersForUser({ isAdmin: true, includeUnpaid: true, storeSlug, supabase }),
			getMerchPartnerAccountRecord(supabase, store.id, PRINTFUL_PROVIDER)
		]);

	let printfulStores = [];
	let printfulAccount = initialPrintfulAccount;
	if (printfulAccount?.refresh_token && !printfulAccount?.disconnected_at) {
		try {
			printfulStores = await listPrintfulStoresForStore(supabase, store);
		} catch (error) {
			if (!isPrintfulReconnectRequiredError(error)) {
				await setPrintfulPartnerError(
					supabase,
					store.id,
					error?.message || 'Unable to load available Printful stores.'
				).catch(() => {});
			}
		}
		printfulAccount =
			(await getMerchPartnerAccountRecord(supabase, store.id, PRINTFUL_PROVIDER).catch(
				() => null
			)) || printfulAccount;
	}

	const hasPrintfulCatalog =
		normalizePositiveInt(store?.printful_store_id, 0) > 0 ||
		Boolean(store?.printful_sync_enabled) ||
		(products ?? []).some(
			(product) =>
				product?.default_partner === PRINTFUL_PROVIDER ||
				product?.external_provider === PRINTFUL_PROVIDER ||
				(product?.variants ?? []).some((variant) => variant?.partner_provider === PRINTFUL_PROVIDER)
		);
	const printfulReconnectRequired = Boolean(
		(hasPrintfulCatalog || printfulAccount) && !isPrintfulPartnerHealthy(store, printfulAccount)
	);

	return {
		store,
		taxSettings,
		fulfillmentMethods,
		products,
		orders: ordersResult.orders,
		orderItemsByOrderId: ordersResult.orderItemsByOrderId,
		printfulAccount: summarizePartnerAccount(printfulAccount),
		printfulReconnectRequired,
		printfulStores
	};
}

function slugifyName(name) {
	return cleanText(name, 120)
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 80);
}

/**
 * @param {any} rawVariants
 * @param {{ defaultPartner?: string }} [options]
 */
export function normalizeMerchVariantDrafts(rawVariants, options = {}) {
	if (!Array.isArray(rawVariants) || rawVariants.length === 0) return [];
	const resolvedPartner = options?.defaultPartner === 'printful' ? 'printful' : 'manual';

	const normalizedRows = rawVariants.map((row) => {
		const rawCents = row?.priceCents ?? row?.price_cents;
		const hasExplicitCents = rawCents !== undefined && rawCents !== null && rawCents !== '';
		return {
			name: cleanText(row?.name, 120),
			size: cleanText(row?.size ?? row?.option_values?.size ?? row?.optionValues?.size, 40),
			color: cleanText(row?.color ?? row?.option_values?.color ?? row?.optionValues?.color, 40),
			sku: cleanText(row?.sku, 100),
			priceRaw: cleanText(row?.priceDollars ?? row?.price_dollars, 40),
			hasExplicitCents,
			explicitCents: hasExplicitCents ? Number(rawCents) : Number.NaN,
			partnerProvider:
				row?.partnerProvider === 'printful' || row?.partner_provider === 'printful'
					? 'printful'
					: resolvedPartner,
			partnerVariantRef: cleanText(row?.partnerVariantRef ?? row?.partner_variant_ref, 2000),
			isActive: row?.isActive === false || row?.is_active === false ? false : true
		};
	});

	const isRowBlank = (row) =>
		!row.name &&
		!row.size &&
		!row.color &&
		!row.sku &&
		!row.priceRaw &&
		!row.hasExplicitCents &&
		!row.partnerVariantRef;

	if (normalizedRows.length === 1 && isRowBlank(normalizedRows[0])) {
		return [];
	}

	/** @type {any[]} */
	const validated = [];
	for (let index = 0; index < normalizedRows.length; index += 1) {
		const row = normalizedRows[index];
		if (!row.name) {
			throw new Error('Variant name is required.');
		}
		const priceCents = row.priceRaw
			? Math.round(Number(row.priceRaw) * 100)
			: row.hasExplicitCents
				? Math.round(row.explicitCents)
				: Number.NaN;
		if (!Number.isFinite(priceCents) || priceCents <= 0) {
			throw new Error('Variant price must be positive.');
		}
		/** @type {Record<string, string>} */
		const optionValues = {};
		if (row.size) optionValues.size = row.size;
		if (row.color) optionValues.color = row.color;

		validated.push({
			name: row.name,
			sku: row.sku || null,
			option_values: optionValues,
			partner_provider: row.partnerProvider,
			partner_variant_ref: row.partnerVariantRef || null,
			price_cents: priceCents,
			is_active: row.isActive,
			sort_order: index
		});
	}
	return validated;
}

/**
 * @param {{
 * 	storeId: any,
 * 	productId?: any,
 * 	name: any,
 * 	description?: any,
 * 	imageUrl?: any,
 * 	clearImage?: boolean,
 * 	status?: any,
 * 	defaultPartner?: any,
 * 	userId?: any,
 * 	variants?: any[],
 * 	supabase?: any
 * }} params
 */
export async function upsertMerchProduct({
	storeId,
	productId,
	name,
	description,
	imageUrl,
	clearImage = false,
	status,
	defaultPartner,
	userId,
	variants,
	supabase: supabaseOverride
}) {
	const cleanName = cleanText(name, 120);
	if (!cleanName) throw new Error('Product name is required.');
	const resolvedPartner = defaultPartner === 'printful' ? 'printful' : 'manual';
	const validatedVariants = normalizeMerchVariantDrafts(variants, {
		defaultPartner: resolvedPartner
	});

	const supabase = await getServiceSupabase(supabaseOverride);
	const requestedStatus = ['active', 'draft', 'archived'].includes(status) ? status : 'active';
	const nowIso = new Date().toISOString();

	let hasActiveVariants = validatedVariants.length > 0;
	if (productId && requestedStatus === 'active' && !hasActiveVariants) {
		const { data: existingVariants, error: existingVariantsError } = await supabase
			.from('merch_product_variants')
			.select('id')
			.eq('product_id', productId)
			.eq('is_active', true)
			.limit(1);
		if (existingVariantsError) throw new Error(existingVariantsError.message);
		hasActiveVariants = (existingVariants?.length ?? 0) > 0;
	}

	const coercedToDraft = requestedStatus === 'active' && !hasActiveVariants;
	const effectiveStatus = coercedToDraft ? 'draft' : requestedStatus;
	const initialInsertStatus =
		!productId && effectiveStatus === 'active' && validatedVariants.length > 0
			? 'draft'
			: effectiveStatus;

	/** @type {Record<string, any>} */
	const payload = {
		store_id: storeId,
		name: cleanName,
		slug: slugifyName(cleanName),
		description: cleanText(description, 3000) || null,
		status: productId ? effectiveStatus : initialInsertStatus,
		default_partner: resolvedPartner,
		created_by_user_id: userId || null,
		updated_at: nowIso
	};
	if (clearImage) {
		payload.image_url = null;
	} else if (imageUrl !== undefined) {
		payload.image_url = cleanText(imageUrl, 1000) || null;
	}

	/** @type {any} */
	let product = null;
	if (productId) {
		const { data, error } = await supabase
			.from('merch_products')
			.update(payload)
			.eq('id', productId)
			.select('*')
			.single();
		if (error) throw new Error(error.message);
		product = data ?? null;
	} else {
		const { data, error } = await supabase
			.from('merch_products')
			.insert(payload)
			.select('*')
			.single();
		if (error) throw new Error(error.message);
		product = data ?? null;
	}
	if (!product?.id) throw new Error('Failed to save product.');

	if (validatedVariants.length > 0) {
		const variantRows = validatedVariants.map((variant) => ({
			...variant,
			product_id: product.id,
			updated_at: nowIso
		}));
		try {
			const { error: variantsError } = await supabase
				.from('merch_product_variants')
				.insert(variantRows);
			if (variantsError) throw new Error(variantsError.message);

			if (!productId && effectiveStatus === 'active' && product.status !== 'active') {
				const { data: activatedProduct, error: activateError } = await supabase
					.from('merch_products')
					.update({ status: 'active', updated_at: new Date().toISOString() })
					.eq('id', product.id)
					.select('*')
					.single();
				if (activateError) throw new Error(activateError.message);
				if (activatedProduct) product = activatedProduct;
			}
		} catch (variantPersistError) {
			if (!productId) {
				try {
					await supabase.from('merch_products').delete().eq('id', product.id);
				} catch {
					// Ignore best-effort cleanup failure while surfacing original error.
				}
			}
			throw variantPersistError;
		}
	}

	return { ...product, coercedToDraft };
}

export async function uploadMerchProductImage({ storeId, productId, file }) {
	const supabase = await getServiceSupabase();
	const normalizedFile = normalizeMerchImageFile(file);
	if (!normalizedFile) throw new Error('No product image file was provided.');

	const contentType = cleanText(normalizedFile.type, 120).toLowerCase();
	if (!ALLOWED_PRODUCT_IMAGE_TYPES.has(contentType)) {
		throw new Error('Product image must be JPG, PNG, WEBP, or GIF.');
	}
	if (normalizedFile.size > MAX_PRODUCT_IMAGE_BYTES) {
		throw new Error('Product image exceeds the 10MB limit.');
	}

	const ext = inferImageExtension(contentType);
	const safeStoreId = cleanText(storeId, 64) || 'store';
	const safeProductId = cleanText(productId, 64) || 'draft';
	const fileName = `${Date.now()}-${randomBytes(4).toString('hex')}.${ext}`;
	const objectPath = `stores/${safeStoreId}/products/${safeProductId}/${fileName}`;
	const arrayBuffer = await normalizedFile.arrayBuffer();

	const { error: uploadError } = await supabase.storage
		.from(MERCH_IMAGE_BUCKET)
		.upload(objectPath, arrayBuffer, { contentType, upsert: true });
	if (uploadError) throw new Error(uploadError.message);

	const { data: publicUrlData } = supabase.storage
		.from(MERCH_IMAGE_BUCKET)
		.getPublicUrl(objectPath);
	const publicUrl = cleanText(publicUrlData?.publicUrl, 2000);
	if (!publicUrl) {
		throw new Error('Image upload succeeded but public URL could not be resolved.');
	}
	return publicUrl;
}

export async function deleteMerchProduct(productId) {
	const supabase = await getServiceSupabase();
	const id = cleanText(productId, 64);
	if (!id) throw new Error('Product id is required.');
	const { error } = await supabase.from('merch_products').delete().eq('id', id);
	if (error) throw new Error(error.message);
}

export async function upsertMerchVariant({
	productId,
	variantId,
	name,
	sku,
	size,
	color,
	priceDollars,
	partnerProvider,
	partnerVariantRef,
	isActive
}) {
	const supabase = await getServiceSupabase();
	const cleanName = cleanText(name, 120);
	if (!cleanName) throw new Error('Variant name is required.');
	const priceCents = Math.round(Number(priceDollars || 0) * 100);
	if (!Number.isFinite(priceCents) || priceCents <= 0)
		throw new Error('Variant price must be positive.');

	const optionValues = {};
	const cleanSize = cleanText(size, 40);
	const cleanColor = cleanText(color, 40);
	if (cleanSize) optionValues.size = cleanSize;
	if (cleanColor) optionValues.color = cleanColor;

	const payload = {
		product_id: productId,
		name: cleanName,
		sku: cleanText(sku, 100) || null,
		option_values: optionValues,
		partner_provider: partnerProvider === 'printful' ? 'printful' : 'manual',
		partner_variant_ref: cleanText(partnerVariantRef, 2000) || null,
		price_cents: priceCents,
		is_active: isActive === false ? false : true,
		updated_at: new Date().toISOString()
	};

	if (variantId) {
		const { error } = await supabase
			.from('merch_product_variants')
			.update(payload)
			.eq('id', variantId);
		if (error) throw new Error(error.message);
	} else {
		const { error } = await supabase.from('merch_product_variants').insert(payload);
		if (error) throw new Error(error.message);
	}
}

export async function deleteMerchVariant(variantId) {
	const supabase = await getServiceSupabase();
	const id = cleanText(variantId, 64);
	if (!id) throw new Error('Variant id is required.');
	const { error } = await supabase.from('merch_product_variants').delete().eq('id', id);
	if (error) throw new Error(error.message);
}

export async function upsertMerchTaxSettings({ storeId, mode, flatRatePercent, notes }) {
	const supabase = await getServiceSupabase();
	const m = mode === 'flat_rate' ? 'flat_rate' : 'none';
	const bps = m === 'flat_rate' ? Math.max(0, Math.round(Number(flatRatePercent || 0) * 100)) : 0;
	const { error } = await supabase.from('merch_tax_settings').upsert(
		{
			store_id: storeId,
			mode: m,
			flat_rate_bps: bps,
			notes: cleanText(notes, 1000) || null,
			updated_at: new Date().toISOString()
		},
		{ onConflict: 'store_id' }
	);
	if (error) throw new Error(error.message);
}

export async function createMerchFulfillmentMethod({
	storeId,
	name,
	methodType,
	description,
	baseFeeDollars,
	requiresAddress,
	shippingSpeedLabel,
	rateRuleMode = 'flat'
}) {
	const supabase = await getServiceSupabase();
	const cleanName = cleanText(name, 120);
	if (!cleanName) throw new Error('Fulfillment method name is required.');
	const resolvedMethodType = ['pickup', 'delivery', 'shipping'].includes(methodType)
		? methodType
		: 'pickup';
	const feeCents = Math.max(0, Math.round(Number(baseFeeDollars || 0) * 100));
	const { error } = await supabase.from('merch_fulfillment_methods').insert({
		store_id: storeId,
		name: cleanName,
		method_type: resolvedMethodType,
		description: cleanText(description, 1000) || null,
		base_fee_cents: feeCents,
		requires_address: resolvedMethodType === 'shipping' ? true : requiresAddress === true,
		shipping_speed_label: cleanText(shippingSpeedLabel, 120) || null,
		shipping_zone: 'US',
		rate_rule_mode: ['flat', 'quantity', 'subtotal'].includes(rateRuleMode) ? rateRuleMode : 'flat'
	});
	if (error) throw new Error(error.message);
}

export async function updateMerchFulfillmentMethod({
	methodId,
	name,
	methodType,
	description,
	baseFeeDollars,
	requiresAddress,
	shippingSpeedLabel,
	rateRuleMode,
	isActive
}) {
	const supabase = await getServiceSupabase();
	const id = cleanText(methodId, 64);
	if (!id) throw new Error('Fulfillment method id is required.');
	const resolvedMethodType = ['pickup', 'delivery', 'shipping'].includes(methodType)
		? methodType
		: 'pickup';
	const payload = {
		name: cleanText(name, 120),
		method_type: resolvedMethodType,
		description: cleanText(description, 1000) || null,
		base_fee_cents: Math.max(0, Math.round(Number(baseFeeDollars || 0) * 100)),
		requires_address: resolvedMethodType === 'shipping' ? true : requiresAddress === true,
		shipping_speed_label: cleanText(shippingSpeedLabel, 120) || null,
		shipping_zone: 'US',
		rate_rule_mode: ['flat', 'quantity', 'subtotal'].includes(rateRuleMode) ? rateRuleMode : 'flat',
		is_active: isActive === false ? false : true,
		updated_at: new Date().toISOString()
	};
	if (!payload.name) throw new Error('Fulfillment method name is required.');
	const { error } = await supabase.from('merch_fulfillment_methods').update(payload).eq('id', id);
	if (error) throw new Error(error.message);
}

/**
 * @param {{
 * 	fulfillmentMethodId: any,
 * 	ruleId?: any,
 * 	metricType: any,
 * 	minValue: any,
 * 	maxValue?: any,
 * 	rateDollars: any,
 * 	sortOrder?: any,
 * 	supabase?: any
 * }} params
 */
export async function upsertMerchShippingRule({
	fulfillmentMethodId,
	ruleId,
	metricType,
	minValue,
	maxValue,
	rateDollars,
	sortOrder,
	supabase: supabaseOverride
}) {
	const methodId = cleanText(fulfillmentMethodId, 64);
	if (!methodId) throw new Error('Fulfillment method id is required.');
	const normalizedMetric = cleanText(metricType, 20).toLowerCase();
	if (normalizedMetric !== 'quantity' && normalizedMetric !== 'subtotal') {
		throw new Error('Shipping rules require quantity or subtotal mode.');
	}
	const supabase = await getServiceSupabase(supabaseOverride);
	const { data: method, error: methodError } = await supabase
		.from('merch_fulfillment_methods')
		.select('id, method_type, rate_rule_mode')
		.eq('id', methodId)
		.maybeSingle();
	if (methodError) throw new Error(methodError.message);
	if (!method) throw new Error('Fulfillment method not found.');
	const methodMode = cleanText(method.rate_rule_mode, 20).toLowerCase() || 'flat';
	if (method.method_type !== 'shipping' || methodMode === 'flat') {
		throw new Error(
			'Shipping rules cannot be saved when a fulfillment method uses flat rate mode.'
		);
	}
	const metric = normalizedMetric;
	const min = Math.max(0, Math.round(Number(minValue || 0) * (metric === 'subtotal' ? 100 : 1)));
	const max = cleanText(maxValue, 40)
		? Math.max(min, Math.round(Number(maxValue) * (metric === 'subtotal' ? 100 : 1)))
		: null;
	const rateCents = Math.max(0, Math.round(Number(rateDollars || 0) * 100));
	const payload = {
		fulfillment_method_id: methodId,
		metric_type: metric,
		min_value: min,
		max_value: Number.isFinite(max) ? max : null,
		rate_cents: rateCents,
		sort_order: Math.max(0, Math.round(Number(sortOrder || 0))),
		updated_at: new Date().toISOString()
	};
	if (ruleId) {
		const { error } = await supabase.from('merch_shipping_rules').update(payload).eq('id', ruleId);
		if (error) throw new Error(error.message);
	} else {
		const { error } = await supabase.from('merch_shipping_rules').insert(payload);
		if (error) throw new Error(error.message);
	}
}

export async function deleteMerchShippingRule(ruleId) {
	const supabase = await getServiceSupabase();
	const id = cleanText(ruleId, 64);
	if (!id) throw new Error('Shipping rule id is required.');
	const { error } = await supabase.from('merch_shipping_rules').delete().eq('id', id);
	if (error) throw new Error(error.message);
}

export async function deleteMerchFulfillmentMethod(methodId) {
	const supabase = await getServiceSupabase();
	const id = cleanText(methodId, 64);
	if (!id) throw new Error('Fulfillment method id is required.');
	const { error } = await supabase.from('merch_fulfillment_methods').delete().eq('id', id);
	if (error) throw new Error(error.message);
}

export async function toggleMerchFulfillmentMethod(methodId, isActive) {
	const supabase = await getServiceSupabase();
	const id = cleanText(methodId, 64);
	if (!id) throw new Error('Fulfillment method id is required.');
	const { error } = await supabase
		.from('merch_fulfillment_methods')
		.update({ is_active: Boolean(isActive), updated_at: new Date().toISOString() })
		.eq('id', id);
	if (error) throw new Error(error.message);
}

export function canMarkMerchOrderFulfilled(order) {
	if (!order || typeof order !== 'object') return false;
	const status = cleanText(order.status, 40).toLowerCase();
	const paymentStatus = cleanText(order.payment_status, 40).toLowerCase();
	const fulfillmentStatus = cleanText(order.fulfillment_status, 40).toLowerCase();
	return (
		paymentStatus === 'paid' &&
		fulfillmentStatus !== 'fulfilled' &&
		(status === 'paid' || status === 'processing')
	);
}

export function canRefundMerchOrder(order) {
	if (!order || typeof order !== 'object') return false;
	const paymentStatus = cleanText(order.payment_status, 40).toLowerCase();
	if (paymentStatus !== 'paid') return false;
	if (!cleanText(order.stripe_payment_intent_id) || !cleanText(order.stripe_connected_account_id)) {
		return false;
	}
	if (order.refunded_cents !== undefined && order.total_cents !== undefined) {
		return toCents(order.total_cents, 0) - toCents(order.refunded_cents, 0) > 0;
	}
	return true;
}

/**
 * @param {any} orderId
 * @param {{ supabase?: any }} [options]
 */
export async function markMerchOrderFulfilled(orderId, options = {}) {
	const supabase = await getServiceSupabase(options?.supabase);
	const id = cleanText(orderId, 64);
	if (!id) throw new Error('Order id is required.');
	const { data: order, error: fetchError } = await supabase
		.from('merch_orders')
		.select('id, status, payment_status, fulfillment_status')
		.eq('id', id)
		.maybeSingle();
	if (fetchError) throw new Error(fetchError.message);
	if (!order) throw new Error('Order not found.');
	if (!canMarkMerchOrderFulfilled(order)) {
		throw new Error(
			'Only paid, unfulfilled orders in paid or processing status can be marked fulfilled.'
		);
	}
	const { error } = await supabase
		.from('merch_orders')
		.update({
			status: 'fulfilled',
			fulfillment_status: 'fulfilled',
			updated_at: new Date().toISOString()
		})
		.eq('id', id);
	if (error) throw new Error(error.message);
}

async function findExistingStripeRefundForClaim({ stripe, order, claimRow, effectiveClaimKey }) {
	const listing = await listCompleteStripeRefunds({
		stripe,
		paymentIntentId: order?.stripe_payment_intent_id,
		stripeAccountId: order?.stripe_connected_account_id
	});
	const targetRefundId = cleanText(claimRow?.id);
	const targetClaimKey = cleanText(effectiveClaimKey);
	const matchedRefund = listing.refunds.find((candidate) => {
		const metaRefundId = cleanText(candidate?.metadata?.merch_refund_id);
		const metaIdemKey = cleanText(candidate?.metadata?.idempotency_key);
		return (
			(targetRefundId && metaRefundId === targetRefundId) ||
			(targetClaimKey && metaIdemKey === targetClaimKey)
		);
	});
	return { matchedRefund: matchedRefund || null, authoritativeList: listing.complete };
}

async function releaseMerchOrderRefundClaim({
	supabase,
	orderId,
	refundId,
	stripeRefundId,
	errorMessage,
	now
}) {
	await callMerchRefundRpc(supabase, 'release_merch_order_refund_claim', {
		p_refund_id: refundId,
		p_order_id: orderId,
		p_stripe_refund_id: stripeRefundId,
		p_error_message: errorMessage,
		p_now: now.toISOString()
	});
}

async function deliverMerchRefundCustomerEmail({
	supabase,
	order,
	refundRow,
	amountCents,
	fetchImpl,
	emailClaimTtlSeconds = MERCH_REFUND_EMAIL_CLAIM_TTL_SECONDS,
	now: nowOverride
}) {
	const orderEmail = normalizeEmail(order?.customer_email);
	const refundId = cleanText(refundRow?.id, 64);
	const orderId = cleanText(order?.id, 64);
	if (!orderEmail || !fetchImpl || !orderId) return { sent: false, skipped: true };
	if (cleanText(refundRow?.status, 40).toLowerCase() !== 'succeeded') {
		return { sent: false, skipped: true };
	}
	if (refundRow?.email_sent_at || refundRow?.email_status === 'sent') {
		return { sent: false, skipped: true };
	}

	const emailNow = nowOverride instanceof Date ? nowOverride : new Date();
	let claimOutcome = null;
	if (refundId) {
		try {
			claimOutcome = await callMerchRefundRpc(supabase, 'claim_merch_refund_email', {
				p_refund_id: refundId,
				p_order_id: orderId,
				p_claim_ttl_seconds: emailClaimTtlSeconds,
				p_now: emailNow.toISOString()
			});
		} catch (claimError) {
			if (Number(/** @type {any} */ (claimError)?.status) === 503) {
				throw claimError;
			}
			console.error('Failed to claim merch refund email delivery', claimError);
			return { sent: false, error: claimError };
		}
		if (!claimOutcome?.claimed) {
			return {
				sent: false,
				recovered: Boolean(claimOutcome?.recovered_from_ledger),
				skipped: true
			};
		}
	}

	const emailIdempotencyKey =
		cleanText(claimOutcome?.email_idempotency_key, 200) ||
		`merch-refund-email:${refundId || refundRow?.stripe_refund_id || orderId}`;
	try {
		const emailResponse = await sendEmail(
			{
				to: orderEmail,
				subject: `Refund processed for order ${order.order_number}`,
				html: `<p>We processed a refund of <strong>${formatCurrency(amountCents, order.currency)}</strong> for order <strong>${order.order_number}</strong>.</p>`,
				text: `We processed a refund of ${formatCurrency(amountCents, order.currency)} for order ${order.order_number}.`,
				tags: [
					{ Name: 'context', Value: 'merch-refund-customer' },
					...(refundId ? [{ Name: 'merch_refund_id', Value: refundId }] : [])
				]
			},
			{
				fetch: fetchImpl,
				idempotencyKey: emailIdempotencyKey
			}
		);
		if (refundId) {
			const sentAtIso = (nowOverride instanceof Date ? nowOverride : new Date()).toISOString();
			try {
				await callMerchRefundRpc(supabase, 'complete_merch_refund_email', {
					p_refund_id: refundId,
					p_order_id: orderId,
					p_status: 'sent',
					p_message_id: cleanText(emailResponse?.messageId, 200) || null,
					p_error_message: null,
					p_now: sentAtIso
				});
			} catch (persistError) {
				if (Number(/** @type {any} */ (persistError)?.status) === 503) {
					throw persistError;
				}
				console.warn('Unable to record merch refund email delivery state', persistError);
			}
		}
		return { sent: !emailResponse?.replayed, replayed: Boolean(emailResponse?.replayed) };
	} catch (errorSend) {
		if (Number(/** @type {any} */ (errorSend)?.status) === 503) {
			throw errorSend;
		}
		if (refundId) {
			const failedAtIso = (nowOverride instanceof Date ? nowOverride : new Date()).toISOString();
			try {
				await callMerchRefundRpc(supabase, 'complete_merch_refund_email', {
					p_refund_id: refundId,
					p_order_id: orderId,
					p_status: 'failed',
					p_message_id: null,
					p_error_message: cleanText(errorSend?.message || 'Failed to send refund email.', 500),
					p_now: failedAtIso
				});
			} catch (persistFailError) {
				if (Number(/** @type {any} */ (persistFailError)?.status) === 503) {
					throw persistFailError;
				}
			}
		}
		console.error('Failed to send refund email to customer', errorSend);
		return { sent: false, error: errorSend };
	}
}

/**
 * @param {{
 *   orderId: any,
 *   amountDollars?: any,
 *   reason?: any,
 *   idempotencyKey?: any,
 *   createdByUserId?: any,
 *   fetchImpl?: any,
 *   supabase?: any,
 *   stripeClient?: any,
 *   claimTtlSeconds?: number,
 *   emailClaimTtlSeconds?: number,
 *   idempotencyWindowMs?: number,
 *   now?: Date
 * }} params
 */
export async function refundMerchOrder({
	orderId,
	amountDollars = /** @type {number | string | null} */ (null),
	reason = '',
	idempotencyKey = '',
	createdByUserId = /** @type {string | null} */ (null),
	fetchImpl = /** @type {typeof fetch | undefined} */ (undefined),
	supabase: supabaseOverride = null,
	stripeClient: stripeOverride = null,
	claimTtlSeconds = MERCH_REFUND_CLAIM_TTL_SECONDS,
	emailClaimTtlSeconds = MERCH_REFUND_EMAIL_CLAIM_TTL_SECONDS,
	idempotencyWindowMs = STRIPE_REFUND_IDEMPOTENCY_SAFE_WINDOW_MS,
	now: nowOverride
}) {
	const supabase = await getServiceSupabase(supabaseOverride);
	const id = cleanText(orderId, 64);
	if (!id) throw new Error('Order id is required.');

	const requestedAmountCents = parseRequestedRefundAmountCents(amountDollars);
	const stripeReason = normalizeStripeRefundReason(reason);
	const normalizedReason = cleanText(reason, 240) || null;
	const callerIdempotencyKey = cleanText(idempotencyKey, 128) || null;
	const requestFingerprint = buildRefundRequestFingerprint(requestedAmountCents, normalizedReason);
	const claimNow = nowOverride instanceof Date ? nowOverride : new Date();

	const claimOutcome = await callMerchRefundRpc(supabase, 'claim_merch_order_refund', {
		p_order_id: id,
		p_requested_amount_cents: requestedAmountCents,
		p_reason: normalizedReason,
		p_request_fingerprint: requestFingerprint,
		p_idempotency_key: callerIdempotencyKey,
		p_created_by_user_id: cleanText(createdByUserId, 64) || null,
		p_claim_ttl_seconds: claimTtlSeconds,
		p_now: claimNow.toISOString()
	});

	if (!claimOutcome || typeof claimOutcome.action !== 'string' || !claimOutcome.refund?.id) {
		throw createMerchRefundCoordinationUnavailableError();
	}

	const order = claimOutcome.order;
	const claimRow = claimOutcome.refund;

	if (claimOutcome.action === 'replayed') {
		const replayedAmountCents = toCents(claimRow.amount_cents, 0);
		if (claimRow.status === 'succeeded') {
			await deliverMerchRefundCustomerEmail({
				supabase,
				order,
				refundRow: claimRow,
				amountCents: replayedAmountCents,
				fetchImpl,
				emailClaimTtlSeconds,
				now: claimNow
			});
		}
		return {
			merchRefundId: claimRow.id,
			refundId: claimRow.stripe_refund_id,
			amountCents: replayedAmountCents,
			status: normalizeStripeRefundStatus(claimRow.status),
			pending: normalizeStripeRefundStatus(claimRow.status) === 'pending',
			fullyRefunded: Boolean(claimOutcome.fully_refunded),
			replayed: true
		};
	}

	const effectiveClaimKey = cleanText(claimRow.idempotency_key) || `merch-refund:${claimRow.id}`;
	const stripeIdempotencyKey = buildStripeRefundIdempotencyKey(order.id, effectiveClaimKey);
	const stripe = stripeOverride || getStripeClient();

	/** @type {any} */
	let refund = null;
	let expiredBeforeStripeConfirmation = false;
	try {
		const existingStripeRefundId = cleanText(claimRow.stripe_refund_id);
		if (existingStripeRefundId) {
			if (typeof stripe?.refunds?.retrieve !== 'function') {
				throw new Error('Stripe client does not support refund retrieval for reconciliation.');
			}
			refund = await stripe.refunds.retrieve(
				existingStripeRefundId,
				{},
				{ stripeAccount: order.stripe_connected_account_id }
			);
		} else {
			let shouldCreateOnStripe = true;
			if (claimOutcome.action === 'reclaimed') {
				const { matchedRefund, authoritativeList } = await findExistingStripeRefundForClaim({
					stripe,
					order,
					claimRow,
					effectiveClaimKey
				});
				if (matchedRefund) {
					refund = matchedRefund;
					shouldCreateOnStripe = false;
				} else {
					const anchorRaw = claimRow.stripe_requested_at || claimRow.created_at;
					const anchorMs = anchorRaw ? Date.parse(String(anchorRaw)) : NaN;
					const claimAgeMs = Number.isFinite(anchorMs) ? claimNow.getTime() - anchorMs : Infinity;
					const keyExpired = claimAgeMs >= Math.max(1000, idempotencyWindowMs);
					if (keyExpired) {
						if (authoritativeList) {
							expiredBeforeStripeConfirmation = true;
							throw new Error(
								'Refund request expired before Stripe confirmation; no refund was created. Submit a new refund request.'
							);
						}
						throw new Error(
							'Unable to verify prior Stripe refund state after idempotency window expiry.'
						);
					}
				}
			}

			if (shouldCreateOnStripe) {
				await callMerchRefundRpc(supabase, 'mark_merch_refund_stripe_requested', {
					p_refund_id: claimRow.id,
					p_order_id: order.id,
					p_now: claimNow.toISOString()
				});
				refund = await stripe.refunds.create(
					{
						payment_intent: order.stripe_payment_intent_id,
						amount: toCents(claimRow.amount_cents, 0),
						reason: stripeReason,
						metadata: {
							order_id: order.id,
							order_number: order.order_number,
							merch_refund_id: claimRow.id,
							idempotency_key: effectiveClaimKey
						}
					},
					{
						stripeAccount: order.stripe_connected_account_id,
						idempotencyKey: stripeIdempotencyKey
					}
				);
			}
		}
	} catch (stripeError) {
		if (Number(/** @type {any} */ (stripeError)?.status) === 503) {
			throw stripeError;
		}
		const errorMessage = cleanText(stripeError?.message || 'Stripe refund failed.', 500);
		const failNow = nowOverride instanceof Date ? nowOverride : new Date();
		if (expiredBeforeStripeConfirmation || isDefinitivePreCreationStripeRefundError(stripeError)) {
			try {
				await callMerchRefundRpc(supabase, 'finalize_merch_order_refund', {
					p_refund_id: claimRow.id,
					p_order_id: order.id,
					p_stripe_refund_id: null,
					p_amount_cents: toCents(claimRow.amount_cents, 0),
					p_status: 'failed',
					p_error_message: errorMessage,
					p_now: failNow.toISOString()
				});
			} catch (finalizeFailError) {
				if (Number(/** @type {any} */ (finalizeFailError)?.status) === 503) {
					throw finalizeFailError;
				}
				console.error('Failed to mark rejected Stripe refund claim failed', finalizeFailError);
			}
		} else {
			try {
				await releaseMerchOrderRefundClaim({
					supabase,
					orderId: order.id,
					refundId: claimRow.id,
					stripeRefundId: cleanText(claimRow.stripe_refund_id) || null,
					errorMessage,
					now: failNow
				});
			} catch (releaseError) {
				if (Number(/** @type {any} */ (releaseError)?.status) === 503) {
					throw releaseError;
				}
				console.warn('Unable to release merch refund claim lease', releaseError);
			}
		}
		throw stripeError;
	}

	const refundStatus = normalizeStripeRefundStatus(refund?.status);
	const finalizedAmountCents = toCents(refund?.amount, toCents(claimRow.amount_cents, 0));
	const finalizeNow = nowOverride instanceof Date ? nowOverride : new Date();
	const failureMessage =
		refundStatus === 'failed'
			? cleanText(refund?.failure_reason || 'Stripe marked refund failed.', 500)
			: null;

	/** @type {any} */
	let finalized = null;
	try {
		finalized = await callMerchRefundRpc(supabase, 'finalize_merch_order_refund', {
			p_refund_id: claimRow.id,
			p_order_id: order.id,
			p_stripe_refund_id: cleanText(refund?.id) || null,
			p_amount_cents: finalizedAmountCents,
			p_status: refundStatus,
			p_error_message: failureMessage,
			p_now: finalizeNow.toISOString()
		});
		if (!finalized?.refund?.id) {
			throw createMerchRefundCoordinationUnavailableError();
		}
	} catch (finalizeError) {
		if (Number(/** @type {any} */ (finalizeError)?.status) === 503) {
			throw finalizeError;
		}
		const errorMessage = cleanText(finalizeError?.message || 'Failed to record refund state.', 500);
		try {
			await releaseMerchOrderRefundClaim({
				supabase,
				orderId: order.id,
				refundId: claimRow.id,
				stripeRefundId: cleanText(refund?.id) || null,
				errorMessage,
				now: finalizeNow
			});
		} catch (releaseError) {
			if (Number(/** @type {any} */ (releaseError)?.status) === 503) {
				throw releaseError;
			}
			console.warn('Unable to release merch refund claim after finalize failure', releaseError);
		}
		throw finalizeError;
	}

	if (refundStatus === 'failed') {
		throw new Error(failureMessage || 'Stripe marked refund failed.');
	}

	const finalizedRefundRow = finalized?.refund || claimRow;
	const effectiveFinalStatus = normalizeStripeRefundStatus(
		finalizedRefundRow?.status || refundStatus
	);
	const fullyRefunded = Boolean(finalized?.fully_refunded);

	if (effectiveFinalStatus === 'succeeded') {
		await deliverMerchRefundCustomerEmail({
			supabase,
			order: finalized?.order || order,
			refundRow: finalizedRefundRow,
			amountCents: finalizedAmountCents,
			fetchImpl,
			emailClaimTtlSeconds,
			now: finalizeNow
		});
	}

	return {
		merchRefundId: finalizedRefundRow?.id || claimRow.id,
		refundId: cleanText(refund?.id) || finalizedRefundRow?.stripe_refund_id || null,
		amountCents: finalizedAmountCents,
		status: effectiveFinalStatus,
		pending: effectiveFinalStatus === 'pending',
		fullyRefunded,
		replayed: false
	};
}

export const STRIPE_MERCH_REFUND_WEBHOOK_EVENTS = Object.freeze([
	'refund.created',
	'refund.updated',
	'refund.failed',
	'charge.refund.updated',
	'charge.refunded'
]);

/**
 * @typedef {Object} MerchRefundReconciliationItemResult
 * @property {string} stripeRefundId
 * @property {boolean} matched
 * @property {string | null} status
 * @property {boolean} fullyRefunded
 * @property {number} refundedTotalCents
 */

/**
 * @typedef {Object} MerchRefundReconciliationResult
 * @property {boolean} ok
 * @property {boolean} matched
 * @property {boolean} paid
 * @property {boolean} refunded
 * @property {number} refundedAmountCents
 * @property {boolean} sideEffectsComplete
 * @property {boolean} retryable
 * @property {number} status
 * @property {string | undefined} error
 * @property {string | undefined} sideEffectError
 * @property {MerchRefundReconciliationItemResult[]} results
 */

/**
 * Normalizes matched and unmatched Stripe refund reconciliation outcomes to a uniform shape.
 *
 * @param {{
 * 	ok: boolean,
 * 	matched: boolean,
 * 	paid?: boolean,
 * 	refunded?: boolean,
 * 	refundedAmountCents?: number,
 * 	sideEffectsComplete?: boolean,
 * 	retryable?: boolean,
 * 	status?: number,
 * 	error?: string | null,
 * 	sideEffectError?: string | null,
 * 	results?: MerchRefundReconciliationItemResult[]
 * }} input
 * @returns {MerchRefundReconciliationResult}
 */
function buildMerchRefundReconciliationResult(input) {
	return {
		ok: Boolean(input.ok),
		matched: Boolean(input.matched),
		paid: Boolean(input.paid),
		refunded: Boolean(input.refunded),
		refundedAmountCents: toCents(input.refundedAmountCents, 0),
		sideEffectsComplete: input.sideEffectsComplete !== false,
		retryable: Boolean(input.retryable),
		status: Number.isInteger(input.status) ? Number(input.status) : input.ok ? 200 : 500,
		error: input.error ? String(input.error) : undefined,
		sideEffectError: input.sideEffectError ? String(input.sideEffectError) : undefined,
		results: Array.isArray(input.results) ? input.results : []
	};
}

/**
 * Reconciles signed Stripe refund / charge-refund webhook events
 * (`refund.created`, `refund.updated`, `refund.failed`, `charge.refund.updated`,
 * `charge.refunded`) monotonically against `merch_refunds` and `merch_orders`.
 *
 * @param {any} event
 * @param {{
 *   fetchImpl?: any,
 *   supabase?: any,
 *   stripeClient?: any,
 *   emailClaimTtlSeconds?: number,
 *   now?: Date
 * }} [options]
 * @returns {Promise<MerchRefundReconciliationResult>}
 */
export async function reconcileMerchStripeRefundEvent(event, options = {}) {
	if (!event || typeof event !== 'object') {
		return buildMerchRefundReconciliationResult({
			ok: false,
			matched: false,
			status: 400,
			error: 'Invalid Stripe refund event.'
		});
	}

	const supabase = await getServiceSupabase(options?.supabase);
	if (typeof supabase?.rpc !== 'function') {
		throw createMerchRefundCoordinationUnavailableError();
	}

	const eventType = cleanText(event.type, 80);
	const connectedAccountId = cleanText(event.account, 120) || null;
	const dataObject = event?.data?.object;
	const reconcileNow = options?.now instanceof Date ? options.now : new Date();
	const isChargePayload = eventType === 'charge.refunded' || dataObject?.object === 'charge';

	/** @type {any[]} */
	let refundItems = [];
	let fallbackPaymentIntentId = '';

	if (isChargePayload) {
		fallbackPaymentIntentId =
			typeof dataObject?.payment_intent === 'string'
				? cleanText(dataObject.payment_intent, 255)
				: cleanText(dataObject?.payment_intent?.id, 255);
		const stripe =
			options?.stripeClient ||
			(dataObject?.refunds?.has_more === false && Array.isArray(dataObject?.refunds?.data)
				? null
				: getStripeClient());
		const listing = await listCompleteStripeRefunds({
			stripe,
			paymentIntentId: fallbackPaymentIntentId,
			charge: dataObject,
			stripeAccountId: connectedAccountId
		});
		if (!listing.complete) {
			throw new Error(
				!fallbackPaymentIntentId
					? 'Stripe charge refund list is incomplete and has no PaymentIntent id.'
					: 'Unable to fully list Stripe refunds for charge webhook; retry reconciliation.'
			);
		}
		refundItems = listing.refunds;
	} else if (dataObject && typeof dataObject === 'object') {
		fallbackPaymentIntentId =
			typeof dataObject.payment_intent === 'string'
				? cleanText(dataObject.payment_intent, 255)
				: cleanText(dataObject.payment_intent?.id, 255);
		refundItems = [dataObject];
	}

	let anyMatched = false;
	let anyFullyRefunded = false;
	let maxRefundedTotalCents = 0;
	let sideEffectsComplete = true;
	/** @type {string | null} */
	let sideEffectError = null;
	/** @type {MerchRefundReconciliationItemResult[]} */
	const results = [];

	/**
	 * @param {any} refundItem
	 * @param {{ defaultAccountId?: string | null, forceStatus?: string | null }} [itemOpts]
	 */
	const reconcileSingleRefundItem = async (refundItem, itemOpts = {}) => {
		const stripeRefundId = cleanText(refundItem?.id, 255);
		if (!stripeRefundId) return null;

		const paymentIntentId =
			(typeof refundItem?.payment_intent === 'string'
				? cleanText(refundItem.payment_intent, 255)
				: cleanText(refundItem?.payment_intent?.id, 255)) || fallbackPaymentIntentId;
		const orderId = normalizeOptionalUuid(refundItem?.metadata?.order_id);
		const merchRefundId = normalizeOptionalUuid(refundItem?.metadata?.merch_refund_id);
		const idempotencyKey = cleanText(refundItem?.metadata?.idempotency_key, 160) || null;
		const mappedStatus = normalizeStripeRefundStatus(itemOpts.forceStatus || refundItem?.status);
		const amountCents = toCents(refundItem?.amount, 0);
		const reason = cleanText(refundItem?.reason, 240) || null;
		const failureMessage =
			mappedStatus === 'failed'
				? cleanText(refundItem?.failure_reason || 'Stripe marked refund failed.', 500)
				: null;

		if (!paymentIntentId && !orderId) return null;

		const outcome = await callMerchRefundRpc(supabase, 'reconcile_merch_stripe_refund', {
			p_payment_intent_id: paymentIntentId || null,
			p_stripe_refund_id: stripeRefundId,
			p_order_id: orderId,
			p_merch_refund_id: merchRefundId,
			p_idempotency_key: idempotencyKey,
			p_connected_account_id: itemOpts.defaultAccountId || connectedAccountId,
			p_amount_cents: amountCents > 0 ? amountCents : null,
			p_reason: reason,
			p_status: mappedStatus,
			p_error_message: failureMessage,
			p_now: reconcileNow.toISOString()
		});

		if (!outcome?.matched) {
			results.push({
				stripeRefundId,
				matched: false,
				status: null,
				fullyRefunded: false,
				refundedTotalCents: 0
			});
			return { matched: false, stripeRefundId, paymentIntentId, order: null };
		}

		anyMatched = true;
		const reconciledRefund = outcome.refund;
		const reconciledOrder = outcome.order;
		const finalStatus = normalizeStripeRefundStatus(reconciledRefund?.status || mappedStatus);
		const finalAmountCents = toCents(reconciledRefund?.amount_cents, amountCents);
		const refundedTotalCents = toCents(outcome.refunded_total_cents, 0);
		const fullyRefunded = Boolean(outcome.fully_refunded);
		if (fullyRefunded) anyFullyRefunded = true;
		if (refundedTotalCents > maxRefundedTotalCents) {
			maxRefundedTotalCents = refundedTotalCents;
		}

		if (finalStatus === 'succeeded') {
			const emailResult = await deliverMerchRefundCustomerEmail({
				supabase,
				order: reconciledOrder,
				refundRow: reconciledRefund,
				amountCents: finalAmountCents,
				fetchImpl: options?.fetchImpl,
				emailClaimTtlSeconds: options?.emailClaimTtlSeconds,
				now: reconcileNow
			});
			if (options?.fetchImpl && emailResult?.error) {
				sideEffectsComplete = false;
				sideEffectError = cleanText(
					emailResult.error?.message || 'Unable to deliver customer refund email.',
					500
				);
			}
		}

		results.push({
			stripeRefundId,
			matched: true,
			status: finalStatus,
			fullyRefunded,
			refundedTotalCents
		});
		return {
			matched: true,
			stripeRefundId,
			paymentIntentId,
			order: reconciledOrder
		};
	};

	for (const refundItem of refundItems) {
		const primary = await reconcileSingleRefundItem(refundItem, {
			forceStatus: !isChargePayload && eventType === 'refund.failed' ? 'failed' : null
		});
		if (!isChargePayload && primary?.matched) {
			let stripe = options?.stripeClient || null;
			if (!stripe) {
				try {
					stripe = getStripeClient();
				} catch {
					stripe = null;
				}
			}
			const effectivePiId =
				primary.paymentIntentId || cleanText(primary.order?.stripe_payment_intent_id, 255);
			const effectiveAccountId =
				cleanText(primary.order?.stripe_connected_account_id, 120) || connectedAccountId;
			if (effectivePiId && typeof stripe?.refunds?.list === 'function') {
				let fullListing;
				try {
					fullListing = await listCompleteStripeRefunds({
						stripe,
						paymentIntentId: effectivePiId,
						stripeAccountId: effectiveAccountId
					});
				} catch (listErr) {
					return buildMerchRefundReconciliationResult({
						ok: false,
						matched: true,
						refunded: anyFullyRefunded,
						refundedAmountCents: maxRefundedTotalCents,
						status: 503,
						retryable: true,
						sideEffectsComplete: false,
						error: listErr?.message || 'Unable to list Stripe refunds for order reconciliation.',
						results
					});
				}
				if (!fullListing.complete) {
					return buildMerchRefundReconciliationResult({
						ok: false,
						matched: true,
						refunded: anyFullyRefunded,
						refundedAmountCents: maxRefundedTotalCents,
						status: 503,
						retryable: true,
						sideEffectsComplete: false,
						error:
							'Unable to fully list Stripe refunds for order reconciliation; retry reconciliation.',
						results
					});
				}
				for (const siblingRefund of fullListing.refunds) {
					if (cleanText(siblingRefund?.id, 255) === primary.stripeRefundId) continue;
					await reconcileSingleRefundItem(siblingRefund, {
						defaultAccountId: effectiveAccountId
					});
				}
			}
		}
	}

	return buildMerchRefundReconciliationResult({
		ok: true,
		matched: anyMatched,
		refunded: anyFullyRefunded,
		refundedAmountCents: maxRefundedTotalCents,
		sideEffectsComplete,
		retryable: !sideEffectsComplete,
		status: sideEffectsComplete ? 200 : 500,
		error: sideEffectError,
		sideEffectError,
		results
	});
}

/**
 * Reconciles all Stripe refunds for a PaymentIntent (or Charge payload) through the
 * durable `reconcile_merch_stripe_refund` RPC and paginated Stripe refund listing.
 * Coordinates with PaymentIntent-centric webhook callers while preserving durable refund
 * claims, complete multi-page Stripe listing, and crash-safe customer email idempotency.
 *
 * @param {any} paymentIntentId
 * @param {{
 * 	charge?: any,
 * 	account?: string | null,
 * 	fetchImpl?: any,
 * 	supabase?: any,
 * 	stripeClient?: any,
 * 	emailClaimTtlSeconds?: number,
 * 	now?: Date
 * }} [options]
 * @returns {Promise<MerchRefundReconciliationResult>}
 */
export async function reconcileMerchRefundByPaymentIntentId(paymentIntentId, options = {}) {
	const cleanedPaymentIntentId = cleanText(paymentIntentId, 255);
	if (!cleanedPaymentIntentId) {
		return buildMerchRefundReconciliationResult({
			ok: false,
			matched: false,
			status: 400,
			error: 'Missing payment intent id.'
		});
	}

	const supabase = await getServiceSupabase(options?.supabase);
	if (typeof supabase?.rpc !== 'function') {
		throw createMerchRefundCoordinationUnavailableError();
	}

	let connectedAccountId = cleanText(options?.account, 120) || null;
	if (!connectedAccountId) {
		const { data: orderRow, error: orderError } = await supabase
			.from('merch_orders')
			.select('id, stripe_connected_account_id')
			.eq('stripe_payment_intent_id', cleanedPaymentIntentId)
			.maybeSingle();
		if (orderError) {
			if (
				isMissingMerchMigrationRpcError(orderError) ||
				isMissingMerchRefundRpcOrSchemaError(orderError)
			) {
				throw createMerchRefundCoordinationUnavailableError(orderError);
			}
			throw new Error(orderError.message || 'Unable to look up merch order for refund.');
		}
		if (!orderRow) {
			return buildMerchRefundReconciliationResult({
				ok: false,
				matched: false,
				status: 404,
				error: 'Order record not found.'
			});
		}
		connectedAccountId = cleanText(orderRow.stripe_connected_account_id, 120) || null;
	}

	/** @type {any} */
	let chargeCandidate =
		options?.charge && typeof options.charge === 'object' ? options.charge : null;
	const stripe = options?.stripeClient || getStripeClient();
	if (!chargeCandidate && typeof stripe?.refunds?.list !== 'function') {
		try {
			const pi = await stripe.paymentIntents.retrieve(
				cleanedPaymentIntentId,
				{ expand: ['latest_charge.refunds'] },
				{ stripeAccount: connectedAccountId }
			);
			if (pi?.latest_charge && typeof pi.latest_charge === 'object') {
				chargeCandidate = pi.latest_charge;
			}
		} catch (retrieveErr) {
			return buildMerchRefundReconciliationResult({
				ok: false,
				matched: true,
				status: 503,
				retryable: true,
				sideEffectsComplete: false,
				error: retrieveErr?.message || 'Unable to retrieve Stripe refund details.'
			});
		}
	}

	const syntheticCharge = chargeCandidate
		? {
				...chargeCandidate,
				object: 'charge',
				payment_intent: chargeCandidate.payment_intent || cleanedPaymentIntentId
			}
		: {
				object: 'charge',
				payment_intent: cleanedPaymentIntentId,
				refunds: { object: 'list', data: [], has_more: true }
			};

	let reconciled;
	try {
		reconciled = await reconcileMerchStripeRefundEvent(
			{
				type: 'charge.refunded',
				account: connectedAccountId,
				data: { object: syntheticCharge }
			},
			{
				fetchImpl: options?.fetchImpl,
				supabase,
				stripeClient: stripe,
				emailClaimTtlSeconds: options?.emailClaimTtlSeconds,
				now: options?.now
			}
		);
	} catch (reconcileErr) {
		if (
			Number(/** @type {any} */ (reconcileErr)?.status) === 503 ||
			/** @type {any} */ (reconcileErr)?.code === 'MERCH_REFUND_COORDINATION_UNAVAILABLE'
		) {
			throw reconcileErr;
		}
		return buildMerchRefundReconciliationResult({
			ok: false,
			matched: true,
			status: 503,
			retryable: true,
			sideEffectsComplete: false,
			error:
				/** @type {any} */ (reconcileErr)?.message ||
				'Unable to reconcile Stripe refunds for payment intent.'
		});
	}
	if (reconciled.ok && !reconciled.matched && connectedAccountId) {
		return buildMerchRefundReconciliationResult({
			...reconciled,
			matched: true
		});
	}
	return reconciled;
}
