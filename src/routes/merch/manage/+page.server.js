import { randomUUID } from 'node:crypto';
import { fail } from '@sveltejs/kit';
import { requireAdmin } from '#lib/server/admin';
import {
	createMerchFulfillmentMethod,
	deleteMerchFulfillmentMethod,
	deleteMerchProduct,
	deleteMerchShippingRule,
	deleteMerchVariant,
	disconnectPrintfulForStore,
	getMerchAdminDashboard,
	getMerchStoreBySlug,
	markMerchOrderFulfilled,
	normalizeMerchVariantDrafts,
	refundMerchOrder,
	syncPrintfulCatalogForStore,
	toggleMerchFulfillmentMethod,
	updateMerchFulfillmentMethod,
	updatePrintfulStoreSelection,
	uploadMerchProductImage,
	upsertMerchProduct,
	upsertMerchShippingRule,
	upsertMerchTaxSettings,
	upsertMerchVariant
} from '#lib/server/merch';

const VALID_TABS = new Set(['orders', 'catalog', 'settings']);
const VALID_SECTIONS = new Set(['printful', 'tax', 'fulfillment']);
const VALID_ORDER_STATUSES = new Set([
	'all',
	'pending',
	'paid',
	'processing',
	'fulfilled',
	'canceled',
	'refunded',
	'failed'
]);
const REFUND_KEYS_COOKIE = 'merch_manage_refund_keys';
const MAX_TRACKED_REFUND_KEYS = 30;

/**
 * @param {any} cookies
 * @returns {Record<string, { key: string, baseRefundId: string | null }>}
 */
function readRefundKeyCookie(cookies) {
	if (!cookies || typeof cookies.get !== 'function') return {};
	const raw = cookies.get(REFUND_KEYS_COOKIE);
	if (!raw || typeof raw !== 'string') return {};
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
		/** @type {Record<string, { key: string, baseRefundId: string | null }>} */
		const out = {};
		for (const [orderId, entry] of Object.entries(parsed)) {
			if (!orderId) continue;
			if (typeof entry === 'string' && entry.trim()) {
				out[orderId] = { key: entry.trim().slice(0, 128), baseRefundId: null };
			} else if (entry && typeof entry === 'object' && typeof entry.key === 'string') {
				const key = entry.key.trim().slice(0, 128);
				if (key) {
					out[orderId] = {
						key,
						baseRefundId:
							typeof entry.baseRefundId === 'string' && entry.baseRefundId.trim()
								? entry.baseRefundId.trim().slice(0, 64)
								: null
					};
				}
			}
		}
		return out;
	} catch {
		return {};
	}
}

/**
 * @param {any} cookies
 * @param {URL | undefined} url
 * @param {Record<string, { key: string, baseRefundId: string | null }>} map
 */
function writeRefundKeyCookie(cookies, url, map) {
	if (!cookies || typeof cookies.set !== 'function') return;
	const entries = Object.entries(map).slice(-MAX_TRACKED_REFUND_KEYS);
	cookies.set(REFUND_KEYS_COOKIE, JSON.stringify(Object.fromEntries(entries)), {
		path: '/merch/manage',
		httpOnly: true,
		sameSite: 'lax',
		secure: url?.protocol === 'https:',
		maxAge: 60 * 60 * 24 * 7
	});
}

/**
 * @param {any} record
 * @param {any} order
 */
function formatRecoveredRefundRecord(record, order) {
	const amountCents = Math.max(0, Math.round(Number(record?.amount_cents || 0)));
	const status = String(record?.status || 'pending')
		.trim()
		.toLowerCase();
	const pending = status === 'pending' || !record?.completed_at;
	const wasFullAmountRequest =
		typeof record?.request_fingerprint === 'string' &&
		record.request_fingerprint.startsWith('full:');
	return {
		id: record?.id || null,
		idempotencyKey: record?.idempotency_key || null,
		refundId: record?.stripe_refund_id || null,
		amountCents,
		amountDollars: !wasFullAmountRequest && amountCents > 0 ? (amountCents / 100).toFixed(2) : '',
		reason: record?.reason || '',
		status,
		pending,
		completed: Boolean(record?.completed_at) && status !== 'pending',
		fullyRefunded:
			order?.payment_status === 'refunded' ||
			order?.status === 'refunded' ||
			(Number(order?.total_cents || 0) > 0 &&
				Number(order?.refunded_cents || 0) >= Number(order?.total_cents || 0)),
		errorMessage: record?.error_message || null,
		createdAt: record?.created_at || null,
		completedAt: record?.completed_at || null
	};
}

/**
 * Recovers active or previously-submitted refund keys and results across reloads
 * instead of minting a fresh random UUID on every page load.
 *
 * @param {any[]} orders
 * @param {Record<string, { key: string, baseRefundId: string | null }>} existingCookieMap
 */
export function _resolveOrderRefundIdempotencyState(orders, existingCookieMap) {
	/** @type {Record<string, string>} */
	const refundIdempotencyKeys = {};
	/** @type {Record<string, any>} */
	const recoveredRefunds = {};
	/** @type {Record<string, { key: string, baseRefundId: string | null }>} */
	const nextCookieMap = { ...existingCookieMap };

	for (const order of orders ?? []) {
		if (!order?.id) continue;
		const records = Array.isArray(order.refund_records) ? order.refund_records : [];
		const activeRecord = records.find(
			(record) => record?.idempotency_key && (!record.completed_at || record.status === 'pending')
		);
		if (activeRecord) {
			refundIdempotencyKeys[order.id] = activeRecord.idempotency_key;
			recoveredRefunds[order.id] = formatRecoveredRefundRecord(activeRecord, order);
			nextCookieMap[order.id] = {
				key: activeRecord.idempotency_key,
				baseRefundId: activeRecord.id || null
			};
			continue;
		}

		const cookieEntry = existingCookieMap[order.id];
		if (cookieEntry?.key) {
			const cookieMatchIndex = records.findIndex(
				(record) => record?.idempotency_key === cookieEntry.key
			);
			const latestWithKey = records.find((record) => Boolean(record?.idempotency_key)) || null;

			if (cookieMatchIndex === 0) {
				const matched = records[0];
				refundIdempotencyKeys[order.id] = matched.idempotency_key;
				recoveredRefunds[order.id] = formatRecoveredRefundRecord(matched, order);
				nextCookieMap[order.id] = {
					key: matched.idempotency_key,
					baseRefundId: cookieEntry.baseRefundId ?? null
				};
				continue;
			}

			if (cookieMatchIndex > 0 && latestWithKey) {
				refundIdempotencyKeys[order.id] = latestWithKey.idempotency_key;
				recoveredRefunds[order.id] = formatRecoveredRefundRecord(latestWithKey, order);
				nextCookieMap[order.id] = {
					key: latestWithKey.idempotency_key,
					baseRefundId: records[cookieMatchIndex]?.id || null
				};
				continue;
			}

			if (
				cookieMatchIndex === -1 &&
				latestWithKey?.id &&
				latestWithKey.id !== (cookieEntry.baseRefundId || null)
			) {
				refundIdempotencyKeys[order.id] = latestWithKey.idempotency_key;
				recoveredRefunds[order.id] = formatRecoveredRefundRecord(latestWithKey, order);
				nextCookieMap[order.id] = {
					key: latestWithKey.idempotency_key,
					baseRefundId: cookieEntry.baseRefundId ?? null
				};
				continue;
			}

			refundIdempotencyKeys[order.id] = cookieEntry.key;
			nextCookieMap[order.id] = {
				key: cookieEntry.key,
				baseRefundId: cookieEntry.baseRefundId ?? (records[0]?.id || null)
			};
			continue;
		}

		const freshKey = randomUUID();
		refundIdempotencyKeys[order.id] = freshKey;
		nextCookieMap[order.id] = {
			key: freshKey,
			baseRefundId: records[0]?.id || null
		};
	}

	return { refundIdempotencyKeys, recoveredRefunds, nextCookieMap };
}

/**
 * @param {any} formData
 * @param {string} key
 */
function formValue(formData, key) {
	return formData.get(key)?.toString() ?? '';
}

/**
 * @param {any} formData
 * @param {string} key
 */
function formValues(formData, key) {
	return formData.getAll(key).map((entry) => entry?.toString() ?? '');
}

/**
 * @param {any} formData
 */
function extractInlineVariants(formData) {
	const names = formValues(formData, 'variant_name');
	const sizes = formValues(formData, 'variant_size');
	const colors = formValues(formData, 'variant_color');
	const skus = formValues(formData, 'variant_sku');
	const prices = formValues(formData, 'variant_price_dollars');

	const rowCount = Math.max(names.length, sizes.length, colors.length, skus.length, prices.length);
	/** @type {any[]} */
	const rows = [];
	for (let index = 0; index < rowCount; index += 1) {
		rows.push({
			name: names[index] ?? '',
			size: sizes[index] ?? '',
			color: colors[index] ?? '',
			sku: skus[index] ?? '',
			priceDollars: prices[index] ?? ''
		});
	}
	return rows;
}

export const load = async ({ cookies, url, setHeaders }) => {
	await requireAdmin(cookies);
	if (typeof setHeaders === 'function') {
		setHeaders({ 'cache-control': 'private, no-store' });
	}
	const dashboard = await getMerchAdminDashboard('main');

	const updated = (url.searchParams.get('updated') || '').trim();
	const printfulStatus = (url.searchParams.get('printful') || '').trim();
	const printfulReason = (url.searchParams.get('printful_reason') || '').trim();
	const rawTab = (url.searchParams.get('tab') || '').trim().toLowerCase();
	const rawSection = (url.searchParams.get('section') || '').trim().toLowerCase();
	const rawStatus = (url.searchParams.get('status') || '').trim().toLowerCase();

	const section = VALID_SECTIONS.has(rawSection) ? rawSection : printfulStatus ? 'printful' : '';
	const tab = VALID_TABS.has(rawTab) ? rawTab : section || printfulStatus ? 'settings' : 'orders';
	const status = VALID_ORDER_STATUSES.has(rawStatus) ? rawStatus : 'paid';
	const existingCookieMap = readRefundKeyCookie(cookies);
	const { refundIdempotencyKeys, recoveredRefunds, nextCookieMap } =
		_resolveOrderRefundIdempotencyState(dashboard.orders ?? [], existingCookieMap);
	writeRefundKeyCookie(cookies, url, nextCookieMap);

	return {
		...dashboard,
		refundIdempotencyKeys,
		recoveredRefunds,
		tab,
		section,
		status,
		updated,
		printfulStatus,
		printfulReason
	};
};

export const actions = {
	saveTax: async ({ cookies, request }) => {
		await requireAdmin(cookies);
		const form = await request.formData();
		try {
			await upsertMerchTaxSettings({
				storeId: formValue(form, 'store_id'),
				mode: formValue(form, 'mode'),
				flatRatePercent: formValue(form, 'flat_rate_percent'),
				notes: formValue(form, 'notes')
			});
			return {
				success: true,
				action: 'saveTax',
				updated: 'tax',
				message: 'Tax settings saved.'
			};
		} catch (error) {
			return fail(400, { error: error?.message || 'Failed to save tax settings.' });
		}
	},
	savePrintfulSettings: async ({ cookies, request }) => {
		await requireAdmin(cookies);
		const form = await request.formData();
		try {
			await updatePrintfulStoreSelection({
				storeSlug: 'main',
				printfulStoreId: formValue(form, 'printful_store_id'),
				syncEnabled: formValue(form, 'printful_sync_enabled') === '1'
			});
			return {
				success: true,
				action: 'savePrintfulSettings',
				updated: 'printful',
				message: 'Printful store settings saved.'
			};
		} catch (error) {
			return fail(400, { error: error?.message || 'Failed to save Printful settings.' });
		}
	},
	syncPrintfulCatalog: async ({ cookies, request }) => {
		await requireAdmin(cookies);
		const form = await request.formData();
		try {
			if (formValue(form, 'printful_store_id')) {
				await updatePrintfulStoreSelection({
					storeSlug: 'main',
					printfulStoreId: formValue(form, 'printful_store_id'),
					syncEnabled: formValue(form, 'printful_sync_enabled') === '1'
				});
			}
			await syncPrintfulCatalogForStore({ storeSlug: 'main' });
			return {
				success: true,
				action: 'syncPrintfulCatalog',
				updated: 'printful_sync',
				message: 'Printful catalog synced.'
			};
		} catch (error) {
			return fail(400, { error: error?.message || 'Failed to sync Printful catalog.' });
		}
	},
	createFulfillment: async ({ cookies, request }) => {
		await requireAdmin(cookies);
		const form = await request.formData();
		try {
			await createMerchFulfillmentMethod({
				storeId: formValue(form, 'store_id'),
				name: formValue(form, 'name'),
				methodType: formValue(form, 'method_type'),
				description: formValue(form, 'description'),
				baseFeeDollars: formValue(form, 'base_fee_dollars'),
				requiresAddress: formValue(form, 'requires_address') === '1',
				shippingSpeedLabel: formValue(form, 'shipping_speed_label'),
				rateRuleMode: formValue(form, 'rate_rule_mode')
			});
			return {
				success: true,
				action: 'createFulfillment',
				updated: 'fulfillment',
				message: 'Fulfillment method created.'
			};
		} catch (error) {
			return fail(400, { error: error?.message || 'Failed to create fulfillment method.' });
		}
	},
	saveFulfillment: async ({ cookies, request }) => {
		await requireAdmin(cookies);
		const form = await request.formData();
		const methodId = formValue(form, 'method_id');
		try {
			await updateMerchFulfillmentMethod({
				methodId,
				name: formValue(form, 'name'),
				methodType: formValue(form, 'method_type'),
				description: formValue(form, 'description'),
				baseFeeDollars: formValue(form, 'base_fee_dollars'),
				requiresAddress: formValue(form, 'requires_address') === '1',
				shippingSpeedLabel: formValue(form, 'shipping_speed_label'),
				rateRuleMode: formValue(form, 'rate_rule_mode'),
				isActive: formValue(form, 'is_active') === '1'
			});
			return {
				success: true,
				action: 'saveFulfillment',
				updated: 'fulfillment',
				methodId,
				message: 'Fulfillment method saved.'
			};
		} catch (error) {
			return fail(400, { error: error?.message || 'Failed to update fulfillment method.' });
		}
	},
	toggleFulfillment: async ({ cookies, request }) => {
		await requireAdmin(cookies);
		const form = await request.formData();
		const methodId = formValue(form, 'method_id');
		const nextActive = formValue(form, 'is_active') === '1';
		try {
			await toggleMerchFulfillmentMethod(methodId, nextActive);
			return {
				success: true,
				action: 'toggleFulfillment',
				updated: 'fulfillment',
				methodId,
				isActive: nextActive,
				message: nextActive ? 'Fulfillment method enabled.' : 'Fulfillment method disabled.'
			};
		} catch (error) {
			return fail(400, { error: error?.message || 'Failed to update fulfillment method.' });
		}
	},
	saveShippingRule: async ({ cookies, request }) => {
		await requireAdmin(cookies);
		const form = await request.formData();
		const fulfillmentMethodId = formValue(form, 'fulfillment_method_id');
		try {
			await upsertMerchShippingRule({
				fulfillmentMethodId,
				ruleId: formValue(form, 'rule_id') || null,
				metricType: formValue(form, 'metric_type'),
				minValue: formValue(form, 'min_value'),
				maxValue: formValue(form, 'max_value'),
				rateDollars: formValue(form, 'rate_dollars'),
				sortOrder: formValue(form, 'sort_order')
			});
			return {
				success: true,
				action: 'saveShippingRule',
				updated: 'fulfillment',
				fulfillmentMethodId,
				message: 'Shipping rule saved.'
			};
		} catch (error) {
			return fail(400, { error: error?.message || 'Failed to save shipping rule.' });
		}
	},
	deleteShippingRule: async ({ cookies, request }) => {
		await requireAdmin(cookies);
		const form = await request.formData();
		const ruleId = formValue(form, 'rule_id');
		try {
			await deleteMerchShippingRule(ruleId);
			return {
				success: true,
				action: 'deleteShippingRule',
				updated: 'fulfillment',
				ruleId,
				message: 'Shipping rule deleted.'
			};
		} catch (error) {
			return fail(400, { error: error?.message || 'Failed to delete shipping rule.' });
		}
	},
	deleteFulfillment: async ({ cookies, request }) => {
		await requireAdmin(cookies);
		const form = await request.formData();
		const methodId = formValue(form, 'method_id');
		try {
			await deleteMerchFulfillmentMethod(methodId);
			return {
				success: true,
				action: 'deleteFulfillment',
				updated: 'fulfillment',
				deletedMethodId: methodId,
				message: 'Fulfillment method deleted.'
			};
		} catch (error) {
			return fail(400, { error: error?.message || 'Failed to delete fulfillment method.' });
		}
	},
	saveProduct: async ({ cookies, request }) => {
		const { user } = await requireAdmin(cookies);
		const form = await request.formData();
		const storeId = formValue(form, 'store_id');
		const existingProductId = formValue(form, 'product_id') || null;
		const defaultPartner = formValue(form, 'default_partner');
		const clearImage = formValue(form, 'clear_image') === '1';
		const maybeImageFile = form.get('image_file');
		const imageFile =
			maybeImageFile &&
			typeof maybeImageFile === 'object' &&
			typeof maybeImageFile.arrayBuffer === 'function'
				? maybeImageFile
				: null;
		try {
			const rawVariants = existingProductId ? [] : extractInlineVariants(form);
			// Validate all inline variant rows before uploading images or inserting the product.
			const validatedVariants = normalizeMerchVariantDrafts(rawVariants, {
				defaultPartner
			});

			/** @type {any} */
			let uploadedImageUrl;
			if (/** @type {any} */ (imageFile)?.size > 0) {
				uploadedImageUrl = await uploadMerchProductImage({
					storeId,
					productId: existingProductId,
					file: imageFile
				});
			}

			const saved = await upsertMerchProduct({
				storeId,
				productId: existingProductId,
				name: formValue(form, 'name'),
				description: formValue(form, 'description'),
				imageUrl: uploadedImageUrl,
				clearImage: clearImage && !uploadedImageUrl,
				status: formValue(form, 'status'),
				defaultPartner,
				userId: user?.id || null,
				variants: validatedVariants
			});

			return {
				success: true,
				action: 'saveProduct',
				updated: 'products',
				productId: saved.id,
				coercedToDraft: Boolean(saved.coercedToDraft),
				message: saved.coercedToDraft
					? 'Product saved as draft until at least one active variant is added.'
					: 'Product changes saved.'
			};
		} catch (error) {
			return fail(400, { error: error?.message || 'Failed to save product.' });
		}
	},
	deleteProduct: async ({ cookies, request }) => {
		await requireAdmin(cookies);
		const form = await request.formData();
		const productId = formValue(form, 'product_id');
		try {
			await deleteMerchProduct(productId);
			return {
				success: true,
				action: 'deleteProduct',
				updated: 'products',
				deletedProductId: productId,
				message: 'Product deleted.'
			};
		} catch (error) {
			return fail(400, { error: error?.message || 'Failed to delete product.' });
		}
	},
	saveVariant: async ({ cookies, request }) => {
		await requireAdmin(cookies);
		const form = await request.formData();
		const productId = formValue(form, 'product_id');
		const variantId = formValue(form, 'variant_id') || null;
		try {
			await upsertMerchVariant({
				productId,
				variantId,
				name: formValue(form, 'name'),
				sku: formValue(form, 'sku'),
				size: formValue(form, 'size'),
				color: formValue(form, 'color'),
				priceDollars: formValue(form, 'price_dollars'),
				partnerProvider: formValue(form, 'partner_provider'),
				partnerVariantRef: formValue(form, 'partner_variant_ref'),
				isActive: formValue(form, 'is_active') !== '0'
			});
			return {
				success: true,
				action: 'saveVariant',
				updated: 'variants',
				productId,
				variantId,
				message: 'Variant changes saved.'
			};
		} catch (error) {
			return fail(400, { error: error?.message || 'Failed to save variant.' });
		}
	},
	deleteVariant: async ({ cookies, request }) => {
		await requireAdmin(cookies);
		const form = await request.formData();
		const variantId = formValue(form, 'variant_id');
		try {
			await deleteMerchVariant(variantId);
			return {
				success: true,
				action: 'deleteVariant',
				updated: 'variants',
				deletedVariantId: variantId,
				message: 'Variant deleted.'
			};
		} catch (error) {
			return fail(400, { error: error?.message || 'Failed to delete variant.' });
		}
	},
	disconnectPrintful: async ({ cookies }) => {
		await requireAdmin(cookies);
		try {
			const store = await getMerchStoreBySlug('main');
			await disconnectPrintfulForStore(store.id);
			return {
				success: true,
				action: 'disconnectPrintful',
				printfulStatus: 'disconnected',
				message: 'Printful disconnected.'
			};
		} catch (error) {
			return fail(400, { error: error?.message || 'Failed to disconnect Printful.' });
		}
	},
	markFulfilled: async ({ cookies, request }) => {
		await requireAdmin(cookies);
		const form = await request.formData();
		const orderId = formValue(form, 'order_id');
		try {
			await markMerchOrderFulfilled(orderId);
			return {
				success: true,
				action: 'markFulfilled',
				updated: 'orders',
				orderId,
				message: 'Order marked fulfilled.'
			};
		} catch (error) {
			return fail(400, { error: error?.message || 'Failed to mark order fulfilled.' });
		}
	},
	refundOrder: async ({ cookies, request, fetch, url }) => {
		const { user } = await requireAdmin(cookies);
		const form = await request.formData();
		const orderId = formValue(form, 'order_id');
		const submittedKey = formValue(form, 'idempotency_key').trim().slice(0, 128);
		if (orderId && submittedKey) {
			const cookieMap = readRefundKeyCookie(cookies);
			cookieMap[orderId] = {
				key: submittedKey,
				baseRefundId: cookieMap[orderId]?.baseRefundId ?? null
			};
			writeRefundKeyCookie(cookies, url, cookieMap);
		}
		try {
			const refundResult = await refundMerchOrder({
				orderId,
				amountDollars: formValue(form, 'amount_dollars'),
				reason: formValue(form, 'reason'),
				idempotencyKey: formValue(form, 'idempotency_key'),
				createdByUserId: user?.id || null,
				fetchImpl: fetch
			});
			const isPending = Boolean(refundResult.pending);
			return {
				success: true,
				action: 'refundOrder',
				updated: 'refund',
				orderId,
				refundId: refundResult.refundId,
				amountCents: refundResult.amountCents,
				status: refundResult.status || (isPending ? 'pending' : 'succeeded'),
				pending: isPending,
				fullyRefunded: refundResult.fullyRefunded,
				replayed: Boolean(refundResult.replayed),
				message: refundResult.replayed
					? 'Refund already processed.'
					: isPending
						? 'Refund is pending confirmation from Stripe.'
						: 'Refund submitted.'
			};
		} catch (error) {
			const statusCode = Number(/** @type {any} */ (error)?.status) === 503 ? 503 : 400;
			return fail(statusCode, {
				error: error?.message || 'Failed to process refund.',
				action: 'refundOrder',
				orderId
			});
		}
	}
};
