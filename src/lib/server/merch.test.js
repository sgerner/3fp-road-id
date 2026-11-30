import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseDocument } from 'htmlparser2';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$env/dynamic/private' || specifier === '$env/static/private') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const env = {};'
			};
		}
		if (
			specifier === '$env/static/public' ||
			specifier === '$env/dynamic/public' ||
			specifier === '$app/env/private' ||
			specifier === '$app/env/public'
		) {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const env = {}; export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ""; export const PUBLIC_TURNSTILE_SITE_KEY = "";'
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			const basePath = path.resolve(repoRoot, 'src/lib', specifier.slice(5));
			const candidate = fs.existsSync(`${basePath}.js`) ? `${basePath}.js` : `${basePath}.ts`;
			return nextResolve(pathToFileURL(candidate).href, context);
		}
		if (
			specifier.startsWith('.') &&
			!path.extname(specifier) &&
			context.parentURL?.startsWith('file://') &&
			!context.parentURL.includes('/node_modules/')
		) {
			const parentDir = path.dirname(fileURLToPath(context.parentURL));
			const basePath = path.resolve(parentDir, specifier);
			if (fs.existsSync(`${basePath}.js`)) {
				return nextResolve(pathToFileURL(`${basePath}.js`).href, context);
			}
			if (fs.existsSync(`${basePath}.ts`)) {
				return nextResolve(pathToFileURL(`${basePath}.ts`).href, context);
			}
		}
		return nextResolve(specifier, context);
	}
});

const {
	buildStripeRefundIdempotencyKey,
	canMarkMerchOrderFulfilled,
	canRefundMerchOrder,
	getPublicMerchCatalog,
	markMerchOrderFulfilled,
	normalizeMerchVariantDrafts,
	refundMerchOrder,
	upsertMerchProduct,
	upsertMerchShippingRule
} = await import('./merch.js');

/**
 * @param {Record<string, any[]>} [initialTables]
 * @param {{
 * 	failTableInsert?: string,
 * 	failTableUpdateOnce?: string,
 * 	rejectModernRefundColumns?: boolean,
 * 	rpcErrorCode?: string
 * }} [hooks]
 */
function createMerchSupabaseMock(initialTables = {}, hooks = {}) {
	/** @type {Record<string, any[]>} */
	const state = {
		merch_stores: [
			{
				id: 'store-main',
				slug: 'main',
				name: '3FP Merch',
				recipient_type: 'main',
				group_id: null
			}
		],
		merch_tax_settings: [{ store_id: 'store-main', mode: 'none', flat_rate_bps: 0, notes: '' }],
		donation_accounts: [{ id: 'main', stripe_account_id: 'acct_main', charges_enabled: true }],
		merch_products: [],
		merch_product_variants: [],
		merch_fulfillment_methods: [],
		merch_shipping_rules: [],
		merch_orders: [],
		merch_refunds: [],
		...structuredClone(initialTables)
	};

	let seq = 1;
	const modernRefundColumns = [
		'idempotency_key',
		'caller_supplied_key',
		'request_fingerprint',
		'claimed_at',
		'completed_at',
		'email_sent_at',
		'error_message',
		'updated_at'
	];

	/** @param {any} payload */
	const findRejectedModernColumn = (payload) => {
		if (!hooks.rejectModernRefundColumns || !payload || typeof payload !== 'object') return null;
		const items = Array.isArray(payload) ? payload : [payload];
		for (const item of items) {
			for (const col of modernRefundColumns) {
				if (col in item) return col;
			}
		}
		return null;
	};

	return {
		state,
		...(hooks.rpcErrorCode
			? {
					async rpc(/** @type {string} */ fnName) {
						return {
							data: null,
							error: {
								code: hooks.rpcErrorCode,
								message: `Could not find the function public.${fnName} in the schema cache`
							}
						};
					}
				}
			: {}),
		from(/** @type {string} */ table) {
			/** @type {Array<(row: any) => boolean>} */
			const filters = [];
			/** @type {any} */
			let op = 'select';
			/** @type {any} */
			let writePayload = null;
			let limitCount = Infinity;

			const evaluate = () => {
				const rows = state[table];
				if (!rows) throw new Error(`Unknown mock table: ${table}`);

				if (op === 'insert') {
					if (hooks.failTableInsert === table) {
						return { data: null, error: { message: `Simulated insert error on ${table}` } };
					}
					if (table === 'merch_refunds') {
						const rejectedCol = findRejectedModernColumn(writePayload);
						if (rejectedCol) {
							return {
								data: null,
								error: {
									code: 'PGRST204',
									message: `Could not find the '${rejectedCol}' column of 'merch_refunds' in the schema cache`
								}
							};
						}
					}
					const inputList = Array.isArray(writePayload) ? writePayload : [writePayload];
					for (const entry of inputList) {
						if (entry?.id && rows.some((existing) => existing.id === entry.id)) {
							return {
								data: null,
								error: { code: '23505', message: 'duplicate key value violates unique constraint' }
							};
						}
					}
					const inserted = inputList.map((entry) => {
						const record = {
							id: entry.id || `${table}-${seq++}`,
							created_at: entry.created_at || '2026-11-28T00:00:00.000Z',
							...entry
						};
						rows.push(record);
						return { ...record };
					});
					return { data: Array.isArray(writePayload) ? inserted : inserted[0], error: null };
				}

				const matched = rows.filter((row) => filters.every((fn) => fn(row)));

				if (op === 'update') {
					if (hooks.failTableUpdateOnce === table) {
						hooks.failTableUpdateOnce = undefined;
						return { data: null, error: { message: `Simulated update timeout on ${table}` } };
					}
					if (table === 'merch_refunds') {
						const rejectedCol = findRejectedModernColumn(writePayload);
						if (rejectedCol) {
							return {
								data: null,
								error: {
									code: 'PGRST204',
									message: `Could not find the '${rejectedCol}' column of 'merch_refunds' in the schema cache`
								}
							};
						}
					}
					for (const row of matched) {
						Object.assign(row, writePayload);
					}
					return { data: matched.map((row) => ({ ...row })), error: null };
				}

				if (op === 'delete') {
					state[table] = rows.filter((row) => !filters.every((fn) => fn(row)));
					return { data: matched, error: null };
				}

				const limited = matched.slice(0, limitCount).map((row) => ({ ...row }));
				return { data: limited, error: null };
			};

			const builder = {
				select() {
					return builder;
				},
				insert(/** @type {any} */ payload) {
					op = 'insert';
					writePayload = payload;
					return builder;
				},
				update(/** @type {any} */ payload) {
					op = 'update';
					writePayload = payload;
					return builder;
				},
				delete() {
					op = 'delete';
					return builder;
				},
				eq(/** @type {string} */ column, /** @type {any} */ value) {
					filters.push((row) => row?.[column] === value);
					return builder;
				},
				in(/** @type {string} */ column, /** @type {any[]} */ values) {
					filters.push((row) => values.includes(row?.[column]));
					return builder;
				},
				order() {
					return builder;
				},
				limit(/** @type {number} */ count) {
					limitCount = count;
					return builder;
				},
				async maybeSingle() {
					const res = evaluate();
					if (res.error) return res;
					const list = Array.isArray(res.data) ? res.data : res.data ? [res.data] : [];
					return { data: list[0] ?? null, error: null };
				},
				async single() {
					const res = evaluate();
					if (res.error) return res;
					const item = Array.isArray(res.data) ? res.data[0] : res.data;
					if (!item) return { data: null, error: { message: 'Row not found' } };
					return { data: item, error: null };
				},
				then(/** @type {any} */ onFulfilled, /** @type {any} */ onRejected) {
					return Promise.resolve(evaluate()).then(onFulfilled, onRejected);
				}
			};

			return builder;
		}
	};
}

test('normalizeMerchVariantDrafts validates repeatable rows and skips a single untouched blank row', () => {
	assert.deepEqual(normalizeMerchVariantDrafts([]), []);
	assert.deepEqual(
		normalizeMerchVariantDrafts([{ name: '', size: '', color: '', sku: '', priceDollars: '' }]),
		[]
	);

	const threeSizes = normalizeMerchVariantDrafts([
		{ name: 'Small', size: 'S', color: 'Lemon', sku: 'TEE-S', priceDollars: '28' },
		{ name: 'Medium', size: 'M', color: 'Lemon', sku: 'TEE-M', priceDollars: '28.50' },
		{ name: 'Large', size: 'L', color: 'Lemon', sku: 'TEE-L', priceDollars: '30' }
	]);
	assert.equal(threeSizes.length, 3);
	assert.deepEqual(
		threeSizes.map((v) => ({
			name: v.name,
			price_cents: v.price_cents,
			option_values: v.option_values,
			sort_order: v.sort_order
		})),
		[
			{
				name: 'Small',
				price_cents: 2800,
				option_values: { size: 'S', color: 'Lemon' },
				sort_order: 0
			},
			{
				name: 'Medium',
				price_cents: 2850,
				option_values: { size: 'M', color: 'Lemon' },
				sort_order: 1
			},
			{
				name: 'Large',
				price_cents: 3000,
				option_values: { size: 'L', color: 'Lemon' },
				sort_order: 2
			}
		]
	);

	// Idempotent when saveProduct pre-validates before uploading images and passes result to upsertMerchProduct
	assert.deepEqual(normalizeMerchVariantDrafts(threeSizes), threeSizes);

	assert.throws(
		() =>
			normalizeMerchVariantDrafts([
				{ name: 'Small', size: 'S', priceDollars: '25' },
				{ name: '', size: 'M', priceDollars: '25' }
			]),
		/Variant name is required/
	);

	assert.throws(
		() =>
			normalizeMerchVariantDrafts([
				{ name: 'Small', size: 'S', priceDollars: '25' },
				{ name: 'Medium', size: 'M', priceDollars: '0' }
			]),
		/Variant price must be positive/
	);
});

test('upsertMerchProduct creates a 3-variant active product in 1 call, coerces zero-variant products to draft, and rolls back on invalid/failed variants', async () => {
	const db = createMerchSupabaseMock();

	// 1. Invalid variant row fails BEFORE inserting into merch_products
	await assert.rejects(
		async () =>
			upsertMerchProduct({
				storeId: 'store-main',
				name: 'Broken Jersey',
				status: 'active',
				defaultPartner: 'manual',
				variants: [
					{ name: 'Small', size: 'S', priceDollars: '45' },
					{ name: 'Medium', size: 'M', priceDollars: '-10' }
				],
				supabase: db
			}),
		/Variant price must be positive/
	);
	assert.equal(db.state.merch_products.length, 0);

	// 2. Zero-variant active product is coerced to draft
	const zeroVariantProduct = await upsertMerchProduct({
		storeId: 'store-main',
		name: 'Unpriced Shell Cap',
		status: 'active',
		defaultPartner: 'manual',
		variants: [],
		supabase: db
	});
	assert.equal(zeroVariantProduct.status, 'draft');
	assert.equal(zeroVariantProduct.coercedToDraft, true);
	assert.equal(db.state.merch_products[0].status, 'draft');

	// 3. Existing zero-variant product cannot be flipped to active until an active variant exists
	const updatedZeroVariant = await upsertMerchProduct({
		storeId: 'store-main',
		productId: zeroVariantProduct.id,
		name: 'Unpriced Shell Cap',
		status: 'active',
		defaultPartner: 'manual',
		supabase: db
	});
	assert.equal(updatedZeroVariant.status, 'draft');
	assert.equal(updatedZeroVariant.coercedToDraft, true);

	// 4. Multi-size shirt with 3 inline variants saves as active with all 3 variants
	const multiSizeShirt = await upsertMerchProduct({
		storeId: 'store-main',
		name: '3FP Lane Lines Tee',
		description: 'Hi-vis shop tee',
		status: 'active',
		defaultPartner: 'manual',
		variants: [
			{ name: 'Small', size: 'S', color: 'Lemon', sku: 'LL-S', priceDollars: '26' },
			{ name: 'Medium', size: 'M', color: 'Lemon', sku: 'LL-M', priceDollars: '26' },
			{ name: 'Large', size: 'L', color: 'Lemon', sku: 'LL-L', priceDollars: '28' }
		],
		supabase: db
	});
	assert.equal(multiSizeShirt.status, 'active');
	assert.equal(multiSizeShirt.coercedToDraft, false);
	assert.equal(db.state.merch_product_variants.length, 3);
	assert.deepEqual(
		db.state.merch_product_variants.map((v) => v.price_cents),
		[2600, 2600, 2800]
	);

	// 5. Simulated DB failure during variant insert cleans up newly created product row
	const failingDb = createMerchSupabaseMock({}, { failTableInsert: 'merch_product_variants' });
	await assert.rejects(
		async () =>
			upsertMerchProduct({
				storeId: 'store-main',
				name: 'Rollback Tee',
				status: 'active',
				variants: [{ name: 'One Size', priceDollars: '20' }],
				supabase: failingDb
			}),
		/Simulated insert error/
	);
	assert.equal(failingDb.state.merch_products.length, 0);
});

test('getPublicMerchCatalog omits zero-variant active products and returns priced multi-variant products', async () => {
	const db = createMerchSupabaseMock({
		merch_products: [
			{
				id: 'prod-shell',
				store_id: 'store-main',
				name: 'Legacy Zero Variant Shell',
				slug: 'legacy-zero-variant-shell',
				status: 'active',
				images: []
			},
			{
				id: 'prod-inactive-only',
				store_id: 'store-main',
				name: 'Inactive Variants Only',
				slug: 'inactive-variants-only',
				status: 'active',
				images: []
			},
			{
				id: 'prod-priced',
				store_id: 'store-main',
				name: '3FP Reflective Tee',
				slug: '3fp-reflective-tee',
				status: 'active',
				images: []
			}
		],
		merch_product_variants: [
			{
				id: 'var-disabled',
				product_id: 'prod-inactive-only',
				name: 'Old Stock',
				price_cents: 2500,
				is_active: false,
				sort_order: 0
			},
			{
				id: 'var-live',
				product_id: 'prod-priced',
				name: 'Medium',
				price_cents: 2800,
				is_active: true,
				sort_order: 0
			}
		]
	});

	const catalog = await getPublicMerchCatalog('main', { supabase: db });
	assert.deepEqual(
		catalog.products.map((p) => p.id),
		['prod-priced']
	);
	assert.equal(catalog.products[0].variants[0].price_cents, 2800);
});

test('upsertMerchShippingRule rejects flat metric and flat-mode or non-shipping fulfillment methods', async () => {
	const db = createMerchSupabaseMock({
		merch_fulfillment_methods: [
			{
				id: 'method-flat',
				store_id: 'store-main',
				name: 'USPS Flat Rate',
				method_type: 'shipping',
				rate_rule_mode: 'flat',
				base_fee_cents: 600,
				is_active: true
			},
			{
				id: 'method-pickup',
				store_id: 'store-main',
				name: 'Tempe Pickup',
				method_type: 'pickup',
				rate_rule_mode: 'quantity',
				base_fee_cents: 0,
				is_active: true
			},
			{
				id: 'method-qty',
				store_id: 'store-main',
				name: 'Tiered Shipping',
				method_type: 'shipping',
				rate_rule_mode: 'quantity',
				base_fee_cents: 500,
				is_active: true
			}
		]
	});

	// Rejects metricType: 'flat'
	await assert.rejects(
		async () =>
			upsertMerchShippingRule({
				fulfillmentMethodId: 'method-qty',
				metricType: 'flat',
				minValue: '1',
				maxValue: '5',
				rateDollars: '5',
				supabase: db
			}),
		/quantity or subtotal/
	);

	// Rejects rule when parent method is in flat mode
	await assert.rejects(
		async () =>
			upsertMerchShippingRule({
				fulfillmentMethodId: 'method-flat',
				metricType: 'quantity',
				minValue: '1',
				maxValue: '5',
				rateDollars: '5',
				supabase: db
			}),
		/flat rate mode/
	);

	// Rejects rule when parent method is pickup
	await assert.rejects(
		async () =>
			upsertMerchShippingRule({
				fulfillmentMethodId: 'method-pickup',
				metricType: 'quantity',
				minValue: '1',
				maxValue: '5',
				rateDollars: '5',
				supabase: db
			}),
		/flat rate mode/
	);

	assert.equal(db.state.merch_shipping_rules.length, 0);

	// Accepts quantity rule when parent shipping method uses quantity mode
	await upsertMerchShippingRule({
		fulfillmentMethodId: 'method-qty',
		metricType: 'quantity',
		minValue: '1',
		maxValue: '3',
		rateDollars: '6.50',
		sortOrder: '1',
		supabase: db
	});
	assert.equal(db.state.merch_shipping_rules.length, 1);
	assert.equal(db.state.merch_shipping_rules[0].rate_cents, 650);
});

test('markMerchOrderFulfilled and refundMerchOrder enforce payment, fulfillment, status, and Stripe ID gates', async () => {
	const db = createMerchSupabaseMock({
		merch_orders: [
			{
				id: 'ord-paid-unfulfilled',
				order_number: 'M-100',
				status: 'paid',
				payment_status: 'paid',
				fulfillment_status: 'not_started',
				total_cents: 3200,
				currency: 'usd',
				stripe_payment_intent_id: 'pi_100',
				stripe_connected_account_id: 'acct_main'
			},
			{
				id: 'ord-processing',
				order_number: 'M-101',
				status: 'processing',
				payment_status: 'paid',
				fulfillment_status: 'in_progress',
				total_cents: 2500,
				currency: 'usd',
				stripe_payment_intent_id: null,
				stripe_connected_account_id: null
			},
			{
				id: 'ord-pending-unpaid',
				order_number: 'M-102',
				status: 'pending',
				payment_status: 'unpaid',
				fulfillment_status: 'not_started',
				total_cents: 2500,
				currency: 'usd',
				stripe_payment_intent_id: 'pi_102',
				stripe_connected_account_id: 'acct_main'
			},
			{
				id: 'ord-already-fulfilled',
				order_number: 'M-103',
				status: 'fulfilled',
				payment_status: 'paid',
				fulfillment_status: 'fulfilled',
				total_cents: 2500,
				currency: 'usd',
				stripe_payment_intent_id: 'pi_103',
				stripe_connected_account_id: 'acct_main'
			},
			{
				id: 'ord-refunded',
				order_number: 'M-104',
				status: 'refunded',
				payment_status: 'refunded',
				fulfillment_status: 'not_started',
				total_cents: 2500,
				currency: 'usd',
				stripe_payment_intent_id: 'pi_104',
				stripe_connected_account_id: 'acct_main'
			}
		]
	});

	assert.equal(canMarkMerchOrderFulfilled(db.state.merch_orders[0]), true);
	assert.equal(canMarkMerchOrderFulfilled(db.state.merch_orders[1]), true);
	assert.equal(canMarkMerchOrderFulfilled(db.state.merch_orders[2]), false);
	assert.equal(canMarkMerchOrderFulfilled(db.state.merch_orders[3]), false);
	assert.equal(canMarkMerchOrderFulfilled(db.state.merch_orders[4]), false);

	assert.equal(canRefundMerchOrder(db.state.merch_orders[0]), true);
	assert.equal(canRefundMerchOrder(db.state.merch_orders[1]), false);
	assert.equal(canRefundMerchOrder(db.state.merch_orders[2]), false);
	assert.equal(canRefundMerchOrder(db.state.merch_orders[3]), true);
	assert.equal(canRefundMerchOrder(db.state.merch_orders[4]), false);

	// Rejects unpaid / already-fulfilled / refunded orders in markMerchOrderFulfilled
	for (const ineligibleId of ['ord-pending-unpaid', 'ord-already-fulfilled', 'ord-refunded']) {
		await assert.rejects(
			async () => markMerchOrderFulfilled(ineligibleId, { supabase: db }),
			/Only paid, unfulfilled orders/
		);
	}

	// Marks eligible paid order fulfilled
	await markMerchOrderFulfilled('ord-paid-unfulfilled', { supabase: db });
	assert.equal(db.state.merch_orders[0].status, 'fulfilled');
	assert.equal(db.state.merch_orders[0].fulfillment_status, 'fulfilled');
	assert.equal(canMarkMerchOrderFulfilled(db.state.merch_orders[0]), false);

	// Rejects refund when Stripe IDs are missing or order is unpaid
	await assert.rejects(
		async () => refundMerchOrder({ orderId: 'ord-processing', supabase: db }),
		/missing Stripe payment details/
	);
	await assert.rejects(
		async () => refundMerchOrder({ orderId: 'ord-pending-unpaid', supabase: db }),
		/Only paid orders can be refunded/
	);

	// Refunds paid Stripe order cleanly and passes deterministic Stripe idempotencyKey
	/** @type {Array<{ payload: any, options: any }>} */
	const stripeCalls = [];
	const stripeMock = {
		refunds: {
			async create(/** @type {any} */ payload, /** @type {any} */ options) {
				stripeCalls.push({ payload, options });
				return { id: 're_test_100', amount: payload.amount, status: 'succeeded' };
			}
		}
	};
	const refundRes = await refundMerchOrder({
		orderId: 'ord-paid-unfulfilled',
		amountDollars: '32.00',
		reason: 'requested_by_customer',
		idempotencyKey: 'req-100',
		supabase: db,
		stripeClient: stripeMock
	});
	assert.equal(refundRes.fullyRefunded, true);
	assert.equal(refundRes.replayed, false);
	assert.equal(stripeCalls.length, 1);
	assert.equal(
		stripeCalls[0].options.idempotencyKey,
		buildStripeRefundIdempotencyKey('ord-paid-unfulfilled', 'req-100')
	);
	assert.equal(db.state.merch_orders[0].status, 'refunded');
	assert.equal(db.state.merch_orders[0].payment_status, 'refunded');
});

test('refundMerchOrder recovers idempotently from Stripe network timeouts, local DB write timeouts, and post-completion replays', async () => {
	const hooks = { failTableUpdateOnce: /** @type {string | undefined} */ (undefined) };
	const db = createMerchSupabaseMock(
		{
			merch_orders: [
				{
					id: 'ord-timeout-1',
					order_number: 'M-201',
					status: 'paid',
					payment_status: 'paid',
					fulfillment_status: 'not_started',
					total_cents: 3200,
					currency: 'usd',
					stripe_payment_intent_id: 'pi_201',
					stripe_connected_account_id: 'acct_main'
				},
				{
					id: 'ord-keyless-timeout',
					order_number: 'M-202',
					status: 'paid',
					payment_status: 'paid',
					fulfillment_status: 'not_started',
					total_cents: 2500,
					currency: 'usd',
					stripe_payment_intent_id: 'pi_202',
					stripe_connected_account_id: 'acct_main'
				}
			]
		},
		hooks
	);

	// Idempotent Stripe simulator: records accepted refunds by idempotencyKey even if the HTTP response drops.
	/** @type {Map<string, { id: string, amount: number, status: string, payload: any }>} */
	const stripeAcceptedByKey = new Map();
	let stripeSeq = 1;
	let dropNextStripeResponse = true;
	let totalUniqueStripeRefunds = 0;

	const stripeMock = {
		refunds: {
			async create(/** @type {any} */ payload, /** @type {any} */ options) {
				assert.ok(options?.idempotencyKey, 'Expected Stripe idempotencyKey on refunds.create');
				const existing = stripeAcceptedByKey.get(options.idempotencyKey);
				if (existing) {
					assert.equal(existing.payload.amount, payload.amount);
					return { id: existing.id, amount: existing.amount, status: existing.status };
				}
				const created = {
					id: `re_idem_${stripeSeq++}`,
					amount: payload.amount,
					status: 'succeeded',
					payload
				};
				stripeAcceptedByKey.set(options.idempotencyKey, created);
				totalUniqueStripeRefunds += 1;
				if (dropNextStripeResponse) {
					dropNextStripeResponse = false;
					throw new Error('Stripe network response timed out');
				}
				return { id: created.id, amount: created.amount, status: created.status };
			}
		}
	};

	// 1. Stripe accepts $12.00 partial refund, but response times out before local finalize.
	await assert.rejects(
		async () =>
			refundMerchOrder({
				orderId: 'ord-timeout-1',
				amountDollars: '12.00',
				reason: 'requested_by_customer',
				idempotencyKey: 'partial-key-1',
				supabase: db,
				stripeClient: stripeMock
			}),
		/Stripe network response timed out/
	);
	assert.equal(totalUniqueStripeRefunds, 1);
	assert.equal(db.state.merch_refunds.length, 1);
	assert.equal(db.state.merch_refunds[0].status, 'pending');
	assert.equal(db.state.merch_refunds[0].completed_at, null);
	assert.equal(db.state.merch_refunds[0].claimed_at, null);

	// Retry with the same idempotencyKey reclaims the durable pending row and replays without duplicate Stripe refund.
	const recoveredPartial = await refundMerchOrder({
		orderId: 'ord-timeout-1',
		amountDollars: '12.00',
		reason: 'requested_by_customer',
		idempotencyKey: 'partial-key-1',
		supabase: db,
		stripeClient: stripeMock
	});
	assert.equal(totalUniqueStripeRefunds, 1);
	assert.equal(recoveredPartial.refundId, 're_idem_1');
	assert.equal(recoveredPartial.amountCents, 1200);
	assert.equal(recoveredPartial.fullyRefunded, false);
	assert.equal(recoveredPartial.replayed, false);
	assert.equal(db.state.merch_orders[0].payment_status, 'paid');

	// Replaying the completed partial refund returns replayed: true without calling Stripe again.
	const replayedPartial = await refundMerchOrder({
		orderId: 'ord-timeout-1',
		amountDollars: '12.00',
		reason: 'requested_by_customer',
		idempotencyKey: 'partial-key-1',
		supabase: db,
		stripeClient: stripeMock
	});
	assert.equal(replayedPartial.replayed, true);
	assert.equal(replayedPartial.refundId, 're_idem_1');
	assert.equal(totalUniqueStripeRefunds, 1);

	// Reusing the same idempotencyKey with different parameters rejects cleanly.
	await assert.rejects(
		async () =>
			refundMerchOrder({
				orderId: 'ord-timeout-1',
				amountDollars: '15.00',
				reason: 'requested_by_customer',
				idempotencyKey: 'partial-key-1',
				supabase: db,
				stripeClient: stripeMock
			}),
		/different refund parameters/
	);

	// 2. Stripe accepts remaining $20.00 refund, then local merch_orders update times out.
	hooks.failTableUpdateOnce = 'merch_orders';
	await assert.rejects(
		async () =>
			refundMerchOrder({
				orderId: 'ord-timeout-1',
				amountDollars: '20.00',
				reason: 'duplicate',
				idempotencyKey: 'partial-key-2',
				supabase: db,
				stripeClient: stripeMock
			}),
		/Simulated update timeout on merch_orders/
	);
	assert.equal(totalUniqueStripeRefunds, 2);

	// Retry completes local state without creating a 3rd Stripe refund, transitioning order to refunded.
	const recoveredRemaining = await refundMerchOrder({
		orderId: 'ord-timeout-1',
		amountDollars: '20.00',
		reason: 'duplicate',
		idempotencyKey: 'partial-key-2',
		supabase: db,
		stripeClient: stripeMock
	});
	assert.equal(totalUniqueStripeRefunds, 2);
	assert.equal(recoveredRemaining.refundId, 're_idem_2');
	assert.equal(recoveredRemaining.fullyRefunded, true);
	assert.equal(db.state.merch_orders[0].status, 'refunded');
	assert.equal(db.state.merch_orders[0].payment_status, 'refunded');

	// Replaying the completed full refund still succeeds idempotently even after payment_status is 'refunded'.
	const replayedFull = await refundMerchOrder({
		orderId: 'ord-timeout-1',
		amountDollars: '20.00',
		reason: 'duplicate',
		idempotencyKey: 'partial-key-2',
		supabase: db,
		stripeClient: stripeMock
	});
	assert.equal(replayedFull.replayed, true);
	assert.equal(replayedFull.fullyRefunded, true);
	assert.equal(totalUniqueStripeRefunds, 2);

	// 3. Keyless caller timeout + retry also reclaims the durable in-flight row and reuses its Stripe idempotencyKey.
	dropNextStripeResponse = true;
	await assert.rejects(
		async () =>
			refundMerchOrder({
				orderId: 'ord-keyless-timeout',
				amountDollars: '10.00',
				reason: 'requested_by_customer',
				supabase: db,
				stripeClient: stripeMock
			}),
		/Stripe network response timed out/
	);
	assert.equal(totalUniqueStripeRefunds, 3);

	const recoveredKeyless = await refundMerchOrder({
		orderId: 'ord-keyless-timeout',
		amountDollars: '10.00',
		reason: 'requested_by_customer',
		supabase: db,
		stripeClient: stripeMock
	});
	assert.equal(totalUniqueStripeRefunds, 3);
	assert.equal(recoveredKeyless.refundId, 're_idem_3');
	assert.equal(recoveredKeyless.amountCents, 1000);
	assert.equal(recoveredKeyless.fullyRefunded, false);
});

test('refundMerchOrder prevents concurrent partial-refund races, duplicate in-flight claims, and lost order updates', async () => {
	const db = createMerchSupabaseMock({
		merch_orders: [
			{
				id: 'ord-race-over',
				order_number: 'M-301',
				status: 'paid',
				payment_status: 'paid',
				fulfillment_status: 'not_started',
				total_cents: 3200,
				currency: 'usd',
				stripe_payment_intent_id: 'pi_301',
				stripe_connected_account_id: 'acct_main'
			},
			{
				id: 'ord-race-dup',
				order_number: 'M-302',
				status: 'paid',
				payment_status: 'paid',
				fulfillment_status: 'not_started',
				total_cents: 3200,
				currency: 'usd',
				stripe_payment_intent_id: 'pi_302',
				stripe_connected_account_id: 'acct_main'
			},
			{
				id: 'ord-race-split',
				order_number: 'M-303',
				status: 'fulfilled',
				payment_status: 'paid',
				fulfillment_status: 'fulfilled',
				total_cents: 3200,
				currency: 'usd',
				stripe_payment_intent_id: 'pi_303',
				stripe_connected_account_id: 'acct_main'
			}
		]
	});

	let stripeCount = 0;
	/** @type {string[]} */
	const observedIdempotencyKeys = [];
	const asyncStripeMock = {
		refunds: {
			async create(/** @type {any} */ payload, /** @type {any} */ options) {
				observedIdempotencyKeys.push(options?.idempotencyKey || '');
				const currentSeq = ++stripeCount;
				await new Promise((resolve) => setTimeout(resolve, currentSeq % 2 === 0 ? 5 : 20));
				return { id: `re_conc_${currentSeq}`, amount: payload.amount, status: 'succeeded' };
			}
		}
	};

	// A. Concurrent over-limit partial refunds ($20 + $20 on $32 order): exactly 1 wins, 1 rejects.
	const overResults = await Promise.allSettled([
		refundMerchOrder({
			orderId: 'ord-race-over',
			amountDollars: '20.00',
			idempotencyKey: 'over-a',
			supabase: db,
			stripeClient: asyncStripeMock
		}),
		refundMerchOrder({
			orderId: 'ord-race-over',
			amountDollars: '20.00',
			idempotencyKey: 'over-b',
			supabase: db,
			stripeClient: asyncStripeMock
		})
	]);
	const overFulfilled = overResults.filter((r) => r.status === 'fulfilled');
	const overRejected = overResults.filter((r) => r.status === 'rejected');
	assert.equal(overFulfilled.length, 1);
	assert.equal(overRejected.length, 1);
	assert.match(
		String(/** @type {any} */ (overRejected[0]).reason?.message),
		/exceeds remaining refundable balance/
	);
	assert.equal(stripeCount, 1);
	assert.equal(db.state.merch_orders[0].payment_status, 'paid');

	// B. Concurrent keyless partial refunds ($10 + $10 without idempotencyKey): 1 winner, 1 blocked in-flight.
	const dupResults = await Promise.allSettled([
		refundMerchOrder({
			orderId: 'ord-race-dup',
			amountDollars: '10.00',
			supabase: db,
			stripeClient: asyncStripeMock
		}),
		refundMerchOrder({
			orderId: 'ord-race-dup',
			amountDollars: '10.00',
			supabase: db,
			stripeClient: asyncStripeMock
		})
	]);
	assert.equal(dupResults.filter((r) => r.status === 'fulfilled').length, 1);
	assert.equal(dupResults.filter((r) => r.status === 'rejected').length, 1);
	assert.match(
		String(/** @type {any} */ (dupResults.find((r) => r.status === 'rejected'))?.reason?.message),
		/already in progress/
	);
	assert.equal(stripeCount, 2);

	// C. Concurrent distinct-key partial refunds ($20 + $12 = $32) complete with distinct keys and no lost order status update.
	const splitResults = await Promise.all([
		refundMerchOrder({
			orderId: 'ord-race-split',
			amountDollars: '20.00',
			idempotencyKey: 'split-20',
			supabase: db,
			stripeClient: asyncStripeMock
		}),
		refundMerchOrder({
			orderId: 'ord-race-split',
			amountDollars: '12.00',
			idempotencyKey: 'split-12',
			supabase: db,
			stripeClient: asyncStripeMock
		})
	]);
	assert.equal(stripeCount, 4);
	assert.equal(
		splitResults.some((r) => r.fullyRefunded === true),
		true
	);
	assert.equal(db.state.merch_orders[2].status, 'refunded');
	assert.equal(db.state.merch_orders[2].payment_status, 'refunded');
	assert.equal(new Set(observedIdempotencyKeys).size, 4);
});

test('refundMerchOrder pre-migration fallback handles PGRST202/PGRST204 while preserving idempotent timeout replay and concurrent caps', async () => {
	const db = createMerchSupabaseMock(
		{
			merch_orders: [
				{
					id: 'ord-premig',
					order_number: 'M-401',
					status: 'paid',
					payment_status: 'paid',
					fulfillment_status: 'not_started',
					total_cents: 3000,
					currency: 'usd',
					stripe_payment_intent_id: 'pi_401',
					stripe_connected_account_id: 'acct_main'
				}
			]
		},
		{
			rpcErrorCode: 'PGRST202',
			rejectModernRefundColumns: true
		}
	);

	/** @type {Map<string, { id: string, amount: number, status: string }>} */
	const accepted = new Map();
	let dropFirst = true;
	const stripeMock = {
		refunds: {
			async create(/** @type {any} */ payload, /** @type {any} */ options) {
				const prior = accepted.get(options.idempotencyKey);
				if (prior) return prior;
				const created = {
					id: `re_leg_${accepted.size + 1}`,
					amount: payload.amount,
					status: 'succeeded'
				};
				accepted.set(options.idempotencyKey, created);
				if (dropFirst) {
					dropFirst = false;
					throw new Error('Timeout before response');
				}
				return created;
			}
		}
	};

	await assert.rejects(
		async () =>
			refundMerchOrder({
				orderId: 'ord-premig',
				amountDollars: '18.00',
				idempotencyKey: 'leg-key-1',
				supabase: db,
				stripeClient: stripeMock
			}),
		/Timeout before response/
	);
	assert.equal(accepted.size, 1);

	const recovered = await refundMerchOrder({
		orderId: 'ord-premig',
		amountDollars: '18.00',
		idempotencyKey: 'leg-key-1',
		supabase: db,
		stripeClient: stripeMock
	});
	assert.equal(accepted.size, 1);
	assert.equal(recovered.refundId, 're_leg_1');
	assert.equal(recovered.fullyRefunded, false);

	await assert.rejects(
		async () =>
			refundMerchOrder({
				orderId: 'ord-premig',
				amountDollars: '18.00',
				idempotencyKey: 'leg-key-2',
				supabase: db,
				stripeClient: stripeMock
			}),
		/exceeds remaining refundable balance/
	);
});

test('/merch/manage server actions and Svelte template enforce ActionData, use:enhance, standalone fulfillment forms, native dialog, and Lane Lines rules', () => {
	const serverSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/merch/manage/+page.server.js'),
		'utf8'
	);
	const pageSource = fs.readFileSync(
		path.join(repoRoot, 'src/routes/merch/manage/+page.svelte'),
		'utf8'
	);

	// All 16 actions return structured ActionData with zero redirect(303) calls and preserve requireAdmin
	assert.doesNotMatch(serverSource, /\bredirect\s*\(/);
	const requireAdminCalls = serverSource.match(/\brequireAdmin\s*\(/g) ?? [];
	assert.equal(
		requireAdminCalls.length,
		17,
		'Expected requireAdmin on load + all 16 actions in /merch/manage/+page.server.js'
	);
	assert.match(serverSource, /isActive:\s*formValue\(form,\s*'is_active'\)\s*===\s*'1'/);
	for (const param of ['tab', 'section', 'status', 'printful']) {
		assert.match(serverSource, new RegExp(`searchParams\\.get\\('${param}'\\)`));
	}

	// Every <form> in +page.svelte attaches use:enhance and avoids nested duplicate is_active buttons
	const doc = parseDocument(pageSource, { lowerCaseTags: false, lowerCaseAttributeNames: false });
	/** @type {any[]} */
	const forms = [];
	/** @param {any} node */
	function walk(node) {
		if (!node) return;
		if (node.type === 'tag' && node.name === 'form') forms.push(node);
		for (const child of node.children ?? []) walk(child);
	}
	walk(doc);

	assert.ok(
		forms.length >= 16,
		`Expected at least 16 forms in +page.svelte, found ${forms.length}`
	);
	for (const formNode of forms) {
		const hasEnhance = Object.keys(formNode.attribs ?? {}).some((attr) =>
			attr.startsWith('use:enhance')
		);
		assert.ok(
			hasEnhance,
			`Expected form action="${formNode.attribs?.action}" to include use:enhance`
		);
	}

	assert.doesNotMatch(pageSource, /formaction="\?\/toggleFulfillment"/);
	assert.doesNotMatch(pageSource, /formaction="\?\/deleteFulfillment"/);
	assert.match(serverSource, /idempotencyKey:\s*formValue\(form,\s*'idempotency_key'\)/);
	assert.match(pageSource, /name="idempotency_key"/);
	assert.match(pageSource, /<dialog\b/);
	assert.match(pageSource, /\.showModal\(\)/);
	assert.match(pageSource, /<AdminHero\b/);
	assert.match(pageSource, /<AdminNotice\b/);
	assert.doesNotMatch(pageSource, /\brounded-/);
	assert.doesNotMatch(pageSource, /(?<!motion-safe:)animate-spin/);
	assert.match(pageSource, /--color-error-contrast-500:\s*var\(--color-surface-950\)/);
});
