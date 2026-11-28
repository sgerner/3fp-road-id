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
 * @param {{ failTableInsert?: string }} [hooks]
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

	return {
		state,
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
					const inputList = Array.isArray(writePayload) ? writePayload : [writePayload];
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

	// Refunds paid Stripe order cleanly
	const stripeMock = {
		refunds: {
			async create(/** @type {any} */ payload) {
				return { id: 're_test_100', amount: payload.amount, status: 'succeeded' };
			}
		}
	};
	const refundRes = await refundMerchOrder({
		orderId: 'ord-paid-unfulfilled',
		amountDollars: '32.00',
		reason: 'requested_by_customer',
		supabase: db,
		stripeClient: stripeMock
	});
	assert.equal(refundRes.fullyRefunded, true);
	assert.equal(db.state.merch_orders[0].status, 'refunded');
	assert.equal(db.state.merch_orders[0].payment_status, 'refunded');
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
	assert.match(pageSource, /<dialog\b/);
	assert.match(pageSource, /\.showModal\(\)/);
	assert.match(pageSource, /<AdminHero\b/);
	assert.match(pageSource, /<AdminNotice\b/);
	assert.doesNotMatch(pageSource, /\brounded-/);
	assert.doesNotMatch(pageSource, /(?<!motion-safe:)animate-spin/);
	assert.match(pageSource, /--color-error-contrast-500:\s*var\(--color-surface-950\)/);
});
