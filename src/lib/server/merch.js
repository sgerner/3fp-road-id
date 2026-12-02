import { createHash, randomBytes } from 'node:crypto';
import { sendServerEmail as sendEmail } from '#lib/server/email';
import {
	calculatePrintfulShippingRatesV2,
	listPrintfulProductsWithVariantsV2,
	listPrintfulStoresV2,
	refreshPrintfulAccessToken,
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
const MERCH_DB_PAGE_SIZE = 1000;
const MERCH_DB_MAX_PAGES = 100;

export const STRIPE_MERCH_REFUND_WEBHOOK_EVENTS = Object.freeze([
	'refund.created',
	'refund.updated',
	'refund.failed',
	'charge.refund.updated',
	'charge.refunded'
]);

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
	return {
		line1: cleanText(address?.line1, 120),
		line2: cleanText(address?.line2, 120),
		city: cleanText(address?.city, 80),
		state: cleanText(address?.state, 80),
		postal_code: cleanText(address?.postal_code, 20),
		country: cleanText(address?.country || 'US', 2).toUpperCase()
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
		refresh_token_expires_at: tokenSet?.refreshToken ? buildPrintfulRefreshExpiry() : null,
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

async function setPrintfulPartnerError(supabase, storeId, message) {
	const { error } = await supabase
		.from('merch_partner_accounts')
		.update({
			last_error: cleanText(message, 1000) || null,
			updated_at: new Date().toISOString()
		})
		.eq('store_id', storeId)
		.eq('partner_provider', PRINTFUL_PROVIDER);
	if (error) throw new Error(error.message);
}

async function getValidPrintfulAccessToken(supabase, store, { forceRefresh = false } = {}) {
	const account = await getMerchPartnerAccountRecord(supabase, store.id, PRINTFUL_PROVIDER);
	if (!account || !account.refresh_token) {
		throw new Error('Printful is not connected for this merch store.');
	}

	const accessToken = cleanText(account.access_token, 4000);
	const expiresAtMs = Date.parse(account.access_token_expires_at || '');
	if (
		!forceRefresh &&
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
		await setPrintfulPartnerError(supabase, store.id, error?.message || 'Failed to refresh token.');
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

function normalizePrintfulShippingOption(option) {
	if (!option || typeof option !== 'object') return null;
	const id =
		cleanText(option?.id || option?.shipping || option?.shipping_id || option?.rate_id, 120) ||
		cleanText(option?.name, 120);
	if (!id) return null;
	const amountCents = parseMoneyStringToCents(
		option?.rate ?? option?.price ?? option?.shipping_rate ?? option?.amount,
		0
	);
	const minDays = normalizePositiveInt(option?.min_delivery_days, null);
	const maxDays = normalizePositiveInt(option?.max_delivery_days, null);
	return {
		id,
		name: cleanText(option?.name || option?.shipping_name || option?.shipping, 160) || 'Shipping',
		amountCents,
		currency: cleanText(option?.currency, 12) || 'USD',
		minDeliveryDays: minDays,
		maxDeliveryDays: maxDays,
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

function buildPrintfulShippingItemPayload(item) {
	const printfulRef = parsePrintfulPartnerRef(item.partner_variant_ref || '');
	if (!printfulRef) {
		throw new Error('Printful item reference is missing or invalid.');
	}

	const catalogVariantId = normalizePositiveInt(printfulRef.catalogVariantId, null);
	if (catalogVariantId) {
		return {
			source: 'catalog',
			catalog_variant_id: catalogVariantId,
			quantity: item.quantity
		};
	}

	const productTemplateId = normalizePositiveInt(printfulRef.productId, null);
	const templateVariantId = normalizePositiveInt(printfulRef.variantId, null);
	if (productTemplateId && templateVariantId) {
		return {
			source: 'product_template',
			product_template_id: productTemplateId,
			variant_id: templateVariantId,
			quantity: item.quantity
		};
	}

	const fallbackCatalogVariantId = normalizePositiveInt(printfulRef.variantId, null);
	if (fallbackCatalogVariantId) {
		return {
			source: 'catalog',
			catalog_variant_id: fallbackCatalogVariantId,
			quantity: item.quantity
		};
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

export async function connectPrintfulForStore({ store, tokenSet }) {
	const supabase = await getServiceSupabase();
	const account = await upsertPrintfulPartnerAccountRecord(supabase, store, tokenSet);
	const summary = summarizePartnerAccount(account);

	try {
		const availableStores = (await listPrintfulStoresV2({ accessToken: tokenSet?.accessToken }))
			.map(normalizePrintfulStoreSummary)
			.filter(Boolean);
		const selectedStore =
			availableStores.find((entry) => entry?.isDefault) ||
			(availableStores.length === 1 ? availableStores[0] : null);

		if (selectedStore?.id) {
			await updateMerchStorePrintfulSettings(supabase, store.id, {
				printfulStoreId: selectedStore.id,
				printfulSyncEnabled: true,
				printfulLastSyncError: null
			});
		}
	} catch (storeError) {
		await updateMerchStorePrintfulSettings(supabase, store.id, {
			printfulLastSyncError: storeError?.message || 'Unable to determine authorized Printful store.'
		}).catch(() => {});
	}

	return summary;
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
	const accessToken = await getValidPrintfulAccessToken(supabase, store);
	const stores = await listPrintfulStoresV2({ accessToken });
	return stores.map(normalizePrintfulStoreSummary).filter(Boolean);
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

/** @param {{ storeSlug?: string, storeId?: string | null }} [options] */
export async function syncPrintfulCatalogForStore({
	storeSlug = MAIN_STORE_SLUG,
	storeId = null
} = {}) {
	const supabase = await getServiceSupabase();
	const store = storeId
		? await getMerchStoreById(supabase, storeId)
		: await getMerchStoreBySlug(storeSlug);
	if (!store?.id) throw new Error('Merch store not found.');
	const printfulStoreId = normalizePositiveInt(store.printful_store_id, 0);
	if (printfulStoreId <= 0) throw new Error('Choose a Printful store before importing products.');

	try {
		const accessToken = await getValidPrintfulAccessToken(supabase, store);
		return await syncPrintfulCatalogForStoreInternal(supabase, store, {
			accessToken,
			printfulStoreId
		});
	} catch (error) {
		await updateMerchStorePrintfulSettings(supabase, store.id, {
			printfulLastSyncError: error?.message || 'Printful sync failed.'
		});
		throw error;
	}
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

/**
 * @param {string} [storeSlug]
 * @param {{ supabase?: any }} [options]
 */
export async function getPublicMerchCatalog(storeSlug = MAIN_STORE_SLUG, options = {}) {
	const supabase = await getServiceSupabase(options?.supabase);
	const store = await getMerchStoreBySlug(storeSlug, { supabase });
	const [products, taxSettings, fulfillmentMethods, stripeAccount] = await Promise.all([
		getMerchProductsWithVariants(supabase, store.id, false),
		getStoreTaxSettings(supabase, store.id),
		getStoreFulfillmentMethods(supabase, store.id, false),
		getStoreStripeAccount(supabase, store)
	]);
	const sellableProducts = products.filter(
		(product) =>
			Array.isArray(product.variants) &&
			product.variants.some((variant) => Number(variant?.price_cents || 0) > 0)
	);
	return {
		store,
		taxSettings,
		fulfillmentMethods,
		products: sellableProducts,
		canCheckout: Boolean(stripeAccount?.stripe_account_id && stripeAccount?.charges_enabled),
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
	const country = cleanText(value || 'US', 8).toUpperCase();
	return country === 'US' || country === 'USA' || country === 'UNITED STATES';
}

function validateUsShippingAddress(address) {
	return validateAddress(address) && isUnitedStatesCountry(address.country);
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

/** @returns {Promise<{ ok: false, status: number, error: string } | { ok: true, quote: any }>} */
export async function calculateMerchQuote({
	storeId,
	items,
	manualFulfillmentMethodId,
	printfulShippingOptionId,
	shippingAddress,
	donationCents = 0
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

	let printfulShippingOptions = [];
	let selectedPrintfulOption = null;
	let printfulShippingFeeCents = 0;
	const shippingAddressReady = validateUsShippingAddress(address);

	if (printfulLines.length) {
		const printfulStoreId = normalizePositiveInt(store.printful_store_id, 0);
		if (printfulStoreId <= 0) {
			return { ok: false, status: 409, error: 'Printful is not configured for this merch store.' };
		}

		if (shippingAddressReady) {
			try {
				const accessToken = await getValidPrintfulAccessToken(supabase, store);
				const recipient = buildPrintfulRecipient(address);
				const rates = await calculatePrintfulShippingRatesV2({
					accessToken,
					storeId: printfulStoreId,
					recipient,
					orderItems: printfulLines.map((line) =>
						buildPrintfulShippingItemPayload({
							partner_variant_ref: line.partnerVariantRef,
							quantity: line.quantity
						})
					)
				});
				printfulShippingOptions = rates.map(normalizePrintfulShippingOption).filter(Boolean);
			} catch (error) {
				return {
					ok: false,
					status: 502,
					error: error?.message || 'Unable to retrieve Printful shipping rates.'
				};
			}

			if (!printfulShippingOptions.length) {
				return {
					ok: false,
					status: 400,
					error: 'No Printful shipping options are available for this address.'
				};
			}

			selectedPrintfulOption = printfulShippingOptionId
				? printfulShippingOptions.find((option) => option.id === printfulShippingOptionId) || null
				: printfulShippingOptions[0];
			if (!selectedPrintfulOption) {
				return {
					ok: false,
					status: 400,
					error: 'Selected Printful shipping option is no longer available.'
				};
			}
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
					requiresAddress: true
				}
			: {
					present: false,
					items: [],
					storeId: null,
					addressReady: false,
					options: [],
					selectedOption: null,
					feeCents: 0,
					requiresAddress: false
				};

	return {
		ok: true,
		quote: {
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
					feeCents: printfulShippingFeeCents
				}
			}
		}
	};
}

/** @returns {Promise<{ ok: false, status: number, error: string } | { ok: true, checkoutUrl: string, orderNumber: string }>} */
export async function createMerchCheckoutSession({
	requestUrl,
	storeSlug = MAIN_STORE_SLUG,
	items,
	manualFulfillmentMethodId,
	printfulShippingOptionId,
	donationAmount,
	customer,
	shippingAddress,
	notes,
	customerUserId
}) {
	const supabase = await getServiceSupabase();
	const store = await getMerchStoreBySlug(storeSlug);
	const donationCents = Math.max(0, Math.round(Number(donationAmount || 0) * 100));

	const quoteResult = await calculateMerchQuote({
		storeId: store.id,
		items,
		manualFulfillmentMethodId,
		printfulShippingOptionId,
		shippingAddress,
		donationCents
	});
	if (!quoteResult.ok) return quoteResult;
	const quote = quoteResult.quote;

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

	const orderNumber = createOrderNumber();
	const orderInsertPayload = {
		order_number: orderNumber,
		store_id: store.id,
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
		status: 'pending',
		payment_status: 'unpaid',
		fulfillment_status: 'not_started',
		stripe_connected_account_id: stripeAccount.stripe_account_id,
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
		shipping_breakdown: quote.shippingBreakdown
	};

	const { data: insertedOrders, error: orderInsertError } = await supabase
		.from('merch_orders')
		.insert(orderInsertPayload)
		.select('*')
		.single();
	if (orderInsertError) return { ok: false, status: 500, error: orderInsertError.message };
	const order = insertedOrders;
	if (!order?.id) return { ok: false, status: 500, error: 'Failed to create order.' };

	const orderItemsPayload = quote.items.map((item) => ({
		order_id: order.id,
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
	const { error: orderItemsError } = await supabase
		.from('merch_order_items')
		.insert(orderItemsPayload);
	if (orderItemsError) {
		await supabase.from('merch_orders').delete().eq('id', order.id);
		return { ok: false, status: 500, error: orderItemsError.message };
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
				product_data: {
					name: 'Sales Tax'
				}
			}
		});
	}
	if (quote.donationCents > 0) {
		lineItems.push({
			quantity: 1,
			price_data: {
				currency: 'usd',
				unit_amount: quote.donationCents,
				product_data: {
					name: 'Additional Donation'
				}
			}
		});
	}

	const baseUrl = resolvePublicBaseUrl(requestUrl);
	if (!baseUrl) return { ok: false, status: 500, error: 'PUBLIC_URL_BASE is not configured.' };

	const stripe = getStripeClient();
	let session = null;
	try {
		session = await stripe.checkout.sessions.create(
			{
				mode: 'payment',
				submit_type: 'pay',
				customer_email: customerEmail,
				success_url: `${baseUrl}/merch/confirmation?session_id={CHECKOUT_SESSION_ID}`,
				cancel_url: `${baseUrl}/merch/checkout?canceled=1`,
				line_items: lineItems,
				metadata: {
					order_id: order.id,
					order_number: order.order_number,
					store_slug: store.slug
				},
				payment_intent_data: {
					metadata: {
						order_id: order.id,
						order_number: order.order_number
					}
				}
			},
			{ stripeAccount: stripeAccount.stripe_account_id }
		);
	} catch {
		await supabase
			.from('merch_orders')
			.update({ status: 'failed', payment_status: 'failed', updated_at: new Date().toISOString() })
			.eq('id', order.id);
		return { ok: false, status: 502, error: 'Unable to create Stripe checkout session.' };
	}

	const { error: orderUpdateError } = await supabase
		.from('merch_orders')
		.update({
			stripe_checkout_session_id: session.id,
			updated_at: new Date().toISOString()
		})
		.eq('id', order.id);
	if (orderUpdateError) {
		return { ok: false, status: 500, error: orderUpdateError.message };
	}

	return { ok: true, checkoutUrl: session.url, orderNumber: order.order_number };
}

/** @returns {Promise<{ ok: false, status: number, error: string } | { ok: true, [key: string]: any }>} */
export async function createMerchPaymentIntent({
	requestUrl,
	storeSlug = MAIN_STORE_SLUG,
	items,
	manualFulfillmentMethodId,
	printfulShippingOptionId,
	donationAmount,
	customer,
	shippingAddress,
	notes,
	customerUserId
}) {
	const supabase = await getServiceSupabase();
	const store = await getMerchStoreBySlug(storeSlug);
	const donationCents = Math.max(0, Math.round(Number(donationAmount || 0) * 100));

	const quoteResult = await calculateMerchQuote({
		storeId: store.id,
		items,
		manualFulfillmentMethodId,
		printfulShippingOptionId,
		shippingAddress,
		donationCents
	});
	if (!quoteResult.ok) return quoteResult;
	const quote = quoteResult.quote;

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

	const orderNumber = createOrderNumber();
	const orderInsertPayload = {
		order_number: orderNumber,
		store_id: store.id,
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
		status: 'pending',
		payment_status: 'unpaid',
		fulfillment_status: 'not_started',
		stripe_connected_account_id: stripeAccount.stripe_account_id,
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
		shipping_breakdown: quote.shippingBreakdown
	};

	const { data: insertedOrders, error: orderInsertError } = await supabase
		.from('merch_orders')
		.insert(orderInsertPayload)
		.select('*')
		.single();
	if (orderInsertError) return { ok: false, status: 500, error: orderInsertError.message };
	const order = insertedOrders;
	if (!order?.id) return { ok: false, status: 500, error: 'Failed to create order.' };

	const orderItemsPayload = quote.items.map((item) => ({
		order_id: order.id,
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
	const { error: orderItemsError } = await supabase
		.from('merch_order_items')
		.insert(orderItemsPayload);
	if (orderItemsError) {
		await supabase.from('merch_orders').delete().eq('id', order.id);
		return { ok: false, status: 500, error: orderItemsError.message };
	}

	const baseUrl = resolvePublicBaseUrl(requestUrl);
	if (!baseUrl) return { ok: false, status: 500, error: 'PUBLIC_URL_BASE is not configured.' };

	const stripe = getStripeClient();
	let paymentIntent = null;
	try {
		paymentIntent = await stripe.paymentIntents.create(
			{
				amount: quote.totalCents,
				currency: 'usd',
				automatic_payment_methods: { enabled: true },
				description: `Merch order ${order.order_number}`,
				receipt_email: customerEmail,
				metadata: {
					order_id: order.id,
					order_number: order.order_number,
					store_slug: store.slug,
					customer_email: customerEmail
				}
			},
			{ stripeAccount: stripeAccount.stripe_account_id }
		);
	} catch (error) {
		await supabase
			.from('merch_orders')
			.update({ status: 'failed', payment_status: 'failed', updated_at: new Date().toISOString() })
			.eq('id', order.id);
		return {
			ok: false,
			status: 502,
			error: error?.message || 'Unable to create Stripe payment intent.'
		};
	}

	if (!paymentIntent?.id || !paymentIntent?.client_secret) {
		return { ok: false, status: 502, error: 'Stripe did not return a payment intent.' };
	}

	const { error: orderUpdateError } = await supabase
		.from('merch_orders')
		.update({
			stripe_payment_intent_id: paymentIntent.id,
			updated_at: new Date().toISOString()
		})
		.eq('id', order.id);
	if (orderUpdateError) {
		return { ok: false, status: 500, error: orderUpdateError.message };
	}

	return {
		ok: true,
		clientSecret: paymentIntent.client_secret,
		paymentIntentId: paymentIntent.id,
		connectedAccountId: stripeAccount.stripe_account_id,
		returnUrl: `${baseUrl}/merch/confirmation`,
		orderNumber: order.order_number
	};
}

/** @returns {Promise<{ ok: false, status: number, error: string } | { ok: true, [key: string]: any }>} */
export async function updateMerchPaymentIntent({
	paymentIntentId,
	clientSecret,
	items,
	manualFulfillmentMethodId,
	printfulShippingOptionId,
	donationAmount,
	customer,
	shippingAddress,
	notes
}) {
	const cleanedPaymentIntentId = cleanText(paymentIntentId, 255);
	if (!cleanedPaymentIntentId) {
		return { ok: false, status: 400, error: 'Missing payment intent id.' };
	}

	const supabase = await getServiceSupabase();
	const { data: order, error: orderError } = await supabase
		.from('merch_orders')
		.select('*')
		.eq('stripe_payment_intent_id', cleanedPaymentIntentId)
		.maybeSingle();
	if (orderError) return { ok: false, status: 500, error: orderError.message };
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

	const donationCents = Math.max(0, Math.round(Number(donationAmount || 0) * 100));
	const quoteResult = await calculateMerchQuote({
		storeId: order.store_id,
		items,
		manualFulfillmentMethodId,
		printfulShippingOptionId,
		shippingAddress,
		donationCents
	});
	if (!quoteResult.ok) return quoteResult;
	const quote = quoteResult.quote;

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

	const stripe = getStripeClient();
	try {
		const paymentIntent = await stripe.paymentIntents.retrieve(
			cleanedPaymentIntentId,
			{},
			{ stripeAccount: order.stripe_connected_account_id }
		);
		if (
			!paymentIntent?.client_secret ||
			!timingSafeStringEqual(clientSecret, paymentIntent.client_secret)
		) {
			return { ok: false, status: 403, error: 'Payment authorization failed.' };
		}
		await stripe.paymentIntents.update(
			cleanedPaymentIntentId,
			{
				amount: quote.totalCents,
				receipt_email: customerEmail,
				description: `Merch order ${order.order_number}`,
				metadata: {
					order_id: order.id,
					order_number: order.order_number,
					customer_email: customerEmail
				}
			},
			{ stripeAccount: order.stripe_connected_account_id }
		);
	} catch (error) {
		return { ok: false, status: 502, error: error?.message || 'Unable to update Stripe payment.' };
	}

	const orderUpdatePayload = {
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
		updated_at: new Date().toISOString()
	};
	const { error: updateOrderError } = await supabase
		.from('merch_orders')
		.update(orderUpdatePayload)
		.eq('id', order.id);
	if (updateOrderError) return { ok: false, status: 500, error: updateOrderError.message };

	const { error: deleteItemsError } = await supabase
		.from('merch_order_items')
		.delete()
		.eq('order_id', order.id);
	if (deleteItemsError) return { ok: false, status: 500, error: deleteItemsError.message };

	const orderItemsPayload = quote.items.map((item) => ({
		order_id: order.id,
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
	if (orderItemsPayload.length) {
		const { error: insertItemsError } = await supabase
			.from('merch_order_items')
			.insert(orderItemsPayload);
		if (insertItemsError) return { ok: false, status: 500, error: insertItemsError.message };
	}

	return { ok: true, amountCents: quote.totalCents };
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

async function sendOrderEmails({ supabase, order, orderItems, fetchImpl }) {
	const summaryLines = buildOrderSummaryLines(order, orderItems);
	const summaryHtml = summaryLines.map((line) => `<li>${line}</li>`).join('');

	if (!order.email_customer_sent_at && normalizeEmail(order.customer_email)) {
		const customerHtml = [
			`<p>Thanks for your order <strong>${order.order_number}</strong> with 3 Feet Please.</p>`,
			`<p>We received your payment and started processing your order.</p>`,
			`<ul>${summaryHtml}</ul>`
		].join('');
		const customerText = [
			`Thanks for your order ${order.order_number} with 3 Feet Please.`,
			'We received your payment and started processing your order.',
			'',
			...summaryLines
		].join('\n');
		try {
			await sendEmail(
				{
					to: order.customer_email,
					subject: `Order Confirmation ${order.order_number}`,
					html: customerHtml,
					text: customerText,
					tags: [{ Name: 'context', Value: 'merch-order-customer' }]
				},
				{ fetch: fetchImpl }
			);
			await supabase
				.from('merch_orders')
				.update({
					email_customer_sent_at: new Date().toISOString(),
					updated_at: new Date().toISOString()
				})
				.eq('id', order.id)
				.is('email_customer_sent_at', null);
		} catch (error) {
			console.error('Failed to send merch customer email', error);
		}
	}

	if (!order.email_admin_sent_at) {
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
			try {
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
				await supabase
					.from('merch_orders')
					.update({
						email_admin_sent_at: new Date().toISOString(),
						updated_at: new Date().toISOString()
					})
					.eq('id', order.id)
					.is('email_admin_sent_at', null);
			} catch (error) {
				console.error('Failed to send merch admin email', error);
			}
		}
	}
}

async function dispatchManualItem(supabase, order, item) {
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
	return { ok: true, status: 'sent' };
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
 *   errorMessage?: string | null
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
		errorMessage = null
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
				attempts: 1,
				dispatched_at: status === 'sent' ? nowIso : null,
				updated_at: nowIso
			},
			{ onConflict: 'order_item_id,partner_provider' }
		);
		if (error) throw new Error(error.message);
	}
}

async function dispatchPrintfulItems(supabase, order, items) {
	if (!items.length) return { ok: true, status: 'sent', skipped: true };

	const store = order?.store_id
		? await getMerchStoreById(supabase, order.store_id).catch(() => null)
		: await getMerchStoreBySlug(MAIN_STORE_SLUG).catch(() => null);
	if (!store?.id) {
		await upsertPrintfulDispatchJobs(supabase, order, items, {
			status: 'failed',
			errorMessage: 'Merch store could not be resolved for Printful fulfillment.'
		});
		return { ok: false, status: 'failed' };
	}

	const address = order.shipping_address || {};
	if (!validateUsShippingAddress(address)) {
		await upsertPrintfulDispatchJobs(supabase, order, items, {
			status: 'failed',
			errorMessage: 'Shipping address is incomplete for Printful fulfillment.'
		});
		return { ok: false, status: 'failed' };
	}

	try {
		items.map((item) => buildPrintfulItemPayload(item));
	} catch (error) {
		await upsertPrintfulDispatchJobs(supabase, order, items, {
			status: 'failed',
			errorMessage: error?.message || 'Printful item reference is missing or invalid.'
		});
		return { ok: false, status: 'failed' };
	}

	const printfulItems = items.map((item) => buildPrintfulItemPayload(item));
	const usesProductSource = printfulItems.some(
		(entry) => cleanText(entry?.source, 24) === 'product'
	);

	/** @type {Record<string, any>} */
	const requestPayload = {
		external_id: order.order_number,
		status: 'draft',
		shipping:
			cleanText(order.printful_shipping_option_id, 120) ||
			cleanText(order?.shipping_breakdown?.printful?.optionId, 120) ||
			undefined,
		recipient: buildPrintfulRecipient(address, order)
	};
	if (usesProductSource) requestPayload.items = printfulItems;
	else requestPayload.order_items = printfulItems;

	/** @type {Record<string, any>} */
	let responsePayload = {};
	let status = 'failed';
	let externalReference = null;
	let errorMessage = '';
	try {
		let accessToken = await getValidPrintfulAccessToken(supabase, store);
		let createOrderResult = await sendPrintfulRequest({
			path: '/v2/orders',
			method: 'POST',
			accessToken,
			storeId: store.printful_store_id,
			body: requestPayload
		});
		if (createOrderResult.status === 401) {
			accessToken = await getValidPrintfulAccessToken(supabase, store, { forceRefresh: true });
			createOrderResult = await sendPrintfulRequest({
				path: '/v2/orders',
				method: 'POST',
				accessToken,
				storeId: store.printful_store_id,
				body: requestPayload
			});
		}

		responsePayload = {
			create_order: createOrderResult.payload
		};

		if (!createOrderResult.ok) {
			errorMessage = `Printful v2 order create failed (${createOrderResult.status})`;
		} else {
			const orderId = String(
				createOrderResult?.payload?.result?.id ??
					createOrderResult?.payload?.data?.id ??
					createOrderResult?.payload?.id ??
					''
			);
			if (!orderId) {
				errorMessage = 'Printful v2 create order response did not include an order id.';
			} else {
				let confirmOrderResult = await sendPrintfulRequest({
					path: `/v2/orders/${encodeURIComponent(orderId)}/confirm`,
					method: 'POST',
					accessToken,
					storeId: store.printful_store_id
				});
				if (confirmOrderResult.status === 401) {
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
				if (!confirmOrderResult.ok) {
					errorMessage = `Printful v2 order confirmation failed (${confirmOrderResult.status})`;
				} else {
					status = 'sent';
					externalReference = orderId;
					await setPrintfulPartnerError(supabase, store.id, null);
				}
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
		errorMessage
	});
	return { ok: status === 'sent', status };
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

async function dispatchOrderItems(supabase, order, orderItems) {
	const currentStatus = cleanText(order?.status, 40).toLowerCase();
	const currentPaymentStatus = cleanText(order?.payment_status, 40).toLowerCase();
	const currentFulfillmentStatus = cleanText(order?.fulfillment_status, 40).toLowerCase();
	if (
		currentPaymentStatus === 'refunded' ||
		currentStatus === 'refunded' ||
		currentStatus === 'canceled'
	) {
		return;
	}

	const { data: existingJobs } = await supabase
		.from('merch_dispatch_jobs')
		.select('order_item_id,partner_provider,status')
		.eq('order_id', order.id);
	const sentMap = new Map(
		(existingJobs ?? [])
			.filter((row) => row.status === 'sent')
			.map((row) => [`${row.order_item_id}:${row.partner_provider}`, true])
	);

	const results = [];
	const pendingPrintfulItems = [];
	for (const item of orderItems) {
		const provider = item.partner_provider === 'printful' ? 'printful' : 'manual';
		if (sentMap.get(`${item.id}:${provider}`)) {
			results.push({ provider, status: 'sent', skipped: true });
			continue;
		}
		if (provider === 'printful') {
			pendingPrintfulItems.push(item);
		} else {
			results.push(await dispatchManualItem(supabase, order, item));
		}
	}
	if (pendingPrintfulItems.length) {
		results.push(await dispatchPrintfulItems(supabase, order, pendingPrintfulItems));
	}

	const sentCount = results.filter((result) => result.status === 'sent').length;
	const failedCount = results.filter((result) => result.status === 'failed').length;
	let fulfillmentStatus = 'not_started';
	if (sentCount > 0 && failedCount === 0) fulfillmentStatus = 'queued';
	if (sentCount > 0 && failedCount > 0) fulfillmentStatus = 'in_progress';
	if (sentCount === 0 && failedCount > 0) fulfillmentStatus = 'failed';
	if (currentFulfillmentStatus === 'fulfilled' || currentStatus === 'fulfilled') {
		fulfillmentStatus = 'fulfilled';
	}

	const nextStatus =
		currentStatus === 'fulfilled'
			? 'fulfilled'
			: currentStatus === 'paid'
				? 'processing'
				: order.status;

	await supabase
		.from('merch_orders')
		.update({
			status: nextStatus,
			fulfillment_status: fulfillmentStatus,
			updated_at: new Date().toISOString()
		})
		.eq('id', order.id)
		.neq('payment_status', 'refunded')
		.neq('status', 'refunded');
}

/**
 * @param {any} sessionId
 * @param {any} [fetchImpl]
 * @param {{ supabase?: any, stripeClient?: any }} [options]
 * @returns {Promise<{ ok: false, matched: boolean, retryable?: boolean, status: number, error: string } | { ok: true, matched: true, paid: boolean, refunded: boolean, sideEffectsComplete: boolean, retryable: boolean, order: any, orderItems: any[], dispatchJobs: any[] }>}
 */
export async function finalizeMerchOrderBySessionId(sessionId, fetchImpl, options = {}) {
	const cleanedSessionId = cleanText(sessionId, 255);
	if (!cleanedSessionId) {
		return { ok: false, matched: false, status: 400, error: 'Missing checkout session id.' };
	}

	const supabase = await getServiceSupabase(options?.supabase);
	const { data: order, error: orderError } = await supabase
		.from('merch_orders')
		.select('*')
		.eq('stripe_checkout_session_id', cleanedSessionId)
		.maybeSingle();
	if (orderError) {
		return { ok: false, matched: false, retryable: true, status: 500, error: orderError.message };
	}
	if (!order) return { ok: false, matched: false, status: 404, error: 'Order record not found.' };

	const stripe = options?.stripeClient || getStripeClient();
	let session = null;
	try {
		session = await stripe.checkout.sessions.retrieve(
			cleanedSessionId,
			{ expand: ['payment_intent'] },
			{ stripeAccount: order.stripe_connected_account_id }
		);
	} catch {
		return {
			ok: false,
			matched: true,
			retryable: true,
			status: 502,
			error: 'Unable to verify Stripe session.'
		};
	}

	const paymentIntentId =
		typeof session.payment_intent === 'string'
			? session.payment_intent
			: session.payment_intent?.id || order.stripe_payment_intent_id || null;
	const paid = session.payment_status === 'paid';
	const nowIso = new Date().toISOString();
	const transition = resolveMonotonicMerchOrderPaymentState(order, {
		paid,
		failed: false,
		nowIso
	});

	let currentOrder = order;
	if (transition.paymentStatus !== 'refunded' && transition.status !== 'refunded') {
		const { data: updatedRow, error: updateError } = await supabase
			.from('merch_orders')
			.update({
				status: transition.status,
				payment_status: transition.paymentStatus,
				stripe_payment_intent_id: paymentIntentId,
				paid_at: transition.paidAt,
				updated_at: nowIso
			})
			.eq('id', order.id)
			.neq('payment_status', 'refunded')
			.neq('status', 'refunded')
			.select('*')
			.maybeSingle();
		if (updateError) {
			return {
				ok: false,
				matched: true,
				retryable: true,
				status: 500,
				error: updateError.message
			};
		}
		if (updatedRow) {
			currentOrder = updatedRow;
		} else {
			const { data: racedOrder, error: racedError } = await supabase
				.from('merch_orders')
				.select('*')
				.eq('id', order.id)
				.maybeSingle();
			if (racedError) {
				return {
					ok: false,
					matched: true,
					retryable: true,
					status: 500,
					error: racedError.message
				};
			}
			if (racedOrder) currentOrder = racedOrder;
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
			matched: true,
			retryable: true,
			status: 500,
			error: orderItemsError.message
		};
	}

	const postUpdateTransition = resolveMonotonicMerchOrderPaymentState(currentOrder, {
		paid,
		failed: false,
		nowIso
	});
	if (postUpdateTransition.shouldRunPostPaymentSideEffects) {
		await sendOrderEmails({
			supabase,
			order: currentOrder,
			orderItems: orderItems ?? [],
			fetchImpl
		});
		await dispatchOrderItems(supabase, currentOrder, orderItems ?? []);
	}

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
	const finalOrder = reloadedOrder ?? currentOrder;
	const isRefunded =
		cleanText(finalOrder?.payment_status, 40).toLowerCase() === 'refunded' ||
		cleanText(finalOrder?.status, 40).toLowerCase() === 'refunded';
	return {
		ok: true,
		matched: true,
		paid: paid && !isRefunded,
		refunded: isRefunded,
		sideEffectsComplete: true,
		retryable: false,
		order: finalOrder,
		orderItems: orderItems ?? [],
		dispatchJobs: dispatchJobs ?? []
	};
}

/**
 * @param {any} paymentIntentId
 * @param {any} [fetchImpl]
 * @param {{ supabase?: any, stripeClient?: any, fallbackOrderId?: string | null }} [options]
 * @returns {Promise<{ ok: false, matched: boolean, retryable?: boolean, status: number, error: string } | { ok: true, matched: true, paid: boolean, refunded: boolean, sideEffectsComplete: boolean, retryable: boolean, order: any, orderItems: any[], dispatchJobs: any[] }>}
 */
export async function finalizeMerchOrderByPaymentIntentId(
	paymentIntentId,
	fetchImpl,
	options = {}
) {
	const cleanedPaymentIntentId = cleanText(paymentIntentId, 255);
	if (!cleanedPaymentIntentId) {
		return { ok: false, matched: false, status: 400, error: 'Missing payment intent id.' };
	}

	const supabase = await getServiceSupabase(options?.supabase);
	let { data: order, error: orderError } = await supabase
		.from('merch_orders')
		.select('*')
		.eq('stripe_payment_intent_id', cleanedPaymentIntentId)
		.maybeSingle();
	if (orderError) {
		return { ok: false, matched: false, retryable: true, status: 500, error: orderError.message };
	}
	const cleanedFallbackOrderId = normalizeOptionalUuid(options?.fallbackOrderId);
	if (!order && cleanedFallbackOrderId) {
		const { data: fallbackOrder, error: fallbackError } = await supabase
			.from('merch_orders')
			.select('*')
			.eq('id', cleanedFallbackOrderId)
			.maybeSingle();
		if (fallbackError) {
			return {
				ok: false,
				matched: false,
				retryable: true,
				status: 500,
				error: fallbackError.message
			};
		}
		if (
			fallbackOrder &&
			(!fallbackOrder.stripe_payment_intent_id ||
				fallbackOrder.stripe_payment_intent_id === cleanedPaymentIntentId)
		) {
			order = fallbackOrder;
		}
	}
	if (!order) return { ok: false, matched: false, status: 404, error: 'Order record not found.' };

	const stripe = options?.stripeClient || getStripeClient();
	let paymentIntent = null;
	try {
		paymentIntent = await stripe.paymentIntents.retrieve(
			cleanedPaymentIntentId,
			{ expand: ['latest_charge'] },
			{ stripeAccount: order.stripe_connected_account_id }
		);
	} catch {
		return {
			ok: false,
			matched: true,
			retryable: true,
			status: 502,
			error: 'Unable to verify Stripe payment intent.'
		};
	}

	const paid = paymentIntent.status === 'succeeded';
	const failed =
		paymentIntent.status === 'canceled' || paymentIntent.status === 'requires_payment_method';
	const amountTotal = Number(
		paymentIntent.amount_received || paymentIntent.amount || order.total_cents
	);
	const nowIso = new Date().toISOString();
	const transition = resolveMonotonicMerchOrderPaymentState(order, {
		paid,
		failed,
		nowIso
	});

	let currentOrder = order;
	if (transition.paymentStatus !== 'refunded' && transition.status !== 'refunded') {
		const { data: updatedRow, error: updateError } = await supabase
			.from('merch_orders')
			.update({
				customer_email:
					normalizeEmail(paymentIntent.receipt_email) ||
					normalizeEmail(order.customer_email) ||
					null,
				status: transition.status,
				payment_status: transition.paymentStatus,
				stripe_payment_intent_id: order.stripe_payment_intent_id || cleanedPaymentIntentId,
				total_cents:
					Number.isFinite(amountTotal) && amountTotal > 0 ? amountTotal : order.total_cents,
				paid_at: transition.paidAt,
				updated_at: nowIso
			})
			.eq('id', order.id)
			.neq('payment_status', 'refunded')
			.neq('status', 'refunded')
			.select('*')
			.maybeSingle();
		if (updateError) {
			return {
				ok: false,
				matched: true,
				retryable: true,
				status: 500,
				error: updateError.message
			};
		}
		if (updatedRow) {
			currentOrder = updatedRow;
		} else {
			const { data: racedOrder, error: racedError } = await supabase
				.from('merch_orders')
				.select('*')
				.eq('id', order.id)
				.maybeSingle();
			if (racedError) {
				return {
					ok: false,
					matched: true,
					retryable: true,
					status: 500,
					error: racedError.message
				};
			}
			if (racedOrder) currentOrder = racedOrder;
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
			matched: true,
			retryable: true,
			status: 500,
			error: orderItemsError.message
		};
	}

	const postUpdateTransition = resolveMonotonicMerchOrderPaymentState(currentOrder, {
		paid,
		failed,
		nowIso
	});
	if (postUpdateTransition.shouldRunPostPaymentSideEffects) {
		await sendOrderEmails({
			supabase,
			order: currentOrder,
			orderItems: orderItems ?? [],
			fetchImpl
		});
		await dispatchOrderItems(supabase, currentOrder, orderItems ?? []);
	}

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
	const finalOrder = reloadedOrder ?? currentOrder;
	const isRefunded =
		cleanText(finalOrder?.payment_status, 40).toLowerCase() === 'refunded' ||
		cleanText(finalOrder?.status, 40).toLowerCase() === 'refunded';

	return {
		ok: true,
		matched: true,
		paid: paid && !isRefunded,
		refunded: isRefunded,
		sideEffectsComplete: true,
		retryable: false,
		order: finalOrder,
		orderItems: orderItems ?? [],
		dispatchJobs: dispatchJobs ?? []
	};
}

/**
 * @param {{ userId?: string | null, userEmail?: string | null, isAdmin?: boolean, includeUnpaid?: boolean, storeSlug?: string, supabase?: any }} [options]
 */
export async function listMerchOrdersForUser({
	userId,
	userEmail,
	isAdmin = false,
	includeUnpaid = true,
	storeSlug = MAIN_STORE_SLUG,
	supabase: supabaseOverride
} = {}) {
	const supabase = await getServiceSupabase(supabaseOverride);
	const store = await getMerchStoreBySlug(storeSlug, { supabase });

	let orderQuery = supabase
		.from('merch_orders')
		.select('*')
		.eq('store_id', store.id)
		.order('created_at', { ascending: false })
		.limit(100);
	if (!includeUnpaid) {
		orderQuery = orderQuery.neq('payment_status', 'unpaid');
	}
	if (!isAdmin) {
		const email = normalizeEmail(userEmail);
		if (!userId && !email) return { store, orders: [], orderItemsByOrderId: new Map() };
		if (userId && email) {
			orderQuery = orderQuery.or(`customer_user_id.eq.${userId},customer_email.eq.${email}`);
		} else if (userId) {
			orderQuery = orderQuery.eq('customer_user_id', userId);
		} else {
			orderQuery = orderQuery.eq('customer_email', email);
		}
	}
	const { data: rawOrders, error } = await orderQuery;
	if (error) throw new Error(error.message);

	const orders = (rawOrders ?? []).filter(
		(order) => includeUnpaid || cleanText(order?.payment_status, 40).toLowerCase() !== 'unpaid'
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
	const enrichedOrders = (orders ?? []).map((order) => ({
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
	const [taxSettings, fulfillmentMethods, products, ordersResult, printfulAccount] =
		await Promise.all([
			getStoreTaxSettings(supabase, store.id),
			getStoreFulfillmentMethods(supabase, store.id, true),
			getMerchProductsWithVariants(supabase, store.id, true),
			listMerchOrdersForUser({ isAdmin: true, storeSlug, supabase }),
			getMerchPartnerAccountRecord(supabase, store.id, PRINTFUL_PROVIDER)
		]);

	let printfulStores = [];
	if (printfulAccount?.refresh_token) {
		try {
			printfulStores = await listPrintfulStoresForStore(supabase, store);
		} catch (error) {
			await setPrintfulPartnerError(
				supabase,
				store.id,
				error?.message || 'Unable to load available Printful stores.'
			).catch(() => {});
		}
	}

	return {
		store,
		taxSettings,
		fulfillmentMethods,
		products,
		orders: ordersResult.orders,
		orderItemsByOrderId: ordersResult.orderItemsByOrderId,
		printfulAccount: summarizePartnerAccount(printfulAccount),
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

const MERCH_REFUND_CLAIM_TTL_SECONDS = 120;
const MERCH_REFUND_EMAIL_CLAIM_TTL_SECONDS = 600;
const STRIPE_REFUND_LIST_PAGE_SIZE = 100;
const STRIPE_REFUND_LIST_MAX_PAGES = 100;
// Stripe retains idempotency keys for 24 hours; refuse blind `refunds.create` retries past 23 hours.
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
 * Executes a service-role refund coordination RPC and fails closed (`503`) if
 * durable database RPCs or schema are missing.
 *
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

/**
 * Reads every Stripe refund page, failing closed when pagination is malformed, stalled, or capped.
 * Partial rows are returned only so a known matching refund can still be recovered safely; callers
 * must require `complete` before treating a no-match result as authoritative.
 *
 * @param {{ stripe: any, paymentIntentId: any, stripeAccountId?: any }} params
 * @returns {Promise<{ refunds: any[], complete: boolean }>}
 */
async function listCompleteStripeRefunds({ stripe, paymentIntentId, stripeAccountId = null }) {
	const cleanPaymentIntentId = cleanText(paymentIntentId, 255);
	if (typeof stripe?.refunds?.list !== 'function' || !cleanPaymentIntentId) {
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
			if (!refundId || seenRefundIds.has(refundId)) {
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
 * Searches Stripe's durable refund records on the order's PaymentIntent for a
 * prior refund matching `claimRow.id` (`metadata.merch_refund_id`) or
 * `effectiveClaimKey` (`metadata.idempotency_key`).
 *
 * @param {{
 * 	stripe: any,
 * 	order: any,
 * 	claimRow: any,
 * 	effectiveClaimKey: string
 * }} params
 */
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

/**
 * @param {{
 * 	supabase: any,
 * 	orderId: string,
 * 	refundId: string,
 * 	stripeRefundId: string | null,
 * 	errorMessage: string | null,
 * 	now: Date
 * }} params
 */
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

/**
 * Crash-safe, race-safe customer refund confirmation email delivery.
 * Only sends when the refund has reached authoritative `'succeeded'` state,
 * serializes concurrent callers via `claim_merch_refund_email` (`FOR UPDATE`),
 * forwards `Idempotency-Key: merch-refund-email:<refundId>` to `/api/v1/email`,
 * and recovers unsent or post-delivery unpersisted receipts on replay.
 *
 * @param {{
 * 	supabase: any,
 * 	order: any,
 * 	refundRow: any,
 * 	amountCents: number,
 * 	fetchImpl: any,
 * 	emailClaimTtlSeconds?: number,
 * 	now?: Date
 * }} params
 */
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
	if (!orderEmail || !fetchImpl || !refundId || !orderId) return { sent: false, skipped: true };
	if (cleanText(refundRow?.status, 40).toLowerCase() !== 'succeeded') {
		return { sent: false, skipped: true };
	}

	const emailNow = nowOverride instanceof Date ? nowOverride : new Date();

	if (refundRow?.email_sent_at || refundRow?.email_status === 'sent') {
		return { sent: false, skipped: true };
	}

	let claimOutcome = null;
	try {
		claimOutcome = await callMerchRefundRpc(supabase, 'claim_merch_refund_email', {
			p_refund_id: refundId,
			p_order_id: orderId,
			p_claim_ttl_seconds: emailClaimTtlSeconds,
			p_now: emailNow.toISOString()
		});
	} catch (claimError) {
		if (Number(/** @type {any} */ (claimError)?.status) === 503) throw claimError;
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

	const emailIdempotencyKey =
		cleanText(claimOutcome?.email_idempotency_key, 200) || `merch-refund-email:${refundId}`;
	try {
		const emailResponse = await sendEmail(
			{
				to: orderEmail,
				subject: `Refund processed for order ${order.order_number}`,
				html: `<p>We processed a refund of <strong>${formatCurrency(amountCents, order.currency)}</strong> for order <strong>${order.order_number}</strong>.</p>`,
				text: `We processed a refund of ${formatCurrency(amountCents, order.currency)} for order ${order.order_number}.`,
				tags: [
					{ Name: 'context', Value: 'merch-refund-customer' },
					{ Name: 'merch_refund_id', Value: refundId }
				]
			},
			{
				fetch: fetchImpl,
				idempotencyKey: emailIdempotencyKey
			}
		);

		const sentAtIso = (nowOverride instanceof Date ? nowOverride : new Date()).toISOString();
		const messageId = cleanText(emailResponse?.messageId, 200) || null;

		try {
			await callMerchRefundRpc(supabase, 'complete_merch_refund_email', {
				p_refund_id: refundId,
				p_order_id: orderId,
				p_status: 'sent',
				p_message_id: messageId,
				p_error_message: null,
				p_now: sentAtIso
			});
		} catch (persistError) {
			console.warn('Unable to record merch refund email delivery state', persistError);
		}

		return { sent: !emailResponse?.replayed, replayed: Boolean(emailResponse?.replayed) };
	} catch (errorSend) {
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
		} catch (markFailError) {
			console.warn('Unable to record merch refund email failure', markFailError);
		}
		console.error('Failed to send refund email to customer', errorSend);
		return { sent: false, error: errorSend };
	}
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

/**
 * @param {{
 * 	orderId: any,
 * 	amountDollars?: any,
 * 	reason?: any,
 * 	idempotencyKey?: any,
 * 	createdByUserId?: any,
 * 	fetchImpl?: any,
 * 	supabase?: any,
 * 	stripeClient?: any,
 * 	claimTtlSeconds?: number,
 * 	emailClaimTtlSeconds?: number,
 * 	idempotencyWindowMs?: number,
 * 	now?: Date
 * }} params
 */
export async function refundMerchOrder({
	orderId,
	amountDollars,
	reason,
	idempotencyKey,
	createdByUserId,
	fetchImpl,
	supabase: supabaseOverride,
	stripeClient: stripeOverride,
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

	if (typeof supabase?.rpc !== 'function') {
		throw createMerchRefundCoordinationUnavailableError();
	}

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

/**
 * Reconciles signed Stripe refund / charge-refund webhook events
 * (`refund.created`, `refund.updated`, `refund.failed`, `charge.refund.updated`,
 * `charge.refunded`) monotonically against `merch_refunds` and `merch_orders`.
 *
 * @param {any} event
 * @param {{
 * 	fetchImpl?: any,
 * 	supabase?: any,
 * 	stripeClient?: any,
 * 	emailClaimTtlSeconds?: number,
 * 	now?: Date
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

	/** @type {any[]} */
	let refundItems = [];
	let fallbackPaymentIntentId = '';

	if (eventType === 'charge.refunded' || dataObject?.object === 'charge') {
		fallbackPaymentIntentId =
			typeof dataObject?.payment_intent === 'string'
				? cleanText(dataObject.payment_intent, 255)
				: cleanText(dataObject?.payment_intent?.id, 255);
		const embeddedList = dataObject?.refunds;
		if (
			embeddedList?.has_more === false &&
			Array.isArray(embeddedList.data) &&
			embeddedList.data.every((refund) => cleanText(refund?.id, 255))
		) {
			refundItems = embeddedList.data;
		} else {
			if (!fallbackPaymentIntentId) {
				throw new Error('Stripe charge refund list is incomplete and has no PaymentIntent id.');
			}
			const stripe = options?.stripeClient || getStripeClient();
			const listing = await listCompleteStripeRefunds({
				stripe,
				paymentIntentId: fallbackPaymentIntentId,
				stripeAccountId: connectedAccountId
			});
			if (!listing.complete) {
				throw new Error(
					'Unable to fully list Stripe refunds for charge webhook; retry reconciliation.'
				);
			}
			refundItems = listing.refunds;
		}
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

	for (const refundItem of refundItems) {
		const stripeRefundId = cleanText(refundItem?.id, 255);
		if (!stripeRefundId) continue;

		const paymentIntentId =
			(typeof refundItem?.payment_intent === 'string'
				? cleanText(refundItem.payment_intent, 255)
				: cleanText(refundItem?.payment_intent?.id, 255)) || fallbackPaymentIntentId;
		const orderId = normalizeOptionalUuid(refundItem?.metadata?.order_id);
		const merchRefundId = normalizeOptionalUuid(refundItem?.metadata?.merch_refund_id);
		const idempotencyKey = cleanText(refundItem?.metadata?.idempotency_key, 160) || null;
		const mappedStatus = normalizeStripeRefundStatus(
			eventType === 'refund.failed' ? 'failed' : refundItem?.status
		);
		const amountCents = toCents(refundItem?.amount, 0);
		const reason = cleanText(refundItem?.reason, 240) || null;
		const failureMessage =
			mappedStatus === 'failed'
				? cleanText(refundItem?.failure_reason || 'Stripe marked refund failed.', 500)
				: null;

		if (!paymentIntentId && !orderId) continue;

		const outcome = await callMerchRefundRpc(supabase, 'reconcile_merch_stripe_refund', {
			p_payment_intent_id: paymentIntentId || null,
			p_stripe_refund_id: stripeRefundId,
			p_order_id: orderId,
			p_merch_refund_id: merchRefundId,
			p_idempotency_key: idempotencyKey,
			p_connected_account_id: connectedAccountId,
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
			continue;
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

	const syntheticCharge =
		options?.charge && typeof options.charge === 'object'
			? {
					...options.charge,
					object: 'charge',
					payment_intent: options.charge.payment_intent || cleanedPaymentIntentId
				}
			: {
					object: 'charge',
					payment_intent: cleanedPaymentIntentId,
					refunds: { object: 'list', data: [], has_more: true }
				};

	return reconcileMerchStripeRefundEvent(
		{
			type: 'charge.refunded',
			account: connectedAccountId,
			data: { object: syntheticCharge }
		},
		{
			fetchImpl: options?.fetchImpl,
			supabase,
			stripeClient: options?.stripeClient,
			emailClaimTtlSeconds: options?.emailClaimTtlSeconds,
			now: options?.now
		}
	);
}
