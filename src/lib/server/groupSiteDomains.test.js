import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Stripe from 'stripe';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';

const authMockModuleUrl =
	'data:text/javascript,' +
	encodeURIComponent(`
let currentAuth = { ok: false, status: 401, error: 'Authentication required.' };
export function __setMockGroupSiteAuth(next) {
	currentAuth = next;
}
export async function requireGroupSiteManager() {
	return typeof currentAuth === 'function' ? await currentAuth() : currentAuth;
}
`);

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (
			specifier === '$app/env/private' ||
			specifier === '$app/env/public' ||
			specifier === '$env/dynamic/private' ||
			specifier === '$env/dynamic/public'
		) {
			return {
				shortCircuit: true,
				url:
					'data:text/javascript,' +
					encodeURIComponent(
						'export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = "publishable-placeholder"; export const PUBLIC_TURNSTILE_SITE_KEY = ""; export const env = {};'
					)
			};
		}
		if (specifier === '$app/navigation') {
			return {
				shortCircuit: true,
				url:
					'data:text/javascript,' +
					encodeURIComponent(
						'export const goto = async () => {}; export const refreshAll = async () => {};'
					)
			};
		}
		if (specifier === '#lib/server/groupSiteAuth') {
			return {
				shortCircuit: true,
				url: authMockModuleUrl
			};
		}
		if (specifier.startsWith('#lib/') && !path.extname(specifier)) {
			const basePath = path.resolve('src/lib', specifier.slice(5));
			const candidates = [`${basePath}.js`, `${basePath}.ts`, `${basePath}.svelte`];
			const targetPath =
				candidates.find((candidate) => fs.existsSync(candidate)) || `${basePath}.js`;
			return nextResolve(pathToFileURL(targetPath).href, context);
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url.endsWith('.svelte')) {
			const filename = fileURLToPath(url);
			const source = fs.readFileSync(filename, 'utf8');
			const compiled = compile(source, { generate: 'server', filename });
			return { format: 'module', shortCircuit: true, source: compiled.js.code };
		}
		return nextLoad(url, context);
	}
});

const { __setMockGroupSiteAuth } = await import(authMockModuleUrl);
const {
	deriveDomainReturnBanner,
	describeDomainOrder,
	filterVisibleDomainOrders,
	parseDomainReturnParams,
	stripDomainReturnQueryParams,
	validateDomainContactInformation
} = await import('#lib/groups/domainOrderStatus.js');
const { buildPresenceRedirectFromSite } = await import('#lib/groups/presenceStudio.js');
const {
	DOMAIN_REGISTRATION_CLAIM_LEASE_MS,
	attachExistingDomainToGroup,
	createDomainBillingPortalSession,
	createDomainCheckoutForGroup,
	createDomainPaymentIntentForGroup,
	finalizeDomainOrderByCheckoutSessionId,
	finalizeDomainOrderByPaymentIntentId,
	isStaleDomainRegistrationClaim,
	reconcileDomainPaymentReturn,
	reconcileRegistrarDomainState,
	recoverOrRefundDomainOrder,
	recoverStaleDomainOrders,
	setDomainAutoRenewForGroup,
	verifyAttachedDomainForGroup
} = await import('./groupSiteDomains.js');
const { POST: postCreateDomainCheckout } =
	await import('../../routes/api/groups/[slug]/domains/checkout/+server.js');
const { POST: postFinalizePaymentIntent } =
	await import('../../routes/api/groups/[slug]/domains/finalize-payment-intent/+server.js');
const { POST: postRecoverDomainOrder } =
	await import('../../routes/api/groups/[slug]/domains/orders/[orderId]/recover/+server.js');
const { POST: postVerifyDomain } =
	await import('../../routes/api/groups/[slug]/domains/[domain]/verify/+server.js');
const { PATCH: patchDomainRenewal } =
	await import('../../routes/api/groups/[slug]/domains/[domain]/renewal/+server.js');
const { POST: postBillingPortal } =
	await import('../../routes/api/groups/[slug]/domains/[domain]/billing-portal/+server.js');
const { default: DomainPurchasePanel } =
	await import('#lib/components/groups/DomainPurchasePanel.svelte');
const { default: GroupSiteDomainManager } =
	await import('#lib/components/groups/GroupSiteDomainManager.svelte');

const validContact = {
	firstName: 'Maya',
	lastName: 'Reyes',
	email: 'maya@desertspokes.org',
	phone: '+1 (480) 555-0199',
	address1: '412 Mill Ave',
	address2: 'Suite 4',
	city: 'Tempe',
	state: 'AZ',
	zip: '85281',
	country: 'us',
	companyName: 'Desert Spokes Collective'
};

/**
 * In-memory Supabase stub supporting select/insert/update/upsert/delete with atomic filters.
 * @param {Record<string, any[]>} [initialTables]
 * @param {{ onBeforeMutation?: (info: { tableName: string, mode: string, payload: any, filters: any[] }) => Error | null | undefined }} [options]
 * @returns {any}
 */
function createDomainSupabaseStub(initialTables = {}, options = {}) {
	/** @type {Record<string, any[]>} */
	const tables = {
		donation_accounts: [
			{
				id: 'main',
				stripe_account_id: 'acct_connected_main',
				charges_enabled: true
			}
		],
		group_site_domains: [],
		group_site_domain_orders: [],
		group_site_domain_events: [],
		...Object.fromEntries(
			Object.entries(initialTables).map(([name, rows]) => [
				name,
				Array.isArray(rows) ? rows.map((row) => ({ ...row })) : []
			])
		)
	};
	let autoId = 1;

	return {
		tables,
		from(tableName) {
			if (!tables[tableName]) tables[tableName] = [];
			/** @type {Array<{ type: string, column: string, value: any, operator?: string }>} */
			const filters = [];
			/** @type {{ column: string, ascending: boolean } | null} */
			let orderSpec = null;
			/** @type {number | null} */
			let limitCount = null;
			/** @type {'select' | 'insert' | 'update' | 'upsert' | 'delete'} */
			let mode = 'select';
			/** @type {any} */
			let mutationPayload = null;
			/** @type {string} */
			let upsertConflictKey = 'id';
			/** @type {any[] | null} */
			let executedRows = null;

			const matchesFilters = (/** @type {Record<string, any>} */ row) =>
				filters.every((filter) => {
					if (filter.type === 'eq') return row?.[filter.column] === filter.value;
					if (filter.type === 'is') {
						if (filter.value === null) {
							return row?.[filter.column] === null || row?.[filter.column] === undefined;
						}
						return row?.[filter.column] === filter.value;
					}
					if (filter.type === 'not') {
						if (filter.operator === 'is' && filter.value === null) {
							return row?.[filter.column] !== null && row?.[filter.column] !== undefined;
						}
						return row?.[filter.column] !== filter.value;
					}
					if (filter.type === 'in') return filter.value.includes(row?.[filter.column]);
					if (filter.type === 'lte') {
						const rowVal = row?.[filter.column];
						if (rowVal === null || rowVal === undefined || rowVal === '') return false;
						const rowDate = Date.parse(String(rowVal));
						const targetDate = Date.parse(String(filter.value || ''));
						if (Number.isFinite(rowDate) && Number.isFinite(targetDate)) {
							return rowDate <= targetDate;
						}
						return String(rowVal) <= String(filter.value || '');
					}
					return true;
				});

			/** @type {Error | null} */
			let simulatedError = null;

			const runOperation = () => {
				if (executedRows !== null || simulatedError !== null) return executedRows || [];
				if (mode !== 'select' && typeof options.onBeforeMutation === 'function') {
					const maybeError = options.onBeforeMutation({
						tableName,
						mode,
						payload: mutationPayload,
						filters
					});
					if (maybeError) {
						simulatedError = maybeError;
						executedRows = [];
						return executedRows;
					}
				}
				const list = tables[tableName];

				if (mode === 'insert') {
					const items = Array.isArray(mutationPayload) ? mutationPayload : [mutationPayload];
					const inserted = items.map((item) => {
						const row = {
							id: item?.id || `${tableName}-${autoId++}`,
							created_at: item?.created_at || new Date().toISOString(),
							...item
						};
						list.push(row);
						return { ...row };
					});
					executedRows = inserted;
					return executedRows;
				}

				if (mode === 'upsert') {
					const items = Array.isArray(mutationPayload) ? mutationPayload : [mutationPayload];
					const upserted = items.map((item) => {
						const existingIndex = list.findIndex(
							(candidate) =>
								item?.[upsertConflictKey] !== undefined &&
								candidate?.[upsertConflictKey] === item?.[upsertConflictKey]
						);
						if (existingIndex >= 0) {
							const updated = { ...list[existingIndex], ...item };
							list[existingIndex] = updated;
							return { ...updated };
						}
						const created = {
							id: item?.id || `${tableName}-${autoId++}`,
							created_at: item?.created_at || new Date().toISOString(),
							...item
						};
						list.push(created);
						return { ...created };
					});
					executedRows = upserted;
					return executedRows;
				}

				if (mode === 'update') {
					/** @type {any[]} */
					const updatedRows = [];
					for (let index = 0; index < list.length; index += 1) {
						if (matchesFilters(list[index])) {
							list[index] = { ...list[index], ...mutationPayload };
							updatedRows.push({ ...list[index] });
						}
					}
					executedRows = updatedRows;
					return executedRows;
				}

				if (mode === 'delete') {
					/** @type {any[]} */
					const deletedRows = [];
					for (let index = list.length - 1; index >= 0; index -= 1) {
						if (matchesFilters(list[index])) {
							const [removed] = list.splice(index, 1);
							deletedRows.push(removed);
						}
					}
					executedRows = deletedRows;
					return executedRows;
				}

				let rows = list.filter(matchesFilters).map((row) => ({ ...row }));
				if (orderSpec) {
					const { column, ascending } = orderSpec;
					rows.sort((a, b) => {
						const left = String(a?.[column] ?? '');
						const right = String(b?.[column] ?? '');
						return ascending ? left.localeCompare(right) : right.localeCompare(left);
					});
				}
				if (limitCount !== null) {
					rows = rows.slice(0, limitCount);
				}
				executedRows = rows;
				return executedRows;
			};

			const builder = {
				select() {
					return builder;
				},
				insert(payload) {
					mode = 'insert';
					mutationPayload = payload;
					return builder;
				},
				update(payload) {
					mode = 'update';
					mutationPayload = payload;
					return builder;
				},
				upsert(payload, options = {}) {
					mode = 'upsert';
					mutationPayload = payload;
					upsertConflictKey = options.onConflict || 'id';
					return builder;
				},
				delete() {
					mode = 'delete';
					return builder;
				},
				eq(column, value) {
					filters.push({ type: 'eq', column, value });
					return builder;
				},
				is(column, value) {
					filters.push({ type: 'is', column, value });
					return builder;
				},
				not(column, operator, value) {
					filters.push({ type: 'not', column, operator, value });
					return builder;
				},
				in(column, value) {
					filters.push({ type: 'in', column, value });
					return builder;
				},
				lte(column, value) {
					filters.push({ type: 'lte', column, value });
					return builder;
				},
				order(column, orderOptions = {}) {
					orderSpec = { column, ascending: orderOptions.ascending !== false };
					return builder;
				},
				limit(count) {
					limitCount = count;
					return builder;
				},
				maybeSingle() {
					const rows = runOperation();
					if (simulatedError) {
						return Promise.resolve({ data: null, error: simulatedError });
					}
					return Promise.resolve({ data: rows[0] ?? null, error: null });
				},
				single() {
					const rows = runOperation();
					if (simulatedError) {
						return Promise.resolve({ data: null, error: simulatedError });
					}
					if (!rows[0]) {
						return Promise.resolve({ data: null, error: new Error('Row not found.') });
					}
					return Promise.resolve({ data: rows[0], error: null });
				},
				then(onFulfilled, onRejected) {
					const rows = runOperation();
					return Promise.resolve({
						data: simulatedError ? null : rows,
						error: simulatedError
					}).then(onFulfilled, onRejected);
				}
			};
			return builder;
		}
	};
}

test('domainOrderStatus helpers validate registrar contacts, parse return params, and filter visible orders', () => {
	const invalidMissing = validateDomainContactInformation({ ...validContact, firstName: '' });
	assert.equal(invalidMissing.ok, false);
	if (!invalidMissing.ok) {
		assert.match(invalidMissing.error, /First name is required/);
	}

	const invalidPhone = validateDomainContactInformation({ ...validContact, phone: '123' });
	assert.equal(invalidPhone.ok, false);

	const validResult = validateDomainContactInformation(validContact);
	assert.equal(validResult.ok, true);
	assert.equal(validResult.value.country, 'US');
	assert.equal(validResult.value.email, 'maya@desertspokes.org');

	const returnUrl =
		'https://3fp.org/groups/desert-spokes/manage/presence?view=address&domain_payment=return&payment_intent=pi_123&payment_intent_client_secret=test&redirect_status=succeeded';
	const parsed = parseDomainReturnParams(returnUrl);
	assert.equal(parsed.hasDomainReturn, true);
	assert.equal(parsed.domainPayment, 'return');
	assert.equal(parsed.paymentIntentId, 'pi_123');
	assert.equal(parsed.redirectStatus, 'succeeded');

	const strippedUrl = stripDomainReturnQueryParams(returnUrl);
	assert.equal(
		`${strippedUrl.pathname}${strippedUrl.search}`,
		'/groups/desert-spokes/manage/presence?view=address'
	);
	assert.equal(
		buildPresenceRedirectFromSite(
			'desert-spokes',
			'?domain_payment=return&payment_intent=pi_123&redirect_status=succeeded'
		),
		'/groups/desert-spokes/manage/presence?domain_payment=return&payment_intent=pi_123&redirect_status=succeeded&view=address'
	);

	const orders = [
		{ id: 'ord-pending', requested_domain: 'pending.bike', status: 'checkout_pending' },
		{ id: 'ord-registering', requested_domain: 'rolling.bike', status: 'registering' },
		{
			id: 'ord-failed',
			requested_domain: 'taken.bike',
			status: 'failed',
			last_error: 'Registrar rejected postal code.'
		},
		{ id: 'ord-registered', requested_domain: 'desertspokes.bike', status: 'registered' }
	];
	const visible = filterVisibleDomainOrders(orders);
	assert.deepEqual(
		visible.map((entry) => entry.id),
		['ord-registering', 'ord-failed', 'ord-registered']
	);
	const failedDesc = describeDomainOrder(orders[2]);
	assert.equal(failedDesc.tone, 'error');
	assert.equal(failedDesc.lastError, 'Registrar rejected postal code.');

	const banner = deriveDomainReturnBanner({
		finalizeResult: {
			ok: false,
			matched: true,
			reason: 'registration_failed',
			domain: 'taken.bike',
			error: 'Registrar rejected postal code.',
			order: orders[2]
		},
		returnParams: parsed,
		orders
	});
	assert.deepEqual(banner, {
		tone: 'error',
		message: 'Registrar rejected postal code.'
	});
});

test('createDomainPaymentIntentForGroup reuses modifiable checkout_pending orders and blocks in-flight collisions', async () => {
	const supabase = createDomainSupabaseStub();
	const group = { id: 'group-1', slug: 'desert-spokes', name: 'Desert Spokes' };

	/** @type {Record<string, any>} */
	const stripeIntents = {};
	/** @type {Record<string, any>} */
	const stripeCustomers = {};
	let createdCustomerCount = 0;
	let updatedCustomerCount = 0;
	let createdIntentCount = 0;
	let updatedIntentCount = 0;

	const stripeStub = {
		customers: {
			async create(params) {
				createdCustomerCount += 1;
				const customer = { id: `cus_${createdCustomerCount}`, ...params };
				stripeCustomers[customer.id] = customer;
				return customer;
			},
			async update(id, params) {
				updatedCustomerCount += 1;
				stripeCustomers[id] = { ...stripeCustomers[id], ...params };
				return stripeCustomers[id];
			}
		},
		paymentIntents: {
			async retrieve(id) {
				return stripeIntents[id];
			},
			async create(params) {
				createdIntentCount += 1;
				const intent = {
					id: `pi_${createdIntentCount}`,
					client_secret: `intent-ref-${createdIntentCount}`,
					status: 'requires_payment_method',
					...params
				};
				stripeIntents[intent.id] = intent;
				return intent;
			},
			async update(id, params) {
				updatedIntentCount += 1;
				stripeIntents[id] = { ...stripeIntents[id], ...params };
				return stripeIntents[id];
			}
		}
	};

	const deps = {
		getDomainPriceQuote: async () => ({
			years: 1,
			purchasePriceCents: 1400,
			renewalPriceCents: 1400
		}),
		getStripeClient: () => stripeStub,
		resolvePublicBaseUrl: () => 'https://3fp.org'
	};

	// 1. Initial Continue to payment creates one checkout_pending order.
	const first = await createDomainPaymentIntentForGroup({
		serviceSupabase: supabase,
		group,
		userId: 'user-1',
		payload: {
			domain: 'desertspokes.bike',
			contactInformation: validContact,
			returnPath: '/groups/desert-spokes/manage/presence?view=address&domain_payment=return'
		},
		url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
		deps
	});
	assert.equal(first.ok, true);
	if (!first.ok) return;
	assert.equal(first.reused, false);
	assert.equal(first.paymentIntentId, 'pi_1');
	assert.equal(supabase.tables.group_site_domain_orders.length, 1);

	// 2. Editing contact details reuses and updates the existing checkout_pending order in place.
	const second = await createDomainPaymentIntentForGroup({
		serviceSupabase: supabase,
		group,
		userId: 'user-1',
		payload: {
			domain: 'desertspokes.bike',
			contactInformation: {
				...validContact,
				email: 'billing@desertspokes.org',
				address1: '900 E University Dr'
			}
		},
		url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
		deps
	});
	assert.equal(second.ok, true);
	if (!second.ok) return;
	assert.equal(second.reused, true);
	assert.equal(second.paymentIntentId, 'pi_1');
	assert.equal(createdCustomerCount, 1);
	assert.equal(updatedCustomerCount, 1);
	assert.equal(createdIntentCount, 1);
	assert.equal(updatedIntentCount, 1);
	assert.equal(supabase.tables.group_site_domain_orders.length, 1);
	assert.equal(
		supabase.tables.group_site_domain_orders[0].contact_information.email,
		'billing@desertspokes.org'
	);

	// 3. Canceled PaymentIntent creates a fresh PaymentIntent on the same checkout_pending order.
	stripeIntents.pi_1.status = 'canceled';
	const third = await createDomainPaymentIntentForGroup({
		serviceSupabase: supabase,
		group,
		userId: 'user-1',
		payload: {
			domain: 'desertspokes.bike',
			contactInformation: validContact
		},
		url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
		deps
	});
	assert.equal(third.ok, true);
	if (!third.ok) return;
	assert.equal(third.reused, true);
	assert.equal(third.paymentIntentId, 'pi_2');
	assert.equal(createdIntentCount, 2);
	assert.equal(supabase.tables.group_site_domain_orders.length, 1);

	// 4. In-flight or succeeded PaymentIntent returns 409 without overwriting the order.
	stripeIntents.pi_2.status = 'succeeded';
	const collision = await createDomainPaymentIntentForGroup({
		serviceSupabase: supabase,
		group,
		userId: 'user-1',
		payload: {
			domain: 'desertspokes.bike',
			contactInformation: validContact
		},
		url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
		deps
	});
	assert.equal(collision.ok, false);
	assert.equal(collision.status, 409);
	assert.equal(createdIntentCount, 2);
	assert.equal(supabase.tables.group_site_domain_orders.length, 1);

	// 5. Path traversal returnPath is normalized back to safe group Presence Studio default.
	const traversal = await createDomainPaymentIntentForGroup({
		serviceSupabase: supabase,
		group,
		userId: 'user-1',
		payload: {
			domain: 'freshspokes.bike',
			contactInformation: validContact,
			returnPath: '/groups/desert-spokes/manage/../../other-group/manage/presence?view=address'
		},
		url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
		deps
	});
	assert.equal(traversal.ok, true);
	if (traversal.ok) {
		assert.equal(
			traversal.returnUrl,
			'https://3fp.org/groups/desert-spokes/manage/presence?view=address&domain_payment=return'
		);
	}

	// 6. Domains already connected in group_site_domains return 409 before creating Stripe intents.
	supabase.tables.group_site_domains.push({
		id: 'dom-owned-other',
		group_id: 'other-group',
		domain: 'claimed.bike',
		source: 'registered',
		status: 'active'
	});
	const intentsBeforeClaimed = createdIntentCount;
	const claimedConflict = await createDomainPaymentIntentForGroup({
		serviceSupabase: supabase,
		group,
		userId: 'user-1',
		payload: {
			domain: 'claimed.bike',
			contactInformation: validContact
		},
		url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
		deps
	});
	assert.equal(claimedConflict.ok, false);
	assert.equal(claimedConflict.status, 409);
	assert.equal(createdIntentCount, intentsBeforeClaimed);
});

test('finalizeDomainOrderByPaymentIntentId keeps retryable PaymentIntents in checkout_pending, recovers after decline, and rejects mismatched intent metadata/amounts', async () => {
	const supabase = createDomainSupabaseStub({
		group_site_domain_orders: [
			{
				id: 'order-retry',
				group_id: 'group-1',
				requested_domain: 'retryable.bike',
				status: 'checkout_pending',
				years: 1,
				currency: 'USD',
				base_price_cents: 1400,
				markup_cents: 100,
				stripe_fee_cents: 76,
				total_cents: 1576,
				contact_information: validContact,
				stripe_connected_account_id: 'acct_connected_main',
				stripe_payment_intent_id: 'pi_retry_1',
				stripe_customer_id: 'cus_retry_1'
			}
		]
	});

	/** @type {any} */
	let currentIntent = {
		id: 'pi_retry_1',
		status: 'requires_payment_method',
		amount: 1576,
		currency: 'usd',
		customer: 'cus_retry_1',
		last_payment_error: { message: 'Your card has insufficient funds.' },
		metadata: {
			context: 'group_site_domain_order',
			group_id: 'group-1',
			domain: 'retryable.bike'
		}
	};
	let buyCalls = 0;

	const deps = {
		getStripeClient: () => ({
			paymentIntents: {
				async retrieve() {
					return currentIntent;
				}
			}
		}),
		buyDomainWithVercel: async ({ domain, years }) => {
			buyCalls += 1;
			return { orderId: `vercel-${domain}-${years}` };
		},
		addDomainToMicrositeProject: async (domain) => ({
			name: domain,
			verified: false,
			verification: []
		}),
		getDomainConfigForProject: async () => ({ misconfigured: true }),
		autoProvisionEmailSenderForRegisteredDomain: async () => ({ ok: true }),
		sendEmail: async () => ({ ok: true })
	};

	// 1. Declined card attempt surfaces error message while keeping order in checkout_pending for retry.
	const declined = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		groupId: 'group-1',
		paymentIntentId: 'pi_retry_1',
		deps
	});
	assert.equal(declined.ok, true);
	assert.equal(declined.reason, 'intent_not_succeeded');
	assert.equal(declined.error, 'Your card has insufficient funds.');
	assert.equal(supabase.tables.group_site_domain_orders[0].status, 'checkout_pending');
	assert.equal(
		supabase.tables.group_site_domain_orders[0].last_error,
		'Your card has insufficient funds.'
	);
	assert.equal(buyCalls, 0);

	// 2. Underpaid PaymentIntent is rejected before calling registrar.
	currentIntent = {
		...currentIntent,
		status: 'succeeded',
		amount: 500,
		payment_method: 'pm_card_ok',
		last_payment_error: null
	};
	const underpaid = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		groupId: 'group-1',
		paymentIntentId: 'pi_retry_1',
		deps
	});
	assert.equal(underpaid.ok, false);
	assert.equal(underpaid.reason, 'intent_amount_mismatch');
	assert.equal(buyCalls, 0);

	// 3. Mismatched domain metadata is rejected with 403 forbidden_group.
	currentIntent = {
		...currentIntent,
		amount: 1576,
		metadata: {
			context: 'group_site_domain_order',
			group_id: 'group-1',
			domain: 'different.bike'
		}
	};
	const wrongDomainMeta = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		groupId: 'group-1',
		paymentIntentId: 'pi_retry_1',
		deps
	});
	assert.equal(wrongDomainMeta.ok, false);
	assert.equal(wrongDomainMeta.reason, 'forbidden_group');
	assert.equal(buyCalls, 0);

	// 4. Subsequent valid retry on the same PaymentIntent succeeds and registers the domain,
	// even if an earlier pre-payment failure left status='failed' with paid_at=null.
	supabase.tables.group_site_domain_orders[0].status = 'failed';
	currentIntent = {
		...currentIntent,
		metadata: {
			context: 'group_site_domain_order',
			group_id: 'group-1',
			domain: 'retryable.bike'
		}
	};
	const recovered = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		groupId: 'group-1',
		paymentIntentId: 'pi_retry_1',
		deps
	});
	assert.equal(recovered.ok, true);
	assert.equal(recovered.reason, 'registered');
	assert.equal(buyCalls, 1);
	assert.equal(supabase.tables.group_site_domain_orders[0].status, 'registered');
	assert.equal(supabase.tables.group_site_domain_orders[0].last_error, null);
});

test('finalizeDomainOrderByPaymentIntentId claims checkout_pending atomically once, populates renews_at, and enforces group ownership', async () => {
	const supabase = createDomainSupabaseStub({
		group_site_domain_orders: [
			{
				id: 'order-1',
				group_id: 'group-1',
				requested_domain: 'desertspokes.bike',
				status: 'checkout_pending',
				years: 1,
				base_price_cents: 1400,
				markup_cents: 100,
				stripe_fee_cents: 76,
				total_cents: 1576,
				contact_information: validContact,
				price_snapshot: {
					fees: {
						renewal: {
							baseCents: 1400,
							markupCents: 100,
							stripeFeeCents: 76,
							totalCents: 1576
						}
					}
				},
				stripe_connected_account_id: 'acct_connected_main',
				stripe_payment_intent_id: 'pi_success_1',
				stripe_customer_id: 'cus_1',
				receipt_email: 'maya@desertspokes.org',
				created_by_user_id: 'user-1'
			}
		]
	});

	let buyCalls = 0;
	let sentReceipts = 0;
	const deps = {
		getStripeClient: () => ({
			paymentIntents: {
				async retrieve(id) {
					return {
						id,
						status: 'succeeded',
						customer: 'cus_1',
						payment_method: 'pm_card_visa',
						metadata: {
							context: 'group_site_domain_order',
							group_id: 'group-1',
							domain: 'desertspokes.bike'
						}
					};
				}
			}
		}),
		buyDomainWithVercel: async ({ domain, years }) => {
			buyCalls += 1;
			await new Promise((resolve) => setTimeout(resolve, 15));
			return { orderId: `vercel-ord-${domain}-${years}` };
		},
		addDomainToMicrositeProject: async (domain) => ({
			name: domain,
			verified: false,
			verification: []
		}),
		getDomainConfigForProject: async () => ({ misconfigured: true }),
		autoProvisionEmailSenderForRegisteredDomain: async () => ({ ok: true }),
		sendEmail: async () => {
			sentReceipts += 1;
			return { ok: true };
		}
	};

	// Mismatched group is rejected with 403 forbidden_group before touching Stripe or claiming.
	const forbidden = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		groupId: 'other-group',
		paymentIntentId: 'pi_success_1',
		deps
	});
	assert.equal(forbidden.ok, false);
	assert.equal(forbidden.reason, 'forbidden_group');
	assert.equal(buyCalls, 0);

	// Concurrent inline finalize + webhook finalize only purchase the domain once.
	const [inlineResult, webhookResult] = await Promise.all([
		finalizeDomainOrderByPaymentIntentId({
			serviceSupabase: supabase,
			groupId: 'group-1',
			paymentIntentId: 'pi_success_1',
			deps
		}),
		finalizeDomainOrderByPaymentIntentId({
			serviceSupabase: supabase,
			paymentIntentId: 'pi_success_1',
			deps
		})
	]);

	assert.equal(buyCalls, 1);
	assert.equal(sentReceipts, 1);
	assert.equal(inlineResult.ok, true);
	assert.equal(webhookResult.ok, true);
	const reasons = [inlineResult.reason, webhookResult.reason].sort();
	assert.deepEqual(reasons, ['already_registering', 'registered']);

	const savedDomain = supabase.tables.group_site_domains[0];
	assert.ok(savedDomain);
	assert.equal(savedDomain.domain, 'desertspokes.bike');
	assert.equal(savedDomain.source, 'registered');
	assert.equal(savedDomain.status, 'provisioning');
	assert.equal(savedDomain.auto_renew, true);
	assert.equal(savedDomain.renewal_enabled, true);
	assert.equal(savedDomain.renewal_status, 'active');
	assert.equal(savedDomain.stripe_payment_method_id, 'pm_card_visa');
	assert.ok(savedDomain.renews_at, 'expected renews_at to be populated on fulfillment');

	const renewsAtMs = new Date(savedDomain.renews_at).getTime();
	const approxOneYearAheadMs = Date.now() + 360 * 24 * 60 * 60 * 1000;
	assert.ok(renewsAtMs > approxOneYearAheadMs, 'expected renews_at roughly one year ahead');

	// Verify /api/cron/domain-renewals query shape matches fulfilled domains when due.
	const dueWindowIso = new Date(renewsAtMs + 24 * 60 * 60 * 1000).toISOString();
	const { data: dueDomains } = await supabase
		.from('group_site_domains')
		.select('*')
		.eq('source', 'registered')
		.eq('renewal_enabled', true)
		.eq('auto_renew', true)
		.lte('renews_at', dueWindowIso);
	assert.equal(dueDomains.length, 1);
	assert.equal(dueDomains[0].domain, 'desertspokes.bike');
});

test('POST /api/groups/[slug]/domains/finalize-payment-intent enforces manager auth and group ownership and surfaces failed orders', async () => {
	// Unauthorized manager check returns 403.
	__setMockGroupSiteAuth({ ok: false, status: 403, error: 'Forbidden' });
	const unauthRes = await postFinalizePaymentIntent(
		/** @type {any} */ ({
			cookies: {},
			params: { slug: 'desert-spokes' },
			request: new Request(
				'https://3fp.org/api/groups/desert-spokes/domains/finalize-payment-intent',
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ payment_intent_id: 'pi_other' })
				}
			)
		})
	);
	assert.equal(unauthRes.status, 403);

	// Authorized manager attempting to finalize another group's order gets 403.
	const supabase = createDomainSupabaseStub({
		group_site_domain_orders: [
			{
				id: 'order-foreign',
				group_id: 'different-group-id',
				requested_domain: 'othergroup.bike',
				status: 'checkout_pending',
				stripe_payment_intent_id: 'pi_foreign'
			}
		]
	});
	__setMockGroupSiteAuth({
		ok: true,
		userId: 'user-1',
		group: { id: 'group-1', slug: 'desert-spokes' },
		serviceSupabase: supabase
	});

	const foreignRes = await postFinalizePaymentIntent(
		/** @type {any} */ ({
			cookies: {},
			params: { slug: 'desert-spokes' },
			request: new Request(
				'https://3fp.org/api/groups/desert-spokes/domains/finalize-payment-intent',
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ payment_intent_id: 'pi_foreign' })
				}
			)
		})
	);
	assert.equal(foreignRes.status, 403);

	// Registrar failure records status='failed' and last_error.
	const failureSupabase = createDomainSupabaseStub({
		group_site_domain_orders: [
			{
				id: 'order-fail',
				group_id: 'group-1',
				requested_domain: 'unavailable.bike',
				status: 'checkout_pending',
				years: 1,
				base_price_cents: 1400,
				total_cents: 1576,
				contact_information: validContact,
				stripe_connected_account_id: 'acct_connected_main',
				stripe_payment_intent_id: 'pi_reg_fail'
			}
		]
	});
	const failedResult = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: failureSupabase,
		groupId: 'group-1',
		paymentIntentId: 'pi_reg_fail',
		deps: {
			getStripeClient: () => ({
				paymentIntents: {
					async retrieve(id) {
						return {
							id,
							status: 'succeeded',
							customer: 'cus_1',
							payment_method: 'pm_card_visa',
							metadata: { group_id: 'group-1' }
						};
					}
				}
			}),
			buyDomainWithVercel: async () => {
				throw new Error('Domain was just registered by another buyer.');
			}
		}
	});
	assert.equal(failedResult.ok, false);
	assert.equal(failedResult.reason, 'registration_failed');
	assert.equal(failureSupabase.tables.group_site_domain_orders[0].status, 'failed');
	assert.equal(
		failureSupabase.tables.group_site_domain_orders[0].last_error,
		'Domain was just registered by another buyer.'
	);

	// Reconcile redirect return scopes to group.id and opens purchase details.
	const reconciled = await reconcileDomainPaymentReturn({
		serviceSupabase: failureSupabase,
		group: { id: 'group-1', slug: 'desert-spokes' },
		searchParams:
			'?view=address&domain_payment=return&payment_intent=pi_reg_fail&redirect_status=succeeded'
	});
	assert.ok(reconciled);
	assert.equal(reconciled.openPurchase, true);
	assert.equal(reconciled.reconciled, true);
	assert.equal(reconciled.finalizeResult.order.status, 'failed');
});

test('external domains store auto_renew=false and block renewal toggles and billing portal while registered domains succeed', async () => {
	const supabase = createDomainSupabaseStub();
	const group = { id: 'group-1', slug: 'desert-spokes', name: 'Desert Spokes' };

	const attached = await attachExistingDomainToGroup({
		serviceSupabase: supabase,
		group,
		userId: 'user-1',
		domain: 'rides.desertspokes.org',
		deps: {
			addDomainToMicrositeProject: async (domain) => ({
				name: domain,
				projectId: 'prj_1',
				verified: false,
				verification: [{ type: 'TXT', domain: '_vercel.desertspokes.org', value: 'vc-123' }],
				dnsRecords: []
			}),
			getMicrositeProjectDomain: async (domain) => ({
				name: domain,
				projectId: 'prj_1',
				verified: false,
				verification: [{ type: 'TXT', domain: '_vercel.desertspokes.org', value: 'vc-123' }]
			}),
			getDomainConfigForProject: async () => ({ misconfigured: true })
		}
	});

	assert.equal(attached.domain.source, 'existing');
	assert.equal(attached.domain.auto_renew, false);
	assert.equal(attached.domain.renewal_enabled, false);
	assert.equal(attached.domain.renewal_status, 'paused');

	let vercelAutoRenewCalls = 0;
	await assert.rejects(
		() =>
			setDomainAutoRenewForGroup({
				serviceSupabase: supabase,
				groupId: group.id,
				domain: 'rides.desertspokes.org',
				autoRenew: true,
				deps: {
					updateVercelDomainAutoRenew: async () => {
						vercelAutoRenewCalls += 1;
					}
				}
			}),
		/Automatic renewal is only available for domains purchased here/
	);
	assert.equal(vercelAutoRenewCalls, 0);

	// PATCH /api/groups/[slug]/domains/[domain]/renewal returns HTTP 400 on external domains.
	__setMockGroupSiteAuth({
		ok: true,
		userId: 'user-1',
		group,
		serviceSupabase: supabase
	});
	const renewalPatchRes = await patchDomainRenewal(
		/** @type {any} */ ({
			cookies: {},
			params: { slug: 'desert-spokes', domain: 'rides.desertspokes.org' },
			request: new Request(
				'https://3fp.org/api/groups/desert-spokes/domains/rides.desertspokes.org/renewal',
				{
					method: 'PATCH',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ autoRenew: true })
				}
			)
		})
	);
	assert.equal(renewalPatchRes.status, 400);

	// POST /api/groups/[slug]/domains/[domain]/billing-portal returns HTTP 400 on external domains.
	const externalPortalRes = await postBillingPortal(
		/** @type {any} */ ({
			cookies: {},
			params: { slug: 'desert-spokes', domain: 'rides.desertspokes.org' },
			url: new URL(
				'https://3fp.org/api/groups/desert-spokes/domains/rides.desertspokes.org/billing-portal'
			)
		})
	);
	assert.equal(externalPortalRes.status, 400);

	// Registered domain allows renewal updates and creates a Billing Portal session returning to Presence Studio.
	supabase.tables.group_site_domains.push({
		id: 'dom-reg-1',
		group_id: group.id,
		domain: 'desertspokes.bike',
		source: 'registered',
		status: 'active',
		auto_renew: true,
		renewal_enabled: true,
		renewal_status: 'active',
		stripe_connected_account_id: 'acct_connected_main',
		stripe_customer_id: 'cus_reg_1'
	});

	const updatedRegistered = await setDomainAutoRenewForGroup({
		serviceSupabase: supabase,
		groupId: group.id,
		domain: 'desertspokes.bike',
		autoRenew: false,
		deps: {
			updateVercelDomainAutoRenew: async () => {
				vercelAutoRenewCalls += 1;
			}
		}
	});
	assert.equal(vercelAutoRenewCalls, 1);
	assert.equal(updatedRegistered.auto_renew, false);
	assert.equal(updatedRegistered.renewal_enabled, false);
	assert.equal(updatedRegistered.renewal_status, 'paused');

	let capturedPortalParams = null;
	let capturedPortalOptions = null;
	const portalUrl = await createDomainBillingPortalSession({
		serviceSupabase: supabase,
		domainRow: supabase.tables.group_site_domains[1],
		groupSlug: 'desert-spokes',
		url: new URL(
			'https://3fp.org/api/groups/desert-spokes/domains/desertspokes.bike/billing-portal'
		),
		deps: {
			resolvePublicBaseUrl: () => 'https://3fp.org',
			getStripeClient: () => ({
				billingPortal: {
					sessions: {
						async create(params, options) {
							capturedPortalParams = params;
							capturedPortalOptions = options;
							return { url: 'https://billing.stripe.com/p/session/test_123' };
						}
					}
				}
			})
		}
	});
	assert.equal(portalUrl, 'https://billing.stripe.com/p/session/test_123');
	assert.deepEqual(capturedPortalParams, {
		customer: 'cus_reg_1',
		return_url: 'https://3fp.org/groups/desert-spokes/manage/presence?view=address'
	});
	assert.deepEqual(capturedPortalOptions, { stripeAccount: 'acct_connected_main' });

	// Cross-group attach & verify guards prevent overwriting or verifying another group's domain.
	await assert.rejects(
		() =>
			attachExistingDomainToGroup({
				serviceSupabase: supabase,
				group: { id: 'group-2', slug: 'other-club', name: 'Other Club' },
				userId: 'user-2',
				domain: 'rides.desertspokes.org'
			}),
		/already connected to another group/
	);
	await assert.rejects(
		() =>
			attachExistingDomainToGroup({
				serviceSupabase: supabase,
				group,
				userId: 'user-1',
				domain: 'desertspokes.bike'
			}),
		/already purchased for this group/
	);
	await assert.rejects(
		() =>
			verifyAttachedDomainForGroup({
				serviceSupabase: supabase,
				groupId: 'group-2',
				domain: 'rides.desertspokes.org'
			}),
		/not attached to this group/
	);

	__setMockGroupSiteAuth({
		ok: true,
		userId: 'user-2',
		group: { id: 'group-2', slug: 'other-club' },
		serviceSupabase: supabase
	});
	const crossGroupVerifyRes = await postVerifyDomain(
		/** @type {any} */ ({
			cookies: {},
			params: { slug: 'other-club', domain: 'rides.desertspokes.org' }
		})
	);
	assert.equal(crossGroupVerifyRes.status, 400);
});

test('DomainPurchasePanel renders paired Lane Lines eyebrow labels across search and 10 contact inputs and separates Step 01 from Step 02', () => {
	const sampleQuote = {
		domain: 'desertspokes.bike',
		years: 1,
		pricing: {
			purchase: { baseCents: 1400, markupCents: 100, stripeFeeCents: 76, totalCents: 1576 },
			renewal: { baseCents: 1400, markupCents: 100, stripeFeeCents: 76, totalCents: 1576 }
		}
	};

	const step1 = render(DomainPurchasePanel, {
		props: {
			groupSlug: 'desert-spokes',
			defaultContact: validContact,
			initialSelectedQuote: sampleQuote,
			initialCheckoutStep: 'contact'
		}
	});

	assert.doesNotMatch(step1.body, /preset-tonal-/);
	assert.match(step1.body, /Continue to payment/);
	assert.doesNotMatch(step1.body, /Edit contact/);

	// Extract all <label for="..."> elements and verify every one has a matching input id and eyebrow classes.
	const labels = [...step1.body.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/g)].map(
		([, attrs, rawText]) => ({
			forId: attrs.match(/\bfor="([^"]+)"/)?.[1] ?? '',
			className: attrs.match(/\bclass="([^"]+)"/)?.[1] ?? '',
			text: rawText.replace(/<!--[\s\S]*?-->/g, '').trim()
		})
	);

	assert.equal(labels.length, 11, 'expected 1 search label + 10 registrar contact labels');
	assert.deepEqual(
		labels.map((item) => item.text),
		[
			'Domain name',
			'First name',
			'Last name',
			'Email address',
			'Phone number',
			'Address line 1',
			'Address line 2 (optional)',
			'City',
			'State / Province',
			'Postal code',
			'Country code'
		]
	);
	for (const label of labels) {
		assert.ok(label.forId, `expected for attribute on label "${label.text}"`);
		assert.match(
			label.className,
			/text-surface-300 text-xs font-bold tracking-\[0\.18em\] uppercase/
		);
		const escapedId = label.forId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		assert.match(
			step1.body,
			new RegExp(`<input\\b[^>]*\\bid="${escapedId}"`),
			`expected matching <input id="${label.forId}"> for "${label.text}"`
		);
	}

	const step2 = render(DomainPurchasePanel, {
		props: {
			groupSlug: 'desert-spokes',
			defaultContact: validContact,
			initialSelectedQuote: sampleQuote,
			initialCheckoutStep: 'payment'
		}
	});
	assert.doesNotMatch(step2.body, /preset-tonal-/);
	assert.match(step2.body, /Edit contact/);
	assert.match(step2.body, /Maya Reyes/);
	assert.match(
		step2.body,
		/<button\b[^>]*type="button"[^>]*disabled[^>]*>[\s\S]*?Pay \$15\.76[\s\S]*?<\/button>/
	);
});

test('GroupSiteDomainManager gates registered vs external controls, hides Verify when active, auto-opens on return, and renders order statuses', () => {
	const { body } = render(GroupSiteDomainManager, {
		props: {
			group: {
				id: 'group-1',
				slug: 'desert-spokes',
				name: 'Desert Spokes',
				public_contact_email: 'hello@desertspokes.org'
			},
			slug: 'desert-spokes',
			currentSlug: 'desert-spokes',
			liveUrl: 'desert-spokes.3fp.bike',
			initialDomains: [
				{
					id: 'dom-prov',
					domain: 'provisioning.bike',
					source: 'registered',
					status: 'provisioning',
					auto_renew: true,
					renewal_enabled: true,
					renews_at: '2027-11-28T00:00:00.000Z',
					next_renewal_charge_cents: 1576,
					stripe_customer_id: 'cus_123'
				},
				{
					id: 'dom-live',
					domain: 'live.bike',
					source: 'registered',
					status: 'active',
					auto_renew: true,
					renewal_enabled: true,
					stripe_customer_id: 'cus_123'
				},
				{
					id: 'dom-ext',
					domain: 'external.org',
					source: 'existing',
					status: 'pending_dns',
					auto_renew: false,
					renewal_enabled: false
				}
			],
			initialOrders: [
				{
					id: 'ord-reg',
					requested_domain: 'registering.bike',
					status: 'registering',
					total_cents: 1576
				},
				{
					id: 'ord-fail',
					requested_domain: 'broken.bike',
					status: 'failed',
					total_cents: 1576,
					last_error: 'Registrar rejected contact phone format.'
				}
			],
			domainReturn: {
				openPurchase: true,
				reconciled: true,
				returnParams: {
					hasDomainReturn: true,
					domainPayment: 'return',
					paymentIntentId: 'pi_123',
					redirectStatus: 'succeeded'
				},
				finalizeResult: {
					ok: true,
					matched: true,
					reason: 'already_registering',
					domain: 'registering.bike',
					order: {
						id: 'ord-reg',
						requested_domain: 'registering.bike',
						status: 'registering'
					}
				}
			}
		}
	});

	assert.doesNotMatch(body, /preset-tonal-/);
	assert.match(body, /<details\b[^>]*open/);
	assert.match(body, /registering\.bike/);
	assert.match(body, /broken\.bike/);
	assert.match(body, /Registrar rejected contact phone format\./);

	// Provisioning registered domain shows Provisioning badge, Verify, Disable auto-renew, and Update card.
	assert.match(body, /Provisioning/);
	assert.match(body, /Live/);
	assert.match(body, /DNS needed/);

	// Count action buttons across the 3 domain rows:
	// - Verify appears on provisioning.bike + external.org (2 times), NOT on active live.bike.
	const verifyButtons = [...body.matchAll(/>\s*Verify\s*<\/button>/g)];
	assert.equal(verifyButtons.length, 2, 'expected Verify hidden on active domain');

	// - Pause renewal appears ONLY on the 2 registered domains, NOT on external.org.
	const autoRenewButtons = [...body.matchAll(/Pause renewal/g)];
	assert.equal(autoRenewButtons.length, 2, 'expected renewal toggle only on registered domains');

	// - Update card appears ONLY on the 2 registered domains, NOT on external.org.
	const updateCardButtons = [...body.matchAll(/Update card/g)];
	assert.equal(updateCardButtons.length, 2, 'expected Update card only on registered domains');
});

test('createDomainPaymentIntentForGroup and createDomainCheckoutForGroup share durable admission, persisted Stripe idempotency keys, cross-path expiration/cancellation, and canonical PUBLIC_URL_BASE checks', async () => {
	const group = { id: 'group-1', slug: 'desert-spokes', name: 'Desert Spokes' };
	const supabase = createDomainSupabaseStub({
		group_site_domain_orders: [
			{
				id: 'ord-shared-1',
				group_id: 'group-1',
				requested_domain: 'desertspokes.bike',
				status: 'checkout_pending',
				last_error: 'Previous Hosted Checkout attempt was abandoned.',
				stripe_connected_account_id: 'acct_connected_main',
				stripe_checkout_session_id: 'cs_hosted_1',
				created_at: '2026-11-29T00:02:00.000Z'
			}
		]
	});

	/** @type {string[]} */
	const callLog = [];
	/** @type {any[]} */
	const cancelCalls = [];
	/** @type {any[]} */
	const expireCalls = [];
	/** @type {any[]} */
	const createIntentCalls = [];
	/** @type {any[]} */
	const createCustomerCalls = [];
	/** @type {any[]} */
	const createSessionCalls = [];
	/** @type {Record<string, any>} */
	const intents = {};
	/** @type {Record<string, any>} */
	const sessions = {
		cs_hosted_1: {
			id: 'cs_hosted_1',
			status: 'open',
			payment_status: 'unpaid',
			amount_total: 1576,
			currency: 'usd',
			customer_email: validContact.email,
			url: 'https://checkout.stripe.com/c/pay/cs_hosted_1'
		}
	};
	/** @type {Record<string, any>} */
	const customers = {};
	let nextIntentNumber = 1;
	let nextCustomerNumber = 1;
	let nextSessionNumber = 2;
	/** @type {((id: string) => Promise<any>) | null} */
	let customCancelBehavior = null;

	const stripeStub = {
		customers: {
			async create(params, options) {
				const id = `cus_existing_${nextCustomerNumber++}`;
				callLog.push(`customers.create:${id}`);
				createCustomerCalls.push({ id, params, options });
				customers[id] = { id, ...params };
				return customers[id];
			},
			async update(id, params) {
				callLog.push(`customers.update:${id}`);
				if (!customers[id]) {
					const err = /** @type {any} */ (new Error('No such customer'));
					err.code = 'resource_missing';
					throw err;
				}
				customers[id] = { ...customers[id], ...params };
				return customers[id];
			}
		},
		checkout: {
			sessions: {
				async retrieve(id) {
					callLog.push(`checkout.sessions.retrieve:${id}`);
					return sessions[id] || null;
				},
				async expire(id, params, options) {
					callLog.push(`checkout.sessions.expire:${id}`);
					expireCalls.push({ id, params, options });
					sessions[id] = { ...sessions[id], status: 'expired' };
					return sessions[id];
				},
				async create(params, options) {
					const id = `cs_hosted_${nextSessionNumber++}`;
					callLog.push(`checkout.sessions.create:${id}`);
					createSessionCalls.push({ id, params, options });
					sessions[id] = {
						id,
						status: 'open',
						payment_status: 'unpaid',
						amount_total: 1576,
						currency: 'usd',
						customer_email: params.customer_email || '',
						url: `https://checkout.stripe.com/c/pay/${id}`
					};
					return sessions[id];
				}
			}
		},
		paymentIntents: {
			async retrieve(id) {
				callLog.push(`paymentIntents.retrieve:${id}`);
				return intents[id] || null;
			},
			async update() {
				throw new Error(
					'paymentIntents.update must not be called on requires_action or changed customer'
				);
			},
			async cancel(id, params, options) {
				callLog.push(`paymentIntents.cancel:${id}`);
				cancelCalls.push({ id, params, options });
				if (customCancelBehavior) {
					return customCancelBehavior(id);
				}
				intents[id] = { ...intents[id], status: 'canceled' };
				return intents[id];
			},
			async create(params, options) {
				const id = `pi_fresh_${nextIntentNumber++}`;
				callLog.push(`paymentIntents.create:${id}`);
				createIntentCalls.push({ id, params, options });
				intents[id] = {
					id,
					status: 'requires_payment_method',
					client_secret: `intent-ref-${id}`,
					...params
				};
				return intents[id];
			}
		}
	};

	const deps = {
		getDomainPriceQuote: async () => ({
			years: 1,
			purchasePriceCents: 1400,
			renewalPriceCents: 1400
		}),
		getStripeClient: () => stripeStub,
		resolvePublicBaseUrl: () => 'https://3fp.org'
	};

	// 1. Switching from open Hosted Checkout to Elements PaymentIntent reuses the single shared order row,
	// expires cs_hosted_1 first (without idempotencyKey), and passes persisted Stripe idempotency keys.
	const switchedToPi = await createDomainPaymentIntentForGroup({
		serviceSupabase: supabase,
		group,
		userId: 'user-1',
		payload: {
			domain: 'desertspokes.bike',
			contactInformation: validContact
		},
		url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
		deps
	});
	assert.equal(switchedToPi.ok, true);
	if (!switchedToPi.ok) return;
	assert.equal(switchedToPi.reused, true);
	assert.equal(switchedToPi.order.id, 'ord-shared-1');
	assert.equal(switchedToPi.order.last_error, null);
	assert.equal(switchedToPi.order.stripe_checkout_session_id, null);
	assert.equal(switchedToPi.paymentIntentId, 'pi_fresh_1');
	assert.equal(supabase.tables.group_site_domain_orders.length, 1);
	assert.equal(expireCalls.length, 1);
	assert.equal(expireCalls[0].id, 'cs_hosted_1');
	assert.equal(expireCalls[0].options?.idempotencyKey, undefined);
	assert.ok(
		callLog.indexOf('checkout.sessions.expire:cs_hosted_1') <
			callLog.indexOf('paymentIntents.create:pi_fresh_1'),
		'expected open Hosted Checkout session to be expired before creating PaymentIntent'
	);
	assert.match(
		createCustomerCalls[0].options?.idempotencyKey || '',
		/^domain-order-ord-shared-1-e1-cus-/
	);
	assert.match(
		createIntentCalls[0].options?.idempotencyKey || '',
		/^domain-order-ord-shared-1-e1-pi-/
	);

	// 2. Abandoned requires_action PI is canceled FIRST (without idempotencyKey) before creating replacement PI
	// with a bumped admission epoch idempotency key.
	intents.pi_fresh_1.status = 'requires_action';
	const replaced3ds = await createDomainPaymentIntentForGroup({
		serviceSupabase: supabase,
		group,
		userId: 'user-1',
		payload: {
			domain: 'desertspokes.bike',
			contactInformation: validContact
		},
		url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
		deps
	});
	assert.equal(replaced3ds.ok, true);
	if (!replaced3ds.ok) return;
	assert.equal(replaced3ds.order.id, 'ord-shared-1');
	assert.equal(replaced3ds.paymentIntentId, 'pi_fresh_2');
	assert.equal(cancelCalls.length, 1);
	assert.equal(cancelCalls[0].options?.idempotencyKey, undefined);
	assert.ok(
		callLog.indexOf('paymentIntents.cancel:pi_fresh_1') <
			callLog.indexOf('paymentIntents.create:pi_fresh_2'),
		'expected Stripe cancellation before replacement PaymentIntent creation'
	);
	assert.match(
		createIntentCalls[1].options?.idempotencyKey || '',
		/^domain-order-ord-shared-1-e2-pi-/
	);

	// 3. Deleted Stripe customer on requires_payment_method cancels old customer-bound PI before creating replacement.
	delete customers.cus_existing_1;
	const customerReplaced = await createDomainPaymentIntentForGroup({
		serviceSupabase: supabase,
		group,
		userId: 'user-1',
		payload: {
			domain: 'desertspokes.bike',
			contactInformation: validContact
		},
		url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
		deps
	});
	assert.equal(customerReplaced.ok, true);
	if (!customerReplaced.ok) return;
	assert.equal(customerReplaced.paymentIntentId, 'pi_fresh_3');
	assert.equal(intents.pi_fresh_2.status, 'canceled');

	// 4. If requires_action cancel fails because 3DS just succeeded concurrently, live status check returns 409
	// without clearing DB pointer or creating another PaymentIntent.
	intents.pi_fresh_3.status = 'requires_action';
	customCancelBehavior = async (id) => {
		intents[id].status = 'succeeded';
		throw new Error('You cannot cancel this PaymentIntent because it has a status of succeeded.');
	};
	const createCallsBeforeRace = callLog.filter((entry) =>
		entry.startsWith('paymentIntents.create:')
	).length;
	const raceResult = await createDomainPaymentIntentForGroup({
		serviceSupabase: supabase,
		group,
		userId: 'user-1',
		payload: {
			domain: 'desertspokes.bike',
			contactInformation: validContact
		},
		url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
		deps
	});
	assert.equal(raceResult.ok, false);
	assert.equal(raceResult.status, 409);
	assert.equal(
		callLog.filter((entry) => entry.startsWith('paymentIntents.create:')).length,
		createCallsBeforeRace
	);
	assert.equal(
		supabase.tables.group_site_domain_orders.find((row) => row.id === 'ord-shared-1')
			?.stripe_payment_intent_id,
		'pi_fresh_3'
	);

	// 5. Switching from retryable PaymentIntent back to Hosted Checkout cancels the PI first,
	// creates a session with a persisted idempotencyKey, and updates the same order row in place.
	customCancelBehavior = null;
	intents.pi_fresh_3.status = 'requires_payment_method';
	const switchedToHosted = await createDomainCheckoutForGroup({
		serviceSupabase: supabase,
		group,
		userId: 'user-1',
		payload: {
			domain: 'desertspokes.bike',
			contactInformation: validContact
		},
		url: new URL('https://3fp.org/api/groups/desert-spokes/domains/checkout'),
		deps
	});
	assert.equal(switchedToHosted.order.id, 'ord-shared-1');
	assert.equal(switchedToHosted.order.stripe_checkout_session_id, 'cs_hosted_2');
	assert.equal(switchedToHosted.order.stripe_payment_intent_id, null);
	assert.equal(intents.pi_fresh_3.status, 'canceled');
	assert.equal(supabase.tables.group_site_domain_orders.length, 1);
	assert.match(
		createSessionCalls[0].options?.idempotencyKey || '',
		/^domain-order-ord-shared-1-e4-cs-/
	);

	// 6. Paid Hosted Checkout session blocks Elements PaymentIntent replacement with 409.
	sessions.cs_hosted_2.payment_status = 'paid';
	const blockedByPaidSession = await createDomainPaymentIntentForGroup({
		serviceSupabase: supabase,
		group,
		userId: 'user-1',
		payload: {
			domain: 'desertspokes.bike',
			contactInformation: validContact
		},
		url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
		deps
	});
	assert.equal(blockedByPaidSession.ok, false);
	assert.equal(blockedByPaidSession.status, 409);

	// 7. Missing canonical PUBLIC_URL_BASE rejects with 500 instead of trusting request URL origin.
	const missingBaseDeps = {
		...deps,
		resolvePublicBaseUrl: () => ''
	};
	const missingBasePi = await createDomainPaymentIntentForGroup({
		serviceSupabase: supabase,
		group,
		userId: 'user-1',
		payload: {
			domain: 'newdomain.bike',
			contactInformation: validContact
		},
		url: new URL(
			'https://untrusted-host.example/api/groups/desert-spokes/domains/create-payment-intent'
		),
		deps: missingBaseDeps
	});
	assert.equal(missingBasePi.ok, false);
	assert.equal(missingBasePi.status, 500);
	assert.match(missingBasePi.error, /PUBLIC_URL_BASE is not configured/);

	await assert.rejects(
		() =>
			createDomainCheckoutForGroup({
				serviceSupabase: supabase,
				group,
				userId: 'user-1',
				payload: {
					domain: 'newdomain.bike',
					contactInformation: validContact
				},
				url: new URL('https://untrusted-host.example/api/groups/desert-spokes/domains/checkout'),
				deps: missingBaseDeps
			}),
		(/** @type {any} */ err) => err?.status === 500 && /PUBLIC_URL_BASE/.test(err?.message || '')
	);

	// 8. Missing RPC (PGRST202) falls back cleanly, while POST /domains/checkout enforces bounded JSON body (413).
	supabase.rpc = async () => ({
		data: null,
		error: Object.assign(
			new Error('Could not find the function public.admit_group_site_domain_checkout'),
			{
				code: 'PGRST202'
			}
		)
	});
	const fallbackPi = await createDomainPaymentIntentForGroup({
		serviceSupabase: supabase,
		group,
		userId: 'user-1',
		payload: {
			domain: 'fallback-rollout.bike',
			contactInformation: validContact
		},
		url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
		deps
	});
	assert.equal(fallbackPi.ok, true);

	__setMockGroupSiteAuth({
		ok: true,
		userId: 'user-1',
		group,
		serviceSupabase: supabase
	});
	const oversizedCheckoutBody = JSON.stringify({
		domain: 'oversized.bike',
		contactInformation: { ...validContact, companyName: 'x'.repeat(70 * 1024) }
	});
	const oversizedCheckoutRes = await postCreateDomainCheckout(
		/** @type {any} */ ({
			cookies: {},
			params: { slug: 'desert-spokes' },
			url: new URL('https://3fp.org/api/groups/desert-spokes/domains/checkout'),
			request: new Request('https://3fp.org/api/groups/desert-spokes/domains/checkout', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Content-Length': String(Buffer.byteLength(oversizedCheckoutBody))
				},
				body: oversizedCheckoutBody
			})
		})
	);
	assert.equal(oversizedCheckoutRes.status, 413);
});

test('finalizeDomainOrderByPaymentIntentId propagates DB errors, marks canceled intents cancelled without clobbering replaced intents, and recovers partial registrar fulfillments without buying twice', async () => {
	// 1. Transient Supabase error on order lookup throws instead of returning order_not_found.
	const brokenSupabase = {
		from() {
			return {
				select() {
					return this;
				},
				eq() {
					return this;
				},
				maybeSingle() {
					return Promise.resolve({
						data: null,
						error: new Error('connection terminated unexpectedly')
					});
				}
			};
		}
	};
	await assert.rejects(
		() =>
			finalizeDomainOrderByPaymentIntentId({
				serviceSupabase: brokenSupabase,
				paymentIntentId: 'pi_db_down'
			}),
		/connection terminated unexpectedly/
	);
	await assert.rejects(
		() =>
			finalizeDomainOrderByCheckoutSessionId({
				serviceSupabase: brokenSupabase,
				sessionId: 'cs_db_down'
			}),
		/connection terminated unexpectedly/
	);

	// 2. Canceled PaymentIntent transitions checkout_pending -> cancelled (not failed), and
	// can be reused cleanly on next checkout attempt.
	const supabase = createDomainSupabaseStub({
		group_site_domain_orders: [
			{
				id: 'ord-cancel-replay',
				group_id: 'group-1',
				requested_domain: 'recoverable.bike',
				status: 'checkout_pending',
				years: 1,
				currency: 'USD',
				base_price_cents: 1400,
				markup_cents: 100,
				stripe_fee_cents: 76,
				total_cents: 1576,
				contact_information: validContact,
				stripe_connected_account_id: 'acct_connected_main',
				stripe_payment_intent_id: 'pi_cancel_1',
				stripe_customer_id: 'cus_rec_1'
			}
		]
	});

	/** @type {any} */
	let liveIntent = {
		id: 'pi_cancel_1',
		status: 'canceled',
		amount: 1576,
		amount_received: 0,
		currency: 'usd',
		customer: 'cus_rec_1',
		metadata: {
			context: 'group_site_domain_order',
			group_id: 'group-1',
			domain: 'recoverable.bike'
		}
	};

	let buyCalls = 0;
	let failAddDomainOnce = true;

	const deps = {
		getStripeClient: () => ({
			paymentIntents: {
				async retrieve() {
					return liveIntent;
				}
			}
		}),
		buyDomainWithVercel: async ({ domain, years }) => {
			buyCalls += 1;
			return { orderId: `vord-${domain}-${years}` };
		},
		addDomainToMicrositeProject: async (domain) => {
			if (failAddDomainOnce) {
				failAddDomainOnce = false;
				throw new Error('Vercel project attach 502 Bad Gateway');
			}
			return {
				name: domain,
				verified: false,
				verification: []
			};
		},
		getDomainConfigForProject: async () => ({ misconfigured: true }),
		autoProvisionEmailSenderForRegisteredDomain: async () => ({ ok: true }),
		sendEmail: async () => ({ ok: true })
	};

	const canceledRes = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		paymentIntentId: 'pi_cancel_1',
		deps
	});
	assert.equal(canceledRes.ok, true);
	assert.equal(canceledRes.reason, 'intent_canceled');
	assert.equal(supabase.tables.group_site_domain_orders[0].status, 'cancelled');
	assert.equal(filterVisibleDomainOrders(supabase.tables.group_site_domain_orders).length, 0);

	// 3. Partial capture (amount_received < total_cents) and wrong metadata.context are rejected.
	supabase.tables.group_site_domain_orders[0].status = 'checkout_pending';
	liveIntent = {
		...liveIntent,
		status: 'succeeded',
		amount: 1576,
		amount_received: 900,
		payment_method: 'pm_card_1'
	};
	const partialCapture = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		paymentIntentId: 'pi_cancel_1',
		deps
	});
	assert.equal(partialCapture.ok, false);
	assert.equal(partialCapture.reason, 'intent_amount_mismatch');
	assert.equal(buyCalls, 0);

	liveIntent = {
		...liveIntent,
		amount_received: 1576,
		metadata: {
			context: 'group_site_domain_renewal',
			group_id: 'group-1',
			domain: 'recoverable.bike'
		}
	};
	const wrongContext = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		paymentIntentId: 'pi_cancel_1',
		deps
	});
	assert.equal(wrongContext.ok, false);
	assert.equal(wrongContext.reason, 'forbidden_group');
	assert.equal(buyCalls, 0);

	// 4. Partial registrar fulfillment: buyDomainWithVercel succeeds (recording vercel_order_id),
	// addDomainToMicrositeProject throws 502 -> replay completes attachment WITHOUT calling buyDomainWithVercel again,
	// and falls back to order.stripe_customer_id when paymentIntent.customer is absent.
	liveIntent = {
		...liveIntent,
		customer: null,
		metadata: {
			context: 'group_site_domain_order',
			group_id: 'group-1',
			domain: 'recoverable.bike'
		}
	};
	const firstAttempt = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		paymentIntentId: 'pi_cancel_1',
		deps
	});
	assert.equal(firstAttempt.ok, false);
	assert.equal(firstAttempt.reason, 'registration_failed');
	assert.equal(buyCalls, 1);
	assert.equal(supabase.tables.group_site_domain_orders[0].status, 'failed');
	assert.equal(
		supabase.tables.group_site_domain_orders[0].vercel_order_id,
		'vord-recoverable.bike-1'
	);

	const replayAttempt = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		paymentIntentId: 'pi_cancel_1',
		deps
	});
	assert.equal(replayAttempt.ok, true);
	assert.equal(replayAttempt.reason, 'registered');
	assert.equal(
		buyCalls,
		1,
		'expected replay to skip buyDomainWithVercel when vercel_order_id exists'
	);
	assert.equal(supabase.tables.group_site_domain_orders[0].status, 'registered');
	assert.equal(supabase.tables.group_site_domains[0].stripe_customer_id, 'cus_rec_1');
});

/** @type {string} */
const webhookTargetUrl = /** @type {any} */ (process.env.ACCOUNTING_TEST_WEBHOOK_URL);
/** @type {string} */
const webhookSigningKey = /** @type {any} */ (process.env.ACCOUNTING_TEST_WEBHOOK_SECRET);

test(
	'POST /api/stripe/webhook returns 500 instead of 200 when a group_site_domain_order PaymentIntent webhook hits a database error',
	{ skip: !webhookTargetUrl && !webhookSigningKey },
	async () => {
		assert.ok(webhookTargetUrl?.trim() && webhookSigningKey?.trim());
		const payload = JSON.stringify({
			id: 'evt_domain_order_db_failure_probe',
			object: 'event',
			type: 'payment_intent.succeeded',
			livemode: false,
			data: {
				object: {
					id: 'pi_domain_db_failure_probe',
					object: 'payment_intent',
					status: 'succeeded',
					metadata: {
						context: 'group_site_domain_order',
						group_id: 'group-1',
						domain: 'probe.bike'
					}
				}
			}
		});
		const header = Stripe.webhooks.generateTestHeaderString({
			payload,
			secret: webhookSigningKey
		});
		const response = await fetch(new URL(webhookTargetUrl), {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'stripe-signature': header
			},
			body: payload
		});
		assert.equal(
			response.status,
			500,
			'expected domain webhook failure to return 500 so Stripe retries delivery'
		);
	}
);

test('finalizeDomainOrderByPaymentIntentId recovers from interruption after registrar purchase and before registrar order ID is saved without repurchasing', async () => {
	const t0 = new Date('2026-11-30T10:00:00.000Z');
	let failSaveRegistrarOrderIdOnce = true;
	/** @type {any} */
	let purchasedOnRegistrar = null;
	let buyCalls = 0;
	let getDomainCalls = 0;

	const supabase = createDomainSupabaseStub(
		{
			group_site_domain_orders: [
				{
					id: 'ord-save-int-pi',
					group_id: 'group-1',
					requested_domain: 'interrupted-pi.bike',
					status: 'checkout_pending',
					years: 1,
					currency: 'USD',
					base_price_cents: 1400,
					markup_cents: 100,
					stripe_fee_cents: 76,
					total_cents: 1576,
					contact_information: validContact,
					stripe_connected_account_id: 'acct_connected_main',
					stripe_payment_intent_id: 'pi_save_int_1',
					stripe_customer_id: 'cus_int_1',
					receipt_email: 'maya@desertspokes.org',
					created_at: '2026-11-30T09:59:30.000Z'
				}
			]
		},
		{
			onBeforeMutation({ tableName, mode, payload }) {
				if (
					failSaveRegistrarOrderIdOnce &&
					tableName === 'group_site_domain_orders' &&
					mode === 'update' &&
					payload?.vercel_order_id
				) {
					failSaveRegistrarOrderIdOnce = false;
					return new Error('Simulated DB crash after purchase and before registrar ID saved');
				}
				return null;
			}
		}
	);

	const makeDeps = (/** @type {Date} */ now) => ({
		now,
		getStripeClient: () => ({
			paymentIntents: {
				async retrieve(id) {
					return {
						id,
						status: 'succeeded',
						amount: 1576,
						amount_received: 1576,
						currency: 'usd',
						customer: 'cus_int_1',
						payment_method: 'pm_card_int_1',
						metadata: {
							context: 'group_site_domain_order',
							group_id: 'group-1',
							domain: 'interrupted-pi.bike'
						}
					};
				}
			}
		}),
		buyDomainWithVercel: async ({ domain }) => {
			buyCalls += 1;
			purchasedOnRegistrar = {
				id: 'dom_vercel_1',
				name: domain,
				boughtAt: t0.getTime() + 500,
				expiresAt: Date.parse('2027-11-30T10:00:00.000Z'),
				renew: true,
				verified: false,
				orderId: 'vord-pi-reconciled-1'
			};
			return { orderId: 'vord-pi-reconciled-1' };
		},
		getVercelDomain: async () => {
			getDomainCalls += 1;
			return purchasedOnRegistrar;
		},
		getVercelDomainAvailability: async () => ({
			domain: 'interrupted-pi.bike',
			available: !purchasedOnRegistrar
		}),
		addDomainToMicrositeProject: async (domain) => ({
			name: domain,
			verified: false,
			verification: []
		}),
		getDomainConfigForProject: async () => ({ misconfigured: true }),
		autoProvisionEmailSenderForRegisteredDomain: async () => ({ ok: true }),
		sendEmail: async () => ({ ok: true })
	});

	// 1. Initial fulfillment buys domain on Vercel, then crashes BEFORE saving vercel_order_id.
	await assert.rejects(
		() =>
			finalizeDomainOrderByPaymentIntentId({
				serviceSupabase: supabase,
				groupId: 'group-1',
				paymentIntentId: 'pi_save_int_1',
				deps: makeDeps(t0)
			}),
		/Simulated DB crash after purchase and before registrar ID saved/
	);
	assert.equal(buyCalls, 1, 'registrar purchase ran once');
	assert.equal(supabase.tables.group_site_domain_orders[0].status, 'registering');
	assert.equal(
		supabase.tables.group_site_domain_orders[0].vercel_order_id,
		undefined,
		'vercel_order_id was not persisted before interruption'
	);
	assert.equal(supabase.tables.group_site_domains.length, 0);

	// 2. While claim lease is still fresh (< 2 min), replay returns already_registering without touching registrar.
	const freshReplay = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		groupId: 'group-1',
		paymentIntentId: 'pi_save_int_1',
		deps: makeDeps(new Date(t0.getTime() + 30_000))
	});
	assert.equal(freshReplay.ok, true);
	assert.equal(freshReplay.reason, 'already_registering');
	assert.equal(buyCalls, 1);
	assert.equal(getDomainCalls, 0);

	// 3. Once claim lease expires (> 2 min), stale-claim recovery reconciles with Vercel Registrar FIRST,
	// detects the already-purchased domain without calling buyDomainWithVercel, persists the reconciled
	// registrar order ID, attaches the domain, and marks the order registered.
	const staleNow = new Date(t0.getTime() + DOMAIN_REGISTRATION_CLAIM_LEASE_MS + 5_000);
	assert.equal(
		isStaleDomainRegistrationClaim(supabase.tables.group_site_domain_orders[0], { now: staleNow }),
		true
	);
	const recovered = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		groupId: 'group-1',
		paymentIntentId: 'pi_save_int_1',
		deps: makeDeps(staleNow)
	});
	assert.equal(recovered.ok, true);
	assert.equal(recovered.reason, 'registered');
	assert.equal(buyCalls, 1, 'must NOT call buyDomainWithVercel a second time');
	assert.equal(getDomainCalls, 1, 'reconciled domain state from Vercel before retry');
	assert.equal(supabase.tables.group_site_domain_orders[0].status, 'registered');
	assert.equal(supabase.tables.group_site_domain_orders[0].vercel_order_id, 'vord-pi-reconciled-1');
	assert.equal(supabase.tables.group_site_domains.length, 1);
	assert.equal(supabase.tables.group_site_domains[0].domain, 'interrupted-pi.bike');
	assert.equal(supabase.tables.group_site_domains[0].renews_at, '2027-11-30T10:00:00.000Z');
	assert.ok(
		supabase.tables.group_site_domain_events.some(
			(evt) => evt.event_type === 'domain_order_reconciled_from_registrar'
		)
	);
});

test('finalizeDomainOrderByCheckoutSessionId recovers stale registering claims after post-purchase save failure, guards transient registrar outages, and serializes concurrent stale replays', async () => {
	const t0 = new Date('2026-11-30T11:00:00.000Z');
	let failSaveRegistrarOrderIdOnce = true;
	let failReconcileOnce = true;
	/** @type {any} */
	let purchasedOnRegistrar = null;
	let buyCalls = 0;
	let getDomainCalls = 0;

	const supabase = createDomainSupabaseStub(
		{
			group_site_domain_orders: [
				{
					id: 'ord-save-int-cs',
					group_id: 'group-1',
					requested_domain: 'interrupted-cs.bike',
					status: 'checkout_pending',
					years: 1,
					currency: 'USD',
					base_price_cents: 1400,
					markup_cents: 100,
					stripe_fee_cents: 76,
					total_cents: 1576,
					contact_information: validContact,
					stripe_connected_account_id: 'acct_connected_main',
					stripe_checkout_session_id: 'cs_save_int_1',
					receipt_email: 'maya@desertspokes.org',
					created_at: '2026-11-30T10:59:00.000Z'
				}
			]
		},
		{
			onBeforeMutation({ tableName, mode, payload }) {
				if (
					failSaveRegistrarOrderIdOnce &&
					tableName === 'group_site_domain_orders' &&
					mode === 'update' &&
					payload?.vercel_order_id
				) {
					failSaveRegistrarOrderIdOnce = false;
					return new Error('Checkout session DB drop before registrar order ID persisted');
				}
				return null;
			}
		}
	);

	const makeDeps = (/** @type {Date} */ now) => ({
		now,
		getStripeClient: () => ({
			checkout: {
				sessions: {
					async retrieve(id) {
						return {
							id,
							status: 'complete',
							payment_status: 'paid',
							currency: 'usd',
							amount_total: 1576,
							customer: 'cus_cs_1',
							payment_intent: {
								id: 'pi_cs_1',
								payment_method: 'pm_cs_1'
							},
							metadata: {
								context: 'group_site_domain_order',
								group_id: 'group-1',
								domain: 'interrupted-cs.bike'
							}
						};
					}
				}
			}
		}),
		buyDomainWithVercel: async ({ domain }) => {
			buyCalls += 1;
			purchasedOnRegistrar = {
				id: 'dom_vercel_cs',
				name: domain,
				boughtAt: t0.getTime() + 400,
				expiresAt: Date.parse('2027-11-30T11:00:00.000Z'),
				renew: true,
				verified: false,
				orderId: null
			};
			return { orderId: 'vord-cs-unsaved-1' };
		},
		getVercelDomain: async () => {
			getDomainCalls += 1;
			if (failReconcileOnce) {
				failReconcileOnce = false;
				const outage = /** @type {any} */ (new Error('Vercel API 503 Service Unavailable'));
				outage.status = 503;
				throw outage;
			}
			await new Promise((resolve) => setTimeout(resolve, 15));
			return purchasedOnRegistrar;
		},
		getVercelDomainAvailability: async () => ({
			domain: 'interrupted-cs.bike',
			available: false
		}),
		addDomainToMicrositeProject: async (domain) => ({
			name: domain,
			verified: true,
			verification: []
		}),
		getDomainConfigForProject: async () => ({ misconfigured: false }),
		autoProvisionEmailSenderForRegisteredDomain: async () => ({ ok: true }),
		sendEmail: async () => ({ ok: true })
	});

	// 1. Initial Checkout Session fulfillment purchases domain then fails saving registrar order ID.
	await assert.rejects(
		() =>
			finalizeDomainOrderByCheckoutSessionId({
				serviceSupabase: supabase,
				groupId: 'group-1',
				sessionId: 'cs_save_int_1',
				deps: makeDeps(t0)
			}),
		/Checkout session DB drop before registrar order ID persisted/
	);
	assert.equal(buyCalls, 1);
	assert.equal(supabase.tables.group_site_domain_orders[0].status, 'registering');
	assert.equal(supabase.tables.group_site_domain_orders[0].vercel_order_id, undefined);

	// 2. Fresh replay returns already_registering.
	const fresh = await finalizeDomainOrderByCheckoutSessionId({
		serviceSupabase: supabase,
		groupId: 'group-1',
		sessionId: 'cs_save_int_1',
		deps: makeDeps(new Date(t0.getTime() + 20_000))
	});
	assert.equal(fresh.reason, 'already_registering');
	assert.equal(buyCalls, 1);

	// 3. Stale replay during a transient Vercel 503 throws WITHOUT calling buyDomainWithVercel
	// and preserves the stale claim so subsequent webhook retries can still recover.
	const staleTime = new Date(t0.getTime() + DOMAIN_REGISTRATION_CLAIM_LEASE_MS + 10_000);
	await assert.rejects(
		() =>
			finalizeDomainOrderByCheckoutSessionId({
				serviceSupabase: supabase,
				sessionId: 'cs_save_int_1',
				deps: makeDeps(staleTime)
			}),
		/503 Service Unavailable/
	);
	assert.equal(
		buyCalls,
		1,
		'transient registrar lookup error must never trigger buyDomainWithVercel'
	);
	assert.equal(supabase.tables.group_site_domain_orders[0].status, 'registering');

	// 4. Two concurrent stale replays race: atomic CAS ensures only ONE worker reconciles and attaches.
	const [replayA, replayB] = await Promise.all([
		finalizeDomainOrderByCheckoutSessionId({
			serviceSupabase: supabase,
			sessionId: 'cs_save_int_1',
			deps: makeDeps(staleTime)
		}),
		finalizeDomainOrderByCheckoutSessionId({
			serviceSupabase: supabase,
			groupId: 'group-1',
			sessionId: 'cs_save_int_1',
			deps: makeDeps(staleTime)
		})
	]);
	assert.equal(buyCalls, 1);
	assert.equal(getDomainCalls, 2, '1 failed 503 attempt + 1 winning concurrent recovery');
	const replayReasons = [replayA.reason, replayB.reason].sort();
	assert.deepEqual(replayReasons, ['already_registering', 'registered']);
	assert.equal(supabase.tables.group_site_domain_orders[0].status, 'registered');
	assert.equal(supabase.tables.group_site_domains[0].status, 'active');
});

test('reconcileRegistrarDomainState and stale recovery handle ambiguous buy timeouts and pre-purchase crashes safely', async () => {
	const t0 = new Date('2026-11-30T12:00:00.000Z');
	let buyCalls = 0;
	/** @type {any} */
	let registrarDomain = null;

	const supabase = createDomainSupabaseStub({
		group_site_domain_orders: [
			{
				id: 'ord-timeout-1',
				group_id: 'group-1',
				requested_domain: 'timeout-bought.bike',
				status: 'checkout_pending',
				years: 1,
				currency: 'USD',
				base_price_cents: 1400,
				markup_cents: 100,
				stripe_fee_cents: 76,
				total_cents: 1576,
				contact_information: validContact,
				stripe_connected_account_id: 'acct_connected_main',
				stripe_payment_intent_id: 'pi_timeout_1',
				stripe_customer_id: 'cus_timeout_1',
				created_at: '2026-11-30T11:59:00.000Z'
			},
			{
				id: 'ord-prebuy-crash',
				group_id: 'group-1',
				requested_domain: 'never-sent.bike',
				status: 'registering',
				years: 1,
				currency: 'USD',
				base_price_cents: 1400,
				markup_cents: 100,
				stripe_fee_cents: 76,
				total_cents: 1576,
				contact_information: validContact,
				stripe_connected_account_id: 'acct_connected_main',
				stripe_payment_intent_id: 'pi_prebuy_1',
				stripe_customer_id: 'cus_timeout_1',
				paid_at: '2026-11-30T11:50:00.000Z',
				updated_at: '2026-11-30T11:50:00.000Z',
				created_at: '2026-11-30T11:49:00.000Z'
			}
		]
	});

	let timeoutOnce = true;
	const deps = {
		now: t0,
		getStripeClient: () => ({
			paymentIntents: {
				async retrieve(id) {
					return {
						id,
						status: 'succeeded',
						amount: 1576,
						amount_received: 1576,
						currency: 'usd',
						customer: 'cus_timeout_1',
						payment_method: 'pm_timeout_1',
						metadata: {
							context: 'group_site_domain_order',
							group_id: 'group-1'
						}
					};
				}
			}
		}),
		buyDomainWithVercel: async ({ domain }) => {
			buyCalls += 1;
			if (domain === 'timeout-bought.bike' && timeoutOnce) {
				timeoutOnce = false;
				registrarDomain = {
					id: 'dom_timeout_1',
					name: domain,
					boughtAt: t0.getTime() + 100,
					expiresAt: Date.parse('2027-11-30T12:00:00.000Z'),
					renew: true,
					verified: false,
					orderId: 'vord-timeout-1'
				};
				const err = /** @type {any} */ (new Error('request timed out waiting for registrar'));
				err.code = 'ETIMEDOUT';
				throw err;
			}
			return { orderId: `vord-${domain}` };
		},
		getVercelDomain: async (domain) => (domain === 'timeout-bought.bike' ? registrarDomain : null),
		getVercelDomainAvailability: async (domain) => ({
			domain,
			available: domain === 'never-sent.bike'
		}),
		addDomainToMicrositeProject: async (domain) => ({
			name: domain,
			verified: false,
			verification: []
		}),
		getDomainConfigForProject: async () => ({ misconfigured: true }),
		autoProvisionEmailSenderForRegisteredDomain: async () => ({ ok: true }),
		sendEmail: async () => ({ ok: true })
	};

	// 1. Ambiguous network timeout during buyDomainWithVercel records registrar_reconcile_required=true;
	// replay reconciles via getVercelDomain and finishes registration WITHOUT buying twice.
	const timedOut = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		paymentIntentId: 'pi_timeout_1',
		deps
	});
	assert.equal(timedOut.ok, false);
	assert.equal(
		supabase.tables.group_site_domain_orders[0].price_snapshot.registrar_reconcile_required,
		true
	);
	assert.equal(buyCalls, 1);

	const reconciledTimeout = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		paymentIntentId: 'pi_timeout_1',
		deps
	});
	assert.equal(reconciledTimeout.ok, true);
	assert.equal(reconciledTimeout.reason, 'registered');
	assert.equal(buyCalls, 1, 'did not repurchase domain after timeout');

	// 2. Pre-purchase worker crash (stale registering, 404 on getVercelDomain, available=true) retries purchase once.
	const retriedPrebuy = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		paymentIntentId: 'pi_prebuy_1',
		deps
	});
	assert.equal(retriedPrebuy.ok, true);
	assert.equal(retriedPrebuy.reason, 'registered');
	assert.equal(buyCalls, 2);

	// 3. Direct unit check on reconcileRegistrarDomainState when domain was bought on shared Vercel account
	// days BEFORE this order was created: treated as not_purchased_unavailable rather than hijacking.
	const preExistingCheck = await reconcileRegistrarDomainState({
		domain: 'older-group.bike',
		vercelOrderId: '',
		orderCreatedAt: '2026-11-30T12:00:00.000Z',
		deps: {
			getVercelDomain: async () => ({
				id: 'dom_old',
				name: 'older-group.bike',
				boughtAt: Date.parse('2026-06-01T00:00:00.000Z'),
				expiresAt: Date.parse('2027-06-01T00:00:00.000Z'),
				renew: true
			})
		}
	});
	assert.equal(preExistingCheck.state, 'not_purchased_unavailable');
});

test('recoverOrRefundDomainOrder, recoverStaleDomainOrders, and POST /orders/[orderId]/recover reconcile registrar state before refunding, guard cross-group domains, and unlock fresh checkouts after refund', async () => {
	const t0 = new Date('2026-11-30T14:00:00.000Z');
	const group = { id: 'group-1', slug: 'desert-spokes', name: 'Desert Spokes' };

	/** @type {any[]} */
	const createdRefunds = [];
	let buyCalls = 0;
	let sentEmails = 0;

	const supabase = createDomainSupabaseStub({
		group_site_domains: [
			{
				id: 'dom-group-2',
				group_id: 'group-2',
				domain: 'owned-by-other.bike',
				source: 'registered',
				status: 'active'
			}
		],
		group_site_domain_orders: [
			{
				id: 'ord-actually-bought',
				group_id: 'group-1',
				requested_domain: 'saved-by-reconcile.bike',
				status: 'failed',
				years: 1,
				currency: 'USD',
				base_price_cents: 1400,
				markup_cents: 100,
				stripe_fee_cents: 76,
				total_cents: 1576,
				contact_information: validContact,
				stripe_connected_account_id: 'acct_connected_main',
				stripe_payment_intent_id: 'pi_rec_bought',
				stripe_customer_id: 'cus_rec_1',
				receipt_email: 'maya@desertspokes.org',
				paid_at: '2026-11-30T13:55:00.000Z',
				updated_at: '2026-11-30T13:55:00.000Z',
				created_at: '2026-11-30T13:54:00.000Z',
				last_error: 'Timed out reading registrar response.'
			},
			{
				id: 'ord-unpurchased-fail',
				group_id: 'group-1',
				requested_domain: 'taken-elsewhere.bike',
				status: 'failed',
				years: 1,
				currency: 'USD',
				base_price_cents: 1400,
				markup_cents: 100,
				stripe_fee_cents: 76,
				total_cents: 1576,
				contact_information: validContact,
				stripe_connected_account_id: 'acct_connected_main',
				stripe_payment_intent_id: 'pi_rec_refund',
				stripe_customer_id: 'cus_rec_1',
				receipt_email: 'maya@desertspokes.org',
				paid_at: '2026-11-30T13:50:00.000Z',
				updated_at: '2026-11-30T13:50:00.000Z',
				created_at: '2026-11-30T13:49:00.000Z',
				last_error: 'Domain was taken during checkout.'
			},
			{
				id: 'ord-cross-group-collision',
				group_id: 'group-1',
				requested_domain: 'owned-by-other.bike',
				status: 'registering',
				years: 1,
				currency: 'USD',
				base_price_cents: 1400,
				markup_cents: 100,
				stripe_fee_cents: 76,
				total_cents: 1576,
				contact_information: validContact,
				stripe_connected_account_id: 'acct_connected_main',
				stripe_payment_intent_id: 'pi_rec_cross',
				stripe_customer_id: 'cus_rec_1',
				receipt_email: 'maya@desertspokes.org',
				paid_at: '2026-11-30T13:40:00.000Z',
				updated_at: '2026-11-30T13:40:00.000Z',
				created_at: '2026-11-30T13:39:00.000Z'
			},
			{
				id: 'ord-fresh-active',
				group_id: 'group-1',
				requested_domain: 'active-lease.bike',
				status: 'registering',
				years: 1,
				currency: 'USD',
				base_price_cents: 1400,
				markup_cents: 100,
				stripe_fee_cents: 76,
				total_cents: 1576,
				contact_information: validContact,
				stripe_connected_account_id: 'acct_connected_main',
				stripe_payment_intent_id: 'pi_rec_active',
				paid_at: '2026-11-30T13:59:30.000Z',
				updated_at: '2026-11-30T13:59:30.000Z',
				created_at: '2026-11-30T13:59:00.000Z'
			}
		]
	});

	const stripeStub = {
		customers: {
			async create(params) {
				return { id: 'cus_new_after_refund', ...params };
			},
			async update(id, params) {
				return { id, ...params };
			}
		},
		paymentIntents: {
			async retrieve(id) {
				const refundedForIntent = createdRefunds
					.filter((entry) => entry.payment_intent === id)
					.reduce((sum, entry) => sum + entry.amount, 0);
				return {
					id,
					status: 'succeeded',
					amount: 1576,
					amount_received: 1576,
					amount_refunded: refundedForIntent,
					currency: 'usd',
					customer: 'cus_rec_1',
					payment_method: 'pm_rec_1',
					metadata: {
						context: 'group_site_domain_order',
						group_id: 'group-1'
					}
				};
			},
			async create(params) {
				return {
					id: 'pi_recheckout_1',
					client_secret: 'test',
					status: 'requires_payment_method',
					...params
				};
			}
		},
		refunds: {
			async list({ payment_intent }) {
				return {
					data: createdRefunds.filter((entry) => entry.payment_intent === payment_intent)
				};
			},
			async create(params, stripeOptions) {
				const refund = {
					id: `refund-${createdRefunds.length + 1}`,
					status: 'succeeded',
					...params,
					stripeAccount: stripeOptions?.stripeAccount
				};
				createdRefunds.push(refund);
				return refund;
			}
		}
	};

	const deps = {
		now: t0,
		getStripeClient: () => stripeStub,
		getDomainPriceQuote: async () => ({
			years: 1,
			purchasePriceCents: 1400,
			renewalPriceCents: 1400
		}),
		resolvePublicBaseUrl: () => 'https://3fp.org',
		buyDomainWithVercel: async () => {
			buyCalls += 1;
			return { orderId: 'vord-should-not-run' };
		},
		getVercelDomain: async (domain) => {
			if (domain === 'saved-by-reconcile.bike') {
				return {
					id: 'dom_saved_1',
					name: domain,
					boughtAt: Date.parse('2026-11-30T13:55:02.000Z'),
					expiresAt: Date.parse('2027-11-30T13:55:02.000Z'),
					renew: true,
					verified: false,
					orderId: 'vord-saved-1'
				};
			}
			if (domain === 'owned-by-other.bike') {
				return {
					id: 'dom_other_group',
					name: domain,
					boughtAt: Date.parse('2026-11-30T13:00:00.000Z'),
					expiresAt: Date.parse('2027-11-30T13:00:00.000Z'),
					renew: true,
					verified: true,
					orderId: 'vord-other-group'
				};
			}
			return null;
		},
		getVercelDomainAvailability: async () => ({ available: false }),
		addDomainToMicrositeProject: async (domain) => ({
			name: domain,
			verified: false,
			verification: []
		}),
		getDomainConfigForProject: async () => ({ misconfigured: true }),
		autoProvisionEmailSenderForRegisteredDomain: async () => ({ ok: true }),
		sendEmail: async () => {
			sentEmails += 1;
			return { ok: true };
		}
	};

	// 1. Fresh active registering claim refuses premature recovery/refund with 409.
	const activeBlocked = await recoverOrRefundDomainOrder({
		serviceSupabase: supabase,
		groupId: 'group-1',
		orderId: 'ord-fresh-active',
		mode: 'refund',
		deps
	});
	assert.equal(activeBlocked.ok, false);
	assert.equal(activeBlocked.status, 409);
	assert.equal(createdRefunds.length, 0);

	// 2. While ord-unpurchased-fail is a paid failed order, starting a new checkout is blocked (409)
	// so the organizer cannot be double-charged before reconciling or refunding.
	const blockedRecheckout = await createDomainPaymentIntentForGroup({
		serviceSupabase: supabase,
		group,
		userId: 'user-1',
		payload: {
			domain: 'taken-elsewhere.bike',
			contactInformation: validContact
		},
		url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
		deps
	});
	assert.equal(blockedRecheckout.ok, false);
	assert.equal(blockedRecheckout.status, 409);

	// 3. Requesting mode='refund' on ord-actually-bought reconciles with Vercel FIRST, sees the domain
	// WAS purchased for this order, skips refunding, and completes attachment -> status='registered'.
	const savedInsteadOfRefund = await recoverOrRefundDomainOrder({
		serviceSupabase: supabase,
		groupId: 'group-1',
		orderId: 'ord-actually-bought',
		mode: 'refund',
		deps
	});
	assert.equal(savedInsteadOfRefund.ok, true);
	assert.equal(savedInsteadOfRefund.action, 'recovered_registration');
	assert.equal(savedInsteadOfRefund.reason, 'registered');
	assert.equal(createdRefunds.length, 0, 'must never refund an order whose domain was purchased');
	assert.equal(buyCalls, 0);

	// 4. Explicit refund on unpurchased failed order creates full Stripe refund on connected account
	// BEFORE marking status='refunded', and idempotently handles repeat calls.
	const refunded = await recoverOrRefundDomainOrder({
		serviceSupabase: supabase,
		groupId: 'group-1',
		orderId: 'ord-unpurchased-fail',
		mode: 'refund',
		refundReason: 'requested_by_customer',
		initiatedByUserId: 'user-1',
		deps
	});
	assert.equal(refunded.ok, true);
	assert.equal(refunded.action, 'refunded');
	assert.equal(refunded.reason, 'order_refunded');
	assert.equal(createdRefunds.length, 1);
	assert.equal(createdRefunds[0].payment_intent, 'pi_rec_refund');
	assert.equal(createdRefunds[0].amount, 1576);
	assert.equal(createdRefunds[0].stripeAccount, 'acct_connected_main');
	const refundedRow = supabase.tables.group_site_domain_orders.find(
		(row) => row.id === 'ord-unpurchased-fail'
	);
	assert.equal(refundedRow.status, 'refunded');
	assert.equal(refundedRow.price_snapshot.refund.stripe_refund_id, 'refund-1');

	const duplicateRefundCall = await recoverOrRefundDomainOrder({
		serviceSupabase: supabase,
		groupId: 'group-1',
		orderId: 'ord-unpurchased-fail',
		mode: 'refund',
		deps
	});
	assert.equal(duplicateRefundCall.ok, true);
	assert.equal(duplicateRefundCall.reason, 'already_refunded');
	assert.equal(createdRefunds.length, 1, 'idempotent on repeat refund request');

	// Once refunded, creating a fresh PaymentIntent order for that domain is permitted again.
	const unlockedRecheckout = await createDomainPaymentIntentForGroup({
		serviceSupabase: supabase,
		group,
		userId: 'user-1',
		payload: {
			domain: 'taken-elsewhere.bike',
			contactInformation: validContact
		},
		url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
		deps
	});
	assert.equal(unlockedRecheckout.ok, true);

	// 5. Background sweep recoverStaleDomainOrders skips fresh active claims, protects group-2's
	// owned-by-other.bike from cross-group hijack, and refunds ord-cross-group-collision cleanly.
	const sweep = await recoverStaleDomainOrders({
		serviceSupabase: supabase,
		deps
	});
	assert.equal(sweep.processed, 1, 'only stale ord-cross-group-collision was eligible');
	assert.equal(sweep.refunded, 1);
	assert.equal(createdRefunds.length, 2);
	assert.equal(createdRefunds[1].payment_intent, 'pi_rec_cross');
	assert.equal(
		supabase.tables.group_site_domains.find((row) => row.domain === 'owned-by-other.bike')
			?.group_id,
		'group-2',
		'group-2 ownership preserved intact'
	);
	assert.ok(sentEmails >= 2);

	// 6. POST /api/groups/[slug]/domains/orders/[orderId]/recover enforces manager auth and cross-group 403,
	// and GroupSiteDomainManager SSR renders recovery/refund controls and Refunded badges.
	__setMockGroupSiteAuth({ ok: false, status: 403, error: 'Forbidden' });
	const unauthEndpoint = await postRecoverDomainOrder(
		/** @type {any} */ ({
			cookies: {},
			params: { slug: 'desert-spokes', orderId: 'ord-unpurchased-fail' },
			request: new Request(
				'https://3fp.org/api/groups/desert-spokes/domains/orders/ord-unpurchased-fail/recover',
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ action: 'refund' })
				}
			)
		})
	);
	assert.equal(unauthEndpoint.status, 403);

	__setMockGroupSiteAuth({
		ok: true,
		userId: 'user-2',
		group: { id: 'other-group', slug: 'other-group' },
		serviceSupabase: supabase
	});
	const crossGroupEndpoint = await postRecoverDomainOrder(
		/** @type {any} */ ({
			cookies: {},
			params: { slug: 'other-group', orderId: 'ord-unpurchased-fail' },
			request: new Request(
				'https://3fp.org/api/groups/other-group/domains/orders/ord-unpurchased-fail/recover',
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ action: 'refund' })
				}
			)
		})
	);
	assert.equal(crossGroupEndpoint.status, 403);

	const { body: managerHtml } = render(GroupSiteDomainManager, {
		props: {
			group,
			slug: 'desert-spokes',
			currentSlug: 'desert-spokes',
			liveUrl: 'desert-spokes.3fp.bike',
			initialDomains: [],
			initialOrders: [
				refundedRow,
				{
					id: 'ord-paid-failed-ui',
					requested_domain: 'needs-action.bike',
					status: 'failed',
					paid_at: '2026-11-30T13:50:00.000Z',
					last_error: 'Registrar timeout.'
				}
			]
		}
	});
	assert.match(managerHtml, /Refunded/);
	assert.match(managerHtml, /Reconcile \/ retry/);
	assert.match(managerHtml, /Refund payment/);
});

test('finalizeDomainOrderByPaymentIntentId preserves registrar_reconcile_required when GetDomainDomain lacks orderId and project attachment fails transiently', async () => {
	const t0 = new Date('2026-11-30T15:00:00.000Z');
	let failSaveOrderIdOnce = true;
	let failAttachOnce = true;
	let buyCalls = 0;
	let getDomainCalls = 0;
	/** @type {Record<string, any> | null} */
	let registrarDomain = null;

	const supabase = createDomainSupabaseStub(
		{
			group_site_domain_orders: [
				{
					id: 'ord-attach-retry-1',
					group_id: 'group-1',
					requested_domain: 'sdk-no-orderid.bike',
					status: 'checkout_pending',
					years: 1,
					currency: 'USD',
					base_price_cents: 1400,
					markup_cents: 100,
					stripe_fee_cents: 76,
					total_cents: 1576,
					contact_information: validContact,
					stripe_connected_account_id: 'acct_connected_main',
					stripe_payment_intent_id: 'pi_sdk_no_orderid_1',
					stripe_customer_id: 'cus_sdk_1',
					receipt_email: 'maya@desertspokes.org',
					created_at: '2026-11-30T14:59:00.000Z'
				}
			]
		},
		{
			onBeforeMutation({ tableName, mode, payload }) {
				if (
					failSaveOrderIdOnce &&
					tableName === 'group_site_domain_orders' &&
					mode === 'update' &&
					payload?.vercel_order_id
				) {
					failSaveOrderIdOnce = false;
					return new Error('Lost DB connection before persisting registrar order ID');
				}
				return null;
			}
		}
	);

	const makeDeps = (/** @type {Date} */ now) => ({
		now,
		getStripeClient: () => ({
			paymentIntents: {
				async retrieve(/** @type {string} */ id) {
					return {
						id,
						status: 'succeeded',
						amount: 1576,
						amount_received: 1576,
						currency: 'usd',
						customer: 'cus_sdk_1',
						payment_method: 'pm_sdk_1',
						metadata: {
							context: 'group_site_domain_order',
							group_id: 'group-1',
							domain: 'sdk-no-orderid.bike'
						}
					};
				}
			}
		}),
		buyDomainWithVercel: async (/** @type {{ domain: string }} */ { domain }) => {
			buyCalls += 1;
			// Match @vercel/sdk GetDomainDomain model (boughtAt + expiresAt, no orderId property).
			registrarDomain = {
				id: 'dom_sdk_no_orderid',
				name: domain,
				boughtAt: t0.getTime() + 250,
				expiresAt: Date.parse('2027-11-30T15:00:00.000Z'),
				renew: true,
				verified: false
			};
			return { orderId: 'vord-ephemeral-1' };
		},
		getVercelDomain: async () => {
			getDomainCalls += 1;
			return registrarDomain;
		},
		getVercelDomainAvailability: async () => ({
			domain: 'sdk-no-orderid.bike',
			available: false
		}),
		addDomainToMicrositeProject: async (/** @type {string} */ domain) => {
			if (failAttachOnce) {
				failAttachOnce = false;
				throw new Error('Vercel project domain attach 502 Bad Gateway');
			}
			return {
				name: domain,
				verified: true,
				verification: []
			};
		},
		getDomainConfigForProject: async () => ({ misconfigured: false }),
		autoProvisionEmailSenderForRegisteredDomain: async () => ({ ok: true }),
		sendEmail: async () => ({ ok: true })
	});

	// 1. Purchase succeeds at registrar, then DB save of vercel_order_id fails.
	await assert.rejects(
		() =>
			finalizeDomainOrderByPaymentIntentId({
				serviceSupabase: supabase,
				groupId: 'group-1',
				paymentIntentId: 'pi_sdk_no_orderid_1',
				deps: makeDeps(t0)
			}),
		/Lost DB connection before persisting registrar order ID/
	);
	assert.equal(buyCalls, 1);
	assert.equal(supabase.tables.group_site_domain_orders[0].vercel_order_id, undefined);

	// 2. Stale replay reconciles purchased_by_us via GetDomainDomain (without orderId),
	// then hits a transient 502 attaching the domain to the microsite project.
	const staleNow = new Date(t0.getTime() + DOMAIN_REGISTRATION_CLAIM_LEASE_MS + 5_000);
	const attachFailed = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		groupId: 'group-1',
		paymentIntentId: 'pi_sdk_no_orderid_1',
		deps: makeDeps(staleNow)
	});
	assert.equal(attachFailed.ok, false);
	assert.equal(attachFailed.reason, 'registration_failed');
	assert.equal(buyCalls, 1);
	assert.equal(getDomainCalls, 1);
	assert.equal(supabase.tables.group_site_domain_orders[0].status, 'failed');
	assert.equal(supabase.tables.group_site_domain_orders[0].vercel_order_id, null);
	assert.equal(
		supabase.tables.group_site_domain_orders[0].price_snapshot?.registrar_reconcile_required,
		true,
		'must keep registrar_reconcile_required=true when domain was purchased without a saved orderId'
	);

	// 3. Next webhook/return replay does NOT stop at already_terminal; it re-reconciles and finishes attachment.
	const recovered = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		groupId: 'group-1',
		paymentIntentId: 'pi_sdk_no_orderid_1',
		deps: makeDeps(new Date(staleNow.getTime() + 10_000))
	});
	assert.equal(recovered.ok, true);
	assert.equal(recovered.reason, 'registered');
	assert.equal(buyCalls, 1, 'never repurchased domain');
	assert.equal(getDomainCalls, 2);
	assert.equal(supabase.tables.group_site_domain_orders[0].status, 'registered');
	assert.equal(supabase.tables.group_site_domains.length, 1);
	assert.equal(supabase.tables.group_site_domains[0].status, 'active');
});

/** @type {string} */
const accountingTestDatabaseUrl = /** @type {any} */ (process.env.ACCOUNTING_TEST_DATABASE_URL);

/**
 * @param {string} connection
 * @param {string} sql
 */
const runPgSqlSync = (connection, sql) =>
	execFileSync('psql', [connection, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
		input: sql,
		encoding: 'utf8',
		stdio: ['pipe', 'pipe', 'pipe']
	}).trim();

/**
 * @param {string} connection
 * @param {string} sql
 * @returns {Promise<string>}
 */
const runPgSqlAsync = (connection, sql) =>
	new Promise((resolve, reject) => {
		const child = spawn('psql', [connection, '-X', '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-q'], {
			stdio: ['pipe', 'pipe', 'pipe']
		});
		let stdout = '';
		let stderr = '';
		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', (chunk) => {
			stdout += chunk;
		});
		child.stderr.on('data', (chunk) => {
			stderr += chunk;
		});
		child.on('error', reject);
		child.on('close', (code) => {
			if (code === 0) {
				resolve(stdout.trim());
			} else {
				reject(new Error(stderr.trim() || `psql exited with code ${code}`));
			}
		});
		child.stdin.end(sql);
	});

/**
 * @param {any} value
 * @returns {string}
 */
const pgSqlLiteral = (value) => {
	if (value === null || value === undefined) return 'NULL';
	if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
	if (typeof value === 'number' && Number.isFinite(value)) return String(value);
	return `'${String(value).replace(/'/g, "''")}'`;
};

/**
 * @param {string} connection
 * @param {{ onBeforeMutation?: (info: { tableName: string, mode: string, payload: any }) => Error | null | undefined }} [adapterOptions]
 * @returns {any}
 */
const createPostgresDomainAdapter = (connection, adapterOptions = {}) => ({
	async rpc(/** @type {string} */ fnName, /** @type {Record<string, any>} */ args = {}) {
		assert.match(fnName, /^[a-z0-9_]+$/);
		const payloadJson = JSON.stringify(args.p_payload ?? {});
		assert.ok(!payloadJson.includes('$pgjson$'));
		try {
			const rawJson = await runPgSqlAsync(
				connection,
				`SELECT (public.${fnName}($pgjson$${payloadJson}$pgjson$::jsonb))::text;`
			);
			return { data: rawJson ? JSON.parse(rawJson) : null, error: null };
		} catch (err) {
			return {
				data: null,
				error: err instanceof Error ? err : new Error(String(err))
			};
		}
	},
	from(/** @type {string} */ tableName) {
		assert.match(tableName, /^[a-z0-9_]+$/);
		/** @type {Array<{ type: string, column: string, operator?: string, value: any }>} */
		const filters = [];
		/** @type {{ column: string, ascending: boolean } | null} */
		let orderSpec = null;
		/** @type {number | null} */
		let limitCount = null;
		/** @type {'select' | 'insert' | 'update' | 'upsert' | 'delete'} */
		let mode = 'select';
		/** @type {any} */
		let mutationPayload = null;
		let upsertConflictKey = 'id';
		/** @type {Promise<{ rows: any[], error: Error | null }> | null} */
		let pendingExecution = null;

		const buildWhereClause = (/** @type {string} */ alias) => {
			if (!filters.length) return '';
			const parts = filters.map((filter) => {
				assert.match(filter.column, /^[a-z0-9_]+$/);
				const colRef = `${alias}.${filter.column}`;
				if (filter.type === 'eq') return `${colRef} = ${pgSqlLiteral(filter.value)}`;
				if (filter.type === 'is') {
					if (filter.value === null) return `${colRef} IS NULL`;
					return `${colRef} IS ${filter.value ? 'TRUE' : 'FALSE'}`;
				}
				if (filter.type === 'not') {
					if (filter.operator === 'is' && filter.value === null) {
						return `${colRef} IS NOT NULL`;
					}
					if (filter.operator === 'eq') {
						return `${colRef} IS DISTINCT FROM ${pgSqlLiteral(filter.value)}`;
					}
				}
				if (filter.type === 'in') {
					const list = Array.isArray(filter.value) ? filter.value : [];
					if (!list.length) return 'FALSE';
					return `${colRef} IN (${list.map((entry) => pgSqlLiteral(entry)).join(', ')})`;
				}
				if (filter.type === 'lte') return `${colRef} <= ${pgSqlLiteral(filter.value)}`;
				return 'TRUE';
			});
			return `WHERE ${parts.join(' AND ')}`;
		};

		const execute = async () => {
			if (mode !== 'select' && typeof adapterOptions.onBeforeMutation === 'function') {
				const maybeErr = adapterOptions.onBeforeMutation({
					tableName,
					mode,
					payload: mutationPayload
				});
				if (maybeErr) {
					return { rows: [], error: maybeErr };
				}
			}

			try {
				let sql = '';
				if (mode === 'select') {
					const whereSql = buildWhereClause('t');
					const orderSql = orderSpec
						? `ORDER BY t.${orderSpec.column} ${orderSpec.ascending ? 'ASC' : 'DESC'}`
						: '';
					const limitSql = limitCount !== null ? `LIMIT ${Number(limitCount)}` : '';
					sql = `
						WITH selected AS (
							SELECT t.* FROM public.${tableName} AS t
							${whereSql}
							${orderSql}
							${limitSql}
						)
						SELECT coalesce(json_agg(row_to_json(selected)), '[]'::json)::text FROM selected;
					`;
				} else if (mode === 'insert' || mode === 'upsert') {
					const items = (Array.isArray(mutationPayload) ? mutationPayload : [mutationPayload]).map(
						(item) =>
							Object.fromEntries(Object.entries(item || {}).filter(([, val]) => val !== undefined))
					);
					const columns = Array.from(new Set(items.flatMap((item) => Object.keys(item))));
					columns.forEach((col) => assert.match(col, /^[a-z0-9_]+$/));
					const jsonText = JSON.stringify(items);
					assert.ok(!jsonText.includes('$pgjson$'));
					const colList = columns.join(', ');
					const conflictCols = upsertConflictKey
						.split(',')
						.map((part) => part.trim())
						.filter(Boolean);
					conflictCols.forEach((col) => assert.match(col, /^[a-z0-9_]+$/));
					const conflictSql =
						mode === 'upsert'
							? `ON CONFLICT (${conflictCols.join(', ')}) DO UPDATE SET ${columns
									.map((col) => `${col} = EXCLUDED.${col}`)
									.join(', ')}`
							: '';
					sql = `
						WITH src AS (
							SELECT * FROM jsonb_populate_recordset(NULL::public.${tableName}, $pgjson$${jsonText}$pgjson$::jsonb)
						),
						mutated AS (
							INSERT INTO public.${tableName} (${colList})
							SELECT ${colList} FROM src
							${conflictSql}
							RETURNING *
						)
						SELECT coalesce(json_agg(row_to_json(mutated)), '[]'::json)::text FROM mutated;
					`;
				} else if (mode === 'update') {
					const cleanObj = Object.fromEntries(
						Object.entries(mutationPayload || {}).filter(([, val]) => val !== undefined)
					);
					const columns = Object.keys(cleanObj);
					columns.forEach((col) => assert.match(col, /^[a-z0-9_]+$/));
					const jsonText = JSON.stringify(cleanObj);
					assert.ok(!jsonText.includes('$pgjson$'));
					const setSql = columns.map((col) => `${col} = src.${col}`).join(', ');
					const whereSql = buildWhereClause('t');
					sql = `
						WITH src AS (
							SELECT * FROM jsonb_populate_record(NULL::public.${tableName}, $pgjson$${jsonText}$pgjson$::jsonb)
						),
						mutated AS (
							UPDATE public.${tableName} AS t
							SET ${setSql}
							FROM src
							${whereSql}
							RETURNING t.*
						)
						SELECT coalesce(json_agg(row_to_json(mutated)), '[]'::json)::text FROM mutated;
					`;
				} else if (mode === 'delete') {
					const whereSql = buildWhereClause('t');
					sql = `
						WITH mutated AS (
							DELETE FROM public.${tableName} AS t
							${whereSql}
							RETURNING t.*
						)
						SELECT coalesce(json_agg(row_to_json(mutated)), '[]'::json)::text FROM mutated;
					`;
				}

				const rawJson = await runPgSqlAsync(connection, sql);
				/** @type {any[]} */
				const rows = rawJson ? JSON.parse(rawJson) : [];
				return { rows, error: null };
			} catch (err) {
				return {
					rows: [],
					error: err instanceof Error ? err : new Error(String(err))
				};
			}
		};

		const ensureExecuted = () => {
			if (!pendingExecution) {
				pendingExecution = execute();
			}
			return pendingExecution;
		};

		const builder = {
			select() {
				return builder;
			},
			insert(/** @type {any} */ payload) {
				mode = 'insert';
				mutationPayload = payload;
				return builder;
			},
			update(/** @type {any} */ payload) {
				mode = 'update';
				mutationPayload = payload;
				return builder;
			},
			upsert(/** @type {any} */ payload, /** @type {{ onConflict?: string }} */ opts = {}) {
				mode = 'upsert';
				mutationPayload = payload;
				upsertConflictKey = opts.onConflict || 'id';
				return builder;
			},
			delete() {
				mode = 'delete';
				return builder;
			},
			eq(/** @type {string} */ column, /** @type {any} */ value) {
				filters.push({ type: 'eq', column, value });
				return builder;
			},
			is(/** @type {string} */ column, /** @type {any} */ value) {
				filters.push({ type: 'is', column, value });
				return builder;
			},
			not(/** @type {string} */ column, /** @type {string} */ operator, /** @type {any} */ value) {
				filters.push({ type: 'not', column, operator, value });
				return builder;
			},
			in(/** @type {string} */ column, /** @type {any} */ value) {
				filters.push({ type: 'in', column, value });
				return builder;
			},
			lte(/** @type {string} */ column, /** @type {any} */ value) {
				filters.push({ type: 'lte', column, value });
				return builder;
			},
			order(/** @type {string} */ column, /** @type {{ ascending?: boolean }} */ opts = {}) {
				assert.match(column, /^[a-z0-9_]+$/);
				orderSpec = { column, ascending: opts.ascending !== false };
				return builder;
			},
			limit(/** @type {number} */ count) {
				limitCount = count;
				return builder;
			},
			async maybeSingle() {
				const { rows, error } = await ensureExecuted();
				if (error) return { data: null, error };
				return { data: rows[0] ?? null, error: null };
			},
			async single() {
				const { rows, error } = await ensureExecuted();
				if (error) return { data: null, error };
				if (!rows[0]) return { data: null, error: new Error('Row not found.') };
				return { data: rows[0], error: null };
			},
			then(/** @type {any} */ onFulfilled, /** @type {any} */ onRejected) {
				return ensureExecuted()
					.then(({ rows, error }) => ({
						data: error ? null : rows,
						error
					}))
					.then(onFulfilled, onRejected);
			}
		};
		return builder;
	}
});

test(
	'PostgreSQL 17 integration: interrupted purchase reconciliation, concurrent stale-claim CAS replay, attachment retry without orderId, and refund recovery',
	{ skip: !accountingTestDatabaseUrl },
	async () => {
		if (!accountingTestDatabaseUrl) return;
		const parsedDbUrl = new URL(accountingTestDatabaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsedDbUrl.hostname));
		const dbName = `domain_orders_reconcile_test_${process.pid}`;
		const runSqlSync = runPgSqlSync;

		runSqlSync(
			accountingTestDatabaseUrl,
			fs.readFileSync('supabase/tests/bootstrap_roles.sql', 'utf8')
		);
		runSqlSync(accountingTestDatabaseUrl, `create database ${dbName}`);
		parsedDbUrl.pathname = `/${dbName}`;
		const testDbUrl = parsedDbUrl.toString();

		const groupId = '00000000-0000-0000-0000-000000000101';
		const userId = '00000000-0000-0000-0000-000000000201';
		const orderInterruptedId = '00000000-0000-0000-0000-000000000301';
		const orderAttachRetryId = '00000000-0000-0000-0000-000000000302';
		const orderRefundId = '00000000-0000-0000-0000-000000000303';

		try {
			const baselineLines = fs
				.readFileSync('supabase/tests/baseline_pre_2025_schema.sql', 'utf8')
				.split('\n');
			const domainSchemaStart = baselineLines.findIndex((line) =>
				line.startsWith('create table if not exists public.group_site_domains (')
			);
			assert.ok(domainSchemaStart > 0, 'located group_site_domains DDL in baseline schema');
			const domainDdl = baselineLines.slice(domainSchemaStart).join('\n');
			const checkoutAdmissionMigrationSql = fs.readFileSync(
				'supabase/migrations/20261130231500_admit_group_site_domain_checkout.sql',
				'utf8'
			);

			runSqlSync(
				testDbUrl,
				`
				create schema if not exists extensions;
				create extension if not exists pgcrypto with schema extensions;
				create extension if not exists "uuid-ossp" with schema extensions;
				create schema if not exists auth;
				create table auth.users (id uuid primary key);
				create table public.groups (
					id uuid primary key default extensions.uuid_generate_v4(),
					name text not null,
					slug text not null unique,
					created_at timestamptz not null default timezone('utc', now()),
					updated_at timestamptz not null default timezone('utc', now())
				);
				create table public.donation_accounts (
					id text primary key,
					stripe_account_id text,
					charges_enabled boolean not null default false
				);
				${domainDdl}
				${checkoutAdmissionMigrationSql}
				insert into auth.users (id) values ('${userId}');
				insert into public.groups (id, name, slug) values ('${groupId}', 'Desert Spokes', 'desert-spokes');
				insert into public.donation_accounts (id, stripe_account_id, charges_enabled)
					values ('main', 'acct_pg_connected', true);
				`
			);

			let failSaveOrderIdOnce = true;
			let failAttachRetryOnce = true;
			let buyCallsInterrupted = 0;
			let getDomainCallsInterrupted = 0;
			let buyCallsAttachRetry = 0;
			/** @type {Record<string, any> | null} */
			let pgPurchasedInterrupted = null;
			/** @type {Record<string, any> | null} */
			let pgPurchasedAttachRetry = null;
			/** @type {any[]} */
			const pgCreatedRefunds = [];

			const pgSupabase = createPostgresDomainAdapter(testDbUrl, {
				onBeforeMutation({ tableName, mode, payload }) {
					if (
						failSaveOrderIdOnce &&
						tableName === 'group_site_domain_orders' &&
						mode === 'update' &&
						payload?.vercel_order_id
					) {
						failSaveOrderIdOnce = false;
						return new Error('Postgres connection dropped before saving vercel_order_id');
					}
					return null;
				}
			});

			const t0 = new Date('2026-11-30T16:00:00.000Z');
			const insertSeed = await pgSupabase.from('group_site_domain_orders').insert([
				{
					id: orderInterruptedId,
					group_id: groupId,
					requested_domain: 'pg-interrupted.bike',
					status: 'checkout_pending',
					years: 1,
					currency: 'USD',
					base_price_cents: 1400,
					markup_cents: 100,
					stripe_fee_cents: 76,
					total_cents: 1576,
					contact_information: validContact,
					stripe_connected_account_id: 'acct_pg_connected',
					stripe_payment_intent_id: 'pi_pg_interrupted_1',
					stripe_customer_id: 'cus_pg_1',
					receipt_email: 'maya@desertspokes.org',
					created_by_user_id: userId,
					created_at: '2026-11-30T15:59:00.000Z',
					updated_at: '2026-11-30T15:59:00.000Z'
				},
				{
					id: orderAttachRetryId,
					group_id: groupId,
					requested_domain: 'pg-attach-retry.bike',
					status: 'registering',
					years: 1,
					currency: 'USD',
					base_price_cents: 1400,
					markup_cents: 100,
					stripe_fee_cents: 76,
					total_cents: 1576,
					contact_information: validContact,
					stripe_connected_account_id: 'acct_pg_connected',
					stripe_payment_intent_id: 'pi_pg_attach_retry_1',
					stripe_customer_id: 'cus_pg_1',
					receipt_email: 'maya@desertspokes.org',
					created_by_user_id: userId,
					paid_at: '2026-11-30T15:55:00.000Z',
					created_at: '2026-11-30T15:54:00.000Z',
					updated_at: '2026-11-30T15:55:00.000Z'
				},
				{
					id: orderRefundId,
					group_id: groupId,
					requested_domain: 'pg-refund-unbought.bike',
					status: 'failed',
					years: 1,
					currency: 'USD',
					base_price_cents: 1400,
					markup_cents: 100,
					stripe_fee_cents: 76,
					total_cents: 1576,
					contact_information: validContact,
					stripe_connected_account_id: 'acct_pg_connected',
					stripe_payment_intent_id: 'pi_pg_refund_1',
					stripe_customer_id: 'cus_pg_1',
					receipt_email: 'maya@desertspokes.org',
					created_by_user_id: userId,
					paid_at: '2026-11-30T15:50:00.000Z',
					last_error: 'Domain unavailable during registrar purchase.',
					created_at: '2026-11-30T15:49:00.000Z',
					updated_at: '2026-11-30T15:50:00.000Z'
				}
			]);
			assert.equal(insertSeed.error, null);

			pgPurchasedAttachRetry = {
				id: 'dom_pg_attach_retry',
				name: 'pg-attach-retry.bike',
				boughtAt: Date.parse('2026-11-30T15:55:01.000Z'),
				expiresAt: Date.parse('2027-11-30T15:55:01.000Z'),
				renew: true,
				verified: false
			};

			const makePgDeps = (/** @type {Date} */ now) => ({
				now,
				getDomainPriceQuote: async () => ({
					years: 1,
					purchasePriceCents: 1400,
					renewalPriceCents: 1400
				}),
				resolvePublicBaseUrl: () => 'https://3fp.org',
				getStripeClient: () => ({
					customers: {
						async create(/** @type {any} */ params) {
							return { id: 'cus_pg_recheckout', ...params };
						},
						async update(/** @type {string} */ id, /** @type {any} */ params) {
							return { id, ...params };
						}
					},
					paymentIntents: {
						async retrieve(/** @type {string} */ id) {
							const refundedTotal = pgCreatedRefunds
								.filter((entry) => entry.payment_intent === id)
								.reduce((sum, entry) => sum + entry.amount, 0);
							return {
								id,
								status: 'succeeded',
								amount: 1576,
								amount_received: 1576,
								amount_refunded: refundedTotal,
								currency: 'usd',
								customer: 'cus_pg_1',
								payment_method: 'pm_pg_1',
								metadata: {
									context: 'group_site_domain_order',
									group_id: groupId
								}
							};
						},
						async create(/** @type {any} */ params) {
							return {
								id: 'pi_pg_recheckout_1',
								client_secret: 'recheckout-ref-1',
								status: 'requires_payment_method',
								...params
							};
						}
					},
					refunds: {
						async list(/** @type {{ payment_intent: string }} */ { payment_intent }) {
							return {
								data: pgCreatedRefunds.filter((entry) => entry.payment_intent === payment_intent)
							};
						},
						async create(/** @type {any} */ params, /** @type {any} */ stripeOpts) {
							const created = {
								id: `re_pg_${pgCreatedRefunds.length + 1}`,
								status: 'succeeded',
								...params,
								stripeAccount: stripeOpts?.stripeAccount
							};
							pgCreatedRefunds.push(created);
							return created;
						}
					}
				}),
				buyDomainWithVercel: async (/** @type {{ domain: string }} */ { domain }) => {
					if (domain === 'pg-interrupted.bike') {
						buyCallsInterrupted += 1;
						pgPurchasedInterrupted = {
							id: 'dom_pg_interrupted',
							name: domain,
							boughtAt: t0.getTime() + 300,
							expiresAt: Date.parse('2027-11-30T16:00:00.000Z'),
							renew: true,
							verified: false
						};
						return { orderId: 'vord-pg-ephemeral-1' };
					}
					buyCallsAttachRetry += 1;
					return { orderId: `vord-${domain}` };
				},
				getVercelDomain: async (/** @type {string} */ domain) => {
					if (domain === 'pg-interrupted.bike') {
						getDomainCallsInterrupted += 1;
						await new Promise((resolve) => setTimeout(resolve, 25));
						return pgPurchasedInterrupted;
					}
					if (domain === 'pg-attach-retry.bike') {
						return pgPurchasedAttachRetry;
					}
					return null;
				},
				getVercelDomainAvailability: async () => ({ available: false }),
				addDomainToMicrositeProject: async (/** @type {string} */ domain) => {
					if (domain === 'pg-attach-retry.bike' && failAttachRetryOnce) {
						failAttachRetryOnce = false;
						throw new Error('Transient microsite project attach failure on Postgres order');
					}
					return {
						name: domain,
						verified: false,
						verification: []
					};
				},
				getDomainConfigForProject: async () => ({ misconfigured: true }),
				autoProvisionEmailSenderForRegisteredDomain: async () => ({ ok: true }),
				sendEmail: async () => ({ ok: true })
			});

			// 1. Purchase succeeds at Vercel Registrar, then DB write of vercel_order_id drops.
			await assert.rejects(
				() =>
					finalizeDomainOrderByPaymentIntentId({
						serviceSupabase: pgSupabase,
						groupId,
						paymentIntentId: 'pi_pg_interrupted_1',
						deps: makePgDeps(t0)
					}),
				/Postgres connection dropped before saving vercel_order_id/
			);
			assert.equal(buyCallsInterrupted, 1);

			const interruptedRowJson = runSqlSync(
				testDbUrl,
				`select row_to_json(t)::text from public.group_site_domain_orders t where id = '${orderInterruptedId}';`
			);
			const interruptedRow = JSON.parse(interruptedRowJson);
			assert.equal(interruptedRow.status, 'registering');
			assert.equal(interruptedRow.vercel_order_id, null);

			// 2. Fresh replay (+30s) hits active claim lease and returns already_registering.
			const freshReplay = await finalizeDomainOrderByPaymentIntentId({
				serviceSupabase: pgSupabase,
				groupId,
				paymentIntentId: 'pi_pg_interrupted_1',
				deps: makePgDeps(new Date(t0.getTime() + 30_000))
			});
			assert.equal(freshReplay.reason, 'already_registering');
			assert.equal(getDomainCallsInterrupted, 0);

			// 3. Concurrent stale-claim replays (+125s) race against real PostgreSQL MVCC row locking:
			// exactly ONE caller wins the CAS update and attaches the domain without buying twice.
			const staleNow = new Date(t0.getTime() + DOMAIN_REGISTRATION_CLAIM_LEASE_MS + 5_000);
			const [pgReplayA, pgReplayB] = await Promise.all([
				finalizeDomainOrderByPaymentIntentId({
					serviceSupabase: pgSupabase,
					groupId,
					paymentIntentId: 'pi_pg_interrupted_1',
					deps: makePgDeps(staleNow)
				}),
				finalizeDomainOrderByPaymentIntentId({
					serviceSupabase: pgSupabase,
					paymentIntentId: 'pi_pg_interrupted_1',
					deps: makePgDeps(staleNow)
				})
			]);
			assert.equal(buyCallsInterrupted, 1, 'registrar purchase never repeated under Postgres CAS');
			assert.equal(getDomainCallsInterrupted, 1, 'only winning CAS worker queried registrar');
			assert.deepEqual([pgReplayA.reason, pgReplayB.reason].sort(), [
				'already_registering',
				'registered'
			]);

			const recoveredOrder = JSON.parse(
				runSqlSync(
					testDbUrl,
					`select row_to_json(t)::text from public.group_site_domain_orders t where id = '${orderInterruptedId}';`
				)
			);
			assert.equal(recoveredOrder.status, 'registered');
			assert.ok(recoveredOrder.domain_id);

			const domainCount = Number(
				runSqlSync(
					testDbUrl,
					`select count(*) from public.group_site_domains where group_id = '${groupId}' and domain = 'pg-interrupted.bike';`
				)
			);
			assert.equal(domainCount, 1);

			const eventTypes = JSON.parse(
				runSqlSync(
					testDbUrl,
					`select coalesce(json_agg(event_type order by created_at asc), '[]'::json)::text from public.group_site_domain_events where order_id = '${orderInterruptedId}';`
				)
			);
			assert.ok(eventTypes.includes('domain_order_save_id_interrupted'));
			assert.ok(eventTypes.includes('domain_order_reconciled_from_registrar'));
			assert.ok(eventTypes.includes('domain_order_registered'));

			// 4. Stale order whose GetDomainDomain has no orderId hits transient attach error,
			// keeps registrar_reconcile_required=true in Postgres JSONB, and succeeds on next replay.
			const firstAttachAttempt = await finalizeDomainOrderByPaymentIntentId({
				serviceSupabase: pgSupabase,
				groupId,
				paymentIntentId: 'pi_pg_attach_retry_1',
				deps: makePgDeps(staleNow)
			});
			assert.equal(firstAttachAttempt.ok, false);
			assert.equal(buyCallsAttachRetry, 0);

			const failedAttachRow = JSON.parse(
				runSqlSync(
					testDbUrl,
					`select row_to_json(t)::text from public.group_site_domain_orders t where id = '${orderAttachRetryId}';`
				)
			);
			assert.equal(failedAttachRow.status, 'failed');
			assert.equal(failedAttachRow.vercel_order_id, null);
			assert.equal(failedAttachRow.price_snapshot?.registrar_reconcile_required, true);

			const secondAttachAttempt = await finalizeDomainOrderByPaymentIntentId({
				serviceSupabase: pgSupabase,
				groupId,
				paymentIntentId: 'pi_pg_attach_retry_1',
				deps: makePgDeps(new Date(staleNow.getTime() + 10_000))
			});
			assert.equal(secondAttachAttempt.ok, true);
			assert.equal(secondAttachAttempt.reason, 'registered');
			assert.equal(buyCallsAttachRetry, 0);

			// 5. Explicit refund on unpurchased failed order records connected-account refund in Postgres
			// and unlocks a fresh PaymentIntent checkout for that domain.
			const pgRefund = await recoverOrRefundDomainOrder({
				serviceSupabase: pgSupabase,
				groupId,
				orderId: orderRefundId,
				mode: 'refund',
				initiatedByUserId: userId,
				deps: makePgDeps(staleNow)
			});
			assert.equal(pgRefund.ok, true);
			assert.equal(pgRefund.action, 'refunded');
			assert.equal(pgCreatedRefunds.length, 1);
			assert.equal(pgCreatedRefunds[0].stripeAccount, 'acct_pg_connected');

			const refundedPgRow = JSON.parse(
				runSqlSync(
					testDbUrl,
					`select row_to_json(t)::text from public.group_site_domain_orders t where id = '${orderRefundId}';`
				)
			);
			assert.equal(refundedPgRow.status, 'refunded');
			assert.equal(refundedPgRow.price_snapshot?.refund?.stripe_refund_id, 're_pg_1');

			const freshCheckout = await createDomainPaymentIntentForGroup({
				serviceSupabase: pgSupabase,
				group: { id: groupId, slug: 'desert-spokes', name: 'Desert Spokes' },
				userId,
				payload: {
					domain: 'pg-refund-unbought.bike',
					contactInformation: validContact
				},
				url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
				deps: makePgDeps(staleNow)
			});
			assert.equal(freshCheckout.ok, true);
		} finally {
			runSqlSync(accountingTestDatabaseUrl, `drop database ${dbName} with (force)`);
		}
	}
);

test('recoverOrRefundDomainOrder preserves retryable state on pending/partial refunds, refunds only remaining balance, blocks post-refund domain buys, escapes refund email HTML, and enforces /recover body size', async () => {
	const t0 = new Date('2026-11-30T17:00:00.000Z');
	const group = { id: 'group-1', slug: 'desert-spokes', name: 'Desert Spokes' };

	/** @type {Array<{ id: string, payment_intent: string, amount: number, status: string, stripeAccount?: string }>} */
	const stripeRefundRows = [
		{
			id: 'refund-partial-1',
			payment_intent: 'intent-partial-1',
			amount: 500,
			status: 'succeeded'
		}
	];
	let nextCreateStatus = 'pending';
	/** @type {number | null} */
	let nextCreateAmountOverride = null;
	let buyCalls = 0;
	/** @type {any[]} */
	const sentEmails = [];

	const supabase = createDomainSupabaseStub({
		group_site_domain_orders: [
			{
				id: 'ord-unpaid-failed-0',
				group_id: 'group-1',
				requested_domain: 'unpaid-older.bike',
				status: 'failed',
				years: 1,
				currency: 'USD',
				base_price_cents: 1400,
				markup_cents: 100,
				stripe_fee_cents: 76,
				total_cents: 1576,
				contact_information: validContact,
				paid_at: null,
				updated_at: '2026-11-30T16:00:00.000Z',
				created_at: '2026-11-30T16:00:00.000Z',
				last_error: 'Card declined.'
			},
			{
				id: 'ord-pending-ref-1',
				group_id: 'group-1',
				requested_domain: 'pending-settle.bike',
				status: 'failed',
				years: 1,
				currency: 'USD',
				base_price_cents: 1400,
				markup_cents: 100,
				stripe_fee_cents: 76,
				total_cents: 1576,
				contact_information: validContact,
				stripe_connected_account_id: 'acct-main-1',
				stripe_payment_intent_id: 'intent-pending-1',
				stripe_customer_id: 'cust-ref-1',
				receipt_email: 'maya@desertspokes.org',
				paid_at: '2026-11-30T16:50:00.000Z',
				updated_at: '2026-11-30T16:50:00.000Z',
				created_at: '2026-11-30T16:49:00.000Z',
				last_error: 'Registrar rejected <a href="https://evil.example">click</a> & retry'
			},
			{
				id: 'ord-partial-ref-1',
				group_id: 'group-1',
				requested_domain: 'partial-remainder.bike',
				status: 'failed',
				years: 1,
				currency: 'USD',
				base_price_cents: 1400,
				markup_cents: 100,
				stripe_fee_cents: 76,
				total_cents: 1576,
				contact_information: validContact,
				stripe_connected_account_id: 'acct-main-1',
				stripe_payment_intent_id: 'intent-partial-1',
				stripe_customer_id: 'cust-ref-1',
				receipt_email: 'maya@desertspokes.org',
				paid_at: '2026-11-30T16:59:30.000Z',
				updated_at: '2026-11-30T16:59:30.000Z',
				created_at: '2026-11-30T16:59:00.000Z',
				last_error: 'Domain unavailable at registrar.'
			}
		]
	});

	/** @type {string | null} */
	let failListOnceMessage = null;
	/** @type {number | null} */
	let forceIntentAmountRefundedOnce = null;

	const stripeStub = {
		paymentIntents: {
			async retrieve(/** @type {string} */ id) {
				let activeRefunded = stripeRefundRows
					.filter(
						(entry) =>
							entry.payment_intent === id && ['succeeded', 'pending'].includes(entry.status)
					)
					.reduce((sum, entry) => sum + entry.amount, 0);
				if (forceIntentAmountRefundedOnce !== null) {
					activeRefunded = forceIntentAmountRefundedOnce;
					forceIntentAmountRefundedOnce = null;
				}
				return {
					id,
					status: 'succeeded',
					amount: 1576,
					amount_received: 1576,
					amount_refunded: activeRefunded,
					currency: 'usd',
					customer: 'cust-ref-1',
					payment_method: 'method-ref-1',
					metadata: {
						context: 'group_site_domain_order',
						group_id: 'group-1'
					}
				};
			}
		},
		refunds: {
			async list(/** @type {{ payment_intent: string }} */ { payment_intent }) {
				if (failListOnceMessage) {
					const msg = failListOnceMessage;
					failListOnceMessage = null;
					const err = /** @type {any} */ (new Error(msg));
					err.statusCode = 503;
					throw err;
				}
				return {
					data: stripeRefundRows.filter((entry) => entry.payment_intent === payment_intent)
				};
			},
			async create(/** @type {any} */ params, /** @type {any} */ stripeOpts) {
				const created = {
					id: `refund-item-${stripeRefundRows.length + 1}`,
					payment_intent: params.payment_intent,
					amount: nextCreateAmountOverride ?? params.amount,
					status: nextCreateStatus,
					stripeAccount: stripeOpts?.stripeAccount
				};
				stripeRefundRows.push(created);
				return created;
			}
		}
	};

	const deps = {
		now: t0,
		getStripeClient: () => stripeStub,
		buyDomainWithVercel: async () => {
			buyCalls += 1;
			return { orderId: 'vord-unexpected-buy' };
		},
		getVercelDomain: async () => null,
		// Even if the domain becomes available again while a refund is pending/partial,
		// recovery must NOT buy the domain once a refund is in flight or partially completed.
		getVercelDomainAvailability: async () => ({ available: true }),
		sendEmail: async (/** @type {any} */ msg) => {
			sentEmails.push(msg);
			return { ok: true };
		}
	};

	// 1. Pending Stripe refund preserves durable retryable status='failed' (refund_pending=true)
	// without prematurely marking status='refunded' or sending a confirmation email.
	const pendingRes = await recoverOrRefundDomainOrder({
		serviceSupabase: supabase,
		groupId: group.id,
		orderId: 'ord-pending-ref-1',
		mode: 'refund',
		deps
	});
	assert.equal(pendingRes.ok, true);
	assert.equal(pendingRes.action, 'refund_pending');
	assert.equal(pendingRes.reason, 'refund_pending');
	assert.equal(sentEmails.length, 0, 'must not email refund confirmation while refund is pending');
	const pendingOrderRow = supabase.tables.group_site_domain_orders.find(
		(row) => row.id === 'ord-pending-ref-1'
	);
	assert.equal(pendingOrderRow.status, 'failed');
	assert.equal(pendingOrderRow.price_snapshot.refund_pending, true);

	// 2. While refund is pending, neither mode='auto' sweep, mode='retry', nor PaymentIntent replay
	// may buy the domain or create a duplicate Stripe refund.
	const sweepWhilePending = await recoverStaleDomainOrders({
		serviceSupabase: supabase,
		limit: 1,
		deps
	});
	assert.equal(sweepWhilePending.pending, 1);
	assert.equal(buyCalls, 0);
	assert.equal(
		stripeRefundRows.filter((row) => row.payment_intent === 'intent-pending-1').length,
		1,
		'must not duplicate pending refund'
	);

	const retryBlockedWhileRefunding = await recoverOrRefundDomainOrder({
		serviceSupabase: supabase,
		groupId: group.id,
		orderId: 'ord-pending-ref-1',
		mode: 'retry',
		deps
	});
	assert.equal(retryBlockedWhileRefunding.ok, false);
	assert.equal(retryBlockedWhileRefunding.status, 409);
	assert.equal(buyCalls, 0);

	const finalizeBlockedAfterRefund = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		groupId: group.id,
		paymentIntentId: 'intent-partial-1',
		deps
	});
	assert.equal(finalizeBlockedAfterRefund.reason, 'already_terminal');
	assert.equal(buyCalls, 0);

	// 2b. Transient stripe.refunds.list 503 failure while refund_pending=true and paymentIntent.amount_refunded=1576
	// must propagate and preserve retryable status='failed' (refund_pending=true) instead of trusting amount_refunded.
	failListOnceMessage = 'Stripe refunds.list temporarily unavailable (503)';
	await assert.rejects(
		() =>
			recoverOrRefundDomainOrder({
				serviceSupabase: supabase,
				groupId: group.id,
				orderId: 'ord-pending-ref-1',
				mode: 'auto',
				deps
			}),
		/temporarily unavailable/
	);
	const stillPendingAfterListError = supabase.tables.group_site_domain_orders.find(
		(row) => row.id === 'ord-pending-ref-1'
	);
	assert.equal(stillPendingAfterListError.status, 'failed');
	assert.equal(stillPendingAfterListError.price_snapshot.refund_pending, true);
	assert.equal(sentEmails.length, 0);

	// 3. If the pending refund later fails at Stripe (even if paymentIntents.retrieve briefly saw stale
	// amount_refunded=1576 milliseconds before refunds.list saw status='failed'), the next recovery issues
	// a replacement refund; once succeeded covers the full 1576 cents, status transitions to 'refunded'.
	const pendingStripeRefund = stripeRefundRows.find(
		(row) => row.payment_intent === 'intent-pending-1'
	);
	assert.ok(pendingStripeRefund);
	pendingStripeRefund.status = 'failed';
	forceIntentAmountRefundedOnce = 1576;
	nextCreateStatus = 'succeeded';
	const settledAfterFailure = await recoverOrRefundDomainOrder({
		serviceSupabase: supabase,
		groupId: group.id,
		orderId: 'ord-pending-ref-1',
		mode: 'auto',
		deps
	});
	assert.equal(settledAfterFailure.ok, true);
	assert.equal(settledAfterFailure.action, 'refunded');
	assert.equal(settledAfterFailure.order.status, 'refunded');
	assert.equal(settledAfterFailure.order.price_snapshot.refund_pending, false);
	assert.equal(sentEmails.length, 1);
	assert.doesNotMatch(sentEmails[0].html, /<a href=/);
	assert.match(sentEmails[0].html, /&lt;a href=&quot;https:\/\/evil\.example&quot;&gt;/);

	// 4. Existing partial succeeded refund (500 cents) causes recovery to refund ONLY the remaining 1076 cents;
	// if Stripe returns a smaller partial refund first (400 cents), recovery preserves retryable refund_incomplete
	// and refunds the final 676-cent remainder on the next pass.
	nextCreateAmountOverride = 400;
	const incompletePartial = await recoverOrRefundDomainOrder({
		serviceSupabase: supabase,
		groupId: group.id,
		orderId: 'ord-partial-ref-1',
		mode: 'refund',
		deps
	});
	assert.equal(incompletePartial.ok, false);
	assert.equal(incompletePartial.status, 502);
	assert.equal(incompletePartial.reason, 'refund_incomplete');
	const partialCreates = stripeRefundRows.filter(
		(row) => row.payment_intent === 'intent-partial-1'
	);
	assert.equal(partialCreates.length, 2);

	nextCreateAmountOverride = null;
	const completedRemainder = await recoverOrRefundDomainOrder({
		serviceSupabase: supabase,
		groupId: group.id,
		orderId: 'ord-partial-ref-1',
		mode: 'refund',
		deps
	});
	assert.equal(completedRemainder.ok, true);
	assert.equal(completedRemainder.action, 'refunded');
	assert.equal(completedRemainder.order.status, 'refunded');
	const allPartialRefunds = stripeRefundRows.filter(
		(row) => row.payment_intent === 'intent-partial-1' && row.status === 'succeeded'
	);
	assert.deepEqual(
		allPartialRefunds.map((row) => row.amount),
		[500, 400, 676],
		'idempotently refunded exact unrefunded remainder to reach 1576 cents'
	);

	// 5. Oversized JSON request body (> 32 KiB) on POST /orders/[orderId]/recover returns 413.
	__setMockGroupSiteAuth({
		ok: true,
		userId: 'user-1',
		group,
		serviceSupabase: supabase
	});
	const oversizedBody = JSON.stringify({ action: 'refund', reason: 'x'.repeat(40 * 1024) });
	const oversizedRes = await postRecoverDomainOrder(
		/** @type {any} */ ({
			cookies: {},
			params: { slug: 'desert-spokes', orderId: 'ord-partial-ref-1' },
			request: new Request(
				'https://3fp.org/api/groups/desert-spokes/domains/orders/ord-partial-ref-1/recover',
				{
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'Content-Length': String(Buffer.byteLength(oversizedBody))
					},
					body: oversizedBody
				}
			)
		})
	);
	assert.equal(oversizedRes.status, 413);
});

test(
	'PostgreSQL 17 concurrency: shared durable admission, persisted Stripe idempotency keys, and prior-pointer CAS with loser cleanup across empty, replacement, and mixed checkout paths',
	{ skip: !accountingTestDatabaseUrl },
	async () => {
		if (!accountingTestDatabaseUrl) return;
		const parsedDbUrl = new URL(accountingTestDatabaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsedDbUrl.hostname));
		const dbName = `domain_orders_concurrency_test_${process.pid}`;

		runPgSqlSync(
			accountingTestDatabaseUrl,
			fs.readFileSync('supabase/tests/bootstrap_roles.sql', 'utf8')
		);
		runPgSqlSync(accountingTestDatabaseUrl, `create database ${dbName}`);
		parsedDbUrl.pathname = `/${dbName}`;
		const testDbUrl = parsedDbUrl.toString();

		const groupId = '00000000-0000-0000-0000-000000000111';
		const userId = '00000000-0000-0000-0000-000000000211';
		const legacyOlderDupId = '00000000-0000-0000-0000-000000000401';
		const legacyNewerKeepId = '00000000-0000-0000-0000-000000000402';
		const group = { id: groupId, slug: 'desert-spokes', name: 'Desert Spokes' };

		/**
		 * Creates a 2-party async barrier so two concurrent Stripe creations both complete
		 * before either caller runs its post-Stripe PostgreSQL prior-pointer CAS update.
		 * @param {number} parties
		 */
		const createBarrier = (parties) => {
			let arrived = 0;
			/** @type {(() => void) | null} */
			let release = null;
			const waitPromise = new Promise((resolve) => {
				release = /** @type {() => void} */ (resolve);
			});
			return async () => {
				arrived += 1;
				if (arrived >= parties && release) {
					release();
				}
				await waitPromise;
			};
		};

		try {
			const baselineLines = fs
				.readFileSync('supabase/tests/baseline_pre_2025_schema.sql', 'utf8')
				.split('\n');
			const domainSchemaStart = baselineLines.findIndex((line) =>
				line.startsWith('create table if not exists public.group_site_domains (')
			);
			assert.ok(domainSchemaStart > 0);
			const domainDdl = baselineLines.slice(domainSchemaStart).join('\n');
			const checkoutAdmissionMigrationSql = fs.readFileSync(
				'supabase/migrations/20261130231500_admit_group_site_domain_checkout.sql',
				'utf8'
			);

			// 1. Seed legacy duplicate unpaid checkout_pending rows BEFORE applying the migration,
			// then apply the migration and verify backup + demotion + partial unique index.
			runPgSqlSync(
				testDbUrl,
				`
				create schema if not exists extensions;
				create extension if not exists pgcrypto with schema extensions;
				create extension if not exists "uuid-ossp" with schema extensions;
				create schema if not exists auth;
				create table auth.users (id uuid primary key);
				create table public.groups (
					id uuid primary key default extensions.uuid_generate_v4(),
					name text not null,
					slug text not null unique,
					created_at timestamptz not null default timezone('utc', now()),
					updated_at timestamptz not null default timezone('utc', now())
				);
				create table public.donation_accounts (
					id text primary key,
					stripe_account_id text,
					charges_enabled boolean not null default false
				);
				${domainDdl}
				insert into auth.users (id) values ('${userId}');
				insert into public.groups (id, name, slug) values ('${groupId}', 'Desert Spokes', 'desert-spokes');
				insert into public.donation_accounts (id, stripe_account_id, charges_enabled)
					values ('main', 'acct_pg_connected', true);
				insert into public.group_site_domain_orders (
					id, group_id, requested_domain, status, years, currency,
					base_price_cents, markup_cents, stripe_fee_cents, total_cents,
					stripe_connected_account_id, stripe_payment_intent_id, created_at, updated_at
				) values
					('${legacyOlderDupId}', '${groupId}', 'legacy-dup.bike', 'checkout_pending', 1, 'USD',
					 1400, 100, 76, 1576, 'acct_pg_connected', null,
					 '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z'),
					('${legacyNewerKeepId}', '${groupId}', 'LEGACY-DUP.BIKE', 'checkout_pending', 1, 'USD',
					 1400, 100, 76, 1576, 'acct_pg_connected', 'pi_legacy_keep',
					 '2026-11-29T00:05:00Z', '2026-11-29T00:05:00Z');
				`
			);

			runPgSqlSync(testDbUrl, checkoutAdmissionMigrationSql);

			const migrationCheck = JSON.parse(
				runPgSqlSync(
					testDbUrl,
					`
					select json_build_object(
						'older_status', (select status from public.group_site_domain_orders where id = '${legacyOlderDupId}'),
						'newer_status', (select status from public.group_site_domain_orders where id = '${legacyNewerKeepId}'),
						'backup_count', (select count(*) from public.group_site_domain_orders_duplicate_pending_backup_20261130 where order_id = '${legacyOlderDupId}'),
						'backup_rls', (select relrowsecurity from pg_class where oid = 'public.group_site_domain_orders_duplicate_pending_backup_20261130'::regclass),
						'anon_has_select', has_table_privilege('anon', 'public.group_site_domain_orders_duplicate_pending_backup_20261130', 'SELECT'),
						'auth_has_select', has_table_privilege('authenticated', 'public.group_site_domain_orders_duplicate_pending_backup_20261130', 'SELECT'),
						'anon_can_exec_admit', has_function_privilege('anon', 'public.admit_group_site_domain_checkout(jsonb)', 'EXECUTE'),
						'auth_can_exec_admit', has_function_privilege('authenticated', 'public.admit_group_site_domain_checkout(jsonb)', 'EXECUTE')
					)::text;
					`
				)
			);
			assert.equal(migrationCheck.older_status, 'cancelled');
			assert.equal(migrationCheck.newer_status, 'checkout_pending');
			assert.equal(migrationCheck.backup_count, 1);
			assert.equal(migrationCheck.backup_rls, true);
			assert.equal(migrationCheck.anon_has_select, false);
			assert.equal(migrationCheck.auth_has_select, false);
			assert.equal(migrationCheck.anon_can_exec_admit, false);
			assert.equal(migrationCheck.auth_can_exec_admit, false);

			assert.throws(
				() =>
					runPgSqlSync(
						testDbUrl,
						`
						insert into public.group_site_domain_orders (
							group_id, requested_domain, status, years, currency,
							base_price_cents, markup_cents, stripe_fee_cents, total_cents
						) values (
							'${groupId}', '  legacy-dup.bike  ', 'quoted', 1, 'USD', 1400, 100, 76, 1576
						);
						`
					),
				/group_site_domain_orders_active_checkout_uidx/
			);

			const pgSupabase = createPostgresDomainAdapter(testDbUrl);

			/** @type {Record<string, any>} */
			const stripeCustomers = {};
			/** @type {Record<string, any>} */
			const stripeIntents = {};
			/** @type {Record<string, any>} */
			const stripeSessions = {};
			/** @type {Map<string, any>} */
			const idempotencyCache = new Map();
			/** @type {any[]} */
			const recordedIntentCreates = [];
			/** @type {any[]} */
			const recordedCustomerCreates = [];
			/** @type {any[]} */
			const recordedSessionCreates = [];
			/** @type {any[]} */
			const recordedIntentCancels = [];
			/** @type {any[]} */
			const recordedSessionExpires = [];
			let seq = 1;
			/** @type {((kind: 'pi' | 'cs', domain: string, options: any) => Promise<void>) | null} */
			let onStripeCreateHook = null;
			/** @type {((kind: 'pi' | 'cs', id: string) => Promise<void>) | null} */
			let onStripeRetrieveHook = null;

			const stripePgDouble = {
				customers: {
					async create(/** @type {any} */ params, /** @type {any} */ options = {}) {
						recordedCustomerCreates.push({ params, options });
						const idemKey = options?.idempotencyKey
							? `${options.stripeAccount || 'platform'}:cus:${options.idempotencyKey}`
							: '';
						if (idemKey && idempotencyCache.has(idemKey)) {
							return idempotencyCache.get(idemKey);
						}
						const id = `cus_pg_${seq++}`;
						const created = { id, ...params };
						stripeCustomers[id] = created;
						if (idemKey) idempotencyCache.set(idemKey, created);
						return created;
					},
					async update(/** @type {string} */ id, /** @type {any} */ params) {
						if (!stripeCustomers[id]) {
							const err = /** @type {any} */ (new Error('No such customer'));
							err.code = 'resource_missing';
							throw err;
						}
						stripeCustomers[id] = { ...stripeCustomers[id], ...params };
						return stripeCustomers[id];
					}
				},
				paymentIntents: {
					async retrieve(/** @type {string} */ id) {
						if (onStripeRetrieveHook) {
							await onStripeRetrieveHook('pi', id);
						}
						if (!stripeIntents[id]) {
							const err = /** @type {any} */ (new Error('No such payment_intent'));
							err.code = 'resource_missing';
							throw err;
						}
						return stripeIntents[id];
					},
					async update(/** @type {string} */ id, /** @type {any} */ params) {
						if (!stripeIntents[id] || stripeIntents[id].status !== 'requires_payment_method') {
							throw new Error(
								`Cannot update PaymentIntent ${id} in state ${stripeIntents[id]?.status}`
							);
						}
						stripeIntents[id] = { ...stripeIntents[id], ...params };
						return stripeIntents[id];
					},
					async cancel(
						/** @type {string} */ id,
						/** @type {any} */ params,
						/** @type {any} */ options
					) {
						recordedIntentCancels.push({ id, params, options });
						if (!stripeIntents[id]) {
							const err = /** @type {any} */ (new Error('No such payment_intent'));
							err.code = 'resource_missing';
							throw err;
						}
						if (['succeeded', 'processing'].includes(stripeIntents[id].status)) {
							throw new Error(
								`Cannot cancel PaymentIntent ${id} in state ${stripeIntents[id].status}`
							);
						}
						stripeIntents[id] = { ...stripeIntents[id], status: 'canceled' };
						return stripeIntents[id];
					},
					async create(/** @type {any} */ params, /** @type {any} */ options = {}) {
						const domain = params?.metadata?.domain || '';
						recordedIntentCreates.push({ domain, params, options });
						if (onStripeCreateHook) {
							await onStripeCreateHook('pi', domain, options);
						}
						const idemKey = options?.idempotencyKey
							? `${options.stripeAccount || 'platform'}:pi:${options.idempotencyKey}`
							: '';
						if (idemKey && idempotencyCache.has(idemKey)) {
							return idempotencyCache.get(idemKey);
						}
						const id = `pi_pg_${seq++}`;
						const created = {
							id,
							status: 'requires_payment_method',
							client_secret: `intent-ref-${id}`,
							...params
						};
						stripeIntents[id] = created;
						if (idemKey) idempotencyCache.set(idemKey, created);
						return created;
					}
				},
				checkout: {
					sessions: {
						async retrieve(/** @type {string} */ id) {
							if (onStripeRetrieveHook) {
								await onStripeRetrieveHook('cs', id);
							}
							if (!stripeSessions[id]) {
								const err = /** @type {any} */ (new Error('No such checkout.session'));
								err.code = 'resource_missing';
								throw err;
							}
							return stripeSessions[id];
						},
						async expire(
							/** @type {string} */ id,
							/** @type {any} */ params,
							/** @type {any} */ options
						) {
							recordedSessionExpires.push({ id, params, options });
							if (!stripeSessions[id]) {
								const err = /** @type {any} */ (new Error('No such checkout.session'));
								err.code = 'resource_missing';
								throw err;
							}
							if (stripeSessions[id].payment_status === 'paid') {
								throw new Error(`Cannot expire paid session ${id}`);
							}
							stripeSessions[id] = { ...stripeSessions[id], status: 'expired' };
							return stripeSessions[id];
						},
						async create(/** @type {any} */ params, /** @type {any} */ options = {}) {
							const domain = params?.metadata?.domain || '';
							recordedSessionCreates.push({ domain, params, options });
							if (onStripeCreateHook) {
								await onStripeCreateHook('cs', domain, options);
							}
							const idemKey = options?.idempotencyKey
								? `${options.stripeAccount || 'platform'}:cs:${options.idempotencyKey}`
								: '';
							if (idemKey && idempotencyCache.has(idemKey)) {
								return idempotencyCache.get(idemKey);
							}
							const id = `cs_pg_${seq++}`;
							const created = {
								id,
								status: 'open',
								payment_status: 'unpaid',
								amount_total: 1576,
								currency: 'usd',
								customer_email: params?.customer_email || '',
								url: `https://checkout.stripe.com/c/pay/${id}`
							};
							stripeSessions[id] = created;
							if (idemKey) idempotencyCache.set(idemKey, created);
							return created;
						}
					}
				}
			};

			const pgDeps = {
				getDomainPriceQuote: async () => ({
					years: 1,
					purchasePriceCents: 1400,
					renewalPriceCents: 1400
				}),
				getStripeClient: () => stripePgDouble,
				resolvePublicBaseUrl: () => 'https://3fp.org'
			};

			const contactAlt = {
				...validContact,
				email: 'alt-treasurer@desertspokes.org'
			};

			// 2. Empty-state identical concurrency: durable PostgreSQL admission happens BEFORE Stripe creation,
			// both callers share the exact same persisted Stripe idempotency keys, and neither cancels the shared PI.
			const sameEmptyBarrier = createBarrier(2);
			/** @type {any[]} */
			const durablePreStripeSnapshots = [];
			onStripeCreateHook = async (_kind, domain) => {
				if (domain === 'pg-empty-same.bike') {
					const snap = JSON.parse(
						await runPgSqlAsync(
							testDbUrl,
							`
							select json_build_object(
								'count', count(*),
								'status', max(status),
								'pi_before_stripe', max(stripe_payment_intent_id),
								'admission', (array_agg(price_snapshot->'checkout_admission'))[1]
							)::text
							from public.group_site_domain_orders
							where requested_domain = 'pg-empty-same.bike';
							`
						)
					);
					durablePreStripeSnapshots.push(snap);
					await sameEmptyBarrier();
				}
			};

			const [sameResA, sameResB] = await Promise.all([
				createDomainPaymentIntentForGroup({
					serviceSupabase: pgSupabase,
					group,
					userId,
					payload: { domain: 'pg-empty-same.bike', contactInformation: validContact },
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
					deps: pgDeps
				}),
				createDomainPaymentIntentForGroup({
					serviceSupabase: pgSupabase,
					group,
					userId,
					payload: { domain: 'pg-empty-same.bike', contactInformation: validContact },
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
					deps: pgDeps
				})
			]);
			onStripeCreateHook = null;

			assert.equal(durablePreStripeSnapshots.length, 2);
			for (const snap of durablePreStripeSnapshots) {
				assert.equal(snap.count, 1, 'durable checkout_pending row committed BEFORE Stripe call');
				assert.equal(snap.status, 'checkout_pending');
				assert.equal(snap.pi_before_stripe, null);
				assert.equal(snap.admission?.epoch, 1);
			}
			assert.equal(sameResA.ok, true);
			assert.equal(sameResB.ok, true);
			if (sameResA.ok && sameResB.ok) {
				assert.equal(sameResA.order.id, sameResB.order.id);
				assert.equal(sameResA.paymentIntentId, sameResB.paymentIntentId);
				assert.equal(stripeIntents[sameResA.paymentIntentId].status, 'requires_payment_method');
			}
			const sameDomainCreates = recordedIntentCreates.filter(
				(entry) => entry.domain === 'pg-empty-same.bike'
			);
			assert.equal(sameDomainCreates.length, 2);
			assert.equal(
				sameDomainCreates[0].options?.idempotencyKey,
				sameDomainCreates[1].options?.idempotencyKey,
				'concurrent identical callers reused exact persisted Stripe idempotencyKey'
			);

			// 3. Empty-state divergent concurrency: two concurrent requests with different contacts create
			// distinct PaymentIntents against (null, null); prior-pointer CAS elects 1 winner and cancels the loser.
			const divergentEmptyBarrier = createBarrier(2);
			onStripeCreateHook = async (_kind, domain) => {
				if (domain === 'pg-empty-divergent.bike') {
					await divergentEmptyBarrier();
				}
			};
			const [divResA, divResB] = await Promise.all([
				createDomainPaymentIntentForGroup({
					serviceSupabase: pgSupabase,
					group,
					userId,
					payload: { domain: 'pg-empty-divergent.bike', contactInformation: validContact },
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
					deps: pgDeps
				}),
				createDomainPaymentIntentForGroup({
					serviceSupabase: pgSupabase,
					group,
					userId,
					payload: { domain: 'pg-empty-divergent.bike', contactInformation: contactAlt },
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
					deps: pgDeps
				})
			]);
			onStripeCreateHook = null;

			const divWinners = [divResA, divResB].filter((res) => res.ok);
			const divLosers = [divResA, divResB].filter((res) => !res.ok);
			assert.equal(divWinners.length, 1, 'expected exactly 1 empty-state CAS winner');
			assert.equal(divLosers.length, 1, 'expected exactly 1 empty-state CAS loser');
			assert.equal(divLosers[0].status, 409);

			const divPgRows = JSON.parse(
				runPgSqlSync(
					testDbUrl,
					`select json_agg(row_to_json(t))::text from public.group_site_domain_orders t where requested_domain = 'pg-empty-divergent.bike';`
				)
			);
			assert.equal(divPgRows.length, 1);
			assert.equal(divPgRows[0].stripe_payment_intent_id, divWinners[0].paymentIntentId);
			assert.equal(stripeIntents[divWinners[0].paymentIntentId].status, 'requires_payment_method');
			const divCreatedIds = recordedIntentCreates
				.filter((entry) => entry.domain === 'pg-empty-divergent.bike')
				.map((entry) => {
					const idem = `${entry.options.stripeAccount}:pi:${entry.options.idempotencyKey}`;
					return idempotencyCache.get(idem)?.id;
				});
			assert.equal(divCreatedIds.length, 2);
			const divLoserPiId = divCreatedIds.find((id) => id !== divWinners[0].paymentIntentId);
			assert.ok(divLoserPiId);
			assert.equal(
				stripeIntents[divLoserPiId].status,
				'canceled',
				'loser PaymentIntent was canceled after losing prior-pointer CAS'
			);

			// 4. Replacement concurrency: seed a requires_action PaymentIntent on pg-empty-divergent.bike,
			// then race two replacement PaymentIntent requests; verify epoch increments, prior PI is canceled,
			// prior-pointer CAS elects 1 winner, and the loser PI is canceled without overwriting the winner.
			const priorPiId = divWinners[0].paymentIntentId;
			stripeIntents[priorPiId].status = 'requires_action';
			const replaceBarrier = createBarrier(2);
			onStripeCreateHook = async (_kind, domain) => {
				if (domain === 'pg-empty-divergent.bike') {
					await replaceBarrier();
				}
			};
			const [repResA, repResB] = await Promise.all([
				createDomainPaymentIntentForGroup({
					serviceSupabase: pgSupabase,
					group,
					userId,
					payload: { domain: 'pg-empty-divergent.bike', contactInformation: validContact },
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
					deps: pgDeps
				}),
				createDomainPaymentIntentForGroup({
					serviceSupabase: pgSupabase,
					group,
					userId,
					payload: { domain: 'pg-empty-divergent.bike', contactInformation: contactAlt },
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
					deps: pgDeps
				})
			]);
			onStripeCreateHook = null;

			assert.equal(
				stripeIntents[priorPiId].status,
				'canceled',
				'prior requires_action PI canceled'
			);
			const repWinners = [repResA, repResB].filter((res) => res.ok);
			const repLosers = [repResA, repResB].filter((res) => !res.ok);
			assert.equal(repWinners.length, 1, 'expected 1 replacement CAS winner');
			assert.equal(repLosers.length, 1, 'expected 1 replacement CAS loser');
			assert.equal(repLosers[0].status, 409);

			const repPgRow = JSON.parse(
				runPgSqlSync(
					testDbUrl,
					`select row_to_json(t)::text from public.group_site_domain_orders t where requested_domain = 'pg-empty-divergent.bike';`
				)
			);
			assert.equal(repPgRow.stripe_payment_intent_id, repWinners[0].paymentIntentId);
			assert.equal(repPgRow.price_snapshot?.checkout_admission?.epoch, 2);
			assert.equal(repPgRow.price_snapshot?.checkout_admission?.prior_payment_intent_id, priorPiId);
			const repEpoch2Ids = recordedIntentCreates
				.filter(
					(entry) =>
						entry.domain === 'pg-empty-divergent.bike' &&
						String(entry.options?.idempotencyKey || '').includes('-e2-pi-')
				)
				.map((entry) => {
					const idem = `${entry.options.stripeAccount}:pi:${entry.options.idempotencyKey}`;
					return idempotencyCache.get(idem)?.id;
				});
			assert.equal(repEpoch2Ids.length, 2);
			const repLoserPiId = repEpoch2Ids.find((id) => id !== repWinners[0].paymentIntentId);
			assert.ok(repLoserPiId);
			assert.equal(stripeIntents[repWinners[0].paymentIntentId].status, 'requires_payment_method');
			assert.equal(stripeIntents[repLoserPiId].status, 'canceled');

			// 5a. Mixed-path empty-state concurrency: PaymentIntent + Hosted Checkout race on the same domain;
			// shared durable admission produces 1 DB row, 1 winner, and cleans up the losing Stripe object.
			const mixedEmptyBarrier = createBarrier(2);
			onStripeCreateHook = async (_kind, domain) => {
				if (domain === 'pg-mixed-empty.bike') {
					await mixedEmptyBarrier();
				}
			};
			const [mixedPiSettled, mixedCsSettled] = await Promise.allSettled([
				createDomainPaymentIntentForGroup({
					serviceSupabase: pgSupabase,
					group,
					userId,
					payload: { domain: 'pg-mixed-empty.bike', contactInformation: validContact },
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
					deps: pgDeps
				}),
				createDomainCheckoutForGroup({
					serviceSupabase: pgSupabase,
					group,
					userId,
					payload: { domain: 'pg-mixed-empty.bike', contactInformation: validContact },
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/checkout'),
					deps: pgDeps
				})
			]);
			onStripeCreateHook = null;

			assert.equal(mixedPiSettled.status, 'fulfilled');
			const mixedPiRes = mixedPiSettled.status === 'fulfilled' ? mixedPiSettled.value : null;
			const piWonMixedEmpty = Boolean(mixedPiRes?.ok);
			const csWonMixedEmpty = mixedCsSettled.status === 'fulfilled';
			assert.notEqual(
				piWonMixedEmpty,
				csWonMixedEmpty,
				'expected exactly one winner across concurrent PaymentIntent and Hosted Checkout'
			);

			const mixedEmptyRows = JSON.parse(
				runPgSqlSync(
					testDbUrl,
					`select json_agg(row_to_json(t))::text from public.group_site_domain_orders t where requested_domain = 'pg-mixed-empty.bike';`
				)
			);
			assert.equal(mixedEmptyRows.length, 1, 'single shared order row across mixed paths');
			const mixedEmptyCreatedPi = recordedIntentCreates
				.filter((entry) => entry.domain === 'pg-mixed-empty.bike')
				.map((entry) =>
					idempotencyCache.get(`${entry.options.stripeAccount}:pi:${entry.options.idempotencyKey}`)
				)[0];
			const mixedEmptyCreatedCs = recordedSessionCreates
				.filter((entry) => entry.domain === 'pg-mixed-empty.bike')
				.map((entry) =>
					idempotencyCache.get(`${entry.options.stripeAccount}:cs:${entry.options.idempotencyKey}`)
				)[0];
			assert.ok(mixedEmptyCreatedPi?.id);
			assert.ok(mixedEmptyCreatedCs?.id);

			if (piWonMixedEmpty) {
				assert.equal(mixedCsSettled.status, 'rejected');
				assert.equal(/** @type {any} */ (mixedCsSettled.reason)?.status, 409);
				assert.equal(mixedEmptyRows[0].stripe_payment_intent_id, mixedEmptyCreatedPi.id);
				assert.equal(mixedEmptyRows[0].stripe_checkout_session_id, null);
				assert.equal(stripeIntents[mixedEmptyCreatedPi.id].status, 'requires_payment_method');
				assert.equal(
					stripeSessions[mixedEmptyCreatedCs.id].status,
					'expired',
					'losing Hosted Checkout session expired on mixed-path CAS loss'
				);
			} else {
				assert.equal(mixedPiRes?.ok, false);
				assert.equal(mixedPiRes?.status, 409);
				assert.equal(mixedEmptyRows[0].stripe_checkout_session_id, mixedEmptyCreatedCs.id);
				assert.equal(mixedEmptyRows[0].stripe_payment_intent_id, null);
				assert.equal(stripeSessions[mixedEmptyCreatedCs.id].status, 'open');
				assert.equal(
					stripeIntents[mixedEmptyCreatedPi.id].status,
					'canceled',
					'losing PaymentIntent canceled on mixed-path CAS loss'
				);
			}

			// 5b. Mixed-path replacement concurrency from an existing open Hosted Checkout session:
			// seed pg-mixed-replace.bike with an open Hosted Checkout session, then race PaymentIntent vs
			// Hosted Checkout (with updated email so it replaces rather than reusing in-place).
			const seededHostedRes = await createDomainCheckoutForGroup({
				serviceSupabase: pgSupabase,
				group,
				userId,
				payload: { domain: 'pg-mixed-replace.bike', contactInformation: validContact },
				url: new URL('https://3fp.org/api/groups/desert-spokes/domains/checkout'),
				deps: pgDeps
			});
			const seededSessionId = seededHostedRes.order.stripe_checkout_session_id;
			assert.ok(seededSessionId);
			assert.equal(stripeSessions[seededSessionId].status, 'open');

			const mixedReplaceBarrier = createBarrier(2);
			onStripeCreateHook = async (_kind, domain) => {
				if (domain === 'pg-mixed-replace.bike') {
					await mixedReplaceBarrier();
				}
			};
			const [mixedRepPiSettled, mixedRepCsSettled] = await Promise.allSettled([
				createDomainPaymentIntentForGroup({
					serviceSupabase: pgSupabase,
					group,
					userId,
					payload: { domain: 'pg-mixed-replace.bike', contactInformation: validContact },
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
					deps: pgDeps
				}),
				createDomainCheckoutForGroup({
					serviceSupabase: pgSupabase,
					group,
					userId,
					payload: { domain: 'pg-mixed-replace.bike', contactInformation: contactAlt },
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/checkout'),
					deps: pgDeps
				})
			]);
			onStripeCreateHook = null;

			assert.equal(
				stripeSessions[seededSessionId].status,
				'expired',
				'prior open Hosted Checkout session expired before mixed replacement'
			);
			const mixedRepPiRes =
				mixedRepPiSettled.status === 'fulfilled' ? mixedRepPiSettled.value : null;
			const piWonMixedRep = Boolean(mixedRepPiRes?.ok);
			const csWonMixedRep = mixedRepCsSettled.status === 'fulfilled';
			assert.notEqual(piWonMixedRep, csWonMixedRep);

			const mixedRepRow = JSON.parse(
				runPgSqlSync(
					testDbUrl,
					`select row_to_json(t)::text from public.group_site_domain_orders t where requested_domain = 'pg-mixed-replace.bike';`
				)
			);
			assert.equal(mixedRepRow.price_snapshot?.checkout_admission?.epoch, 2);

			// 5c. Cross-path paid protection: once the winning Stripe pointer is paid/succeeded on Stripe,
			// starting the opposite path returns 409 without canceling/expiring or creating new Stripe objects.
			if (piWonMixedRep) {
				stripeIntents[mixedRepRow.stripe_payment_intent_id].status = 'succeeded';
				await assert.rejects(
					() =>
						createDomainCheckoutForGroup({
							serviceSupabase: pgSupabase,
							group,
							userId,
							payload: { domain: 'pg-mixed-replace.bike', contactInformation: validContact },
							url: new URL('https://3fp.org/api/groups/desert-spokes/domains/checkout'),
							deps: pgDeps
						}),
					(/** @type {any} */ err) => err?.status === 409
				);
			} else {
				stripeSessions[mixedRepRow.stripe_checkout_session_id].payment_status = 'paid';
				const blockedPi = await createDomainPaymentIntentForGroup({
					serviceSupabase: pgSupabase,
					group,
					userId,
					payload: { domain: 'pg-mixed-replace.bike', contactInformation: validContact },
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
					deps: pgDeps
				});
				assert.equal(blockedPi.ok, false);
				assert.equal(blockedPi.status, 409);
			}

			// 5d. Mixed-path concurrency from an existing requires_payment_method PaymentIntent:
			// prevents an in-place PaymentIntent update from returning 200 OK on an intent canceled by a racing Hosted Checkout.
			const seededPiRes = await createDomainPaymentIntentForGroup({
				serviceSupabase: pgSupabase,
				group,
				userId,
				payload: { domain: 'pg-mixed-inplace-pi.bike', contactInformation: validContact },
				url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
				deps: pgDeps
			});
			assert.equal(seededPiRes.ok, true);
			if (seededPiRes.ok) {
				const seededPiId = seededPiRes.paymentIntentId;
				assert.equal(stripeIntents[seededPiId].status, 'requires_payment_method');

				const mixedInplaceBarrier = createBarrier(2);
				onStripeRetrieveHook = async (kind, id) => {
					if (kind === 'pi' && id === seededPiId) {
						await mixedInplaceBarrier();
					}
				};
				const [inplacePiSettled, replaceCsSettled] = await Promise.allSettled([
					createDomainPaymentIntentForGroup({
						serviceSupabase: pgSupabase,
						group,
						userId,
						payload: { domain: 'pg-mixed-inplace-pi.bike', contactInformation: contactAlt },
						url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
						deps: pgDeps
					}),
					createDomainCheckoutForGroup({
						serviceSupabase: pgSupabase,
						group,
						userId,
						payload: { domain: 'pg-mixed-inplace-pi.bike', contactInformation: validContact },
						url: new URL('https://3fp.org/api/groups/desert-spokes/domains/checkout'),
						deps: pgDeps
					})
				]);
				onStripeRetrieveHook = null;
				const inplacePiVal =
					inplacePiSettled.status === 'fulfilled' ? inplacePiSettled.value : null;
				const piWonInplace = Boolean(inplacePiVal?.ok);
				const csWonInplace = replaceCsSettled.status === 'fulfilled';
				assert.notEqual(
					piWonInplace,
					csWonInplace,
					'strictly one winner when in-place PI update races Hosted Checkout replacement'
				);
				if (piWonInplace && inplacePiVal?.ok) {
					assert.equal(
						stripeIntents[inplacePiVal.paymentIntentId].status,
						'requires_payment_method',
						'winning PaymentIntent must remain live on Stripe'
					);
				}
			}

			// 5e. Same-mode divergent race on an existing requires_payment_method PaymentIntent:
			// prevents a losing request from mutating the winner's Stripe Customer / PaymentIntent in place,
			// while still allowing clean sequential in-place edits once the flight settles.
			const contactThird = {
				...validContact,
				firstName: 'Jordan',
				email: 'jordan-chair@desertspokes.org'
			};
			const seededSameModePi = await createDomainPaymentIntentForGroup({
				serviceSupabase: pgSupabase,
				group,
				userId,
				payload: { domain: 'pg-inplace-pi-race.bike', contactInformation: validContact },
				url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
				deps: pgDeps
			});
			assert.equal(seededSameModePi.ok, true);
			if (seededSameModePi.ok) {
				const seededSameModePiId = seededSameModePi.paymentIntentId;
				const sameModePiBarrier = createBarrier(2);
				onStripeRetrieveHook = async (kind, id) => {
					if (kind === 'pi' && id === seededSameModePiId) {
						await sameModePiBarrier();
					}
				};
				const [racePiAlt, racePiThird] = await Promise.all([
					createDomainPaymentIntentForGroup({
						serviceSupabase: pgSupabase,
						group,
						userId,
						payload: { domain: 'pg-inplace-pi-race.bike', contactInformation: contactAlt },
						url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
						deps: pgDeps
					}),
					createDomainPaymentIntentForGroup({
						serviceSupabase: pgSupabase,
						group,
						userId,
						payload: { domain: 'pg-inplace-pi-race.bike', contactInformation: contactThird },
						url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
						deps: pgDeps
					})
				]);
				onStripeRetrieveHook = null;
				const sameModePiWinners = [racePiAlt, racePiThird].filter((res) => res.ok);
				const sameModePiLosers = [racePiAlt, racePiThird].filter((res) => !res.ok);
				assert.equal(sameModePiWinners.length, 1, 'expected 1 winner on concurrent PI edit race');
				assert.equal(sameModePiLosers.length, 1, 'expected 1 loser on concurrent PI edit race');
				assert.equal(sameModePiLosers[0].status, 409);

				const sameModePiRow = JSON.parse(
					runPgSqlSync(
						testDbUrl,
						`select row_to_json(t)::text from public.group_site_domain_orders t where requested_domain = 'pg-inplace-pi-race.bike';`
					)
				);
				assert.equal(sameModePiRow.stripe_payment_intent_id, sameModePiWinners[0].paymentIntentId);
				assert.equal(sameModePiRow.price_snapshot?.checkout_admission?.in_flight, false);
				const winningStripePi = stripeIntents[sameModePiRow.stripe_payment_intent_id];
				const winningStripeCustomer = stripeCustomers[sameModePiRow.stripe_customer_id];
				assert.equal(winningStripePi?.status, 'requires_payment_method');
				assert.equal(winningStripePi?.customer, sameModePiRow.stripe_customer_id);
				assert.equal(winningStripePi?.receipt_email, sameModePiRow.receipt_email);
				assert.equal(winningStripeCustomer?.email, sameModePiRow.receipt_email);

				// Sequential follow-up edit after settlement updates in-place cleanly and advances epoch.
				const prevEpochAfterRace = sameModePiRow.price_snapshot?.checkout_admission?.epoch;
				const sequentialFollowup = await createDomainPaymentIntentForGroup({
					serviceSupabase: pgSupabase,
					group,
					userId,
					payload: { domain: 'pg-inplace-pi-race.bike', contactInformation: validContact },
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
					deps: pgDeps
				});
				assert.equal(sequentialFollowup.ok, true);
				if (sequentialFollowup.ok) {
					assert.equal(
						sequentialFollowup.paymentIntentId,
						sameModePiWinners[0].paymentIntentId,
						'sequential edit after settlement reuses live PaymentIntent in place'
					);
					assert.equal(
						sequentialFollowup.order.price_snapshot?.checkout_admission?.epoch,
						prevEpochAfterRace + 1
					);
				}
			}

			// 5f. Hosted Checkout ABA race on an existing open Checkout.Session:
			// racing a same-email reuse against an email-change replacement elects strictly 1 winner with an open session.
			const seededAbaCs = await createDomainCheckoutForGroup({
				serviceSupabase: pgSupabase,
				group,
				userId,
				payload: { domain: 'pg-inplace-cs-race.bike', contactInformation: validContact },
				url: new URL('https://3fp.org/api/groups/desert-spokes/domains/checkout'),
				deps: pgDeps
			});
			const seededAbaCsId = seededAbaCs.order.stripe_checkout_session_id;
			assert.ok(seededAbaCsId);
			const abaCsBarrier = createBarrier(2);
			onStripeRetrieveHook = async (kind, id) => {
				if (kind === 'cs' && id === seededAbaCsId) {
					await abaCsBarrier();
				}
			};
			const [abaCsReuseSettled, abaCsReplaceSettled] = await Promise.allSettled([
				createDomainCheckoutForGroup({
					serviceSupabase: pgSupabase,
					group,
					userId,
					payload: { domain: 'pg-inplace-cs-race.bike', contactInformation: validContact },
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/checkout'),
					deps: pgDeps
				}),
				createDomainCheckoutForGroup({
					serviceSupabase: pgSupabase,
					group,
					userId,
					payload: { domain: 'pg-inplace-cs-race.bike', contactInformation: contactAlt },
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/checkout'),
					deps: pgDeps
				})
			]);
			onStripeRetrieveHook = null;
			const abaCsWinners = [abaCsReuseSettled, abaCsReplaceSettled].filter(
				(res) => res.status === 'fulfilled'
			);
			const abaCsLosers = [abaCsReuseSettled, abaCsReplaceSettled].filter(
				(res) => res.status === 'rejected'
			);
			assert.equal(abaCsWinners.length, 1, 'strictly 1 winner on Hosted Checkout ABA race');
			assert.equal(abaCsLosers.length, 1, 'strictly 1 loser on Hosted Checkout ABA race');
			assert.equal(
				/** @type {any} */ (/** @type {PromiseRejectedResult} */ (abaCsLosers[0]).reason)?.status,
				409
			);
			const abaWinnerOrder = /** @type {PromiseFulfilledResult<any>} */ (abaCsWinners[0]).value
				.order;
			const abaPgRow = JSON.parse(
				runPgSqlSync(
					testDbUrl,
					`select row_to_json(t)::text from public.group_site_domain_orders t where requested_domain = 'pg-inplace-cs-race.bike';`
				)
			);
			assert.equal(abaPgRow.stripe_checkout_session_id, abaWinnerOrder.stripe_checkout_session_id);
			assert.equal(
				stripeSessions[abaPgRow.stripe_checkout_session_id]?.status,
				'open',
				'winning Hosted Checkout session must remain open (never expired)'
			);
		} finally {
			runPgSqlSync(accountingTestDatabaseUrl, `drop database ${dbName} with (force)`);
		}
	}
);

test(
	'PostgreSQL 17 + wire-level HTTP connected-account Stripe SDK & @vercel/sdk registrar reconciliation and refund sandbox',
	{ skip: !accountingTestDatabaseUrl },
	async () => {
		if (!accountingTestDatabaseUrl) return;
		const parsedDbUrl = new URL(accountingTestDatabaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsedDbUrl.hostname));
		const dbName = `domain_orders_wire_sandbox_${process.pid}`;

		runPgSqlSync(
			accountingTestDatabaseUrl,
			fs.readFileSync('supabase/tests/bootstrap_roles.sql', 'utf8')
		);
		runPgSqlSync(accountingTestDatabaseUrl, `create database ${dbName}`);
		parsedDbUrl.pathname = `/${dbName}`;
		const testDbUrl = parsedDbUrl.toString();

		const groupId = '00000000-0000-0000-0000-000000000511';
		const userId = '00000000-0000-0000-0000-000000000611';
		const group = { id: groupId, slug: 'desert-spokes', name: 'Desert Spokes' };

		/** @type {Array<{ method: string, path: string, stripeAccount: string, idempotencyKey: string }>} */
		const stripeHttpCalls = [];
		/** @type {Array<{ method: string, path: string, auth: string }>} */
		const vercelHttpCalls = [];
		/** @type {Record<string, any>} */
		const wireCustomers = {};
		/** @type {Record<string, any>} */
		const wireIntents = {};
		/** @type {Array<any>} */
		const wireRefunds = [];
		/** @type {Map<string, any>} */
		const wireStripeIdem = new Map();
		/** @type {Record<string, { boughtAt: number, expiresAt: number }>} */
		const wireBoughtDomains = {};
		let wireSeq = 1;

		const readReqBody = (/** @type {http.IncomingMessage} */ req) =>
			new Promise((resolve) => {
				let raw = '';
				req.setEncoding('utf8');
				req.on('data', (chunk) => {
					raw += chunk;
				});
				req.on('end', () => resolve(raw));
			});

		const stripeServer = http.createServer(async (req, res) => {
			const method = req.method || 'GET';
			const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
			const stripeAccount = String(req.headers['stripe-account'] || '');
			const idempotencyKey = String(req.headers['idempotency-key'] || '');
			stripeHttpCalls.push({
				method,
				path: reqUrl.pathname,
				stripeAccount,
				idempotencyKey
			});
			const bodyText = await readReqBody(req);
			const form = new URLSearchParams(bodyText);

			const sendJson = (/** @type {number} */ status, /** @type {any} */ payload) => {
				res.writeHead(status, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify(payload));
			};

			if (method === 'POST' && reqUrl.pathname === '/v1/customers') {
				const cacheKey = `${stripeAccount}:cus:${idempotencyKey}`;
				if (idempotencyKey && wireStripeIdem.has(cacheKey)) {
					return sendJson(200, wireStripeIdem.get(cacheKey));
				}
				const id = `cus_wire_${wireSeq++}`;
				const cus = {
					id,
					object: 'customer',
					email: form.get('email') || '',
					name: form.get('name') || ''
				};
				wireCustomers[id] = cus;
				if (idempotencyKey) wireStripeIdem.set(cacheKey, cus);
				return sendJson(200, cus);
			}

			if (method === 'POST' && reqUrl.pathname === '/v1/payment_intents') {
				const cacheKey = `${stripeAccount}:pi:${idempotencyKey}`;
				if (idempotencyKey && wireStripeIdem.has(cacheKey)) {
					return sendJson(200, wireStripeIdem.get(cacheKey));
				}
				const id = `pi_wire_${wireSeq++}`;
				const amount = Number(form.get('amount') || 0);
				const pi = {
					id,
					object: 'payment_intent',
					status: 'requires_payment_method',
					amount,
					amount_received: 0,
					amount_refunded: 0,
					currency: form.get('currency') || 'usd',
					customer: form.get('customer') || null,
					payment_method: 'pm_wire_card',
					client_secret: `intent-ref-${id}`,
					metadata: {
						context: form.get('metadata[context]') || '',
						group_id: form.get('metadata[group_id]') || '',
						group_slug: form.get('metadata[group_slug]') || '',
						domain: form.get('metadata[domain]') || ''
					}
				};
				wireIntents[id] = pi;
				if (idempotencyKey) wireStripeIdem.set(cacheKey, pi);
				return sendJson(200, pi);
			}

			const piMatch = reqUrl.pathname.match(/^\/v1\/payment_intents\/([^/]+)$/);
			if (method === 'GET' && piMatch) {
				const pi = wireIntents[piMatch[1]];
				if (!pi) {
					return sendJson(404, { error: { code: 'resource_missing', message: 'Not found' } });
				}
				const refunded = wireRefunds
					.filter((r) => r.payment_intent === pi.id && r.status === 'succeeded')
					.reduce((sum, r) => sum + r.amount, 0);
				return sendJson(200, { ...pi, amount_refunded: refunded });
			}

			if (method === 'GET' && reqUrl.pathname === '/v1/refunds') {
				const piId = reqUrl.searchParams.get('payment_intent') || '';
				return sendJson(200, {
					object: 'list',
					has_more: false,
					data: wireRefunds.filter((r) => r.payment_intent === piId)
				});
			}

			if (method === 'POST' && reqUrl.pathname === '/v1/refunds') {
				const cacheKey = `${stripeAccount}:re:${idempotencyKey}`;
				if (idempotencyKey && wireStripeIdem.has(cacheKey)) {
					return sendJson(200, wireStripeIdem.get(cacheKey));
				}
				const piId = form.get('payment_intent') || '';
				const pi = wireIntents[piId];
				const amount = form.get('amount') ? Number(form.get('amount')) : Number(pi?.amount || 0);
				const refund = {
					id: `re_wire_${wireSeq++}`,
					object: 'refund',
					amount,
					currency: 'usd',
					payment_intent: piId,
					status: 'succeeded',
					metadata: {
						context: form.get('metadata[context]') || '',
						order_id: form.get('metadata[order_id]') || '',
						domain: form.get('metadata[domain]') || ''
					}
				};
				wireRefunds.push(refund);
				if (idempotencyKey) wireStripeIdem.set(cacheKey, refund);
				return sendJson(200, refund);
			}

			return sendJson(404, {
				error: { message: `Unhandled Stripe route ${method} ${reqUrl.pathname}` }
			});
		});

		const vercelServer = http.createServer(async (req, res) => {
			const method = req.method || 'GET';
			const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
			vercelHttpCalls.push({
				method,
				path: reqUrl.pathname,
				auth: String(req.headers.authorization || '')
			});
			await readReqBody(req);

			const sendJson = (/** @type {number} */ status, /** @type {any} */ payload) => {
				res.writeHead(status, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify(payload));
			};

			const priceMatch = reqUrl.pathname.match(/^\/v1\/registrar\/domains\/([^/]+)\/price$/);
			if (method === 'GET' && priceMatch) {
				return sendJson(200, {
					years: 1,
					purchasePrice: 14,
					renewalPrice: 14,
					transferPrice: 14
				});
			}

			const buyMatch = reqUrl.pathname.match(/^\/v1\/registrar\/domains\/([^/]+)\/buy$/);
			if (method === 'POST' && buyMatch) {
				const domain = decodeURIComponent(buyMatch[1]);
				const nowMs = Date.parse('2026-11-30T18:00:10.000Z');
				wireBoughtDomains[domain] = {
					boughtAt: nowMs,
					expiresAt: nowMs + 365 * 24 * 60 * 60 * 1000
				};
				return sendJson(200, {
					orderId: `vord-wire-${wireSeq++}`,
					_links: {
						self: {
							href: `https://api.vercel.com/v1/registrar/domains/${domain}`,
							method: 'GET'
						}
					}
				});
			}

			const getDomainMatch = reqUrl.pathname.match(/^\/v5\/domains\/([^/]+)$/);
			if (method === 'GET' && getDomainMatch) {
				const domain = decodeURIComponent(getDomainMatch[1]);
				const bought = wireBoughtDomains[domain];
				if (!bought) {
					return sendJson(404, {
						error: { code: 'not_found', message: `Domain ${domain} not found` }
					});
				}
				return sendJson(200, {
					domain: {
						id: `dom_${domain}`,
						name: domain,
						boughtAt: bought.boughtAt,
						createdAt: bought.boughtAt,
						expiresAt: bought.expiresAt,
						echMode: 'auto',
						intendedNameservers: ['ns1.vercel-dns.com', 'ns2.vercel-dns.com'],
						nameservers: ['ns1.vercel-dns.com', 'ns2.vercel-dns.com'],
						renew: true,
						serviceType: 'zeit.world',
						suffix: true,
						teamId: 'team_wire_1',
						userId: 'usr_wire_1',
						verified: true,
						creator: {
							id: 'usr_wire_1',
							email: 'ops@3fp.org',
							username: '3fp'
						}
					}
				});
			}

			const availMatch = reqUrl.pathname.match(/^\/v1\/registrar\/domains\/([^/]+)\/availability$/);
			if (method === 'GET' && availMatch) {
				return sendJson(200, { available: false });
			}

			const addProjectMatch = reqUrl.pathname.match(/^\/v10\/projects\/([^/]+)\/domains$/);
			if (method === 'POST' && addProjectMatch) {
				return sendJson(200, {
					apexName: 'wire-recover.bike',
					name: 'wire-recover.bike',
					projectId: decodeURIComponent(addProjectMatch[1]),
					verified: true,
					verification: []
				});
			}

			const configMatch = reqUrl.pathname.match(/^\/v6\/domains\/([^/]+)\/config$/);
			if (method === 'GET' && configMatch) {
				return sendJson(200, {
					acceptedChallenges: ['http-01'],
					configuredBy: 'CNAME',
					recommendedCNAME: [{ rank: 1, value: 'cname.vercel-dns.com' }],
					recommendedIPv4: [],
					misconfigured: false
				});
			}

			return sendJson(404, { error: { code: 'not_found', message: 'Not found' } });
		});

		await new Promise((resolve) => stripeServer.listen(0, '127.0.0.1', () => resolve(null)));
		await new Promise((resolve) => vercelServer.listen(0, '127.0.0.1', () => resolve(null)));

		const stripePort = /** @type {import('node:net').AddressInfo} */ (stripeServer.address()).port;
		const vercelPort = /** @type {import('node:net').AddressInfo} */ (vercelServer.address()).port;

		const prevVercelBaseUrl = process.env.VERCEL_API_BASE_URL;
		const prevVercelToken = process.env.VERCEL_API_TOKEN;
		const prevVercelProject = process.env.VERCEL_MICROSITE_PROJECT_ID;
		const prevVercelTeam = process.env.VERCEL_TEAM_ID;
		process.env.VERCEL_API_BASE_URL = `http://127.0.0.1:${vercelPort}`;
		process.env.VERCEL_API_TOKEN = 'sandbox-vercel-placeholder';
		process.env.VERCEL_MICROSITE_PROJECT_ID = 'prj_microsite_wire';
		process.env.VERCEL_TEAM_ID = 'team_wire_1';

		const wireStripeClient = new Stripe('sandbox-stripe-placeholder', {
			host: '127.0.0.1',
			port: stripePort,
			protocol: 'http',
			maxNetworkRetries: 0
		});

		try {
			const baselineLines = fs
				.readFileSync('supabase/tests/baseline_pre_2025_schema.sql', 'utf8')
				.split('\n');
			const domainSchemaStart = baselineLines.findIndex((line) =>
				line.startsWith('create table if not exists public.group_site_domains (')
			);
			const domainDdl = baselineLines.slice(domainSchemaStart).join('\n');
			const checkoutAdmissionMigrationSql = fs.readFileSync(
				'supabase/migrations/20261130231500_admit_group_site_domain_checkout.sql',
				'utf8'
			);

			runPgSqlSync(
				testDbUrl,
				`
				create schema if not exists extensions;
				create extension if not exists pgcrypto with schema extensions;
				create extension if not exists "uuid-ossp" with schema extensions;
				create schema if not exists auth;
				create table auth.users (id uuid primary key);
				create table public.groups (
					id uuid primary key default extensions.uuid_generate_v4(),
					name text not null,
					slug text not null unique,
					created_at timestamptz not null default timezone('utc', now()),
					updated_at timestamptz not null default timezone('utc', now())
				);
				create table public.donation_accounts (
					id text primary key,
					stripe_account_id text,
					charges_enabled boolean not null default false
				);
				${domainDdl}
				${checkoutAdmissionMigrationSql}
				insert into auth.users (id) values ('${userId}');
				insert into public.groups (id, name, slug) values ('${groupId}', 'Desert Spokes', 'desert-spokes');
				insert into public.donation_accounts (id, stripe_account_id, charges_enabled)
					values ('main', 'acct-wire-main', true);
				`
			);

			let failOrderIdSaveOnce = true;
			const pgSupabase = createPostgresDomainAdapter(testDbUrl, {
				onBeforeMutation({ tableName, mode, payload }) {
					if (
						failOrderIdSaveOnce &&
						tableName === 'group_site_domain_orders' &&
						mode === 'update' &&
						payload &&
						typeof payload === 'object' &&
						'vercel_order_id' in payload &&
						payload.status === undefined
					) {
						failOrderIdSaveOnce = false;
						return new Error('simulated crash after @vercel/sdk buySingleDomain before DB save');
					}
					return null;
				}
			});

			// Notice: NO registrar/domain functions are stubbed in deps — exercises real @vercel/sdk + Stripe SDK over HTTP!
			const wireDeps = {
				getStripeClient: () => wireStripeClient,
				autoProvisionEmailSenderForRegisteredDomain: async () => ({ ok: true }),
				sendEmail: async () => ({ ok: true })
			};

			// 1. Connected-account PaymentIntent creation over real Stripe SDK + real @vercel/sdk getDomainPrice.
			const createdPi = await createDomainPaymentIntentForGroup({
				serviceSupabase: pgSupabase,
				group,
				userId,
				payload: { domain: 'wire-recover.bike', contactInformation: validContact },
				url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
				deps: wireDeps
			});
			assert.equal(createdPi.ok, true);
			if (!createdPi.ok) return;

			const piWireCall = stripeHttpCalls.find((c) => c.path === '/v1/payment_intents');
			assert.ok(piWireCall);
			assert.equal(piWireCall.stripeAccount, 'acct-wire-main');
			assert.match(piWireCall.idempotencyKey, /^domain-order-.*-e1-pi-/);

			// 2. Simulate payment success on connected account, then crash after @vercel/sdk buySingleDomain before vercel_order_id saves.
			wireIntents[createdPi.paymentIntentId].status = 'succeeded';
			wireIntents[createdPi.paymentIntentId].amount_received = createdPi.order.total_cents;
			const t0 = new Date('2026-11-30T18:00:00.000Z');
			await assert.rejects(
				() =>
					finalizeDomainOrderByPaymentIntentId({
						serviceSupabase: pgSupabase,
						groupId,
						paymentIntentId: createdPi.paymentIntentId,
						deps: { ...wireDeps, now: t0 }
					}),
				(/** @type {any} */ err) => err?.code === 'REGISTRAR_ORDER_ID_SAVE_FAILED'
			);

			assert.equal(
				vercelHttpCalls.filter((c) => c.path === '/v1/registrar/domains/wire-recover.bike/buy')
					.length,
				1,
				'real @vercel/sdk buySingleDomain called once'
			);

			// 3. Stale-claim recovery sweep after lease expiry reconciles via real @vercel/sdk GET /v5/domains/wire-recover.bike
			// (where Zod strips orderId), skips /buy, attaches domain to microsite project, and marks registered!
			const tExpired = new Date(t0.getTime() + DOMAIN_REGISTRATION_CLAIM_LEASE_MS + 5_000);
			const sweepRes = await recoverStaleDomainOrders({
				serviceSupabase: pgSupabase,
				limit: 5,
				deps: { ...wireDeps, now: tExpired }
			});
			assert.equal(sweepRes.recovered, 1);
			assert.equal(
				vercelHttpCalls.filter((c) => c.path === '/v1/registrar/domains/wire-recover.bike/buy')
					.length,
				1,
				'must NOT call buySingleDomain a second time during wire recovery'
			);
			assert.ok(
				vercelHttpCalls.some((c) => c.path === '/v5/domains/wire-recover.bike'),
				'reconciled via real @vercel/sdk GET /v5/domains/{domain}'
			);

			// 4. Connected-account refund recovery over real Stripe SDK + real @vercel/sdk when domain is unpurchased (404) & unavailable.
			const unpurchasedPi = await createDomainPaymentIntentForGroup({
				serviceSupabase: pgSupabase,
				group,
				userId,
				payload: { domain: 'wire-unpurchased.bike', contactInformation: validContact },
				url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
				deps: wireDeps
			});
			assert.equal(unpurchasedPi.ok, true);
			if (!unpurchasedPi.ok) return;
			wireIntents[unpurchasedPi.paymentIntentId].status = 'succeeded';
			wireIntents[unpurchasedPi.paymentIntentId].amount_received = unpurchasedPi.order.total_cents;
			runPgSqlSync(
				testDbUrl,
				`update public.group_site_domain_orders set status = 'registering', paid_at = '2026-11-30T17:50:00Z', updated_at = '2026-11-30T17:50:00Z' where id = '${unpurchasedPi.order.id}';`
			);

			const wireRefundOutcome = await recoverOrRefundDomainOrder({
				serviceSupabase: pgSupabase,
				groupId,
				orderId: unpurchasedPi.order.id,
				mode: 'auto',
				deps: { ...wireDeps, now: tExpired }
			});
			assert.equal(wireRefundOutcome.ok, true);
			assert.equal(wireRefundOutcome.action, 'refunded');
			assert.equal(wireRefundOutcome.order.status, 'refunded');
			const refundPostCall = stripeHttpCalls.find(
				(c) => c.method === 'POST' && c.path === '/v1/refunds'
			);
			assert.ok(refundPostCall);
			assert.equal(refundPostCall.stripeAccount, 'acct-wire-main');
			assert.match(refundPostCall.idempotencyKey, /^domain-order-refund-/);

			// 5. POST /billing-portal propagates 500 when canonical PUBLIC_URL_BASE is invalid/unconfigured.
			await assert.rejects(
				() =>
					createDomainBillingPortalSession({
						serviceSupabase: pgSupabase,
						domainRow: {
							source: 'registered',
							stripe_customer_id: 'cus_wire_1',
							stripe_connected_account_id: 'acct-wire-main'
						},
						groupSlug: 'desert-spokes',
						url: new URL(
							'https://untrusted-host.example/api/groups/desert-spokes/domains/wire-recover.bike/billing-portal'
						),
						deps: {
							getStripeClient: () => wireStripeClient,
							resolvePublicBaseUrl: () => ''
						}
					}),
				(/** @type {any} */ err) =>
					err?.status === 500 && /PUBLIC_URL_BASE/.test(err?.message || '')
			);
		} finally {
			if (prevVercelBaseUrl === undefined) delete process.env.VERCEL_API_BASE_URL;
			else process.env.VERCEL_API_BASE_URL = prevVercelBaseUrl;
			if (prevVercelToken === undefined) delete process.env.VERCEL_API_TOKEN;
			else process.env.VERCEL_API_TOKEN = prevVercelToken;
			if (prevVercelProject === undefined) delete process.env.VERCEL_MICROSITE_PROJECT_ID;
			else process.env.VERCEL_MICROSITE_PROJECT_ID = prevVercelProject;
			if (prevVercelTeam === undefined) delete process.env.VERCEL_TEAM_ID;
			else process.env.VERCEL_TEAM_ID = prevVercelTeam;

			await new Promise((resolve) => stripeServer.close(() => resolve(null)));
			await new Promise((resolve) => vercelServer.close(() => resolve(null)));
			runPgSqlSync(accountingTestDatabaseUrl, `drop database ${dbName} with (force)`);
		}
	}
);
