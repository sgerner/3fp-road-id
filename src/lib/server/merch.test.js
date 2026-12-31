import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { parseDocument } from 'htmlparser2';
import { chromium } from 'playwright';
import Stripe from 'stripe';
import { build as buildVite } from 'vite';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * Shared test harness state used by route-level tests (`/merch/manage/+page.server.js`,
 * `/api/stripe/webhook/+server.js`) via `registerHooks`.
 */
const harness = /** @type {any} */ (globalThis).__merchTestHarness ?? {
	serviceSupabase: null,
	stripeClient: null,
	adminUser: { id: '00000000-0000-4000-8000-000000000999', email: 'admin@3fp.org' },
	webhookSecret: 'test-webhook-signing-secret-merch-184',
	emailApiSecret: 'test-internal-email-secret-merch-184'
};
/** @type {any} */ (globalThis).__merchTestHarness = harness;

const stripeSigner = new Stripe('test-stripe-sdk-placeholder-key');

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (
			specifier === '$env/dynamic/private' ||
			specifier === '$env/static/private' ||
			specifier === '$app/env/private'
		) {
			return {
				shortCircuit: true,
				url:
					'data:text/javascript,' +
					encodeURIComponent(`
						const h = globalThis.__merchTestHarness;
						export const env = {
							get EMAIL_API_SECRET() { return h.emailApiSecret; },
							get STRIPE_WEBHOOK_SECRET() { return h.webhookSecret; },
							MERCH_GUEST_TOKEN_SECRET: 'test-merch-guest-token-secret-placeholder-32chars',
							STRIPE_SECRET_KEY: 'test-stripe-sdk-placeholder-key',
							SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-placeholder'
						};
						export const EMAIL_API_SECRET = h.emailApiSecret;
						export const MERCH_GUEST_TOKEN_SECRET =
							'test-merch-guest-token-secret-placeholder-32chars';
						export const STRIPE_WEBHOOK_SECRET = h.webhookSecret;
						export const STRIPE_CONNECTED_WEBHOOK_SECRET = '';
						export const STRIPE_SECRET_KEY = 'test-stripe-sdk-placeholder-key';
						export const SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-placeholder';
					`)
			};
		}
		if (
			specifier === '$env/static/public' ||
			specifier === '$env/dynamic/public' ||
			specifier === '$app/env/public'
		) {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,export const env = {}; export const PUBLIC_URL_BASE = "https://3fp.org"; export const PUBLIC_SUPABASE_URL = "https://example.supabase.co"; export const PUBLIC_SUPABASE_ANON_KEY = "anon"; export const PUBLIC_STRIPE_PUBLISHABLE_KEY = ""; export const PUBLIC_TURNSTILE_SITE_KEY = "";'
			};
		}
		if (specifier === '#lib/server/admin') {
			return {
				shortCircuit: true,
				url:
					'data:text/javascript,' +
					encodeURIComponent(`
						export async function requireAdmin() {
							const h = globalThis.__merchTestHarness;
							return { user: h.adminUser, supabase: h.serviceSupabase };
						}
					`)
			};
		}
		if (specifier === '#lib/server/supabaseClient') {
			return {
				shortCircuit: true,
				url:
					'data:text/javascript,' +
					encodeURIComponent(`
						export function createServiceSupabaseClient() {
							return globalThis.__merchTestHarness.serviceSupabase;
						}
						export function createRequestSupabaseClient() {
							return globalThis.__merchTestHarness.serviceSupabase;
						}
					`)
			};
		}
		if (specifier === '#lib/server/stripe') {
			return {
				shortCircuit: true,
				url:
					'data:text/javascript,' +
					encodeURIComponent(`
						export function getStripeClient() {
							return globalThis.__merchTestHarness.stripeClient;
						}
						export function getStripeConnectClientId() {
							return 'ca_test_placeholder';
						}
						export function resolveStripePublishableKey() {
							return '';
						}
						export function getStripePublishableKey() {
							return '';
						}
						export function resolvePublicBaseUrl() {
							return 'https://3fp.org';
						}
						export function createSignedConnectState() {
							return 'state.sig';
						}
						export function verifySignedConnectState() {
							return null;
						}
					`)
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
	STRIPE_MERCH_REFUND_WEBHOOK_EVENTS,
	authorizeAndLoadMerchConfirmation,
	finalizeMerchOrderByPaymentIntentId,
	finalizeMerchOrderBySessionId,
	getPublicMerchCatalog,
	listMerchOrdersForUser,
	markMerchOrderFulfilled,
	normalizeMerchVariantDrafts,
	reconcileMerchStripeRefundEvent,
	refundMerchOrder,
	upsertMerchProduct,
	upsertMerchShippingRule
} = await import('./merch.js');

const {
	REQUIRED_MERCH_REFUND_WEBHOOK_EVENTS,
	auditStripeWebhookSubscriptions,
	listAllStripeWebhookEndpoints
} = await import('../../../scripts/check-stripe-webhook-subscriptions.mjs');

const managePageServer = await import('../../routes/merch/manage/+page.server.js');
const stripeWebhookServer = await import('../../routes/api/stripe/webhook/+server.js');

/**
 * Creates a deterministic in-memory Supabase mock whose `.rpc(...)` and `.from(...)`
 * methods faithfully mirror the PostgreSQL row-locking, monotonic-state, refund-claim,
 * webhook-reconciliation, and email-idempotency semantics of
 * `supabase/migrations/20261202235100_durable_merch_refund_claims.sql`.
 *
 * @param {Record<string, any[]>} [initialTables]
 * @param {{
 * 	failTableInsert?: string,
 * 	failTableUpdateOnce?: string,
 * 	failTableSelectOnce?: string,
 * 	selectErrorByTable?: Record<string, { code?: string, message: string }>,
 * 	omitRpc?: boolean,
 * 	rpcErrorCode?: string,
 * 	rpcErrorMessage?: string,
 * 	failRpcOnce?: string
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
		merch_partner_accounts: [],
		donation_accounts: [{ id: 'main', stripe_account_id: 'acct_main', charges_enabled: true }],
		donations: [],
		group_site_domain_orders: [],
		group_membership_billing: [],
		profiles: [],
		merch_products: [],
		merch_product_variants: [],
		merch_fulfillment_methods: [],
		merch_shipping_rules: [],
		merch_orders: [],
		merch_order_items: [],
		merch_guest_order_tokens: [],
		merch_dispatch_jobs: [],
		merch_refunds: [],
		email_delivery_idempotency: [],
		...structuredClone(initialTables)
	};

	let seq = 1;
	/** @type {Map<string, Promise<any>>} */
	const simulatedRowLocks = new Map();

	/**
	 * Simulates PostgreSQL `SELECT ... FOR UPDATE` row-level serialization inside the mock's RPCs.
	 * @template T
	 * @param {string} lockKey
	 * @param {() => Promise<T>} fn
	 * @returns {Promise<T>}
	 */
	const withRowLock = async (lockKey, fn) => {
		const prev = simulatedRowLocks.get(lockKey) ?? Promise.resolve();
		/** @type {() => void} */
		let release = () => {};
		const next = new Promise((resolve) => {
			release = () => resolve(undefined);
		});
		const chained = prev.then(() => next);
		simulatedRowLocks.set(lockKey, chained);
		await prev;
		try {
			return await fn();
		} finally {
			release();
			if (simulatedRowLocks.get(lockKey) === chained) {
				simulatedRowLocks.delete(lockKey);
			}
		}
	};

	/**
	 * Mirrors `public.guard_merch_orders_monotonic_state()` BEFORE UPDATE trigger.
	 * @param {any} oldRow
	 * @param {any} patch
	 */
	const applyMonotonicMerchOrderGuard = (oldRow, patch) => {
		const next = { ...oldRow, ...patch };
		if (oldRow.payment_status === 'refunded' || oldRow.status === 'refunded') {
			next.payment_status = 'refunded';
			next.status = 'refunded';
		} else if (
			oldRow.payment_status === 'paid' &&
			(next.payment_status === 'unpaid' || next.payment_status === 'failed')
		) {
			next.payment_status = 'paid';
		}

		const canReadmitUnboundCanceled =
			oldRow.status === 'canceled' &&
			next.status === 'pending' &&
			!['paid', 'refunded'].includes(oldRow.payment_status || 'unpaid') &&
			(next.payment_status || 'unpaid') === 'unpaid' &&
			!oldRow.stripe_payment_intent_id &&
			!oldRow.stripe_checkout_session_id;

		if (oldRow.status === 'refunded') {
			next.status = 'refunded';
		} else if (
			oldRow.status === 'canceled' &&
			['pending', 'paid', 'processing', 'failed'].includes(next.status) &&
			!canReadmitUnboundCanceled
		) {
			next.status = 'canceled';
		} else if (
			oldRow.status === 'fulfilled' &&
			['pending', 'paid', 'processing', 'failed'].includes(next.status)
		) {
			next.status = 'fulfilled';
			next.fulfillment_status = 'fulfilled';
		} else if (
			oldRow.status === 'processing' &&
			['pending', 'paid', 'failed'].includes(next.status)
		) {
			next.status = 'processing';
		} else if (oldRow.status === 'paid' && ['pending', 'failed'].includes(next.status)) {
			next.status = 'paid';
		}

		if (
			oldRow.fulfillment_status === 'fulfilled' &&
			['not_started', 'queued', 'in_progress', 'failed'].includes(next.fulfillment_status)
		) {
			next.fulfillment_status = 'fulfilled';
		}
		if (
			Object.hasOwn(next, 'checkout_state') &&
			(next.payment_status === 'refunded' || next.status === 'refunded')
		) {
			next.checkout_state = 'refunded';
		}
		next.paid_at = oldRow.paid_at ?? next.paid_at ?? null;
		return next;
	};

	/**
	 * @param {string} fnName
	 * @param {Record<string, any>} params
	 */
	const executeRpc = async (fnName, params = {}) => {
		if (hooks.rpcErrorCode) {
			return {
				data: null,
				error: {
					code: hooks.rpcErrorCode,
					message:
						hooks.rpcErrorMessage ||
						`Could not find the function public.${fnName} in the schema cache`
				}
			};
		}
		if (hooks.failRpcOnce === fnName) {
			hooks.failRpcOnce = undefined;
			return {
				data: null,
				error: { message: `Simulated RPC timeout on ${fnName}` }
			};
		}

		const nowIso = params.p_now || new Date().toISOString();
		const nowMs = Date.parse(nowIso);

		if (fnName === 'claim_merch_order_refund') {
			const orderId = String(params.p_order_id || '').trim();
			return withRowLock(`order:${orderId}`, async () => {
				const order = state.merch_orders.find((o) => o.id === orderId);
				if (!order) return { data: null, error: { message: 'Order not found.' } };
				if (!order.stripe_payment_intent_id || !order.stripe_connected_account_id) {
					return {
						data: null,
						error: { message: 'Order is missing Stripe payment details.' }
					};
				}

				const cleanKey = String(params.p_idempotency_key || '').trim() || null;
				const cleanReason = String(params.p_reason || '').trim() || null;
				const reqAmount =
					params.p_requested_amount_cents === null || params.p_requested_amount_cents === undefined
						? null
						: Number(params.p_requested_amount_cents);
				const fingerprint =
					String(params.p_request_fingerprint || '').trim() ||
					`${reqAmount === null ? 'full' : String(reqAmount)}:${cleanReason || ''}`;
				const ttlSec = Math.max(1, Number(params.p_claim_ttl_seconds ?? 120));
				const leaseCutoffMs = nowMs - ttlSec * 1000;

				const orderRefunds = state.merch_refunds.filter((r) => r.order_id === orderId);
				const succeededCents = orderRefunds
					.filter((r) => r.status === 'succeeded')
					.reduce((s, r) => s + Number(r.amount_cents || 0), 0);
				const fullyRefundedNow =
					succeededCents >= Number(order.total_cents) && order.total_cents > 0;

				if (cleanKey) {
					const existing = orderRefunds.find((r) => r.idempotency_key === cleanKey);
					if (existing) {
						if (existing.request_fingerprint && existing.request_fingerprint !== fingerprint) {
							return {
								data: null,
								error: {
									message: 'Idempotency key was already used with different refund parameters.'
								}
							};
						}
						if (
							existing.completed_at &&
							(existing.status === 'succeeded' || existing.status === 'failed')
						) {
							if (existing.status === 'failed') {
								return {
									data: null,
									error: {
										message:
											existing.error_message ||
											'Previous refund attempt for this idempotency key failed.'
									}
								};
							}
							return {
								data: {
									action: 'replayed',
									order: structuredClone(order),
									refund: structuredClone(existing),
									fully_refunded: fullyRefundedNow
								},
								error: null
							};
						}
						const claimedMs = existing.claimed_at ? Date.parse(existing.claimed_at) : NaN;
						if (Number.isFinite(claimedMs) && claimedMs > leaseCutoffMs) {
							return {
								data: null,
								error: { message: 'Refund request is already in progress for this order.' }
							};
						}
						existing.claimed_at = nowIso;
						existing.updated_at = nowIso;
						return {
							data: {
								action: 'reclaimed',
								order: structuredClone(order),
								refund: structuredClone(existing),
								fully_refunded: fullyRefundedNow
							},
							error: null
						};
					}
				} else {
					const activeAny = orderRefunds.some((r) => {
						if (r.completed_at || !r.idempotency_key || !r.claimed_at) return false;
						return Date.parse(r.claimed_at) > leaseCutoffMs;
					});
					if (activeAny) {
						return {
							data: null,
							error: { message: 'Another refund is already in progress for this order.' }
						};
					}
					const reclaimCandidate = orderRefunds.find((r) => {
						if (r.completed_at || r.caller_supplied_key || !r.idempotency_key) return false;
						const cMs = r.claimed_at ? Date.parse(r.claimed_at) : NaN;
						return !Number.isFinite(cMs) || cMs <= leaseCutoffMs;
					});
					if (reclaimCandidate) {
						if (reclaimCandidate.request_fingerprint === fingerprint) {
							reclaimCandidate.claimed_at = nowIso;
							reclaimCandidate.updated_at = nowIso;
							return {
								data: {
									action: 'reclaimed',
									order: structuredClone(order),
									refund: structuredClone(reclaimCandidate),
									fully_refunded: fullyRefundedNow
								},
								error: null
							};
						}
						return {
							data: null,
							error: {
								message:
									'A previous refund attempt on this order did not finish reconciling; retry that refund first.'
							}
						};
					}
				}

				if (String(order.payment_status || '').toLowerCase() !== 'paid') {
					return { data: null, error: { message: 'Only paid orders can be refunded.' } };
				}

				const reservedCents = orderRefunds
					.filter((r) => r.status === 'succeeded' || r.status === 'pending')
					.reduce((s, r) => s + Number(r.amount_cents || 0), 0);
				const hasUnfinalized = orderRefunds.some((r) => !r.completed_at || r.status === 'pending');
				const remainingCents = Number(order.total_cents || 0) - reservedCents;

				if (remainingCents <= 0) {
					return {
						data: null,
						error: {
							message: hasUnfinalized
								? 'Another refund is already in progress for this order.'
								: 'Order has already been fully refunded.'
						}
					};
				}

				let amountCents = 0;
				if (reqAmount === null) {
					if (hasUnfinalized) {
						return {
							data: null,
							error: { message: 'Another refund is already in progress for this order.' }
						};
					}
					amountCents = remainingCents;
				} else {
					if (reqAmount <= 0) {
						return { data: null, error: { message: 'Refund amount is invalid.' } };
					}
					if (reqAmount > remainingCents) {
						return {
							data: null,
							error: {
								message: `Refund amount exceeds remaining refundable balance ($${(remainingCents / 100).toFixed(2)}).`
							}
						};
					}
					amountCents = reqAmount;
				}

				const newId = randomUUID();
				const effectiveKey = cleanKey || `merch-refund:${newId}`;
				const created = {
					id: newId,
					order_id: orderId,
					stripe_refund_id: null,
					amount_cents: amountCents,
					reason: cleanReason,
					status: 'pending',
					created_by_user_id: params.p_created_by_user_id || null,
					idempotency_key: effectiveKey,
					caller_supplied_key: Boolean(cleanKey),
					request_fingerprint: fingerprint,
					claimed_at: nowIso,
					stripe_requested_at: null,
					completed_at: null,
					email_status: 'pending',
					email_claimed_at: null,
					email_sent_at: null,
					email_message_id: null,
					email_error: null,
					error_message: null,
					created_at: nowIso,
					updated_at: nowIso
				};
				state.merch_refunds.push(created);
				return {
					data: {
						action: 'claimed',
						order: structuredClone(order),
						refund: structuredClone(created),
						fully_refunded: false
					},
					error: null
				};
			});
		}

		if (fnName === 'mark_merch_refund_stripe_requested') {
			const orderId = String(params.p_order_id || '').trim();
			return withRowLock(`order:${orderId}`, async () => {
				const refund = state.merch_refunds.find(
					(r) => r.id === params.p_refund_id && r.order_id === orderId
				);
				if (!refund) return { data: null, error: { message: 'Refund claim not found.' } };
				refund.stripe_requested_at = refund.stripe_requested_at || nowIso;
				refund.updated_at = nowIso;
				return { data: structuredClone(refund), error: null };
			});
		}

		if (fnName === 'finalize_merch_order_refund') {
			const orderId = String(params.p_order_id || '').trim();
			return withRowLock(`order:${orderId}`, async () => {
				if (hooks.failTableUpdateOnce === 'merch_orders') {
					hooks.failTableUpdateOnce = undefined;
					return {
						data: null,
						error: { message: 'Simulated update timeout on merch_orders' }
					};
				}
				const order = state.merch_orders.find((o) => o.id === orderId);
				if (!order) return { data: null, error: { message: 'Order not found.' } };
				const refund = state.merch_refunds.find(
					(r) => r.id === params.p_refund_id && r.order_id === orderId
				);
				if (!refund) return { data: null, error: { message: 'Refund claim not found.' } };

				let nextStatus = params.p_status;
				if (refund.status === 'succeeded') {
					nextStatus = 'succeeded';
				} else if (
					refund.status === 'failed' &&
					refund.completed_at &&
					params.p_status === 'pending'
				) {
					nextStatus = 'failed';
				}

				const cleanStripeId = String(params.p_stripe_refund_id || '').trim() || null;
				refund.stripe_refund_id = cleanStripeId || refund.stripe_refund_id || null;
				if (params.p_amount_cents && Number(params.p_amount_cents) > 0) {
					refund.amount_cents = Number(params.p_amount_cents);
				}
				refund.status = nextStatus;
				refund.error_message =
					nextStatus === 'failed'
						? String(params.p_error_message || '').trim() || refund.error_message || null
						: null;
				refund.claimed_at = null;
				if (refund.stripe_refund_id) {
					refund.stripe_requested_at = refund.stripe_requested_at || nowIso;
				}
				refund.completed_at =
					nextStatus === 'succeeded' || nextStatus === 'failed'
						? refund.completed_at || nowIso
						: null;
				refund.updated_at = nowIso;

				const succeededCents = state.merch_refunds
					.filter((r) => r.order_id === orderId && r.status === 'succeeded')
					.reduce((s, r) => s + Number(r.amount_cents || 0), 0);
				const fullyRefunded =
					succeededCents >= Number(order.total_cents) && Number(order.total_cents) > 0;
				if (fullyRefunded) {
					order.status = 'refunded';
					order.payment_status = 'refunded';
				}
				order.updated_at = nowIso;

				return {
					data: {
						order: structuredClone(order),
						refund: structuredClone(refund),
						refunded_total_cents: succeededCents,
						fully_refunded: fullyRefunded
					},
					error: null
				};
			});
		}

		if (fnName === 'release_merch_order_refund_claim') {
			const orderId = String(params.p_order_id || '').trim();
			return withRowLock(`order:${orderId}`, async () => {
				const refund = state.merch_refunds.find(
					(r) => r.id === params.p_refund_id && r.order_id === orderId
				);
				if (!refund) return { data: null, error: null };
				if (refund.completed_at && (refund.status === 'succeeded' || refund.status === 'failed')) {
					return { data: structuredClone(refund), error: null };
				}
				const cleanStripeId = String(params.p_stripe_refund_id || '').trim() || null;
				if (cleanStripeId) {
					refund.stripe_refund_id = cleanStripeId;
					refund.stripe_requested_at = refund.stripe_requested_at || nowIso;
				}
				if (params.p_error_message) {
					refund.error_message = String(params.p_error_message).trim();
				}
				refund.claimed_at = null;
				refund.updated_at = nowIso;
				return { data: structuredClone(refund), error: null };
			});
		}

		if (fnName === 'reconcile_merch_stripe_refund') {
			const cleanPi = String(params.p_payment_intent_id || '').trim() || null;
			const cleanStripeId = String(params.p_stripe_refund_id || '').trim() || null;
			const targetOrder = params.p_order_id
				? state.merch_orders.find((o) => o.id === params.p_order_id)
				: cleanPi
					? state.merch_orders.find((o) => o.stripe_payment_intent_id === cleanPi)
					: null;
			if (!targetOrder) {
				return { data: { matched: false }, error: null };
			}
			return withRowLock(`order:${targetOrder.id}`, async () => {
				if (
					cleanPi &&
					targetOrder.stripe_payment_intent_id &&
					targetOrder.stripe_payment_intent_id !== cleanPi
				) {
					return { data: { matched: false }, error: null };
				}
				if (
					params.p_connected_account_id &&
					targetOrder.stripe_connected_account_id &&
					targetOrder.stripe_connected_account_id !== params.p_connected_account_id
				) {
					return {
						data: null,
						error: {
							message: 'Connected Stripe account mismatch for merch order refund reconciliation.'
						}
					};
				}

				const orderRefunds = state.merch_refunds.filter((r) => r.order_id === targetOrder.id);
				let refund =
					orderRefunds.find((r) => r.stripe_refund_id === cleanStripeId) ||
					(params.p_merch_refund_id
						? orderRefunds.find((r) => r.id === params.p_merch_refund_id)
						: null) ||
					(params.p_idempotency_key
						? orderRefunds.find((r) => r.idempotency_key === params.p_idempotency_key)
						: null) ||
					null;

				if (refund) {
					let nextStatus = params.p_status;
					if (refund.status === 'succeeded') {
						nextStatus = 'succeeded';
					} else if (
						refund.status === 'failed' &&
						refund.completed_at &&
						params.p_status === 'pending'
					) {
						nextStatus = 'failed';
					}
					refund.stripe_refund_id = cleanStripeId || refund.stripe_refund_id;
					if (params.p_amount_cents && Number(params.p_amount_cents) > 0) {
						refund.amount_cents = Number(params.p_amount_cents);
					}
					if (params.p_reason) refund.reason = params.p_reason;
					refund.status = nextStatus;
					refund.error_message =
						nextStatus === 'failed'
							? String(params.p_error_message || '').trim() || refund.error_message || null
							: null;
					refund.claimed_at = null;
					refund.stripe_requested_at = refund.stripe_requested_at || nowIso;
					refund.completed_at =
						nextStatus === 'succeeded' || nextStatus === 'failed'
							? refund.completed_at || nowIso
							: null;
					refund.updated_at = nowIso;
				} else {
					refund = {
						id: params.p_merch_refund_id || randomUUID(),
						order_id: targetOrder.id,
						stripe_refund_id: cleanStripeId,
						amount_cents: Number(params.p_amount_cents || 0),
						reason: params.p_reason || null,
						status: params.p_status,
						idempotency_key: params.p_idempotency_key || `stripe-webhook:${cleanStripeId}`,
						caller_supplied_key: false,
						request_fingerprint: `${Number(params.p_amount_cents || 0)}:${params.p_reason || ''}`,
						claimed_at: null,
						stripe_requested_at: nowIso,
						completed_at:
							params.p_status === 'succeeded' || params.p_status === 'failed' ? nowIso : null,
						email_status: 'pending',
						email_claimed_at: null,
						email_sent_at: null,
						email_message_id: null,
						email_error: null,
						error_message: params.p_status === 'failed' ? params.p_error_message || null : null,
						created_at: nowIso,
						updated_at: nowIso
					};
					state.merch_refunds.push(refund);
				}

				const succeededCents = state.merch_refunds
					.filter((r) => r.order_id === targetOrder.id && r.status === 'succeeded')
					.reduce((s, r) => s + Number(r.amount_cents || 0), 0);
				const fullyRefunded =
					succeededCents >= Number(targetOrder.total_cents) && Number(targetOrder.total_cents) > 0;
				if (fullyRefunded) {
					targetOrder.status = 'refunded';
					targetOrder.payment_status = 'refunded';
					targetOrder.updated_at = nowIso;
				}

				return {
					data: {
						matched: true,
						order: structuredClone(targetOrder),
						refund: structuredClone(refund),
						refunded_total_cents: succeededCents,
						fully_refunded: fullyRefunded
					},
					error: null
				};
			});
		}

		if (fnName === 'claim_merch_refund_email') {
			const refundId = String(params.p_refund_id || '').trim();
			const orderId = String(params.p_order_id || '').trim();
			return withRowLock(`email:${refundId}`, async () => {
				const refund = state.merch_refunds.find((r) => r.id === refundId && r.order_id === orderId);
				if (!refund) return { data: null, error: { message: 'Refund record not found.' } };
				if (refund.status !== 'succeeded') {
					return {
						data: {
							claimed: false,
							status: refund.email_status || 'pending',
							refund: structuredClone(refund)
						},
						error: null
					};
				}
				if (refund.email_sent_at || refund.email_status === 'sent') {
					return {
						data: { claimed: false, status: 'sent', refund: structuredClone(refund) },
						error: null
					};
				}
				const emailKey = `merch-refund-email:${refundId}`;
				const ledgerEntry = state.email_delivery_idempotency.find(
					(entry) => entry.idempotency_key === emailKey
				);
				if (ledgerEntry) {
					refund.email_status = 'sent';
					refund.email_sent_at = refund.email_sent_at || ledgerEntry.sent_at || nowIso;
					refund.email_message_id = refund.email_message_id || ledgerEntry.message_id || null;
					refund.email_claimed_at = null;
					refund.email_error = null;
					refund.updated_at = nowIso;
					return {
						data: {
							claimed: false,
							status: 'sent',
							recovered_from_ledger: true,
							refund: structuredClone(refund)
						},
						error: null
					};
				}

				const ttlSec = Math.max(1, Number(params.p_claim_ttl_seconds ?? 600));
				const leaseCutoffMs = nowMs - ttlSec * 1000;
				const claimedMs = refund.email_claimed_at ? Date.parse(refund.email_claimed_at) : NaN;
				if (
					refund.email_status === 'sending' &&
					Number.isFinite(claimedMs) &&
					claimedMs > leaseCutoffMs
				) {
					return {
						data: { claimed: false, status: 'sending', refund: structuredClone(refund) },
						error: null
					};
				}

				refund.email_status = 'sending';
				refund.email_claimed_at = nowIso;
				refund.email_error = null;
				refund.updated_at = nowIso;
				return {
					data: {
						claimed: true,
						status: 'sending',
						email_idempotency_key: emailKey,
						refund: structuredClone(refund)
					},
					error: null
				};
			});
		}

		if (fnName === 'complete_merch_refund_email') {
			const refundId = String(params.p_refund_id || '').trim();
			const orderId = String(params.p_order_id || '').trim();
			return withRowLock(`email:${refundId}`, async () => {
				const refund = state.merch_refunds.find((r) => r.id === refundId && r.order_id === orderId);
				if (!refund) return { data: null, error: { message: 'Refund record not found.' } };
				if (refund.email_sent_at || refund.email_status === 'sent') {
					return { data: structuredClone(refund), error: null };
				}
				if (params.p_status === 'sent') {
					const emailKey = `merch-refund-email:${refundId}`;
					const existingLedger = state.email_delivery_idempotency.find(
						(entry) => entry.idempotency_key === emailKey
					);
					if (existingLedger) {
						existingLedger.message_id = params.p_message_id || existingLedger.message_id;
					} else {
						state.email_delivery_idempotency.push({
							idempotency_key: emailKey,
							context: 'merch-refund-customer',
							message_id: params.p_message_id || null,
							sent_at: nowIso,
							created_at: nowIso
						});
					}
					refund.email_status = 'sent';
					refund.email_sent_at = refund.email_sent_at || nowIso;
					refund.email_message_id = params.p_message_id || refund.email_message_id || null;
					refund.email_claimed_at = null;
					refund.email_error = null;
					refund.updated_at = nowIso;
				} else {
					refund.email_status = 'failed';
					refund.email_claimed_at = null;
					refund.email_error = params.p_error_message || null;
					refund.updated_at = nowIso;
				}
				return { data: structuredClone(refund), error: null };
			});
		}

		if (fnName === 'bind_merch_order_payment_reference') {
			const payload = params.p_payload || {};
			const order = state.merch_orders.find((o) => o.id === payload.order_id);
			if (!order) return { data: null, error: { message: 'merch_orders row not found' } };
			if (payload.stripe_payment_intent_id) {
				order.stripe_payment_intent_id = payload.stripe_payment_intent_id;
			}
			if (payload.stripe_checkout_session_id) {
				order.stripe_checkout_session_id = payload.stripe_checkout_session_id;
			}
			if (payload.stripe_connected_account_id) {
				order.stripe_connected_account_id = payload.stripe_connected_account_id;
			}
			if (order.payment_status !== 'paid' && order.payment_status !== 'refunded') {
				order.checkout_state = 'ready';
			}
			order.updated_at = nowIso;
			return { data: { ok: true, order: structuredClone(order) }, error: null };
		}

		if (fnName === 'claim_merch_order_side_effect') {
			const payload = params.p_payload || {};
			const order = state.merch_orders.find((o) => o.id === payload.order_id);
			if (!order) return { data: null, error: { message: 'merch_orders row not found' } };
			const effectKey = String(payload.effect_key || '').trim();
			const op = String(payload.operation || 'claim')
				.trim()
				.toLowerCase();
			order.checkout_metadata = order.checkout_metadata || {};
			order.checkout_metadata.side_effects = order.checkout_metadata.side_effects || {};
			const existingEffect = order.checkout_metadata.side_effects[effectKey] || {};
			if (op === 'complete') {
				order.checkout_metadata.side_effects[effectKey] = {
					...existingEffect,
					status: 'completed',
					completed_at: nowIso,
					lease_until: null,
					last_error: null
				};
				if (effectKey === 'email_customer' && !order.email_customer_sent_at) {
					order.email_customer_sent_at = nowIso;
				}
				if (effectKey === 'email_admin' && !order.email_admin_sent_at) {
					order.email_admin_sent_at = nowIso;
				}
				return { data: { ok: true, status: 'completed' }, error: null };
			}
			if (op === 'release') {
				order.checkout_metadata.side_effects[effectKey] = {
					...existingEffect,
					status: 'failed',
					lease_until: null,
					failed_at: nowIso,
					last_error: payload.error_message || null
				};
				return { data: { ok: true, status: 'failed' }, error: null };
			}
			if (
				existingEffect.status === 'completed' ||
				(effectKey === 'email_customer' && order.email_customer_sent_at) ||
				(effectKey === 'email_admin' && order.email_admin_sent_at)
			) {
				return { data: { claimed: false, reason: 'already_completed' }, error: null };
			}
			order.checkout_metadata.side_effects[effectKey] = {
				...existingEffect,
				status: 'in_progress',
				claimed_at: nowIso
			};
			return { data: { claimed: true }, error: null };
		}

		throw new Error(`Unknown mock RPC: ${fnName}`);
	};

	return {
		state,
		...(hooks.omitRpc ? {} : { rpc: executeRpc }),
		from(/** @type {string} */ table) {
			/** @type {Array<(row: any) => boolean>} */
			const filters = [];
			/** @type {Array<{ column: string, ascending: boolean }>} */
			const orderSpecs = [];
			/** @type {any} */
			let op = 'select';
			/** @type {string} */
			let selectedColumns = '*';
			/** @type {any} */
			let writePayload = null;
			/** @type {string | null} */
			let conflictColumn = null;
			let limitCount = Infinity;
			/** @type {{ from: number, to: number } | null} */
			let rangeSpec = null;

			const evaluate = () => {
				const rows = state[table];
				if (!rows) throw new Error(`Unknown mock table: ${table}`);

				if (op === 'insert' || op === 'upsert') {
					if (hooks.failTableInsert === table) {
						return { data: null, error: { message: `Simulated insert error on ${table}` } };
					}
					const inputList = Array.isArray(writePayload) ? writePayload : [writePayload];
					if (op === 'upsert' && conflictColumn) {
						const col = conflictColumn;
						const upserted = inputList.map((entry) => {
							const existing = rows.find((r) => r[col] === entry[col]);
							if (existing) {
								Object.assign(existing, entry);
								return { ...existing };
							}
							const record = {
								id: entry.id || `${table}-${seq++}`,
								created_at: entry.created_at || '2026-11-28T00:00:00.000Z',
								...entry
							};
							rows.push(record);
							return { ...record };
						});
						return { data: Array.isArray(writePayload) ? upserted : upserted[0], error: null };
					}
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
					for (const row of matched) {
						if (table === 'merch_orders') {
							Object.assign(row, applyMonotonicMerchOrderGuard(row, writePayload));
						} else {
							Object.assign(row, writePayload);
						}
					}
					return { data: matched.map((row) => ({ ...row })), error: null };
				}

				if (op === 'delete') {
					state[table] = rows.filter((row) => !filters.every((fn) => fn(row)));
					return { data: matched, error: null };
				}

				if (hooks.selectErrorByTable?.[table]) {
					const configuredError = hooks.selectErrorByTable[table];
					if (
						configuredError.code === 'PGRST204' &&
						selectedColumns &&
						!selectedColumns.includes('idempotency_key')
					) {
						// Legacy 7-column fallback omits new claim columns and succeeds.
					} else {
						return { data: null, error: { ...configuredError } };
					}
				}
				if (hooks.failTableSelectOnce === table) {
					hooks.failTableSelectOnce = undefined;
					return { data: null, error: { message: `Simulated select failure on ${table}` } };
				}

				const sorted = [...matched];
				if (orderSpecs.length > 0) {
					sorted.sort((left, right) => {
						for (const spec of orderSpecs) {
							const aVal = left?.[spec.column] ?? '';
							const bVal = right?.[spec.column] ?? '';
							if (aVal === bVal) continue;
							const cmp = aVal < bVal ? -1 : 1;
							return spec.ascending ? cmp : -cmp;
						}
						return 0;
					});
				}

				// Mirror PostgREST's default 1,000-row cap unless `.range(...)` or a smaller `.limit(...)` is supplied.
				let sliced = sorted;
				if (rangeSpec) {
					sliced = sorted.slice(rangeSpec.from, rangeSpec.to + 1);
				} else {
					const effectiveLimit = Number.isFinite(limitCount) ? limitCount : 1000;
					sliced = sorted.slice(0, effectiveLimit);
				}
				return { data: sliced.map((row) => ({ ...row })), error: null };
			};

			const builder = {
				select(/** @type {string} */ cols = '*') {
					selectedColumns = cols;
					return builder;
				},
				insert(/** @type {any} */ payload) {
					op = 'insert';
					writePayload = payload;
					return builder;
				},
				upsert(/** @type {any} */ payload, /** @type {any} */ options) {
					op = 'upsert';
					writePayload = payload;
					conflictColumn = options?.onConflict || 'id';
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
				neq(/** @type {string} */ column, /** @type {any} */ value) {
					filters.push((row) => row?.[column] !== value);
					return builder;
				},
				is(/** @type {string} */ column, /** @type {any} */ value) {
					filters.push((row) => (row?.[column] ?? null) === value);
					return builder;
				},
				in(/** @type {string} */ column, /** @type {any[]} */ values) {
					filters.push((row) => values.includes(row?.[column]));
					return builder;
				},
				or(/** @type {string} */ expr) {
					const clauses = String(expr || '')
						.split(',')
						.map((part) => part.trim())
						.filter(Boolean);
					filters.push((row) =>
						clauses.some((clause) => {
							const match = /^([a-zA-Z0-9_]+)\.eq\.(.+)$/.exec(clause);
							if (!match) return false;
							return String(row?.[match[1]] ?? '') === match[2];
						})
					);
					return builder;
				},
				order(/** @type {string} */ column, /** @type {{ ascending?: boolean }} */ opts = {}) {
					if (column) {
						orderSpecs.push({ column, ascending: opts?.ascending !== false });
					}
					return builder;
				},
				limit(/** @type {number} */ count) {
					limitCount = count;
					return builder;
				},
				range(/** @type {number} */ from, /** @type {number} */ to) {
					rangeSpec = { from, to };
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

/**
 * Creates a fetch simulator for `/api/v1/email` backed by the mock's
 * `email_delivery_idempotency` table so tests can verify crash-after-delivery
 * deduplication and pre-delivery failure recovery.
 *
 * @param {ReturnType<typeof createMerchSupabaseMock>} db
 * @param {{ failNextSend?: boolean }} [emailHooks]
 */
function createIdempotentEmailFetchMock(db, emailHooks = {}) {
	/** @type {Array<{ body: any, idempotencyKey: string | null }>} */
	const deliveredEmails = [];
	let msgSeq = 1;

	/** @type {typeof fetch} */
	const fetchImpl = async (input, init) => {
		const urlStr = typeof input === 'string' ? input : String(input);
		if (!urlStr.endsWith('/api/v1/email')) {
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}
		const headers = new Headers(init?.headers);
		const idemKey = (headers.get('Idempotency-Key') || '').trim() || null;
		const body = init?.body ? JSON.parse(String(init.body)) : {};

		if (idemKey) {
			const existing = db.state.email_delivery_idempotency.find(
				(row) => row.idempotency_key === idemKey
			);
			if (existing) {
				return new Response(
					JSON.stringify({
						message: 'Email accepted for delivery.',
						messageId: existing.message_id,
						replayed: true
					}),
					{ status: 202, headers: { 'content-type': 'application/json' } }
				);
			}
		}

		if (emailHooks.failNextSend) {
			emailHooks.failNextSend = false;
			return new Response(JSON.stringify({ error: 'SES upstream temporarily unavailable' }), {
				status: 502,
				headers: { 'content-type': 'application/json' }
			});
		}

		const messageId = `ses-msg-${msgSeq++}`;
		deliveredEmails.push({ body, idempotencyKey: idemKey });
		if (idemKey) {
			db.state.email_delivery_idempotency.push({
				idempotency_key: idemKey,
				context: 'merch-refund-customer',
				message_id: messageId,
				sent_at: new Date().toISOString(),
				created_at: new Date().toISOString()
			});
		}

		return new Response(
			JSON.stringify({
				message: 'Email accepted for delivery.',
				messageId
			}),
			{ status: 202, headers: { 'content-type': 'application/json' } }
		);
	};

	return { fetchImpl, deliveredEmails, emailHooks };
}

/**
 * Creates a cookie jar with optional response-drop simulation (discarding `set` mutations
 * when an HTTP response never reaches the browser).
 *
 * @param {Record<string, string>} [initial]
 */
function createCookieJar(initial = {}) {
	/** @type {Record<string, string>} */
	const jar = { ...initial };
	/** @type {Record<string, any>} */
	const lastOptions = {};
	return {
		jar,
		lastOptions,
		view(/** @type {{ dropResponseCookies?: boolean }} */ { dropResponseCookies = false } = {}) {
			return {
				get(/** @type {string} */ name) {
					return jar[name];
				},
				set(/** @type {string} */ name, /** @type {string} */ value, /** @type {any} */ options) {
					if (dropResponseCookies) return;
					jar[name] = value;
					lastOptions[name] = options;
				}
			};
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

	for (const ineligibleId of ['ord-pending-unpaid', 'ord-already-fulfilled', 'ord-refunded']) {
		await assert.rejects(
			async () => markMerchOrderFulfilled(ineligibleId, { supabase: db }),
			/Only paid, unfulfilled orders/
		);
	}

	await markMerchOrderFulfilled('ord-paid-unfulfilled', { supabase: db });
	assert.equal(db.state.merch_orders[0].status, 'fulfilled');
	assert.equal(db.state.merch_orders[0].fulfillment_status, 'fulfilled');
	await assert.rejects(
		async () => markMerchOrderFulfilled('ord-paid-unfulfilled', { supabase: db }),
		/Only paid, unfulfilled orders/
	);

	await assert.rejects(
		async () => refundMerchOrder({ orderId: 'ord-processing', supabase: db }),
		/missing Stripe payment details/
	);
	await markMerchOrderFulfilled('ord-processing', { supabase: db });
	assert.equal(db.state.merch_orders[1].status, 'fulfilled');
	assert.equal(db.state.merch_orders[1].fulfillment_status, 'fulfilled');

	await assert.rejects(
		async () => refundMerchOrder({ orderId: 'ord-pending-unpaid', supabase: db }),
		/Only paid orders can be refunded/
	);
	await assert.rejects(
		async () => refundMerchOrder({ orderId: 'ord-refunded', supabase: db }),
		/Only paid orders can be refunded/
	);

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
	assert.equal(stripeCalls[0].options.idempotencyKey, 'merch-refund:ord-paid-unfulfilled:req-100');
	assert.equal(stripeCalls[0].payload.metadata.idempotency_key, 'req-100');
	assert.ok(stripeCalls[0].payload.metadata.merch_refund_id);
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

	/** @type {Map<string, { id: string, amount: number, status: string, payload: any }>} */
	const stripeAcceptedByKey = new Map();
	/** @type {Map<string, { id: string, amount: number, status: string, payload: any }>} */
	const stripeAcceptedById = new Map();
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
				stripeAcceptedById.set(created.id, created);
				totalUniqueStripeRefunds += 1;
				if (dropNextStripeResponse) {
					dropNextStripeResponse = false;
					throw new Error('Stripe network response timed out');
				}
				return { id: created.id, amount: created.amount, status: created.status };
			},
			async retrieve(/** @type {string} */ refundId) {
				const found = stripeAcceptedById.get(refundId);
				if (!found) throw new Error('Stripe refund not found');
				return { id: found.id, amount: found.amount, status: found.status };
			}
		}
	};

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

test('Blocker 1: /merch/manage persists and recovers original refund idempotency key and result across response loss + reload + retry without a second partial refund', async () => {
	const orderId = '00000000-0000-4000-8000-000000000501';
	const db = createMerchSupabaseMock({
		merch_orders: [
			{
				id: orderId,
				store_id: 'store-main',
				order_number: 'M-501',
				customer_email: 'reload-buyer@example.org',
				status: 'paid',
				payment_status: 'paid',
				fulfillment_status: 'not_started',
				total_cents: 3200,
				currency: 'usd',
				stripe_payment_intent_id: 'pi_501',
				stripe_connected_account_id: 'acct_main',
				created_at: '2026-11-30T10:00:00.000Z',
				updated_at: '2026-11-30T10:00:00.000Z'
			}
		]
	});

	let stripeCreateCalls = 0;
	const stripeMock = {
		refunds: {
			async create(/** @type {any} */ payload) {
				stripeCreateCalls += 1;
				return {
					id: `re_reload_${stripeCreateCalls}`,
					amount: payload.amount,
					status: 'succeeded',
					metadata: payload.metadata
				};
			}
		}
	};

	harness.serviceSupabase = db;
	harness.stripeClient = stripeMock;
	const { fetchImpl, deliveredEmails } = createIdempotentEmailFetchMock(db);
	const cookieJar = createCookieJar();
	const manageUrl = new URL('https://3fp.org/merch/manage');

	/** @type {Record<string, string>} */
	const capturedHeaders = {};
	const initialLoad = await managePageServer.load(
		/** @type {any} */ ({
			cookies: cookieJar.view(),
			url: manageUrl,
			setHeaders(/** @type {Record<string, string>} */ headers) {
				Object.assign(capturedHeaders, headers);
			}
		})
	);

	assert.equal(capturedHeaders['cache-control'], 'private, no-store');
	const initialKey = initialLoad.refundIdempotencyKeys[orderId];
	assert.ok(initialKey, 'Expected load() to issue a refund idempotency key');
	assert.equal(initialLoad.recoveredRefunds[orderId], undefined);
	assert.equal(cookieJar.lastOptions.merch_manage_refund_keys?.httpOnly, true);

	// 1A. Admin submits a $12.00 partial refund, server succeeds, AND the HTTP response (including Set-Cookie) is LOST.
	const submitForm1 = new FormData();
	submitForm1.set('order_id', orderId);
	submitForm1.set('amount_dollars', '12.00');
	submitForm1.set('reason', 'requested_by_customer');
	submitForm1.set('idempotency_key', initialKey);

	const lostServerResponse = await managePageServer.actions.refundOrder(
		/** @type {any} */ ({
			cookies: cookieJar.view({ dropResponseCookies: true }),
			request: new Request('https://3fp.org/merch/manage?/refundOrder', {
				method: 'POST',
				body: submitForm1
			}),
			fetch: fetchImpl,
			url: manageUrl
		})
	);
	assert.equal(/** @type {any} */ (lostServerResponse).success, true);
	assert.equal(stripeCreateCalls, 1);
	assert.equal(deliveredEmails.length, 1);

	// Admin reloads `/merch/manage` after the lost response.
	const reloadedAfterSuccess = await managePageServer.load(
		/** @type {any} */ ({
			cookies: cookieJar.view(),
			url: manageUrl,
			setHeaders() {}
		})
	);

	// Reload MUST preserve the original request key AND surface the recovered $12.00 result.
	assert.equal(reloadedAfterSuccess.refundIdempotencyKeys[orderId], initialKey);
	assert.equal(reloadedAfterSuccess.recoveredRefunds[orderId]?.idempotencyKey, initialKey);
	assert.equal(reloadedAfterSuccess.recoveredRefunds[orderId]?.status, 'succeeded');
	assert.equal(reloadedAfterSuccess.recoveredRefunds[orderId]?.completed, true);
	assert.equal(reloadedAfterSuccess.recoveredRefunds[orderId]?.amountCents, 1200);
	assert.equal(reloadedAfterSuccess.recoveredRefunds[orderId]?.amountDollars, '12.00');
	assert.equal(reloadedAfterSuccess.recoveredRefunds[orderId]?.refundId, 're_reload_1');

	// Retrying after reload with the reloaded key + recovered parameters replays idempotently instead of creating a 2nd refund!
	const retryForm1 = new FormData();
	retryForm1.set('order_id', orderId);
	retryForm1.set('amount_dollars', reloadedAfterSuccess.recoveredRefunds[orderId].amountDollars);
	retryForm1.set('reason', reloadedAfterSuccess.recoveredRefunds[orderId].reason);
	retryForm1.set('idempotency_key', reloadedAfterSuccess.refundIdempotencyKeys[orderId]);

	const replayedAction = await managePageServer.actions.refundOrder(
		/** @type {any} */ ({
			cookies: cookieJar.view(),
			request: new Request('https://3fp.org/merch/manage?/refundOrder', {
				method: 'POST',
				body: retryForm1
			}),
			fetch: fetchImpl,
			url: manageUrl
		})
	);
	assert.equal(/** @type {any} */ (replayedAction).success, true);
	assert.equal(/** @type {any} */ (replayedAction).replayed, true);
	assert.equal(
		stripeCreateCalls,
		1,
		'Expected zero additional Stripe refunds on post-reload retry'
	);
	assert.equal(deliveredEmails.length, 1, 'Expected zero duplicate customer emails');
	assert.equal(db.state.merch_refunds.length, 1);

	// 1B. Client starts a fresh 2nd partial refund ($8.00) with a client-rotated key AND loses response + Set-Cookie;
	// reload still detects the new DB refund record relative to baseRefundId and recovers the 2nd key & result.
	const clientRotatedKey = 'client-rotated-second-partial-key';
	const submitForm2 = new FormData();
	submitForm2.set('order_id', orderId);
	submitForm2.set('amount_dollars', '8.00');
	submitForm2.set('reason', 'duplicate');
	submitForm2.set('idempotency_key', clientRotatedKey);

	await managePageServer.actions.refundOrder(
		/** @type {any} */ ({
			cookies: cookieJar.view({ dropResponseCookies: true }),
			request: new Request('https://3fp.org/merch/manage?/refundOrder', {
				method: 'POST',
				body: submitForm2
			}),
			fetch: fetchImpl,
			url: manageUrl
		})
	);
	assert.equal(stripeCreateCalls, 2);

	const reloadedAfterSecondLost = await managePageServer.load(
		/** @type {any} */ ({
			cookies: cookieJar.view(),
			url: manageUrl,
			setHeaders() {}
		})
	);
	assert.equal(reloadedAfterSecondLost.refundIdempotencyKeys[orderId], clientRotatedKey);
	assert.equal(reloadedAfterSecondLost.recoveredRefunds[orderId]?.amountCents, 800);
	assert.equal(reloadedAfterSecondLost.recoveredRefunds[orderId]?.refundId, 're_reload_2');

	const retryForm2 = new FormData();
	retryForm2.set('order_id', orderId);
	retryForm2.set('amount_dollars', '8.00');
	retryForm2.set('reason', 'duplicate');
	retryForm2.set('idempotency_key', reloadedAfterSecondLost.refundIdempotencyKeys[orderId]);

	const replayedSecond = await managePageServer.actions.refundOrder(
		/** @type {any} */ ({
			cookies: cookieJar.view(),
			request: new Request('https://3fp.org/merch/manage?/refundOrder', {
				method: 'POST',
				body: retryForm2
			}),
			fetch: fetchImpl,
			url: manageUrl
		})
	);
	assert.equal(/** @type {any} */ (replayedSecond).replayed, true);
	assert.equal(stripeCreateCalls, 2, 'Expected zero 3rd partial refund after reload + retry');
});

test('Blocker 2: refundMerchOrder recovers after >24h Stripe idempotency key expiry via durable Stripe refund records without calling refunds.create twice', async () => {
	const orderRecoveredId = '00000000-0000-4000-8000-000000000502';
	const orderNeverCreatedId = '00000000-0000-4000-8000-000000000503';
	const db = createMerchSupabaseMock({
		merch_orders: [
			{
				id: orderRecoveredId,
				order_number: 'M-502',
				customer_email: 'expiry-recover@example.org',
				status: 'paid',
				payment_status: 'paid',
				fulfillment_status: 'not_started',
				total_cents: 3200,
				currency: 'usd',
				stripe_payment_intent_id: 'pi_502',
				stripe_connected_account_id: 'acct_main'
			},
			{
				id: orderNeverCreatedId,
				order_number: 'M-503',
				customer_email: 'expiry-uncreated@example.org',
				status: 'paid',
				payment_status: 'paid',
				fulfillment_status: 'not_started',
				total_cents: 3200,
				currency: 'usd',
				stripe_payment_intent_id: 'pi_503',
				stripe_connected_account_id: 'acct_main'
			}
		]
	});

	/**
	 * Simulates Stripe pruning its idempotency cache after 24h: a second `refunds.create`
	 * call past 24h WOULD mint a duplicate refund if `refundMerchOrder` ever called it!
	 * @type {Array<{ id: string, payment_intent: string, amount: number, status: string, metadata: any }>}
	 */
	const durableStripeRefunds = [];
	let createCallsFor502 = 0;
	let createCallsFor503 = 0;
	let listCalls = 0;
	let failBeforeStripeReceives503 = true;

	const stripePrunedKeyMock = {
		refunds: {
			async create(/** @type {any} */ payload) {
				if (payload.payment_intent === 'pi_502') {
					createCallsFor502 += 1;
					const created = {
						id: `re_502_${createCallsFor502}`,
						payment_intent: payload.payment_intent,
						amount: payload.amount,
						status: 'succeeded',
						metadata: payload.metadata
					};
					durableStripeRefunds.push(created);
					// First call creates the refund on Stripe, then drops the network response!
					if (createCallsFor502 === 1) {
						throw new Error('Socket closed before Stripe refund response arrived');
					}
					return created;
				}
				createCallsFor503 += 1;
				if (failBeforeStripeReceives503) {
					failBeforeStripeReceives503 = false;
					throw new Error('DNS lookup failed before reaching Stripe');
				}
				return {
					id: `re_503_${createCallsFor503}`,
					payment_intent: payload.payment_intent,
					amount: payload.amount,
					status: 'succeeded',
					metadata: payload.metadata
				};
			},
			async list(/** @type {any} */ params) {
				listCalls += 1;
				return {
					data: durableStripeRefunds.filter((r) => r.payment_intent === params.payment_intent),
					has_more: false
				};
			}
		}
	};

	const t0 = new Date('2026-11-29T12:00:00.000Z');
	const tAfter25Hours = new Date(t0.getTime() + 25 * 60 * 60 * 1000);
	const { fetchImpl, deliveredEmails } = createIdempotentEmailFetchMock(db);

	// 2A. Initial call at t0 creates refund on Stripe, then drops connection (`stripe_refund_id` remains null in DB).
	await assert.rejects(
		async () =>
			refundMerchOrder({
				orderId: orderRecoveredId,
				amountDollars: '15.00',
				reason: 'requested_by_customer',
				idempotencyKey: 'key-expires-25h',
				fetchImpl,
				supabase: db,
				stripeClient: stripePrunedKeyMock,
				now: t0
			}),
		/Socket closed before Stripe refund response arrived/
	);
	assert.equal(createCallsFor502, 1);
	assert.equal(db.state.merch_refunds[0].stripe_refund_id, null);

	// Retry 25 hours later (after Stripe pruned the idempotency key) recovers from `stripe.refunds.list` WITHOUT calling `refunds.create`!
	const recoveredAfterExpiry = await refundMerchOrder({
		orderId: orderRecoveredId,
		amountDollars: '15.00',
		reason: 'requested_by_customer',
		idempotencyKey: 'key-expires-25h',
		fetchImpl,
		supabase: db,
		stripeClient: stripePrunedKeyMock,
		now: tAfter25Hours
	});
	assert.equal(createCallsFor502, 1, 'Must NOT resubmit refunds.create after key expiry');
	assert.equal(durableStripeRefunds.length, 1);
	assert.ok(listCalls >= 1);
	assert.equal(recoveredAfterExpiry.refundId, 're_502_1');
	assert.equal(recoveredAfterExpiry.status, 'succeeded');
	assert.equal(deliveredEmails.length, 1);

	// 2B. Initial call at t0 failed BEFORE reaching Stripe; retry 25 hours later sees empty `refunds.list` and refuses to resubmit `refunds.create` with an expired key, releasing reserved balance.
	await assert.rejects(
		async () =>
			refundMerchOrder({
				orderId: orderNeverCreatedId,
				amountDollars: '20.00',
				idempotencyKey: 'key-never-created-25h',
				supabase: db,
				stripeClient: stripePrunedKeyMock,
				now: t0
			}),
		/DNS lookup failed/
	);
	assert.equal(createCallsFor503, 1);

	await assert.rejects(
		async () =>
			refundMerchOrder({
				orderId: orderNeverCreatedId,
				amountDollars: '20.00',
				idempotencyKey: 'key-never-created-25h',
				supabase: db,
				stripeClient: stripePrunedKeyMock,
				now: tAfter25Hours
			}),
		/expired before Stripe confirmation; no refund was created/
	);
	assert.equal(createCallsFor503, 1, 'Must NOT call refunds.create after 25h window expiry');
	const expiredClaim = db.state.merch_refunds.find((r) => r.order_id === orderNeverCreatedId);
	assert.equal(expiredClaim?.status, 'failed');
	assert.ok(expiredClaim?.completed_at);

	// Because the expired uncreated claim was marked failed, a brand-new refund key can now use the full $32.00 balance.
	const freshAfterExpiry = await refundMerchOrder({
		orderId: orderNeverCreatedId,
		amountDollars: '32.00',
		idempotencyKey: 'fresh-key-after-expiry',
		supabase: db,
		stripeClient: stripePrunedKeyMock,
		now: tAfter25Hours
	});
	assert.equal(freshAfterExpiry.fullyRefunded, true);
});

test('reclaimed refund claims stay pending when the expired-key Stripe refund listing is malformed', async () => {
	const orderId = '00000000-0000-4000-8000-000000000509';
	const db = createMerchSupabaseMock({
		merch_orders: [
			{
				id: orderId,
				order_number: 'M-509',
				customer_email: 'malformed-list@example.org',
				status: 'paid',
				payment_status: 'paid',
				fulfillment_status: 'not_started',
				total_cents: 3200,
				currency: 'usd',
				stripe_payment_intent_id: 'pi_509',
				stripe_connected_account_id: 'acct_main'
			}
		]
	});

	let createCalls = 0;
	let listCalls = 0;
	const stripeMalformedListMock = {
		refunds: {
			async create() {
				createCalls += 1;
				throw new Error('Socket closed before Stripe refund response arrived');
			},
			async list() {
				listCalls += 1;
				return { data: null, has_more: false };
			}
		}
	};

	const t0 = new Date('2026-11-29T12:00:00.000Z');
	const tAfter25Hours = new Date(t0.getTime() + 25 * 60 * 60 * 1000);
	await assert.rejects(
		refundMerchOrder({
			orderId,
			amountDollars: '15.00',
			idempotencyKey: 'malformed-refund-list-after-expiry',
			supabase: db,
			stripeClient: stripeMalformedListMock,
			now: t0
		}),
		/Socket closed before Stripe refund response arrived/
	);

	await assert.rejects(
		refundMerchOrder({
			orderId,
			amountDollars: '15.00',
			idempotencyKey: 'malformed-refund-list-after-expiry',
			supabase: db,
			stripeClient: stripeMalformedListMock,
			now: tAfter25Hours
		}),
		/Unable to verify prior Stripe refund state after idempotency window expiry/
	);

	const claim = db.state.merch_refunds.find((refund) => refund.order_id === orderId);
	assert.equal(listCalls, 1);
	assert.equal(
		createCalls,
		1,
		'An incomplete listing must not retry refunds.create after key expiry'
	);
	assert.equal(claim?.status, 'pending', 'An incomplete listing must leave the refund ambiguous');
	assert.equal(claim?.completed_at, null, 'An incomplete listing must not expire the refund claim');
	assert.match(claim?.error_message || '', /Unable to verify prior Stripe refund state/);
	assert.doesNotMatch(claim?.error_message || '', /Submit a new refund request/);
});

test('Stripe domain refund metadata is not sent through merch refund reconciliation', async () => {
	const db = createMerchSupabaseMock({}, { omitRpc: true });
	harness.serviceSupabase = db;
	harness.stripeClient = { webhooks: stripeSigner.webhooks };
	const payload = JSON.stringify({
		id: 'evt_domain_refund_ignored_by_merch',
		type: 'refund.updated',
		account: 'acct_main',
		data: {
			object: {
				id: 're_domain_refund_ignored_by_merch',
				object: 'refund',
				payment_intent: 'pi_domain_refund_ignored_by_merch',
				amount: 1576,
				status: 'succeeded',
				metadata: {
					context: 'group_site_domain_order_refund',
					order_id: '00000000-0000-4000-8000-000000000184'
				}
			}
		}
	});
	const signature = stripeSigner.webhooks.generateTestHeaderString({
		payload,
		secret: harness.webhookSecret
	});
	const response = await stripeWebhookServer.POST(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/stripe/webhook', {
				method: 'POST',
				headers: { 'stripe-signature': signature },
				body: payload
			}),
			fetch: async () => new Response('{}')
		})
	);
	assert.equal(response.status, 200);
});

test('Blocker 3: pending refunds stay uncompleted until webhook reconciliation across pending, succeeded, failed, duplicate, and out-of-order Stripe webhook events', async () => {
	const orderPendingSuccessId = '00000000-0000-4000-8000-000000000504';
	const orderOutOfOrderId = '00000000-0000-4000-8000-000000000505';
	const orderPendingFailedId = '00000000-0000-4000-8000-000000000506';

	const db = createMerchSupabaseMock({
		merch_orders: [
			{
				id: orderPendingSuccessId,
				order_number: 'M-504',
				customer_email: 'pending-success@example.org',
				status: 'paid',
				payment_status: 'paid',
				fulfillment_status: 'not_started',
				total_cents: 3200,
				currency: 'usd',
				stripe_payment_intent_id: 'pi_504',
				stripe_connected_account_id: 'acct_main'
			},
			{
				id: orderOutOfOrderId,
				order_number: 'M-505',
				customer_email: 'out-of-order@example.org',
				status: 'paid',
				payment_status: 'paid',
				fulfillment_status: 'not_started',
				total_cents: 2800,
				currency: 'usd',
				stripe_payment_intent_id: 'pi_505',
				stripe_connected_account_id: 'acct_main'
			},
			{
				id: orderPendingFailedId,
				order_number: 'M-506',
				customer_email: 'pending-failed@example.org',
				status: 'paid',
				payment_status: 'paid',
				fulfillment_status: 'not_started',
				total_cents: 3000,
				currency: 'usd',
				stripe_payment_intent_id: 'pi_506',
				stripe_connected_account_id: 'acct_main'
			}
		]
	});

	const { fetchImpl, deliveredEmails } = createIdempotentEmailFetchMock(db);
	const stripePendingMock = {
		webhooks: stripeSigner.webhooks,
		refunds: {
			async create(/** @type {any} */ payload) {
				return {
					id: `re_pend_${payload.payment_intent}`,
					payment_intent: payload.payment_intent,
					amount: payload.amount,
					status: 'pending',
					metadata: payload.metadata
				};
			}
		}
	};
	harness.serviceSupabase = db;
	harness.stripeClient = stripePendingMock;

	/**
	 * Sends a signed Stripe webhook HTTP request through `src/routes/api/stripe/webhook/+server.js`.
	 * @param {any} eventPayload
	 */
	const postSignedWebhook = async (eventPayload) => {
		const rawBody = JSON.stringify(eventPayload);
		const signature = stripeSigner.webhooks.generateTestHeaderString({
			payload: rawBody,
			secret: harness.webhookSecret
		});
		const request = new Request('https://3fp.org/api/stripe/webhook', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'stripe-signature': signature
			},
			body: rawBody
		});
		return stripeWebhookServer.POST(/** @type {any} */ ({ request, fetch: fetchImpl }));
	};

	// 3A. Create a full refund where Stripe initially responds `status: 'pending'`.
	const pendingResult = await refundMerchOrder({
		orderId: orderPendingSuccessId,
		idempotencyKey: 'pend-504',
		fetchImpl,
		supabase: db,
		stripeClient: stripePendingMock
	});
	assert.equal(pendingResult.status, 'pending');
	assert.equal(pendingResult.pending, true);
	assert.equal(pendingResult.fullyRefunded, false);

	const pendingRow = db.state.merch_refunds.find((r) => r.order_id === orderPendingSuccessId);
	assert.equal(pendingRow?.status, 'pending');
	assert.equal(pendingRow?.completed_at, null, 'Pending refund must NOT set completed_at');
	assert.equal(db.state.merch_orders[0].status, 'paid');
	assert.equal(db.state.merch_orders[0].payment_status, 'paid');
	assert.equal(deliveredEmails.length, 0, 'Pending refund must NOT send premature email');

	// Webhook `refund.created` (`pending`) keeps pending state and sends 0 emails.
	const createdRes = await postSignedWebhook({
		id: 'evt_ref_created_504',
		type: 'refund.created',
		account: 'acct_main',
		data: {
			object: {
				id: 're_pend_pi_504',
				object: 'refund',
				payment_intent: 'pi_504',
				amount: 3200,
				status: 'pending',
				metadata: {
					order_id: orderPendingSuccessId,
					merch_refund_id: pendingRow.id,
					idempotency_key: 'pend-504'
				}
			}
		}
	});
	assert.equal(createdRes.status, 200);
	assert.equal(pendingRow?.completed_at, null);
	assert.equal(db.state.merch_orders[0].payment_status, 'paid');
	assert.equal(deliveredEmails.length, 0);

	// Webhook `refund.updated` (`succeeded`) transitions refund + order to succeeded/refunded and sends 1 email.
	const succeededPayload = {
		id: 'evt_ref_updated_504',
		type: 'refund.updated',
		account: 'acct_main',
		data: {
			object: {
				id: 're_pend_pi_504',
				object: 'refund',
				payment_intent: 'pi_504',
				amount: 3200,
				status: 'succeeded',
				metadata: {
					order_id: orderPendingSuccessId,
					merch_refund_id: pendingRow.id,
					idempotency_key: 'pend-504'
				}
			}
		}
	};
	const updatedRes = await postSignedWebhook(succeededPayload);
	assert.equal(updatedRes.status, 200);
	assert.equal(pendingRow?.status, 'succeeded');
	assert.ok(pendingRow?.completed_at);
	assert.equal(db.state.merch_orders[0].status, 'refunded');
	assert.equal(db.state.merch_orders[0].payment_status, 'refunded');
	assert.equal(deliveredEmails.length, 1);

	// Duplicate `refund.updated` + `charge.refund.updated` + `charge.refunded` deliveries stay idempotent (still 1 email).
	await postSignedWebhook(succeededPayload);
	await postSignedWebhook({
		...succeededPayload,
		id: 'evt_charge_ref_updated_504',
		type: 'charge.refund.updated'
	});
	await postSignedWebhook({
		id: 'evt_charge_refunded_504',
		type: 'charge.refunded',
		account: 'acct_main',
		data: {
			object: {
				id: 'ch_504',
				object: 'charge',
				payment_intent: 'pi_504',
				refunds: {
					object: 'list',
					has_more: false,
					data: [succeededPayload.data.object]
				}
			}
		}
	});
	assert.equal(deliveredEmails.length, 1);
	assert.equal(db.state.merch_orders[0].payment_status, 'refunded');

	// 3B. Out-of-order events: `refund.updated` (`succeeded`) arrives BEFORE delayed `refund.created` (`pending`).
	await refundMerchOrder({
		orderId: orderOutOfOrderId,
		idempotencyKey: 'ooo-505',
		fetchImpl,
		supabase: db,
		stripeClient: stripePendingMock
	});
	const oooRow = db.state.merch_refunds.find((r) => r.order_id === orderOutOfOrderId);

	await postSignedWebhook({
		id: 'evt_ooo_succeeded_first',
		type: 'refund.updated',
		account: 'acct_main',
		data: {
			object: {
				id: 're_pend_pi_505',
				object: 'refund',
				payment_intent: 'pi_505',
				amount: 2800,
				status: 'succeeded',
				metadata: { order_id: orderOutOfOrderId, merch_refund_id: oooRow.id }
			}
		}
	});
	assert.equal(oooRow?.status, 'succeeded');
	assert.equal(db.state.merch_orders[1].status, 'refunded');
	assert.equal(deliveredEmails.length, 2);

	// Delayed `refund.created` (`pending`) MUST NOT regress `succeeded` or `refunded` back to `pending`.
	await postSignedWebhook({
		id: 'evt_ooo_pending_late',
		type: 'refund.created',
		account: 'acct_main',
		data: {
			object: {
				id: 're_pend_pi_505',
				object: 'refund',
				payment_intent: 'pi_505',
				amount: 2800,
				status: 'pending',
				metadata: { order_id: orderOutOfOrderId, merch_refund_id: oooRow.id }
			}
		}
	});
	assert.equal(oooRow?.status, 'succeeded');
	assert.ok(oooRow?.completed_at);
	assert.equal(db.state.merch_orders[1].status, 'refunded');
	assert.equal(deliveredEmails.length, 2);

	// 3C. Pending refund transitions to `failed` via `refund.failed`: releases reserved balance, keeps order `paid`, sends 0 emails, and ignores late `pending` event.
	await refundMerchOrder({
		orderId: orderPendingFailedId,
		amountDollars: '20.00',
		idempotencyKey: 'fail-506',
		fetchImpl,
		supabase: db,
		stripeClient: stripePendingMock
	});
	const failedRow = db.state.merch_refunds.find((r) => r.order_id === orderPendingFailedId);

	// While $20 of $30 is pending, a $20 partial refund exceeds remaining $10 reserved balance.
	await assert.rejects(
		async () =>
			refundMerchOrder({
				orderId: orderPendingFailedId,
				amountDollars: '20.00',
				idempotencyKey: 'blocked-while-pending-506',
				supabase: db,
				stripeClient: stripePendingMock
			}),
		/exceeds remaining refundable balance/
	);

	await postSignedWebhook({
		id: 'evt_ref_failed_506',
		type: 'refund.failed',
		account: 'acct_main',
		data: {
			object: {
				id: 're_pend_pi_506',
				object: 'refund',
				payment_intent: 'pi_506',
				amount: 2000,
				status: 'failed',
				failure_reason: 'expired_or_canceled_card',
				metadata: { order_id: orderPendingFailedId, merch_refund_id: failedRow.id }
			}
		}
	});
	assert.equal(failedRow?.status, 'failed');
	assert.ok(failedRow?.completed_at);
	assert.equal(failedRow?.error_message, 'expired_or_canceled_card');
	assert.equal(db.state.merch_orders[2].payment_status, 'paid');
	assert.equal(deliveredEmails.length, 2, 'Failed refund must not send customer refund email');

	// Late `pending` event does not reopen terminal `failed` refund.
	await reconcileMerchStripeRefundEvent(
		{
			type: 'refund.created',
			account: 'acct_main',
			data: {
				object: {
					id: 're_pend_pi_506',
					object: 'refund',
					payment_intent: 'pi_506',
					amount: 2000,
					status: 'pending',
					metadata: { order_id: orderPendingFailedId, merch_refund_id: failedRow.id }
				}
			}
		},
		{ supabase: db, fetchImpl }
	);
	assert.equal(failedRow?.status, 'failed');

	// Reserved balance is now released so a fresh $25 refund can proceed.
	const replacementPending = await refundMerchOrder({
		orderId: orderPendingFailedId,
		amountDollars: '25.00',
		idempotencyKey: 'replacement-506',
		supabase: db,
		stripeClient: stripePendingMock
	});
	assert.equal(replacementPending.amountCents, 2500);
});

test('charge.refunded webhook paginates every refund and fails closed on an incomplete Stripe list', async () => {
	const orderId = '00000000-0000-4000-8000-000000000513';
	const paymentIntentId = 'pi_513';
	const stripeRefunds = Array.from({ length: 101 }, (_, index) => ({
		id: `re_513_${String(index + 1).padStart(3, '0')}`,
		object: 'refund',
		payment_intent: paymentIntentId,
		amount: 100,
		status: 'failed',
		failure_reason: 'expired_or_canceled_card',
		metadata: { order_id: orderId }
	}));
	const db = createMerchSupabaseMock({
		merch_orders: [
			{
				id: orderId,
				order_number: 'M-513',
				customer_email: 'many-refunds@example.org',
				status: 'paid',
				payment_status: 'paid',
				fulfillment_status: 'not_started',
				total_cents: 10100,
				currency: 'usd',
				stripe_payment_intent_id: paymentIntentId,
				stripe_connected_account_id: 'acct_main'
			}
		]
	});
	/** @type {Array<{ params: any, options: any }>} */
	const listCalls = [];
	const stripePagedRefundsMock = {
		refunds: {
			async list(params, options) {
				listCalls.push({ params, options });
				if (!params.starting_after) {
					return { data: stripeRefunds.slice(0, 100), has_more: true };
				}
				assert.equal(params.starting_after, stripeRefunds[99].id);
				return { data: stripeRefunds.slice(100), has_more: false };
			}
		}
	};
	const event = {
		type: 'charge.refunded',
		account: 'acct_main',
		data: {
			object: {
				id: 'ch_513',
				object: 'charge',
				payment_intent: paymentIntentId,
				refunds: {
					object: 'list',
					data: stripeRefunds.slice(0, 100),
					has_more: true
				}
			}
		}
	};

	const reconciled = await reconcileMerchStripeRefundEvent(event, {
		supabase: db,
		stripeClient: stripePagedRefundsMock
	});
	assert.equal(listCalls.length, 2);
	assert.equal(listCalls[0].params.limit, 100);
	assert.equal(listCalls[0].options.stripeAccount, 'acct_main');
	assert.equal(listCalls[1].params.starting_after, stripeRefunds[99].id);
	assert.equal(reconciled.results.length, 101);
	assert.equal(db.state.merch_refunds.length, 101);
	assert.ok(
		db.state.merch_refunds.some((refund) => refund.stripe_refund_id === stripeRefunds[100].id),
		'Expected the refund on the second page to reconcile'
	);
	const replay = await reconcileMerchStripeRefundEvent(
		{
			...event,
			data: { object: { id: 'ch_513', object: 'charge', payment_intent: paymentIntentId } }
		},
		{ supabase: db, stripeClient: stripePagedRefundsMock }
	);
	assert.equal(replay.results.length, 101);
	assert.equal(db.state.merch_refunds.length, 101);

	const incompleteDb = createMerchSupabaseMock({
		merch_orders: [
			{
				id: orderId,
				order_number: 'M-513',
				customer_email: 'many-refunds@example.org',
				status: 'paid',
				payment_status: 'paid',
				fulfillment_status: 'not_started',
				total_cents: 10100,
				currency: 'usd',
				stripe_payment_intent_id: paymentIntentId,
				stripe_connected_account_id: 'acct_main'
			}
		]
	});
	await assert.rejects(
		reconcileMerchStripeRefundEvent(event, {
			supabase: incompleteDb,
			stripeClient: { refunds: { list: async () => ({ data: [], has_more: true }) } }
		}),
		/Unable to fully list Stripe refunds for charge webhook/
	);
	assert.equal(
		incompleteDb.state.merch_refunds.length,
		0,
		'An incomplete list must not partially reconcile or acknowledge charge.refunded'
	);
});

test('Blocker 4: payment success replays after refund or fulfillment preserve monotonic merch_orders state without overwriting refunded with paid', async () => {
	const refundedOrderId = '00000000-0000-4000-8000-000000000507';
	const fulfilledOrderId = '00000000-0000-4000-8000-000000000508';
	const originalPaidAt = '2026-11-29T08:00:00.000Z';

	const db = createMerchSupabaseMock({
		merch_orders: [
			{
				id: refundedOrderId,
				store_id: 'store-main',
				order_number: 'M-507',
				customer_email: 'monotonic@example.org',
				status: 'paid',
				payment_status: 'paid',
				fulfillment_status: 'not_started',
				subtotal_cents: 3200,
				total_cents: 3200,
				currency: 'usd',
				paid_at: originalPaidAt,
				stripe_checkout_session_id: 'cs_507',
				stripe_payment_intent_id: 'pi_507',
				stripe_connected_account_id: 'acct_main'
			},
			{
				id: fulfilledOrderId,
				store_id: 'store-main',
				order_number: 'M-508',
				customer_email: 'fulfilled-monotonic@example.org',
				status: 'fulfilled',
				payment_status: 'paid',
				fulfillment_status: 'fulfilled',
				subtotal_cents: 2400,
				total_cents: 2400,
				currency: 'usd',
				paid_at: originalPaidAt,
				email_customer_sent_at: originalPaidAt,
				email_admin_sent_at: originalPaidAt,
				stripe_checkout_session_id: 'cs_508',
				stripe_payment_intent_id: 'pi_508',
				stripe_connected_account_id: 'acct_main'
			}
		],
		merch_order_items: [
			{
				id: 'item-507',
				order_id: refundedOrderId,
				product_name: '3FP Jersey',
				variant_name: 'Large',
				quantity: 1,
				price_cents: 3200,
				line_total_cents: 3200,
				total_cents: 3200,
				partner_provider: 'manual'
			},
			{
				id: 'item-508',
				order_id: fulfilledOrderId,
				product_name: '3FP Cap',
				variant_name: 'One Size',
				quantity: 1,
				price_cents: 2400,
				line_total_cents: 2400,
				total_cents: 2400,
				partner_provider: 'manual'
			}
		]
	});

	const stripeReplayMock = {
		refunds: {
			async create(/** @type {any} */ payload) {
				return { id: 're_507', amount: payload.amount, status: 'succeeded' };
			},
			async list(/** @type {any} */ params) {
				if (params?.payment_intent === 'pi_507') {
					return {
						data: [
							{
								id: 're_507',
								object: 'refund',
								payment_intent: 'pi_507',
								amount: 3200,
								status: 'succeeded',
								metadata: { order_id: refundedOrderId }
							}
						],
						has_more: false
					};
				}
				return { data: [], has_more: false };
			}
		},
		paymentIntents: {
			async retrieve(/** @type {string} */ piId) {
				return {
					id: piId,
					status: 'succeeded',
					currency: 'usd',
					amount: piId === 'pi_507' ? 3200 : 2400,
					amount_received: piId === 'pi_507' ? 3200 : 2400,
					receipt_email: 'monotonic@example.org'
				};
			}
		},
		checkout: {
			sessions: {
				async retrieve(/** @type {string} */ csId) {
					return {
						id: csId,
						status: 'complete',
						payment_status: 'paid',
						currency: 'usd',
						amount_total: csId === 'cs_507' ? 3200 : 2400,
						payment_intent: csId === 'cs_507' ? 'pi_507' : 'pi_508'
					};
				}
			}
		}
	};

	let postRefundOrderEmailCalls = 0;
	/** @type {typeof fetch} */
	const spyEmailFetch = async () => {
		postRefundOrderEmailCalls += 1;
		return new Response(JSON.stringify({ message: 'Email accepted', messageId: 'msg-x' }), {
			status: 202,
			headers: { 'content-type': 'application/json' }
		});
	};

	// Refund order M-507 in full -> status & payment_status become 'refunded' (and refund email is delivered once).
	const refundRes = await refundMerchOrder({
		orderId: refundedOrderId,
		idempotencyKey: 'full-refund-507',
		supabase: db,
		stripeClient: stripeReplayMock,
		fetchImpl: async () =>
			new Response(JSON.stringify({ message: 'Email accepted', messageId: 'msg-refund-507' }), {
				status: 202,
				headers: { 'content-type': 'application/json' }
			})
	});
	assert.equal(refundRes.fullyRefunded, true);
	assert.equal(db.state.merch_orders[0].status, 'refunded');
	assert.equal(db.state.merch_orders[0].payment_status, 'refunded');

	// Replay `payment_intent.succeeded` -> MUST stay `refunded` with zero order emails and zero dispatch jobs.
	const piReplay = await finalizeMerchOrderByPaymentIntentId('pi_507', spyEmailFetch, {
		supabase: db,
		stripeClient: stripeReplayMock
	});
	assert.equal(piReplay.ok, true);
	if (piReplay.ok) {
		assert.equal(piReplay.order.status, 'refunded');
		assert.equal(piReplay.order.payment_status, 'refunded');
		assert.equal(piReplay.order.paid_at, originalPaidAt);
	}
	assert.equal(db.state.merch_orders[0].status, 'refunded');
	assert.equal(db.state.merch_orders[0].payment_status, 'refunded');
	assert.equal(postRefundOrderEmailCalls, 0);
	assert.equal(db.state.merch_dispatch_jobs.length, 0);

	// Replay `checkout.session.completed` / confirmation page load -> MUST ALSO stay `refunded`.
	const sessionReplay = await finalizeMerchOrderBySessionId('cs_507', spyEmailFetch, {
		supabase: db,
		stripeClient: stripeReplayMock
	});
	assert.equal(sessionReplay.ok, true);
	if (sessionReplay.ok) {
		assert.equal(sessionReplay.order.status, 'refunded');
		assert.equal(sessionReplay.order.payment_status, 'refunded');
	}
	assert.equal(db.state.merch_orders[0].status, 'refunded');
	assert.equal(db.state.merch_orders[0].payment_status, 'refunded');
	assert.equal(postRefundOrderEmailCalls, 0);
	assert.equal(db.state.merch_dispatch_jobs.length, 0);

	// Replaying payment on an already `fulfilled` order preserves `fulfilled` status instead of regressing to `paid`.
	const fulfilledReplay = await finalizeMerchOrderByPaymentIntentId('pi_508', spyEmailFetch, {
		supabase: db,
		stripeClient: stripeReplayMock
	});
	assert.equal(fulfilledReplay.ok, true);
	assert.equal(db.state.merch_orders[1].status, 'fulfilled');
	assert.equal(db.state.merch_orders[1].fulfillment_status, 'fulfilled');
	assert.equal(postRefundOrderEmailCalls, 0);
});

test('Blocker 5: missing RPC or schema fails closed (503) across concurrent callers, /merch/manage action, and /api/stripe/webhook without falling back to local coordination', async () => {
	let stripeCreateCalls = 0;
	const stripeSpy = {
		webhooks: stripeSigner.webhooks,
		refunds: {
			async create() {
				stripeCreateCalls += 1;
				return { id: 're_should_never_happen', amount: 1000, status: 'succeeded' };
			}
		}
	};

	const unavailableCases = [
		{ label: 'missing rpc PGRST202', hooks: { rpcErrorCode: 'PGRST202' } },
		{ label: 'undefined_function 42883', hooks: { rpcErrorCode: '42883' } },
		{
			label: 'missing column PGRST204',
			hooks: {
				rpcErrorCode: 'PGRST204',
				rpcErrorMessage: "Could not find the 'idempotency_key' column of 'merch_refunds'"
			}
		},
		{
			label: 'missing table 42P01',
			hooks: {
				rpcErrorCode: '42P01',
				rpcErrorMessage: 'relation "public.merch_refunds" does not exist'
			}
		},
		{ label: 'client without rpc method', hooks: { omitRpc: true } }
	];

	for (const scenario of unavailableCases) {
		const db = createMerchSupabaseMock(
			{
				merch_orders: [
					{
						id: 'ord-fail-closed',
						order_number: 'M-509',
						status: 'paid',
						payment_status: 'paid',
						fulfillment_status: 'not_started',
						total_cents: 3000,
						currency: 'usd',
						stripe_payment_intent_id: 'pi_509',
						stripe_connected_account_id: 'acct_main'
					}
				]
			},
			scenario.hooks
		);

		// Concurrent callers both fail closed with 503 and make zero Stripe or fallback table writes.
		const concurrent = await Promise.allSettled([
			refundMerchOrder({
				orderId: 'ord-fail-closed',
				amountDollars: '10.00',
				idempotencyKey: 'fc-1',
				supabase: db,
				stripeClient: stripeSpy
			}),
			refundMerchOrder({
				orderId: 'ord-fail-closed',
				amountDollars: '10.00',
				idempotencyKey: 'fc-2',
				supabase: db,
				stripeClient: stripeSpy
			})
		]);

		for (const outcome of concurrent) {
			assert.equal(outcome.status, 'rejected', `Expected rejection for ${scenario.label}`);
			const err = /** @type {any} */ (outcome).reason;
			assert.equal(err?.status, 503, `Expected 503 status for ${scenario.label}`);
			assert.equal(err?.code, 'MERCH_REFUND_COORDINATION_UNAVAILABLE');
		}
		assert.equal(stripeCreateCalls, 0);
		assert.equal(db.state.merch_refunds.length, 0);
	}

	// Verify `/merch/manage` `refundOrder` action and `/api/stripe/webhook` both propagate HTTP 503.
	const missingRpcDb = createMerchSupabaseMock(
		{
			merch_orders: [
				{
					id: '00000000-0000-4000-8000-000000000509',
					store_id: 'store-main',
					order_number: 'M-509B',
					status: 'paid',
					payment_status: 'paid',
					fulfillment_status: 'not_started',
					total_cents: 3000,
					currency: 'usd',
					stripe_payment_intent_id: 'pi_509b',
					stripe_connected_account_id: 'acct_main'
				}
			]
		},
		{ rpcErrorCode: 'PGRST202' }
	);
	harness.serviceSupabase = missingRpcDb;
	harness.stripeClient = stripeSpy;

	const actionForm = new FormData();
	actionForm.set('order_id', '00000000-0000-4000-8000-000000000509');
	actionForm.set('amount_dollars', '10.00');
	actionForm.set('idempotency_key', 'fc-action');

	const actionRes = await managePageServer.actions.refundOrder(
		/** @type {any} */ ({
			cookies: createCookieJar().view(),
			request: new Request('https://3fp.org/merch/manage?/refundOrder', {
				method: 'POST',
				body: actionForm
			}),
			fetch: async () => new Response('{}'),
			url: new URL('https://3fp.org/merch/manage')
		})
	);
	assert.equal(/** @type {any} */ (actionRes)?.status, 503);

	const rawWebhook = JSON.stringify({
		id: 'evt_fc_503',
		type: 'refund.updated',
		account: 'acct_main',
		data: {
			object: {
				id: 're_fc_503',
				object: 'refund',
				payment_intent: 'pi_509b',
				amount: 1000,
				status: 'succeeded'
			}
		}
	});
	const sig = stripeSigner.webhooks.generateTestHeaderString({
		payload: rawWebhook,
		secret: harness.webhookSecret
	});
	const webhookRes = await stripeWebhookServer.POST(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/stripe/webhook', {
				method: 'POST',
				headers: { 'stripe-signature': sig },
				body: rawWebhook
			}),
			fetch: async () => new Response('{}')
		})
	);
	assert.equal(webhookRes.status, 503);
	assert.equal(stripeCreateCalls, 0);
});

test('Blocker 6: refund email crash after delivery before persistence and concurrent/replayed completion never lose or duplicate customer emails', async () => {
	const orderCrashAfterSendId = '00000000-0000-4000-8000-000000000510';
	const orderFailBeforeSendId = '00000000-0000-4000-8000-000000000511';
	const orderConcurrentRaceId = '00000000-0000-4000-8000-000000000512';

	const dbHooks = { failRpcOnce: /** @type {string | undefined} */ (undefined) };
	const db = createMerchSupabaseMock(
		{
			merch_orders: [
				{
					id: orderCrashAfterSendId,
					order_number: 'M-510',
					customer_email: 'crash-after-send@example.org',
					status: 'paid',
					payment_status: 'paid',
					fulfillment_status: 'not_started',
					total_cents: 3200,
					currency: 'usd',
					stripe_payment_intent_id: 'pi_510',
					stripe_connected_account_id: 'acct_main'
				},
				{
					id: orderFailBeforeSendId,
					order_number: 'M-511',
					customer_email: 'retry-unsent@example.org',
					status: 'paid',
					payment_status: 'paid',
					fulfillment_status: 'not_started',
					total_cents: 3200,
					currency: 'usd',
					stripe_payment_intent_id: 'pi_511',
					stripe_connected_account_id: 'acct_main'
				},
				{
					id: orderConcurrentRaceId,
					order_number: 'M-512',
					customer_email: 'concurrent-race@example.org',
					status: 'paid',
					payment_status: 'paid',
					fulfillment_status: 'not_started',
					total_cents: 3200,
					currency: 'usd',
					stripe_payment_intent_id: 'pi_512',
					stripe_connected_account_id: 'acct_main'
				}
			]
		},
		dbHooks
	);

	const { fetchImpl, deliveredEmails, emailHooks } = createIdempotentEmailFetchMock(db);
	const stripeMock = {
		refunds: {
			async create(/** @type {any} */ payload) {
				return {
					id: `re_${payload.payment_intent}`,
					payment_intent: payload.payment_intent,
					amount: payload.amount,
					status: payload.payment_intent === 'pi_512' ? 'pending' : 'succeeded',
					metadata: payload.metadata
				};
			}
		}
	};

	// 6A. Crash AFTER `/api/v1/email` delivers the email BEFORE `complete_merch_refund_email` persists `email_sent_at`:
	dbHooks.failRpcOnce = 'complete_merch_refund_email';
	await refundMerchOrder({
		orderId: orderCrashAfterSendId,
		amountDollars: '14.00',
		idempotencyKey: 'email-crash-510',
		fetchImpl,
		supabase: db,
		stripeClient: stripeMock
	});
	const row510 = db.state.merch_refunds.find((r) => r.order_id === orderCrashAfterSendId);
	assert.equal(deliveredEmails.length, 1, 'Email was delivered once prior to persistence failure');
	assert.equal(row510?.email_sent_at, null, 'Simulated crash left email_sent_at unpersisted');
	assert.equal(row510?.email_status, 'sending');

	// Subsequent replay AND webhook reconciliation heal `email_sent_at` from `email_delivery_idempotency` with ZERO second send!
	await refundMerchOrder({
		orderId: orderCrashAfterSendId,
		amountDollars: '14.00',
		idempotencyKey: 'email-crash-510',
		fetchImpl,
		supabase: db,
		stripeClient: stripeMock
	});
	await reconcileMerchStripeRefundEvent(
		{
			type: 'refund.updated',
			account: 'acct_main',
			data: {
				object: {
					id: 're_pi_510',
					object: 'refund',
					payment_intent: 'pi_510',
					amount: 1400,
					status: 'succeeded',
					metadata: { order_id: orderCrashAfterSendId, merch_refund_id: row510.id }
				}
			}
		},
		{ supabase: db, fetchImpl }
	);
	assert.equal(deliveredEmails.length, 1, 'Must NOT send email a second time after crash');
	assert.equal(row510?.email_status, 'sent');
	assert.ok(row510?.email_sent_at, 'Expected replay to heal email_sent_at from durable ledger');

	// 6B. Failure BEFORE email delivery -> replay recovers and delivers the email so it is never lost!
	emailHooks.failNextSend = true;
	await refundMerchOrder({
		orderId: orderFailBeforeSendId,
		amountDollars: '18.00',
		idempotencyKey: 'email-recover-511',
		fetchImpl,
		supabase: db,
		stripeClient: stripeMock
	});
	const row511 = db.state.merch_refunds.find((r) => r.order_id === orderFailBeforeSendId);
	assert.equal(deliveredEmails.length, 1, 'Email send failed before SES accepted');
	assert.equal(row511?.email_status, 'failed');
	assert.equal(row511?.email_sent_at, null);

	// Replaying the completed refund retries the failed email and delivers exactly once!
	const replayed511 = await refundMerchOrder({
		orderId: orderFailBeforeSendId,
		amountDollars: '18.00',
		idempotencyKey: 'email-recover-511',
		fetchImpl,
		supabase: db,
		stripeClient: stripeMock
	});
	assert.equal(replayed511.replayed, true);
	assert.equal(deliveredEmails.length, 2, 'Expected replay to deliver previously unsent email');
	assert.equal(row511?.email_status, 'sent');
	assert.ok(row511?.email_sent_at);

	// 6C. Concurrent completion race (parallel webhook deliveries + replay racing on the same refund) sends email ONCE!
	await refundMerchOrder({
		orderId: orderConcurrentRaceId,
		amountDollars: '32.00',
		idempotencyKey: 'email-race-512',
		fetchImpl,
		supabase: db,
		stripeClient: stripeMock
	});
	const row512 = db.state.merch_refunds.find((r) => r.order_id === orderConcurrentRaceId);
	assert.equal(deliveredEmails.length, 2);

	const raceWebhookEvent = {
		type: 'refund.updated',
		account: 'acct_main',
		data: {
			object: {
				id: 're_pi_512',
				object: 'refund',
				payment_intent: 'pi_512',
				amount: 3200,
				status: 'succeeded',
				metadata: { order_id: orderConcurrentRaceId, merch_refund_id: row512.id }
			}
		}
	};

	await Promise.all([
		reconcileMerchStripeRefundEvent(raceWebhookEvent, { supabase: db, fetchImpl }),
		reconcileMerchStripeRefundEvent(raceWebhookEvent, { supabase: db, fetchImpl }),
		reconcileMerchStripeRefundEvent(
			{ ...raceWebhookEvent, type: 'charge.refund.updated' },
			{ supabase: db, fetchImpl }
		)
	]);
	await refundMerchOrder({
		orderId: orderConcurrentRaceId,
		amountDollars: '32.00',
		idempotencyKey: 'email-race-512',
		fetchImpl,
		supabase: db,
		stripeClient: stripeMock
	});

	assert.equal(
		deliveredEmails.filter((e) => e.body.to === 'concurrent-race@example.org').length,
		1,
		'Concurrent webhook + replay completions must send exactly 1 customer email'
	);
	assert.equal(row512?.email_status, 'sent');
	assert.ok(row512?.email_sent_at);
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

	// Mobile bounded grids, .sr-only action suffixes, collapsible creation toggle, dialog Close shrink-0, and 44px filters
	assert.match(pageSource, /-ml-0\.5\s+grid\s+grid-cols-1\s+sm:grid-cols-2\s+xl:grid-cols-3/);
	assert.match(
		pageSource,
		/<article\s+class="bg-surface-950 border-surface-800 flex min-w-0 flex-col justify-between border-b-2 border-l-2"/
	);
	assert.match(pageSource, /grid-auto-columns:\s*minmax\(0,\s*1fr\)/);
	assert.match(
		pageSource,
		/:where\(\.manage-page\s+:is\(\.grid,\s*\.inline-grid,\s*\[class\*=':grid'\]\)\)/
	);
	assert.match(pageSource, /Edit<span\s+class="sr-only">,\s*\{product\.name\}<\/span>/);
	assert.match(pageSource, /Delete<span\s+class="sr-only">,\s*\{product\.name\}<\/span>/);
	assert.doesNotMatch(pageSource, /Edit\s+\{product\.name\}/);
	assert.match(pageSource, /flex\s+flex-wrap\s+items-center\s+justify-between\s+gap-2/);
	assert.match(pageSource, /\blet\s+createProductOpen\s*=\s*\$state\b/);
	assert.match(pageSource, /aria-expanded=\{createProductOpen\}/);
	assert.match(pageSource, /hidden=\{!createProductOpen\}/);
	assert.match(
		pageSource,
		/grid\s+grid-cols-1\s+items-end\s+gap-3[\s\S]*?sm:grid-cols-2[\s\S]*?lg:grid-cols-/
	);
	assert.match(
		pageSource,
		/<div\s+class="min-w-0\s+flex-1">[\s\S]*?Product Editor[\s\S]*?break-words/
	);
	assert.match(
		pageSource,
		/class="btn btn-sm preset-outlined-surface-500 shrink-0"[\s\S]*?aria-label="Close product editor"[\s\S]*?<IconX\s+class="h-4 w-4 shrink-0"/
	);
	assert.match(
		pageSource,
		/class="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap(?:\s+sm:items-center)?"[\s\S]*?aria-label="Order status"/
	);
	assert.match(
		pageSource,
		/min-h-11\s+min-w-11[\s\S]*?sm:min-h-0\s+sm:min-w-0[\s\S]*?pointer-coarse:min-h-11\s+pointer-coarse:min-w-11/
	);
	assert.match(pageSource, /bg-surface-900\s+text-surface-50\s+border-surface-500/);
});

/**
 * @returns {string[]}
 */
function findCachedPlaywrightShells() {
	const cacheDirs = [
		process.env.PLAYWRIGHT_BROWSERS_PATH,
		path.join(os.homedir(), '.cache/ms-playwright')
	].filter((entry) => Boolean(entry));
	/** @type {string[]} */
	const paths = [];
	for (const baseDir of cacheDirs) {
		if (!baseDir || !fs.existsSync(baseDir)) continue;
		try {
			const entries = fs.readdirSync(baseDir).sort().reverse();
			for (const entry of entries) {
				if (entry.startsWith('chromium_headless_shell-')) {
					paths.push(
						path.join(baseDir, entry, 'chrome-headless-shell-linux64/chrome-headless-shell')
					);
				} else if (entry.startsWith('chromium-')) {
					paths.push(path.join(baseDir, entry, 'chrome-linux64/chrome'));
					paths.push(path.join(baseDir, entry, 'chrome-linux/chrome'));
				}
			}
		} catch {
			// Ignore unreadable cache dirs and fall through to system browsers.
		}
	}
	return paths;
}

/**
 * @param {any} t
 */
async function launchMerchMobileChromiumOrSkip(t) {
	const launchArgs = [
		'--no-sandbox',
		'--disable-setuid-sandbox',
		'--disable-gpu',
		'--disable-dev-shm-usage',
		'--disable-extensions',
		'--disable-background-networking',
		'--disable-webgl',
		'--disable-webgl2'
	];
	try {
		return await chromium.launch({ headless: true, args: launchArgs });
	} catch {
		const candidates = [
			...findCachedPlaywrightShells(),
			'/usr/bin/google-chrome',
			'/usr/bin/google-chrome-stable',
			'/usr/bin/chromium',
			'/usr/bin/chromium-browser'
		];
		const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
		if (!executablePath) {
			t.skip('No Chromium or Chrome executable available for /merch/manage mobile layout test');
			return null;
		}
		return chromium.launch({ headless: true, executablePath, args: launchArgs });
	}
}

/**
 * @param {string} value
 */
function normalizeAccessibleText(value) {
	return String(value ?? '')
		.replace(/[↓↗→←‹›×•·]/g, ' ')
		.replace(/[^\p{L}\p{N}+]+/gu, ' ')
		.trim()
		.toLowerCase();
}

/**
 * Queries Chromium's Accessibility Tree alongside rendered visible DOM text
 * to verify WCAG 2.2 SC 2.5.3 (Label in Name) for every visible interactive control.
 *
 * @param {import('playwright').BrowserContext} context
 * @param {import('playwright').Page} page
 */
async function collectMerchControlAccessibility(context, page) {
	await page.evaluate(() => {
		let nextId = 1;
		for (const el of document.querySelectorAll(
			'button, a[href], [role="button"], [role="link"], [role="tab"], [role="menuitem"]'
		)) {
			el.setAttribute('data-merch-a11y-id', String(nextId++));
		}
	});

	const domControls = await page.evaluate(() => {
		/** @param {Element} el */
		function isHidden(el) {
			if (el.closest('[hidden], [inert], [aria-hidden="true"], dialog:not([open])')) return true;
			const openModal = document.querySelector('dialog:modal');
			if (openModal && !openModal.contains(el)) return true;
			const style = window.getComputedStyle(el);
			if (style.display === 'none' || style.visibility === 'hidden') return true;
			const rect = el.getBoundingClientRect();
			return rect.width === 0 && rect.height === 0;
		}

		/** @param {Element} root */
		function extractVisibleText(root) {
			const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
				acceptNode(node) {
					const parent = node.parentElement;
					if (!parent) return NodeFilter.FILTER_REJECT;
					if (
						parent.closest(
							'[aria-hidden="true"], .sr-only, svg, style, script, template, dialog:not([open])'
						)
					) {
						return NodeFilter.FILTER_REJECT;
					}
					/** @type {HTMLElement | null} */
					let cursor = parent;
					while (cursor && cursor !== root) {
						const cs = window.getComputedStyle(cursor);
						if (cs.display === 'none' || cs.visibility === 'hidden') {
							return NodeFilter.FILTER_REJECT;
						}
						cursor = cursor.parentElement;
					}
					return NodeFilter.FILTER_ACCEPT;
				}
			});
			/** @type {string[]} */
			const chunks = [];
			let current = walker.nextNode();
			while (current) {
				const text = (current.nodeValue || '').replace(/\s+/g, ' ').trim();
				if (text) chunks.push(text);
				current = walker.nextNode();
			}
			return chunks.join(' ').replace(/\s+/g, ' ').trim();
		}

		/** @type {Array<{ probeId: string, visibleText: string, ariaLabel: string | null }>} */
		const items = [];
		for (const el of document.querySelectorAll('[data-merch-a11y-id]')) {
			if (isHidden(el)) continue;
			items.push({
				probeId: el.getAttribute('data-merch-a11y-id') || '',
				visibleText: extractVisibleText(el),
				ariaLabel: el.getAttribute('aria-label')
			});
		}
		return items;
	});

	const cdp = await context.newCDPSession(page);
	await cdp.send('DOM.enable');
	await cdp.send('Accessibility.enable');
	const [{ root }, { nodes: fullAxNodes }] = await Promise.all([
		cdp.send('DOM.getDocument', { depth: -1 }),
		cdp.send('Accessibility.getFullAXTree')
	]);

	/** @type {Map<string, number>} */
	const probeToBackendId = new Map();
	/** @param {any} domNode */
	const walkDom = (domNode) => {
		if (!domNode || typeof domNode !== 'object') return;
		const attrs = domNode.attributes;
		if (Array.isArray(attrs)) {
			for (let i = 0; i < attrs.length; i += 2) {
				if (attrs[i] === 'data-merch-a11y-id' && attrs[i + 1]) {
					probeToBackendId.set(attrs[i + 1], domNode.backendNodeId);
					break;
				}
			}
		}
		if (Array.isArray(domNode.children)) {
			for (const child of domNode.children) walkDom(child);
		}
	};
	walkDom(root);

	/** @type {Map<number, any>} */
	const axByBackendId = new Map();
	for (const axNode of fullAxNodes) {
		const backendId = axNode.backendDOMNodeId;
		if (backendId === undefined) continue;
		const existing = axByBackendId.get(backendId);
		if (!existing || (existing.ignored && !axNode.ignored && axNode.name?.value !== undefined)) {
			axByBackendId.set(backendId, axNode);
		}
	}

	await cdp.detach().catch(() => {});

	/** @type {Array<{ visibleText: string, accessibleName: string, passesLabelInName: boolean }>} */
	const results = [];
	for (const control of domControls) {
		const backendId = probeToBackendId.get(control.probeId);
		const axNode = backendId !== undefined ? axByBackendId.get(backendId) : null;
		const accessibleName = String(axNode?.name?.value ?? '').trim();
		const normVisible = normalizeAccessibleText(control.visibleText);
		const normAx = normalizeAccessibleText(accessibleName);
		const passesLabelInName = !normVisible || normAx.includes(normVisible);
		results.push({
			visibleText: control.visibleText,
			accessibleName,
			passesLabelInName
		});
	}
	return results;
}

test('/merch/manage mobile layout at 375x667 and 360x800 keeps badges, Delete buttons, Close icons, 44px filters, creation accordion, and WCAG 2.5.3 names intact', async (t) => {
	const browser = await launchMerchMobileChromiumOrSkip(t);
	if (!browser) return;

	const svgProductPreview =
		'data:image/svg+xml;utf8,' +
		encodeURIComponent(
			'<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="#18181b"/><rect x="80" y="240" width="440" height="120" fill="#d7f205"/></svg>'
		);

	const sampleProducts = [
		{
			id: 'prod-jersey-1',
			name: '3 Feet Please High-Visibility Reflective Cycling Jersey — Commuter Safety Edition',
			description: 'Breathable summer jersey with 3FT lane-line graphics.',
			status: 'active',
			source_of_truth: 'printful',
			default_partner: 'printful',
			external_product_id: 'pf_9901',
			featured_image_url: svgProductPreview,
			metadata: { item_type: 'Apparel' },
			variants: [
				{
					id: 'var-jersey-s',
					name: 'Small / Hi-Vis Lemon',
					sku: '3FP-JERSEY-S',
					price_cents: 6800,
					is_active: true,
					partner_provider: 'printful',
					partner_variant_ref: '9901:1',
					option_values: { size: 'S', color: 'Lemon' }
				},
				{
					id: 'var-jersey-m',
					name: 'Medium / Hi-Vis Lemon',
					sku: '3FP-JERSEY-M',
					price_cents: 6800,
					is_active: true,
					partner_provider: 'printful',
					partner_variant_ref: '9901:2',
					option_values: { size: 'M', color: 'Lemon' }
				}
			]
		},
		{
			id: 'prod-wristband-2',
			name: '3FP Ride Tag Emergency Contact Silicone Wristband & Helmet Tag Bundle',
			description: 'Weatherproof QR Ride Tag tag kit.',
			status: 'draft',
			source_of_truth: 'local',
			default_partner: 'manual',
			featured_image_url: '',
			metadata: { item_type: 'Safety Gear' },
			variants: []
		}
	];

	const sampleOrders = [
		{
			id: 'ord-mobile-1',
			order_number: '3FP-20261204-0042',
			status: 'paid',
			payment_status: 'paid',
			fulfillment_status: 'unfulfilled',
			customer_email: 'cyclist@3fp.org',
			total_cents: 7600,
			refunded_cents: 0,
			pending_refund_cents: 0,
			stripe_payment_intent_id: 'pi_merch_mobile_42',
			stripe_connected_account_id: 'acct_merch_mobile_42',
			created_at: '2026-12-04T18:00:00.000Z',
			paid_at: '2026-12-04T18:01:00.000Z'
		},
		{
			id: 'ord-mobile-2',
			order_number: '3FP-20261203-0041',
			status: 'fulfilled',
			payment_status: 'paid',
			fulfillment_status: 'fulfilled',
			customer_email: 'commuter@3fp.org',
			total_cents: 2800,
			refunded_cents: 0,
			pending_refund_cents: 0,
			created_at: '2026-12-03T15:30:00.000Z',
			paid_at: '2026-12-03T15:31:00.000Z'
		}
	];

	/** @type {Record<string, string>} */
	const virtualModules = {
		'$app/forms': `
			export function enhance() {
				return { destroy() {} };
			}
		`,
		'$app/navigation': `
			export async function goto() {}
			export function afterNavigate() {}
			export function beforeNavigate() {}
			export function onNavigate() {}
			export function replaceState() {}
			export function pushState() {}
			export async function invalidate() {}
			export async function invalidateAll() {}
			export async function refreshAll() {}
		`,
		'$app/state': `
			export const page = {
				get url() {
					return new URL(globalThis.location?.href ?? 'http://127.0.0.1/merch/manage');
				},
				data: { isAdmin: true },
				error: null
			};
		`,
		'virtual:merch-manage-shell.svelte': `
			<script>
				import MerchLayout from '/src/routes/merch/+layout.svelte';
				import MerchManagePage from '/src/routes/merch/manage/+page.svelte';

				let { data, form = null } = $props();
			</script>

			<MerchLayout>
				<MerchManagePage {data} {form} />
			</MerchLayout>
		`,
		'virtual:merch-manage-entry': `
			import { mount } from 'svelte';
			import '/src/app.css';
			import MerchManageShell from 'virtual:merch-manage-shell.svelte';

			const payload = window.__MERCH_FIXTURE ?? {};
			if (payload.data && Array.isArray(payload.data.orderItemsEntries)) {
				payload.data.orderItemsByOrderId = new Map(payload.data.orderItemsEntries);
			}
			mount(MerchManageShell, {
				target: document.getElementById('main-content'),
				props: {
					data: payload.data,
					form: payload.form ?? null
				}
			});
			window.__MERCH_READY = true;
		`
	};

	const virtualPlugin = {
		name: 'merch-manage-mobile-virtual',
		/** @param {string} id */
		resolveId(id) {
			if (id in virtualModules) return id.endsWith('.svelte') ? id : `\0${id}`;
			return null;
		},
		/** @param {string} id */
		load(id) {
			if (id in virtualModules && id.endsWith('.svelte')) return virtualModules[id];
			if (id.startsWith('\0')) {
				const key = id.slice(1);
				if (key in virtualModules) return virtualModules[key];
			}
			return null;
		}
	};

	const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'merch-manage-mobile-vite-'));
	/** @type {any} */
	let buildResult = null;
	try {
		buildResult = await buildVite({
			root: repoRoot,
			cacheDir,
			configFile: false,
			logLevel: 'error',
			resolve: {
				alias: {
					'#lib': path.resolve(repoRoot, 'src/lib')
				}
			},
			plugins: [virtualPlugin, svelte({ preprocess: vitePreprocess() }), tailwindcss()],
			build: {
				write: false,
				minify: false,
				cssCodeSplit: false,
				rollupOptions: {
					input: 'virtual:merch-manage-entry',
					output: {
						codeSplitting: false,
						entryFileNames: 'harness.js',
						assetFileNames: 'harness.[ext]'
					}
				}
			}
		});
	} finally {
		fs.rmSync(cacheDir, { recursive: true, force: true });
	}

	const outputs = Array.isArray(buildResult)
		? buildResult[0].output
		: 'output' in buildResult
			? buildResult.output
			: [];

	let harnessJs = '';
	let harnessCss = '';
	for (const item of outputs) {
		if (item.type === 'chunk' && item.fileName === 'harness.js') {
			harnessJs = item.code;
		} else if (item.type === 'asset' && item.fileName === 'harness.css') {
			harnessCss =
				typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');
		}
	}
	assert.ok(harnessJs && harnessCss, 'Expected in-memory harness.js and harness.css outputs');

	/**
	 * @param {{ tab: string, products: any[], form?: any }} options
	 */
	function buildFixturePayload({ tab, products, form = null }) {
		return {
			data: {
				tab,
				section: '',
				status: 'paid',
				updated: '',
				printfulStatus: '',
				printfulReason: '',
				store: {
					id: 'store-main-1',
					slug: 'main',
					name: '3 Feet Please Merch',
					printful_store_id: null,
					printful_sync_enabled: false
				},
				taxSettings: { mode: 'none', flat_rate_bps: 0, notes: '' },
				fulfillmentMethods: [
					{
						id: 'fulfill-pickup-1',
						name: 'Ride Start Pickup',
						method_type: 'pickup',
						rate_rule_mode: 'flat',
						base_fee_cents: 0,
						is_active: true,
						requires_address: false,
						shipping_rules: []
					}
				],
				products,
				orders: sampleOrders,
				orderItemsEntries: [
					[
						'ord-mobile-1',
						[
							{
								id: 'item-1',
								quantity: 1,
								product_name: sampleProducts[0].name,
								variant_name: 'Small / Hi-Vis Lemon'
							}
						]
					]
				],
				refundIdempotencyKeys: { 'ord-mobile-1': 'idem-mobile-42' },
				recoveredRefunds: {},
				printfulAccount: null,
				printfulStores: []
			},
			form
		};
	}

	const server = http.createServer((req, res) => {
		const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
		if (reqUrl.pathname === '/__harness.js') {
			res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
			res.end(harnessJs);
			return;
		}
		if (reqUrl.pathname === '/__harness.css') {
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
			res.end(harnessCss);
			return;
		}
		if (reqUrl.pathname === '/merch/manage') {
			const scenario = reqUrl.searchParams.get('scenario') || 'catalog';
			const payload =
				scenario === 'orders'
					? buildFixturePayload({ tab: 'orders', products: sampleProducts })
					: scenario === 'empty-catalog'
						? buildFixturePayload({ tab: 'catalog', products: [] })
						: scenario === 'create-error'
							? buildFixturePayload({
									tab: 'catalog',
									products: sampleProducts,
									form: { error: 'Each inline variant requires a valid price.' }
								})
							: buildFixturePayload({ tab: 'catalog', products: sampleProducts });
			const serialized = JSON.stringify(payload).replace(/</g, '\\u003c');
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(`<!doctype html>
<html lang="en" class="dark" data-theme="3fp">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<link rel="icon" href="data:," />
	<link rel="stylesheet" href="/__harness.css" />
</head>
<body style="margin:0">
	<div class="app-shell" style="--app-header-height: 73px">
		<main id="main-content" tabindex="-1" class="p-4"></main>
	</div>
	<script>window.__MERCH_FIXTURE = ${serialized};</script>
	<script type="module" src="/__harness.js"></script>
</body>
</html>`);
			return;
		}
		res.writeHead(404);
		res.end('Not found');
	});

	await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise(null)));
	const address = /** @type {import('node:net').AddressInfo} */ (server.address());
	const baseUrl = `http://127.0.0.1:${address.port}`;

	try {
		for (const viewport of [
			{ width: 375, height: 667 },
			{ width: 360, height: 800 }
		]) {
			const context = await browser.newContext({
				viewport,
				hasTouch: true,
				isMobile: true
			});
			try {
				const page = await context.newPage();
				/** @type {string[]} */
				const pageErrors = [];
				page.on('pageerror', (err) => pageErrors.push(String(err)));

				// 1. Populated Catalog view: collapsed Create Product, unclipped badges & Delete buttons, WCAG 2.5.3
				await page.goto(`${baseUrl}/merch/manage?scenario=catalog`, {
					waitUntil: 'domcontentloaded'
				});
				await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__MERCH_READY));

				const catalogLayout = await page.evaluate(() => {
					const vw = window.innerWidth;
					const docScrollWidth = document.documentElement.scrollWidth;
					const createToggle = document.querySelector(
						'button[aria-controls="create-product-form"]'
					);
					const createForm = /** @type {HTMLElement | null} */ (
						document.getElementById('create-product-form')
					);
					const createFormRect = createForm?.getBoundingClientRect();

					const cards = Array.from(
						document.querySelectorAll('section[aria-labelledby="catalog-products-heading"] article')
					).map((card) => {
						const cardRect = card.getBoundingClientRect();
						const headerSpans = card.querySelectorAll(':scope > div:first-child > span');
						const badgeEl = headerSpans[1];
						const badgeRect = badgeEl?.getBoundingClientRect();
						const editBtn = card.querySelector('button[type="button"]');
						const deleteBtn = card.querySelector('form[action="?/deleteProduct"] button');
						const editRect = editBtn?.getBoundingClientRect();
						const deleteRect = deleteBtn?.getBoundingClientRect();
						const headingEl = card.querySelector('h3');
						const headingRect = headingEl?.getBoundingClientRect();
						return {
							cardWidth: cardRect.width,
							cardLeft: cardRect.left,
							cardRight: cardRect.right,
							badgeText: (badgeEl?.textContent || '').trim(),
							badgeVisible: Boolean(
								badgeRect &&
								badgeRect.width > 0 &&
								badgeRect.height > 0 &&
								badgeRect.left >= cardRect.left &&
								badgeRect.right <= cardRect.right + 0.5 &&
								badgeRect.right <= vw + 0.5
							),
							headingFits: Boolean(
								headingRect &&
								headingRect.left >= cardRect.left &&
								headingRect.right <= cardRect.right + 0.5
							),
							editVisible: Boolean(
								editRect &&
								editRect.width >= 44 &&
								editRect.height >= 44 &&
								editRect.left >= cardRect.left &&
								editRect.right <= cardRect.right + 0.5 &&
								editRect.right <= vw + 0.5
							),
							deleteVisible: Boolean(
								deleteRect &&
								deleteRect.width >= 44 &&
								deleteRect.height >= 44 &&
								deleteRect.left >= cardRect.left &&
								deleteRect.right <= cardRect.right + 0.5 &&
								deleteRect.right <= vw + 0.5
							)
						};
					});

					return {
						vw,
						docScrollWidth,
						createExpanded: createToggle?.getAttribute('aria-expanded'),
						createFormHidden: Boolean(createForm?.hidden),
						createFormHeight: createFormRect?.height ?? -1,
						cards
					};
				});

				assert.equal(pageErrors.length, 0);
				assert.ok(
					catalogLayout.docScrollWidth <= catalogLayout.vw,
					`Expected zero horizontal overflow at ${viewport.width}x${viewport.height}, got scrollWidth=${catalogLayout.docScrollWidth}`
				);
				assert.equal(
					catalogLayout.createExpanded,
					'false',
					'Expected 01 Create Product to collapse by default when products exist'
				);
				assert.equal(catalogLayout.createFormHidden, true);
				assert.equal(catalogLayout.createFormHeight, 0);
				assert.equal(catalogLayout.cards.length, 2);
				for (const card of catalogLayout.cards) {
					assert.ok(
						card.cardLeft >= -0.5 && card.cardRight <= viewport.width + 0.5,
						`Catalog card overflowed ${viewport.width}px viewport: left=${card.cardLeft}, right=${card.cardRight}, width=${card.cardWidth}`
					);
					assert.equal(
						card.badgeVisible,
						true,
						`Badge "${card.badgeText}" was clipped at ${viewport.width}px`
					);
					assert.equal(
						card.headingFits,
						true,
						`Product heading overflowed card at ${viewport.width}px`
					);
					assert.equal(
						card.editVisible,
						true,
						`Edit button clipped or <44px at ${viewport.width}px`
					);
					assert.equal(
						card.deleteVisible,
						true,
						`Delete button clipped or <44px at ${viewport.width}px`
					);
				}

				const catalogA11y = await collectMerchControlAccessibility(context, page);
				const catalogViolations = catalogA11y.filter((entry) => !entry.passesLabelInName);
				assert.deepEqual(catalogViolations, []);
				assert.ok(
					catalogA11y.some(
						(entry) =>
							entry.visibleText === 'Edit' &&
							/^Edit\s*,\s*3 Feet Please High-Visibility Reflective Cycling Jersey/i.test(
								entry.accessibleName
							)
					),
					'Expected Edit button accessible name to include product name via .sr-only suffix'
				);
				assert.ok(
					catalogA11y.some(
						(entry) =>
							entry.visibleText === 'Delete' &&
							/^Delete\s*,\s*3 Feet Please High-Visibility Reflective Cycling Jersey/i.test(
								entry.accessibleName
							)
					),
					'Expected Delete button accessible name to include product name via .sr-only suffix'
				);

				// 2. Expand 01 Create Product and verify single-column variant stacking on narrow phones without overflow
				await page.click('button[aria-controls="create-product-form"]');
				const expandedCreate = await page.evaluate(() => {
					const vw = window.innerWidth;
					const createToggle = document.querySelector(
						'button[aria-controls="create-product-form"]'
					);
					const createForm = /** @type {HTMLElement | null} */ (
						document.getElementById('create-product-form')
					);
					const sizeRect = document
						.querySelector('input[name="variant_size"]')
						?.getBoundingClientRect();
					const colorRect = document
						.querySelector('input[name="variant_color"]')
						?.getBoundingClientRect();
					const skuRect = document
						.querySelector('input[name="variant_sku"]')
						?.getBoundingClientRect();
					const priceRect = document
						.querySelector('input[name="variant_price_dollars"]')
						?.getBoundingClientRect();
					return {
						vw,
						docScrollWidth: document.documentElement.scrollWidth,
						expanded: createToggle?.getAttribute('aria-expanded'),
						hidden: Boolean(createForm?.hidden),
						sizeColorStacked: Boolean(
							sizeRect &&
							colorRect &&
							sizeRect.bottom <= colorRect.top + 0.5 &&
							sizeRect.left >= -0.5 &&
							sizeRect.right <= vw + 0.5 &&
							colorRect.left >= -0.5 &&
							colorRect.right <= vw + 0.5
						),
						skuPriceStacked: Boolean(
							colorRect &&
							skuRect &&
							priceRect &&
							colorRect.bottom <= skuRect.top + 0.5 &&
							skuRect.bottom <= priceRect.top + 0.5 &&
							skuRect.left >= -0.5 &&
							skuRect.right <= vw + 0.5 &&
							priceRect.left >= -0.5 &&
							priceRect.right <= vw + 0.5
						)
					};
				});
				assert.equal(expandedCreate.expanded, 'true');
				assert.equal(expandedCreate.hidden, false);
				assert.ok(expandedCreate.docScrollWidth <= expandedCreate.vw);
				assert.equal(
					expandedCreate.sizeColorStacked,
					true,
					'Expected Size and Color stacked cleanly in 1-col mobile layout'
				);
				assert.equal(
					expandedCreate.skuPriceStacked,
					true,
					'Expected SKU and Price stacked cleanly in 1-col mobile layout'
				);

				// 3. Open Product Editor dialog on long-titled product and verify Close button & IconX stay uncrushed
				await page.click(
					'section[aria-labelledby="catalog-products-heading"] article:first-child button[type="button"]'
				);
				await page.waitForSelector('dialog[open]');

				const dialogMetrics = await page.evaluate(() => {
					const vw = window.innerWidth;
					const dialog = /** @type {HTMLDialogElement | null} */ (
						document.querySelector('dialog[open]')
					);
					const dialogRect = dialog?.getBoundingClientRect();
					const heading = dialog?.querySelector('h2');
					const headingRect = heading?.getBoundingClientRect();
					const closeBtn = dialog?.querySelector('button[aria-label="Close product editor"]');
					const closeRect = closeBtn?.getBoundingClientRect();
					const closeSvg = closeBtn?.querySelector('svg');
					const svgRect = closeSvg?.getBoundingClientRect();
					return {
						vw,
						docScrollWidth: document.documentElement.scrollWidth,
						dialogFits: Boolean(
							dialogRect && dialogRect.left >= -0.5 && dialogRect.right <= vw + 0.5
						),
						headingDoesNotOverlapClose: Boolean(
							headingRect && closeRect && headingRect.right <= closeRect.left + 0.5
						),
						closeFits: Boolean(
							closeRect &&
							dialogRect &&
							closeRect.width >= 44 &&
							closeRect.height >= 44 &&
							closeRect.right <= dialogRect.right + 0.5
						),
						iconWidth: svgRect?.width ?? 0,
						iconHeight: svgRect?.height ?? 0
					};
				});
				assert.ok(dialogMetrics.docScrollWidth <= dialogMetrics.vw);
				assert.equal(dialogMetrics.dialogFits, true);
				assert.equal(dialogMetrics.headingDoesNotOverlapClose, true);
				assert.equal(dialogMetrics.closeFits, true);
				assert.ok(
					dialogMetrics.iconWidth >= 15 && dialogMetrics.iconHeight >= 15,
					`Expected IconX >= 15x15px inside dialog Close button at ${viewport.width}px, got ${dialogMetrics.iconWidth}x${dialogMetrics.iconHeight}`
				);

				const dialogA11y = await collectMerchControlAccessibility(context, page);
				assert.deepEqual(
					dialogA11y.filter((entry) => !entry.passesLabelInName),
					[]
				);
				assert.ok(
					dialogA11y.some(
						(entry) =>
							entry.visibleText === 'Close' && entry.accessibleName === 'Close product editor'
					)
				);

				await page.click('button[aria-label="Close product editor"]');
				await page.waitForFunction(() => !document.querySelector('dialog[open]'));

				// 4. Orders view: verify 8 status filter buttons form a 4-row 2-column >=44px grid with zero overflow
				await page.goto(`${baseUrl}/merch/manage?scenario=orders`, {
					waitUntil: 'domcontentloaded'
				});
				await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__MERCH_READY));

				const ordersMetrics = await page.evaluate(() => {
					const vw = window.innerWidth;
					const buttons = Array.from(
						document.querySelectorAll('[role="group"][aria-label="Order status"] button')
					);
					const rowTops = new Set(
						buttons.map((btn) => Math.round(btn.getBoundingClientRect().top))
					);
					const filterRects = buttons.map((btn) => {
						const r = btn.getBoundingClientRect();
						const spans = btn.querySelectorAll('span');
						const labelSpan = spans[1];
						return {
							text: (btn.textContent || '').replace(/\s+/g, ' ').trim(),
							width: r.width,
							height: r.height,
							left: r.left,
							right: r.right,
							textFits:
								btn.scrollWidth <= btn.clientWidth + 1 &&
								(!labelSpan || labelSpan.scrollWidth <= labelSpan.clientWidth + 1)
						};
					});
					return {
						vw,
						docScrollWidth: document.documentElement.scrollWidth,
						rowCount: rowTops.size,
						filterRects
					};
				});

				assert.ok(ordersMetrics.docScrollWidth <= ordersMetrics.vw);
				assert.equal(ordersMetrics.filterRects.length, 8);
				assert.equal(
					ordersMetrics.rowCount,
					4,
					`Expected 4-row 2-column order filter grid at ${viewport.width}px, got ${ordersMetrics.rowCount} rows`
				);
				for (const btn of ordersMetrics.filterRects) {
					assert.ok(
						btn.height >= 43.5 && btn.width >= 43.5,
						`Expected >=44px order filter "${btn.text}" at ${viewport.width}px, got ${btn.width}x${btn.height}`
					);
					assert.ok(btn.left >= -0.5 && btn.right <= viewport.width + 0.5);
					assert.equal(btn.textFits, true, `Order filter "${btn.text}" overflowed internally`);
				}

				const ordersA11y = await collectMerchControlAccessibility(context, page);
				assert.deepEqual(
					ordersA11y.filter((entry) => !entry.passesLabelInName),
					[]
				);

				// 5. Edge cases: empty store & failed saveProduct both open 01 Create Product automatically
				for (const edgeScenario of ['empty-catalog', 'create-error']) {
					await page.goto(`${baseUrl}/merch/manage?scenario=${edgeScenario}`, {
						waitUntil: 'domcontentloaded'
					});
					await page.waitForFunction(() => Boolean(/** @type {any} */ (window).__MERCH_READY));
					const state = await page.evaluate(() => {
						const toggle = document.querySelector('button[aria-controls="create-product-form"]');
						const formEl = /** @type {HTMLElement | null} */ (
							document.getElementById('create-product-form')
						);
						return {
							expanded: toggle?.getAttribute('aria-expanded'),
							hidden: Boolean(formEl?.hidden),
							height: formEl?.getBoundingClientRect().height ?? 0
						};
					});
					assert.equal(
						state.expanded,
						'true',
						`Expected 01 Create Product open for scenario=${edgeScenario}`
					);
					assert.equal(state.hidden, false);
					assert.ok(state.height > 100);
				}
			} finally {
				await context.close();
			}
		}
	} finally {
		await new Promise((resolvePromise) => server.close(() => resolvePromise(null)));
		await browser.close();
	}
});

test('listMerchOrdersForUser paginates >1,000 merch_refunds and merch_order_items rows, supports legacy column fallback and includeUnpaid, and fails closed on DB errors', async () => {
	const orderPaidId = '00000000-0000-4000-8000-000000000601';
	const orderPendingId = '00000000-0000-4000-8000-000000000602';

	// Create 2,150 refund rows (2,100 succeeded @ $1.00 + 50 pending @ $2.00) with shared timestamps
	// to verify deterministic `(created_at, id)` pagination across 3 PostgREST 1,000-row pages.
	const refundRows = Array.from({ length: 2150 }, (_, idx) => {
		const isPending = idx >= 2100;
		const bucket = Math.floor(idx / 250);
		return {
			id: `00000000-0000-4000-9000-${String(idx + 1).padStart(12, '0')}`,
			order_id: orderPaidId,
			stripe_refund_id: `re_pg_${idx + 1}`,
			amount_cents: isPending ? 200 : 100,
			reason: 'requested_by_customer',
			status: isPending ? 'pending' : 'succeeded',
			idempotency_key: `idem-pg-${idx + 1}`,
			caller_supplied_key: true,
			request_fingerprint: isPending ? '200:requested_by_customer' : '100:requested_by_customer',
			created_at: `2026-12-01T12:0${bucket}:00.000Z`,
			updated_at: `2026-12-01T12:0${bucket}:00.000Z`
		};
	});

	const itemRows = Array.from({ length: 1105 }, (_, idx) => ({
		id: `00000000-0000-4000-9500-${String(idx + 1).padStart(12, '0')}`,
		order_id: orderPaidId,
		product_name: '3FP Cap',
		variant_name: 'One Size',
		quantity: 1,
		price_cents: 100,
		total_cents: 100,
		created_at: '2026-12-01T11:00:00.000Z'
	}));

	const db = createMerchSupabaseMock({
		merch_orders: [
			{
				id: orderPaidId,
				store_id: 'store-main',
				order_number: 'M-601',
				customer_user_id: 'user-601',
				customer_email: 'rider601@example.org',
				status: 'paid',
				payment_status: 'paid',
				total_cents: 250000,
				currency: 'usd',
				created_at: '2026-12-01T10:00:00.000Z'
			},
			{
				id: orderPendingId,
				store_id: 'store-main',
				order_number: 'M-602',
				customer_user_id: 'user-601',
				customer_email: 'rider601@example.org',
				status: 'pending',
				payment_status: 'unpaid',
				total_cents: 2800,
				currency: 'usd',
				created_at: '2026-12-01T10:05:00.000Z'
			}
		],
		merch_refunds: refundRows,
		merch_order_items: itemRows
	});

	const adminResult = await listMerchOrdersForUser({
		isAdmin: true,
		supabase: db
	});
	assert.equal(adminResult.orders.length, 2, 'Default includeUnpaid=true preserves unpaid rows');
	const enrichedPaid = adminResult.orders.find((o) => o.id === orderPaidId);
	assert.ok(enrichedPaid);
	assert.equal(enrichedPaid.refunded_cents, 2100 * 100);
	assert.equal(enrichedPaid.pending_refund_cents, 50 * 200);
	assert.equal(enrichedPaid.refund_records?.length, 2150);
	assert.equal(adminResult.orderItemsByOrderId.get(orderPaidId)?.length, 1105);

	// PR #236 compatibility: `includeUnpaid: false` filters out unpaid checkout drafts.
	const customerPaidOnly = await listMerchOrdersForUser({
		userId: 'user-601',
		userEmail: 'rider601@example.org',
		includeUnpaid: false,
		supabase: db
	});
	assert.deepEqual(
		customerPaidOnly.orders.map((o) => o.id),
		[orderPaidId]
	);

	// Pre-migration deploy skew (`PGRST204` missing `idempotency_key` column) falls back across all pages.
	const skewDb = createMerchSupabaseMock(
		{
			merch_orders: db.state.merch_orders,
			merch_refunds: refundRows,
			merch_order_items: []
		},
		{
			selectErrorByTable: {
				merch_refunds: {
					code: 'PGRST204',
					message: "Could not find the 'idempotency_key' column of 'merch_refunds'"
				}
			}
		}
	);
	const skewResult = await listMerchOrdersForUser({ isAdmin: true, supabase: skewDb });
	const skewPaid = skewResult.orders.find((o) => o.id === orderPaidId);
	assert.equal(skewPaid?.refunded_cents, 2100 * 100);
	assert.equal(skewPaid?.pending_refund_cents, 50 * 200);

	// Non-schema DB error on `merch_refunds` fails closed instead of silently reporting $0 refunded.
	const errorDb = createMerchSupabaseMock(
		{ merch_orders: db.state.merch_orders },
		{ failTableSelectOnce: 'merch_refunds' }
	);
	await assert.rejects(
		listMerchOrdersForUser({ isAdmin: true, supabase: errorDb }),
		/Simulated select failure on merch_refunds/
	);
});

test('PR #236 coordination: finalizeMerchOrderBySessionId preserves non-paid status, finalizeMerchOrderByPaymentIntentId resolves fallbackOrderId, reconcileMerchRefundByPaymentIntentId uses durable RPC pagination, and refund webhook retries on transient email failure', async () => {
	const sessionOrderId = '00000000-0000-4000-8000-000000000611';
	const fallbackPiOrderId = '00000000-0000-4000-8000-000000000612';
	const piRefundOrderId = '00000000-0000-4000-8000-000000000613';

	const db = createMerchSupabaseMock({
		merch_orders: [
			{
				id: sessionOrderId,
				store_id: 'store-main',
				order_number: 'M-611',
				customer_email: 'session611@example.org',
				status: 'pending',
				payment_status: 'unpaid',
				fulfillment_status: 'not_started',
				subtotal_cents: 2400,
				total_cents: 2400,
				currency: 'usd',
				stripe_checkout_session_id: 'cs_611_expired',
				stripe_payment_intent_id: null,
				stripe_connected_account_id: 'acct_main'
			},
			{
				id: fallbackPiOrderId,
				store_id: 'store-main',
				order_number: 'M-612',
				customer_email: 'deferred612@example.org',
				status: 'pending',
				payment_status: 'unpaid',
				fulfillment_status: 'not_started',
				subtotal_cents: 3600,
				total_cents: 3600,
				currency: 'usd',
				stripe_checkout_session_id: null,
				stripe_payment_intent_id: null,
				stripe_connected_account_id: 'acct_main'
			},
			{
				id: piRefundOrderId,
				store_id: 'store-main',
				order_number: 'M-613',
				customer_email: 'pirefund613@example.org',
				status: 'paid',
				payment_status: 'paid',
				fulfillment_status: 'not_started',
				checkout_state: 'paid',
				subtotal_cents: 10100,
				total_cents: 10100,
				currency: 'usd',
				paid_at: '2026-12-01T08:00:00.000Z',
				stripe_checkout_session_id: null,
				stripe_payment_intent_id: 'pi_613',
				stripe_connected_account_id: 'acct_main'
			}
		],
		merch_order_items: [
			{
				id: 'item-611',
				order_id: sessionOrderId,
				product_name: '3FP Cap',
				variant_name: 'One Size',
				quantity: 1,
				price_cents: 2400,
				line_total_cents: 2400,
				total_cents: 2400,
				partner_provider: 'manual'
			},
			{
				id: 'item-612',
				order_id: fallbackPiOrderId,
				product_name: '3FP Jersey',
				variant_name: 'Medium',
				quantity: 1,
				price_cents: 3600,
				line_total_cents: 3600,
				total_cents: 3600,
				partner_provider: 'manual'
			},
			{
				id: 'item-613',
				order_id: piRefundOrderId,
				product_name: '3FP Bundle',
				variant_name: 'Large',
				quantity: 1,
				price_cents: 10100,
				line_total_cents: 10100,
				total_cents: 10100,
				partner_provider: 'manual'
			}
		]
	});

	const { fetchImpl, deliveredEmails, emailHooks } = createIdempotentEmailFetchMock(db);
	const pagedRefunds = Array.from({ length: 101 }, (_, idx) => ({
		id: `re_613_${String(idx + 1).padStart(3, '0')}`,
		object: 'refund',
		payment_intent: 'pi_613',
		amount: 100,
		status: 'succeeded',
		metadata: { order_id: piRefundOrderId }
	}));

	const stripeMock = {
		webhooks: stripeSigner.webhooks,
		checkout: {
			sessions: {
				async retrieve() {
					return {
						id: 'cs_611_expired',
						status: 'expired',
						payment_status: 'unpaid',
						currency: 'usd',
						amount_total: 2400,
						payment_intent: null
					};
				}
			}
		},
		paymentIntents: {
			async retrieve(/** @type {string} */ piId) {
				return {
					id: piId,
					status: 'succeeded',
					currency: 'usd',
					amount: 3600,
					amount_received: 3600,
					metadata: { order_id: fallbackPiOrderId },
					receipt_email: 'deferred612@example.org'
				};
			}
		},
		refunds: {
			async list(/** @type {any} */ params) {
				if (!params.starting_after) {
					return { data: pagedRefunds.slice(0, 100), has_more: true };
				}
				return { data: pagedRefunds.slice(100), has_more: false };
			}
		}
	};

	// 1. Unified #236 order finalization behavior: expired/unpaid Checkout Session transitions draft to `canceled`/`unpaid`.
	const expiredSessionRes = await finalizeMerchOrderBySessionId('cs_611_expired', fetchImpl, {
		supabase: db,
		stripeClient: stripeMock
	});
	assert.equal(expiredSessionRes.ok, true);
	if (expiredSessionRes.ok) {
		assert.equal(expiredSessionRes.paid, false);
		assert.equal(expiredSessionRes.matched, true);
		assert.equal(expiredSessionRes.order.status, 'canceled');
		assert.equal(expiredSessionRes.order.checkout_state, 'canceled');
		assert.equal(expiredSessionRes.order.payment_status, 'unpaid');
	}

	// 2. `/api/stripe/webhook` `payment_intent.succeeded` resolves unbound order via `metadata.order_id` fallback and binds `stripe_payment_intent_id`.
	harness.serviceSupabase = db;
	harness.stripeClient = stripeMock;
	const piWebhookBody = JSON.stringify({
		id: 'evt_pi_fallback_612',
		type: 'payment_intent.succeeded',
		account: 'acct_main',
		data: {
			object: {
				id: 'pi_612_bound_via_webhook',
				object: 'payment_intent',
				metadata: { order_id: fallbackPiOrderId }
			}
		}
	});
	const piWebhookSig = stripeSigner.webhooks.generateTestHeaderString({
		payload: piWebhookBody,
		secret: harness.webhookSecret
	});
	const piWebhookRes = await stripeWebhookServer.POST(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/stripe/webhook', {
				method: 'POST',
				headers: { 'stripe-signature': piWebhookSig },
				body: piWebhookBody
			}),
			fetch: fetchImpl
		})
	);
	assert.equal(piWebhookRes.status, 200);
	const boundOrder = db.state.merch_orders.find((o) => o.id === fallbackPiOrderId);
	assert.equal(boundOrder?.payment_status, 'paid');
	assert.equal(boundOrder?.stripe_payment_intent_id, 'pi_612_bound_via_webhook');

	// 3. `reconcileMerchStripeRefundEvent` reconciles all 101 refunds across 2 Stripe pages via durable RPCs;
	// if customer refund email fails transiently on `/api/stripe/webhook`, webhook returns 500 so Stripe retries, then 200 on retry.
	const byPiRes = await reconcileMerchStripeRefundEvent(
		{
			type: 'charge.refunded',
			account: 'acct_main',
			data: {
				object: {
					id: 'ch_613',
					object: 'charge',
					payment_intent: 'pi_613',
					refunds: { object: 'list', data: [], has_more: true }
				}
			}
		},
		{
			supabase: db,
			stripeClient: stripeMock,
			fetchImpl
		}
	);
	assert.equal(byPiRes.ok, true);
	assert.equal(byPiRes.matched, true);
	assert.equal(byPiRes.paid, false);
	assert.equal(byPiRes.refunded, true);
	assert.equal(byPiRes.refundedAmountCents, 10100);
	assert.equal(byPiRes.sideEffectsComplete, true);
	assert.equal(byPiRes.retryable, false);
	assert.equal(byPiRes.error, undefined);
	assert.equal(byPiRes.results.length, 101);
	assert.equal(db.state.merch_refunds.filter((r) => r.order_id === piRefundOrderId).length, 101);

	// Unmatched and invalid refund reconciliation calls expose the same normalized fields as matched calls.
	const unmatchedByPi = await reconcileMerchStripeRefundEvent(
		{
			type: 'refund.updated',
			account: 'acct_main',
			data: {
				object: {
					id: 're_unmatched_404',
					object: 'refund',
					payment_intent: 'pi_unmatched_404',
					amount: 100,
					status: 'succeeded'
				}
			}
		},
		{
			supabase: db,
			stripeClient: stripeMock,
			fetchImpl
		}
	);
	assert.equal(unmatchedByPi.ok, true);
	assert.equal(unmatchedByPi.matched, false);
	assert.equal(unmatchedByPi.paid, false);
	assert.equal(unmatchedByPi.refunded, false);
	assert.equal(unmatchedByPi.refundedAmountCents, 0);
	assert.equal(unmatchedByPi.sideEffectsComplete, true);
	assert.equal(unmatchedByPi.retryable, false);
	assert.equal(unmatchedByPi.status, 200);
	assert.equal(unmatchedByPi.error, undefined);
	assert.deepEqual(unmatchedByPi.results, [
		{
			stripeRefundId: 're_unmatched_404',
			matched: false,
			status: null,
			fullyRefunded: false,
			refundedTotalCents: 0
		}
	]);

	const invalidEventRes = await reconcileMerchStripeRefundEvent(null, { supabase: db });
	assert.equal(invalidEventRes.ok, false);
	assert.equal(invalidEventRes.matched, false);
	assert.equal(invalidEventRes.refunded, false);
	assert.equal(invalidEventRes.refundedAmountCents, 0);
	assert.equal(invalidEventRes.retryable, false);
	assert.equal(invalidEventRes.error, 'Invalid Stripe refund event.');
	assert.deepEqual(invalidEventRes.results, []);

	const unmatchedEventRes = await reconcileMerchStripeRefundEvent(
		{
			type: 'refund.updated',
			account: 'acct_main',
			data: {
				object: {
					id: 're_unmatched_donation',
					object: 'refund',
					payment_intent: 'pi_donation_other',
					amount: 2500,
					status: 'succeeded'
				}
			}
		},
		{ supabase: db, fetchImpl }
	);
	assert.equal(unmatchedEventRes.ok, true);
	assert.equal(unmatchedEventRes.matched, false);
	assert.equal(unmatchedEventRes.refunded, false);
	assert.equal(unmatchedEventRes.refundedAmountCents, 0);
	assert.equal(unmatchedEventRes.sideEffectsComplete, true);
	assert.equal(unmatchedEventRes.retryable, false);
	assert.equal(unmatchedEventRes.error, undefined);
	assert.deepEqual(unmatchedEventRes.results, [
		{
			stripeRefundId: 're_unmatched_donation',
			matched: false,
			status: null,
			fullyRefunded: false,
			refundedTotalCents: 0
		}
	]);

	// Transient email failure during `/api/stripe/webhook` refund event returns 500 for Stripe retry, then succeeds on retry.
	const retryEmailOrderId = '00000000-0000-4000-8000-000000000614';
	db.state.merch_orders.push({
		id: retryEmailOrderId,
		store_id: 'store-main',
		order_number: 'M-614',
		customer_email: 'webhook-email-retry@example.org',
		status: 'paid',
		payment_status: 'paid',
		fulfillment_status: 'not_started',
		total_cents: 1500,
		currency: 'usd',
		stripe_payment_intent_id: 'pi_614',
		stripe_connected_account_id: 'acct_main'
	});

	const refundWebhookPayload = JSON.stringify({
		id: 'evt_refund_retry_614',
		type: 'refund.created',
		account: 'acct_main',
		data: {
			object: {
				id: 're_614',
				object: 'refund',
				payment_intent: 'pi_614',
				amount: 1500,
				status: 'succeeded',
				metadata: { order_id: retryEmailOrderId }
			}
		}
	});
	const refundWebhookSig = stripeSigner.webhooks.generateTestHeaderString({
		payload: refundWebhookPayload,
		secret: harness.webhookSecret
	});

	emailHooks.failNextSend = true;
	const firstAttempt = await stripeWebhookServer.POST(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/stripe/webhook', {
				method: 'POST',
				headers: { 'stripe-signature': refundWebhookSig },
				body: refundWebhookPayload
			}),
			fetch: fetchImpl
		})
	);
	assert.equal(firstAttempt.status, 500, 'Expected 500 when refund email fails transiently');

	const secondAttempt = await stripeWebhookServer.POST(
		/** @type {any} */ ({
			request: new Request('https://3fp.org/api/stripe/webhook', {
				method: 'POST',
				headers: { 'stripe-signature': refundWebhookSig },
				body: refundWebhookPayload
			}),
			fetch: fetchImpl
		})
	);
	assert.equal(secondAttempt.status, 200, 'Expected 200 once retry delivers refund email');
	assert.equal(
		deliveredEmails.filter((e) => e.body.to === 'webhook-email-retry@example.org').length,
		1
	);
});

test('Stripe webhook subscription auditor verifies all 5 merch refund events across platform and Connect endpoints and matches server handler list', async () => {
	assert.deepEqual(
		[...STRIPE_MERCH_REFUND_WEBHOOK_EVENTS],
		[...REQUIRED_MERCH_REFUND_WEBHOOK_EVENTS]
	);
	const checkoutMigrations = fs
		.readdirSync(path.join(repoRoot, 'supabase/migrations'))
		.filter((entry) => entry.endsWith('_harden_merch_checkout_and_reconciliation.sql'));
	assert.deepEqual(
		checkoutMigrations,
		['20261202235000_harden_merch_checkout_and_reconciliation.sql'],
		'Expected exactly the forward migration 20261202235000_harden_merch_checkout_and_reconciliation.sql'
	);
	const refundMigrations = fs
		.readdirSync(path.join(repoRoot, 'supabase/migrations'))
		.filter((entry) => entry.endsWith('_durable_merch_refund_claims.sql'));
	assert.deepEqual(
		refundMigrations,
		['20261202235100_durable_merch_refund_claims.sql'],
		'Expected exactly the forward migration 20261202235100_durable_merch_refund_claims.sql'
	);

	const pagedEndpoints = await listAllStripeWebhookEndpoints({
		webhookEndpoints: {
			async list(params) {
				if (!params.starting_after) {
					return {
						data: [
							{
								id: 'we_platform_prod',
								url: 'https://3fp.org/api/stripe/webhook/',
								status: 'enabled',
								application: null,
								enabled_events: [
									'checkout.session.completed',
									...STRIPE_MERCH_REFUND_WEBHOOK_EVENTS
								]
							}
						],
						has_more: true
					};
				}
				assert.equal(params.starting_after, 'we_platform_prod');
				return {
					data: [
						{
							id: 'we_connect_prod',
							url: 'https://3fp.org/api/stripe/webhook',
							status: 'enabled',
							application: 'ca_connect_app',
							enabled_events: ['*']
						}
					],
					has_more: false
				};
			}
		}
	});
	assert.equal(pagedEndpoints.length, 2);

	const healthyAudit = auditStripeWebhookSubscriptions({
		endpoints: pagedEndpoints,
		webhookUrl: 'https://3fp.org/api/stripe/webhook'
	});
	assert.equal(healthyAudit.ok, true);
	assert.equal(healthyAudit.platformCovered, true);
	assert.equal(healthyAudit.connectCovered, true);
	assert.equal(healthyAudit.issues.length, 0);

	const missingConnectAndEventAudit = auditStripeWebhookSubscriptions({
		endpoints: [
			{
				id: 'we_platform_partial',
				url: 'https://3fp.org/api/stripe/webhook',
				status: 'enabled',
				application: null,
				enabled_events: ['refund.created', 'charge.refunded']
			}
		],
		webhookUrl: 'https://3fp.org/api/stripe/webhook'
	});
	assert.equal(missingConnectAndEventAudit.ok, false);
	assert.equal(missingConnectAndEventAudit.platformCovered, false);
	assert.equal(missingConnectAndEventAudit.connectCovered, false);
	assert.match(missingConnectAndEventAudit.issues.join('\n'), /refund\.updated/);
	assert.match(missingConnectAndEventAudit.issues.join('\n'), /refund\.failed/);
	assert.match(missingConnectAndEventAudit.issues.join('\n'), /charge\.refund\.updated/);
	assert.match(missingConnectAndEventAudit.issues.join('\n'), /No enabled Connect Stripe webhook/);

	const { runMerchRolloutReadinessCheck, runMerchRolloutReadinessWithStripeWebhooksCheck } =
		await import('../../../scripts/check-merch-rollout-readiness.mjs');
	const baseRolloutEnv = {
		MERCH_GUEST_TOKEN_SECRET: 'dedicated-merch-guest-secret-32chars-minimum-value',
		STRIPE_SECRET_KEY: 'stripe-secret-placeholder',
		STRIPE_WEBHOOK_SECRET: 'webhook-signing-main-placeholder',
		STRIPE_CONNECT_WEBHOOK_SECRET: 'webhook-signing-connect-placeholder',
		PUBLIC_URL_BASE: 'https://3fp.org'
	};

	const blockedRolloutWithPartialWebhooks = runMerchRolloutReadinessCheck({
		baseEnv: baseRolloutEnv,
		stripeWebhookEndpoints: [
			{
				id: 'we_platform_partial',
				url: 'https://3fp.org/api/stripe/webhook',
				status: 'enabled',
				application: null,
				enabled_events: ['refund.created']
			}
		]
	});
	assert.equal(blockedRolloutWithPartialWebhooks.ok, false);
	assert.equal(blockedRolloutWithPartialWebhooks.refundWebhookSubscriptions.checked, true);
	assert.equal(blockedRolloutWithPartialWebhooks.refundWebhookSubscriptions.ok, false);

	const readyCombinedRollout = await runMerchRolloutReadinessWithStripeWebhooksCheck({
		baseEnv: baseRolloutEnv,
		stripeClient: {
			webhookEndpoints: {
				async list() {
					return { data: pagedEndpoints, has_more: false };
				}
			}
		}
	});
	assert.equal(readyCombinedRollout.ok, true);
	assert.equal(readyCombinedRollout.refundWebhookSubscriptions.checked, true);
	assert.equal(readyCombinedRollout.refundWebhookSubscriptions.ok, true);
	assert.equal(readyCombinedRollout.refundWebhookSubscriptions.platformCovered, true);
	assert.equal(readyCombinedRollout.refundWebhookSubscriptions.connectCovered, true);
	assert.deepEqual(readyCombinedRollout.refundWebhookSubscriptions.requiredEvents, [
		...STRIPE_MERCH_REFUND_WEBHOOK_EVENTS
	]);
});

test('shared merch settlement helpers preserve Session and PaymentIntent parity across mismatches, full refunds, 503 guards, receipt_email backfill, and fallback dispatchJobs', async () => {
	const sessionMismatchOrderId = '00000000-0000-4000-8000-000000000701';
	const piRepricingOrderId = '00000000-0000-4000-8000-000000000702';
	const piAmountReceivedOrderId = '00000000-0000-4000-8000-000000000703';
	const sessionRefundUnboundOrderId = '00000000-0000-4000-8000-000000000704';
	const sessionAlreadyRefundedNoPiOrderId = '00000000-0000-4000-8000-000000000705';
	const piBlankEmailOrderId = '00000000-0000-4000-8000-000000000706';
	const sessionOpenFallbackOrderId = '00000000-0000-4000-8000-000000000707';
	const piProcessingFallbackOrderId = '00000000-0000-4000-8000-000000000708';

	const allOrderIds = [
		sessionMismatchOrderId,
		piRepricingOrderId,
		piAmountReceivedOrderId,
		sessionRefundUnboundOrderId,
		sessionAlreadyRefundedNoPiOrderId,
		piBlankEmailOrderId,
		sessionOpenFallbackOrderId,
		piProcessingFallbackOrderId
	];

	const dbHooks = {
		failRpcOnce: /** @type {string | undefined} */ (undefined),
		failTableUpdateOnce: /** @type {string | undefined} */ (undefined),
		rpcErrorCode: /** @type {string | undefined} */ (undefined)
	};
	const db = createMerchSupabaseMock(
		{
			merch_orders: [
				{
					id: sessionMismatchOrderId,
					store_id: 'store-main',
					order_number: 'M-701',
					customer_email: 'sess701@example.org',
					status: 'pending',
					payment_status: 'unpaid',
					checkout_state: 'ready',
					fulfillment_status: 'not_started',
					subtotal_cents: 2500,
					total_cents: 2500,
					currency: 'usd',
					quote_version: 'mqv1_expected_701',
					stripe_checkout_session_id: 'cs_701_mismatch',
					stripe_payment_intent_id: null,
					stripe_connected_account_id: 'acct_main'
				},
				{
					id: piRepricingOrderId,
					store_id: 'store-main',
					order_number: 'M-702',
					customer_email: 'pi702@example.org',
					status: 'pending',
					payment_status: 'unpaid',
					checkout_state: 'repricing',
					fulfillment_status: 'not_started',
					subtotal_cents: 2500,
					total_cents: 2500,
					currency: 'usd',
					quote_version: 'mqv1_expected_702',
					stripe_payment_intent_id: 'pi_702_repricing',
					stripe_connected_account_id: 'acct_main'
				},
				{
					id: piAmountReceivedOrderId,
					store_id: 'store-main',
					order_number: 'M-703',
					customer_email: 'pi703@example.org',
					status: 'pending',
					payment_status: 'unpaid',
					checkout_state: 'ready',
					fulfillment_status: 'not_started',
					subtotal_cents: 2500,
					total_cents: 2500,
					currency: 'usd',
					quote_version: 'mqv1_expected_703',
					stripe_payment_intent_id: 'pi_703_partial_received',
					stripe_connected_account_id: 'acct_main'
				},
				{
					id: sessionRefundUnboundOrderId,
					store_id: 'store-main',
					order_number: 'M-704',
					customer_user_id: 'user-704',
					customer_email: 'sess704@example.org',
					status: 'pending',
					payment_status: 'unpaid',
					checkout_state: 'ready',
					fulfillment_status: 'not_started',
					subtotal_cents: 2500,
					total_cents: 2500,
					currency: 'usd',
					quote_version: 'mqv1_704',
					stripe_checkout_session_id: 'cs_704_refund_unbound',
					stripe_payment_intent_id: null,
					stripe_connected_account_id: 'acct_main'
				},
				{
					id: sessionAlreadyRefundedNoPiOrderId,
					store_id: 'store-main',
					order_number: 'M-705',
					customer_email: 'sess705@example.org',
					status: 'refunded',
					payment_status: 'refunded',
					checkout_state: 'refunded',
					fulfillment_status: 'not_started',
					subtotal_cents: 2500,
					total_cents: 2500,
					currency: 'usd',
					stripe_checkout_session_id: 'cs_705_refunded_nopi',
					stripe_payment_intent_id: null,
					stripe_connected_account_id: 'acct_main'
				},
				{
					id: piBlankEmailOrderId,
					store_id: 'store-main',
					order_number: 'M-706',
					customer_email: '   ',
					status: 'pending',
					payment_status: 'unpaid',
					checkout_state: 'ready',
					fulfillment_status: 'not_started',
					subtotal_cents: 2500,
					total_cents: 2500,
					currency: 'usd',
					quote_version: 'mqv1_706',
					stripe_payment_intent_id: 'pi_706_receipt_email',
					stripe_connected_account_id: 'acct_main'
				},
				{
					id: sessionOpenFallbackOrderId,
					store_id: 'store-main',
					order_number: 'M-707',
					customer_email: 'sess707@example.org',
					status: 'paid',
					payment_status: 'paid',
					checkout_state: 'paid',
					fulfillment_status: 'queued',
					subtotal_cents: 2500,
					total_cents: 2500,
					currency: 'usd',
					stripe_checkout_session_id: 'cs_707_open_fallback',
					stripe_payment_intent_id: 'pi_707',
					stripe_connected_account_id: 'acct_main'
				},
				{
					id: piProcessingFallbackOrderId,
					store_id: 'store-main',
					order_number: 'M-708',
					customer_email: 'pi708@example.org',
					status: 'paid',
					payment_status: 'paid',
					checkout_state: 'paid',
					fulfillment_status: 'queued',
					subtotal_cents: 2500,
					total_cents: 2500,
					currency: 'usd',
					stripe_payment_intent_id: 'pi_708_processing_fallback',
					stripe_connected_account_id: 'acct_main'
				}
			],
			merch_order_items: allOrderIds.map((orderId, idx) => ({
				id: `item-70${idx + 1}`,
				order_id: orderId,
				product_name: '3FP Cap',
				variant_name: 'One Size',
				quantity: 1,
				price_cents: 2500,
				line_total_cents: 2500,
				total_cents: 2500,
				partner_provider: 'manual'
			})),
			merch_dispatch_jobs: [
				{
					id: 'job-704',
					order_id: sessionRefundUnboundOrderId,
					partner_provider: 'manual',
					status: 'canceled',
					created_at: '2026-12-01T12:00:00.000Z'
				},
				{
					id: 'job-707',
					order_id: sessionOpenFallbackOrderId,
					partner_provider: 'manual',
					status: 'sent',
					created_at: '2026-12-01T12:01:00.000Z'
				},
				{
					id: 'job-708',
					order_id: piProcessingFallbackOrderId,
					partner_provider: 'manual',
					status: 'sent',
					created_at: '2026-12-01T12:02:00.000Z'
				}
			]
		},
		dbHooks
	);

	const { fetchImpl } = createIdempotentEmailFetchMock(db);
	const stripeMock = {
		checkout: {
			sessions: {
				async retrieve(/** @type {string} */ sessionId) {
					if (sessionId === 'cs_701_mismatch') {
						return {
							id: sessionId,
							status: 'complete',
							payment_status: 'paid',
							currency: 'eur',
							amount_total: 2400,
							payment_intent: 'pi_701',
							metadata: { quote_version: 'mqv1_stale_701' }
						};
					}
					if (sessionId === 'cs_704_refund_unbound') {
						return {
							id: sessionId,
							status: 'complete',
							payment_status: 'paid',
							currency: 'usd',
							amount_total: 2500,
							metadata: { quote_version: 'mqv1_704' },
							payment_intent: {
								id: 'pi_704_from_session',
								latest_charge: {
									id: 'ch_704',
									object: 'charge',
									payment_intent: 'pi_704_from_session',
									amount: 2500,
									amount_refunded: 2500,
									refunded: true,
									refunds: {
										object: 'list',
										has_more: false,
										data: [
											{
												id: 're_704_full',
												object: 'refund',
												payment_intent: 'pi_704_from_session',
												amount: 2500,
												status: 'succeeded'
											}
										]
									}
								}
							}
						};
					}
					if (sessionId === 'cs_705_refunded_nopi') {
						return {
							id: sessionId,
							status: 'complete',
							payment_status: 'paid',
							currency: 'usd',
							amount_total: 2500,
							payment_intent: null
						};
					}
					return {
						id: sessionId,
						status: 'open',
						payment_status: 'unpaid',
						currency: 'usd',
						amount_total: 2500,
						payment_intent: 'pi_707'
					};
				}
			}
		},
		paymentIntents: {
			async retrieve(/** @type {string} */ piId) {
				if (piId === 'pi_702_repricing') {
					return {
						id: piId,
						status: 'succeeded',
						currency: 'usd',
						amount: 2500,
						amount_received: 2500,
						metadata: { order_id: piRepricingOrderId, quote_version: 'mqv1_expected_702' }
					};
				}
				if (piId === 'pi_703_partial_received') {
					return {
						id: piId,
						status: 'succeeded',
						currency: 'usd',
						amount: 2500,
						amount_received: 1900,
						metadata: { order_id: piAmountReceivedOrderId, quote_version: 'mqv1_expected_703' }
					};
				}
				if (piId === 'pi_706_receipt_email') {
					return {
						id: piId,
						status: 'succeeded',
						currency: 'usd',
						amount: 2500,
						amount_received: 2500,
						receipt_email: '  Receipt.Backfill@Example.ORG  ',
						metadata: { order_id: piBlankEmailOrderId, quote_version: 'mqv1_706' }
					};
				}
				return {
					id: piId,
					status: 'processing',
					currency: 'usd',
					amount: 2500,
					amount_received: 0,
					metadata: { order_id: piProcessingFallbackOrderId }
				};
			}
		}
	};

	// 1. Mismatch recording failure returns 500 retryable=true; subsequent retry records protocol-specific details & returns 409 amount_mismatch.
	dbHooks.failTableUpdateOnce = 'merch_orders';
	const sessionMismatchWriteFail = await finalizeMerchOrderBySessionId(
		'cs_701_mismatch',
		fetchImpl,
		{ supabase: db, stripeClient: stripeMock }
	);
	assert.equal(sessionMismatchWriteFail.ok, false);
	if (!sessionMismatchWriteFail.ok) {
		assert.equal(sessionMismatchWriteFail.status, 500);
		assert.equal(sessionMismatchWriteFail.retryable, true);
	}

	const sessionMismatch = await finalizeMerchOrderBySessionId('cs_701_mismatch', fetchImpl, {
		supabase: db,
		stripeClient: stripeMock
	});
	assert.equal(sessionMismatch.ok, false);
	if (!sessionMismatch.ok) {
		assert.equal(sessionMismatch.status, 409);
		assert.equal(sessionMismatch.retryable, false);
		assert.equal(sessionMismatch.code, 'amount_mismatch');
		assert.match(sessionMismatch.error, /Checkout Session amount or currency/);
	}
	const recordedSessionMismatch = db.state.merch_orders.find((o) => o.id === sessionMismatchOrderId)
		?.checkout_metadata?.reconciliation_mismatch;
	assert.equal(recordedSessionMismatch?.source, 'checkout_session');
	assert.equal(recordedSessionMismatch?.session_id, 'cs_701_mismatch');
	assert.equal(recordedSessionMismatch?.received_amount_total, 2400);
	assert.equal(recordedSessionMismatch?.received_currency, 'eur');
	assert.equal(recordedSessionMismatch?.received_quote_version, 'mqv1_stale_701');

	const piRepricingMismatch = await finalizeMerchOrderByPaymentIntentId(
		'pi_702_repricing',
		fetchImpl,
		{ supabase: db, stripeClient: stripeMock }
	);
	assert.equal(piRepricingMismatch.ok, false);
	if (!piRepricingMismatch.ok) {
		assert.equal(piRepricingMismatch.status, 409);
		assert.equal(piRepricingMismatch.retryable, false);
		assert.equal(piRepricingMismatch.code, 'amount_mismatch');
	}
	const recordedRepricingMismatch = db.state.merch_orders.find((o) => o.id === piRepricingOrderId)
		?.checkout_metadata?.reconciliation_mismatch;
	assert.equal(recordedRepricingMismatch?.source, 'payment_intent');
	assert.equal(recordedRepricingMismatch?.order_checkout_state, 'repricing');

	const piReceivedMismatch = await finalizeMerchOrderByPaymentIntentId(
		'pi_703_partial_received',
		fetchImpl,
		{ supabase: db, stripeClient: stripeMock }
	);
	assert.equal(piReceivedMismatch.ok, false);
	if (!piReceivedMismatch.ok) {
		assert.equal(piReceivedMismatch.status, 409);
		assert.equal(piReceivedMismatch.code, 'amount_mismatch');
	}
	const recordedReceivedMismatch = db.state.merch_orders.find(
		(o) => o.id === piAmountReceivedOrderId
	)?.checkout_metadata?.reconciliation_mismatch;
	assert.equal(recordedReceivedMismatch?.stripe_amount, 2500);
	assert.equal(recordedReceivedMismatch?.stripe_amount_received, 1900);

	// 2. Session unbound payment reference bind failure -> 500; successful bind + full refund -> refunded; missing refund RPC -> 503 confirmation guard.
	harness.serviceSupabase = db;
	harness.stripeClient = stripeMock;
	dbHooks.failRpcOnce = 'bind_merch_order_payment_reference';
	const sessionBindFailConfirm = await authorizeAndLoadMerchConfirmation({
		sessionId: 'cs_704_refund_unbound',
		user: { id: 'user-704', email: 'sess704@example.org' },
		fetchImpl
	});
	assert.equal(sessionBindFailConfirm.ok, false);
	assert.equal(sessionBindFailConfirm.status, 500);

	const sessionRefundOk = await finalizeMerchOrderBySessionId('cs_704_refund_unbound', fetchImpl, {
		supabase: db,
		stripeClient: stripeMock
	});
	assert.equal(sessionRefundOk.ok, true);
	if (sessionRefundOk.ok) {
		assert.equal(sessionRefundOk.paid, false);
		assert.equal(sessionRefundOk.refunded, true);
		assert.equal(sessionRefundOk.order.stripe_payment_intent_id, 'pi_704_from_session');
		assert.equal(sessionRefundOk.order.payment_status, 'refunded');
		assert.equal(sessionRefundOk.dispatchJobs.length, 1);
	}

	// Now that `stripe_payment_intent_id` is bound, missing `reconcile_merch_stripe_refund` RPC throws 503 and confirmation maps it to 503.
	dbHooks.rpcErrorCode = 'PGRST202';
	const sessionConfirmRefundRpc503 = await authorizeAndLoadMerchConfirmation({
		sessionId: 'cs_704_refund_unbound',
		user: { id: 'user-704', email: 'sess704@example.org' },
		fetchImpl
	});
	assert.equal(sessionConfirmRefundRpc503.ok, false);
	assert.equal(sessionConfirmRefundRpc503.status, 503);
	assert.equal(sessionConfirmRefundRpc503.code, 'MERCH_REFUND_COORDINATION_UNAVAILABLE');
	dbHooks.rpcErrorCode = undefined;

	const alreadyRefundedNoPiRes = await finalizeMerchOrderBySessionId(
		'cs_705_refunded_nopi',
		fetchImpl,
		{ supabase: db, stripeClient: stripeMock }
	);
	assert.equal(alreadyRefundedNoPiRes.ok, true);
	if (alreadyRefundedNoPiRes.ok) {
		assert.equal(alreadyRefundedNoPiRes.paid, false);
		assert.equal(alreadyRefundedNoPiRes.refunded, true);
		assert.deepEqual(alreadyRefundedNoPiRes.dispatchJobs, []);
	}

	// 3. PaymentIntent backfills blank customer_email from receipt_email during paid settlement.
	const backfilledPiRes = await finalizeMerchOrderByPaymentIntentId(
		'pi_706_receipt_email',
		fetchImpl,
		{ supabase: db, stripeClient: stripeMock }
	);
	assert.equal(backfilledPiRes.ok, true);
	if (backfilledPiRes.ok) {
		assert.equal(backfilledPiRes.paid, true);
		assert.equal(backfilledPiRes.order.customer_email, 'receipt.backfill@example.org');
	}

	// 4. Non-paid fallback returns dispatchJobs=[] for Checkout Sessions vs loaded dispatchJobs for PaymentIntents.
	const sessionFallbackRes = await finalizeMerchOrderBySessionId(
		'cs_707_open_fallback',
		fetchImpl,
		{ supabase: db, stripeClient: stripeMock }
	);
	assert.equal(sessionFallbackRes.ok, true);
	if (sessionFallbackRes.ok) {
		assert.equal(sessionFallbackRes.paid, true);
		assert.deepEqual(sessionFallbackRes.dispatchJobs, []);
	}

	const piFallbackRes = await finalizeMerchOrderByPaymentIntentId(
		'pi_708_processing_fallback',
		fetchImpl,
		{ supabase: db, stripeClient: stripeMock }
	);
	assert.equal(piFallbackRes.ok, true);
	if (piFallbackRes.ok) {
		assert.equal(piFallbackRes.paid, true);
		assert.equal(piFallbackRes.dispatchJobs.length, 1);
		assert.equal(piFallbackRes.dispatchJobs[0].id, 'job-708');
	}
});
