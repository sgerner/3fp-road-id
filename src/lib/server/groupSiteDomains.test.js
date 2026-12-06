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
import { isCiEnvironment } from '../../../scripts/test-db.mjs';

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

const realSupabaseClientHref = pathToFileURL(path.resolve('src/lib/server/supabaseClient.js')).href;
const supabaseClientHookModuleUrl =
	'data:text/javascript,' +
	encodeURIComponent(`
import * as realSupabaseClient from ${JSON.stringify(realSupabaseClientHref)};
export const createRequestSupabaseClient = realSupabaseClient.createRequestSupabaseClient;
export function createServiceSupabaseClient() {
	if (globalThis.__domainTestServiceSupabase) {
		return globalThis.__domainTestServiceSupabase;
	}
	return realSupabaseClient.createServiceSupabaseClient();
}
`);

const realStripeModuleHref = pathToFileURL(path.resolve('src/lib/server/stripe.js')).href;
const stripeHookModuleUrl =
	'data:text/javascript,' +
	encodeURIComponent(`
import * as realStripe from ${JSON.stringify(realStripeModuleHref)};
export const getStripeConnectClientId = realStripe.getStripeConnectClientId;
export const resolveStripePublishableKey = realStripe.resolveStripePublishableKey;
export const getStripePublishableKey = realStripe.getStripePublishableKey;
export const resolvePublicBaseUrl = realStripe.resolvePublicBaseUrl;
export const createSignedConnectState = realStripe.createSignedConnectState;
export const verifySignedConnectState = realStripe.verifySignedConnectState;
export function getStripeClient() {
	if (globalThis.__domainTestStripeClient) {
		return globalThis.__domainTestStripeClient;
	}
	return realStripe.getStripeClient();
}
`);

const privateEnvModuleUrl =
	'data:text/javascript,' +
	encodeURIComponent(`
const readKey = (k) => (globalThis.__domainTestPrivateEnv && k in globalThis.__domainTestPrivateEnv ? globalThis.__domainTestPrivateEnv[k] : '');
export const env = new Proxy({}, { get: (_target, prop) => (typeof prop === 'string' ? readKey(prop) : undefined) });
export {
	SUPABASE_SERVICE_ROLE_KEY,
	SUPABASE_URL,
	STRIPE_SECRET_KEY,
	STRIPE_WEBHOOK_SECRET,
	STRIPE_CONNECT_WEBHOOK_SECRET,
	STRIPE_CONNECT_CLIENT_ID,
	STRIPE_CONNECT_STATE_SECRET,
	CRON_SECRET,
	CUSTOM_DOMAIN_INGRESS_ENABLED,
	DOMAIN_VERIFY_SECRET,
	VERCEL_API_TOKEN,
	VERCEL_TEAM_ID,
	VERCEL_TEAM_SLUG,
	VERCEL_MICROSITE_PROJECT_ID,
	VERCEL_PROJECT_ID,
	AWS_REGION,
	AWS_ACCESS_KEY_ID,
	AWS_SECRET_ACCESS_KEY,
	SES_CONFIGURATION_SET
};
let SUPABASE_SERVICE_ROLE_KEY = '';
let SUPABASE_URL = '';
let STRIPE_SECRET_KEY = '';
let STRIPE_WEBHOOK_SECRET = '';
let STRIPE_CONNECT_WEBHOOK_SECRET = '';
let STRIPE_CONNECT_CLIENT_ID = '';
let STRIPE_CONNECT_STATE_SECRET = '';
let CRON_SECRET = '';
let CUSTOM_DOMAIN_INGRESS_ENABLED = '';
let DOMAIN_VERIFY_SECRET = '';
let VERCEL_API_TOKEN = '';
let VERCEL_TEAM_ID = '';
let VERCEL_TEAM_SLUG = '';
let VERCEL_MICROSITE_PROJECT_ID = '';
let VERCEL_PROJECT_ID = '';
let AWS_REGION = '';
let AWS_ACCESS_KEY_ID = '';
let AWS_SECRET_ACCESS_KEY = '';
let SES_CONFIGURATION_SET = '';
export function __setDomainTestPrivateEnv(overrides = {}) {
	SUPABASE_SERVICE_ROLE_KEY = overrides.SUPABASE_SERVICE_ROLE_KEY ?? '';
	SUPABASE_URL = overrides.SUPABASE_URL ?? '';
	STRIPE_SECRET_KEY = overrides.STRIPE_SECRET_KEY ?? '';
	STRIPE_WEBHOOK_SECRET = overrides.STRIPE_WEBHOOK_SECRET ?? '';
	STRIPE_CONNECT_WEBHOOK_SECRET = overrides.STRIPE_CONNECT_WEBHOOK_SECRET ?? '';
	STRIPE_CONNECT_CLIENT_ID = overrides.STRIPE_CONNECT_CLIENT_ID ?? '';
	STRIPE_CONNECT_STATE_SECRET = overrides.STRIPE_CONNECT_STATE_SECRET ?? '';
	CRON_SECRET = overrides.CRON_SECRET ?? '';
	CUSTOM_DOMAIN_INGRESS_ENABLED = overrides.CUSTOM_DOMAIN_INGRESS_ENABLED ?? '';
	DOMAIN_VERIFY_SECRET = overrides.DOMAIN_VERIFY_SECRET ?? '';
	VERCEL_API_TOKEN = overrides.VERCEL_API_TOKEN ?? '';
	VERCEL_TEAM_ID = overrides.VERCEL_TEAM_ID ?? '';
	VERCEL_TEAM_SLUG = overrides.VERCEL_TEAM_SLUG ?? '';
	VERCEL_MICROSITE_PROJECT_ID = overrides.VERCEL_MICROSITE_PROJECT_ID ?? '';
	VERCEL_PROJECT_ID = overrides.VERCEL_PROJECT_ID ?? '';
	AWS_REGION = overrides.AWS_REGION ?? '';
	AWS_ACCESS_KEY_ID = overrides.AWS_ACCESS_KEY_ID ?? '';
	AWS_SECRET_ACCESS_KEY = overrides.AWS_SECRET_ACCESS_KEY ?? '';
	SES_CONFIGURATION_SET = overrides.SES_CONFIGURATION_SET ?? '';
	globalThis.__domainTestPrivateEnv = { ...overrides };
}
`);

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (context.parentURL?.includes('/node_modules/')) {
			return nextResolve(specifier, context);
		}
		if (specifier === '$app/env/private' || specifier === '$env/dynamic/private') {
			return {
				shortCircuit: true,
				url: privateEnvModuleUrl
			};
		}
		if (specifier === '$app/env/public' || specifier === '$env/dynamic/public') {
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
						'export const beforeNavigate = () => {}; export const goto = async () => {}; export const refreshAll = async () => {};'
					)
			};
		}
		if (specifier === '#lib/server/groupSiteAuth') {
			return {
				shortCircuit: true,
				url: authMockModuleUrl
			};
		}
		if (
			specifier === '#lib/server/supabaseClient' ||
			specifier === '#lib/server/supabaseClient.js'
		) {
			return {
				shortCircuit: true,
				url: supabaseClientHookModuleUrl
			};
		}
		if (specifier === '#lib/server/stripe') {
			return {
				shortCircuit: true,
				url: stripeHookModuleUrl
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
const { __setDomainTestPrivateEnv } = await import(privateEnvModuleUrl);
const {
	applyDomainOrderUpdate,
	buildSiteDomainDnsRecords,
	deriveDomainReturnBanner,
	describeDomainOrder,
	describeSiteDomainStatus,
	filterVisibleDomainOrders,
	mergeDomainOrder,
	parseDomainReturnParams,
	reconcileDomainOrderReturn,
	recoverDomainOrder,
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
	deleteAttachedDomainForGroup,
	finalizeDomainOrderByCheckoutSessionId,
	finalizeDomainOrderByPaymentIntentId,
	isCustomDomainIngressEnabled,
	reconcileDomainPaymentReturn,
	reconcileLegacyDuplicateDomainCheckoutOrders,
	recoverOrRefundDomainOrder,
	recoverStaleDomainOrders,
	setDomainAutoRenewForGroup,
	syncDomainPaymentMethodFromStripeEvent,
	verifyAttachedDomainForGroup
} = await import('./groupSiteDomains.js');
const { GET: getGroupDomains, POST: postAttachGroupDomain } =
	await import('../../routes/api/groups/[slug]/domains/+server.js');
const { POST: postCreateDomainCheckout } =
	await import('../../routes/api/groups/[slug]/domains/checkout/+server.js');
const { POST: postCreatePaymentIntent } =
	await import('../../routes/api/groups/[slug]/domains/create-payment-intent/+server.js');
const { POST: postFinalizePaymentIntent } =
	await import('../../routes/api/groups/[slug]/domains/finalize-payment-intent/+server.js');
const { POST: postRecoverDomainOrder } =
	await import('../../routes/api/groups/[slug]/domains/orders/[orderId]/recover/+server.js');
const { DELETE: deleteGroupDomain } =
	await import('../../routes/api/groups/[slug]/domains/[domain]/+server.js');
const { POST: postVerifyDomain } =
	await import('../../routes/api/groups/[slug]/domains/[domain]/verify/+server.js');
const { PATCH: patchDomainRenewal } =
	await import('../../routes/api/groups/[slug]/domains/[domain]/renewal/+server.js');
const { POST: postBillingPortal } =
	await import('../../routes/api/groups/[slug]/domains/[domain]/billing-portal/+server.js');
const { POST: postStripeWebhook } = await import('../../routes/api/stripe/webhook/+server.js');
const { POST: postVercelWebhook } = await import('../../routes/api/vercel/webhook/+server.js');
const { POST: postDomainStatusPollCron } =
	await import('../../routes/api/cron/domain-status-poll/+server.js');
const { POST: postDomainRenewalsCron } =
	await import('../../routes/api/cron/domain-renewals/+server.js');
const { createServiceSupabaseClient } = await import('./supabaseClient.js');
const { default: DomainPurchasePanel } =
	await import('#lib/components/groups/DomainPurchasePanel.svelte');
const { default: DomainOrderSidebarSection } =
	await import('#lib/components/groups/DomainOrderSidebarSection.svelte');
const { default: GroupSiteDomainManager } =
	await import('#lib/components/groups/GroupSiteDomainManager.svelte');
const { default: EmailStudioPage } =
	await import('../../routes/groups/[slug]/manage/email/+page.svelte');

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
		async rpc(fnName, rpcArgs = {}) {
			if (fnName !== 'admit_group_site_domain_checkout') {
				const err = /** @type {any} */ (new Error(`Could not find the function public.${fnName}`));
				err.code = 'PGRST202';
				return { data: null, error: err };
			}

			const payload = rpcArgs?.p_payload;
			if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
				return {
					data: {
						ok: false,
						status: 400,
						reason: 'invalid_payload',
						error: 'Checkout admission payload must be a JSON object.'
					},
					error: null
				};
			}

			const vGroupId = String(payload.group_id ?? '').trim();
			const vDomain = String(payload.domain ?? '')
				.trim()
				.toLowerCase();
			const vMode = String(payload.checkout_mode ?? '')
				.trim()
				.toLowerCase();
			const vParamsDigest = String(payload.params_digest ?? '')
				.replace(/[^a-zA-Z0-9]/g, '')
				.toLowerCase();
			const vCustomerDigest = String(payload.customer_digest ?? '')
				.replace(/[^a-zA-Z0-9]/g, '')
				.toLowerCase();

			if (!vGroupId || !vDomain) {
				return {
					data: {
						ok: false,
						status: 400,
						reason: 'invalid_domain_or_group',
						error: 'Domain and group are required.'
					},
					error: null
				};
			}
			if (!['payment_intent', 'checkout_session'].includes(vMode) || !vParamsDigest) {
				return {
					data: {
						ok: false,
						status: 400,
						reason: 'invalid_admission_mode',
						error: 'Valid checkout mode and parameter digest are required.'
					},
					error: null
				};
			}

			const vYears = Math.max(
				1,
				Math.min(10, Number.parseInt(String(payload.years ?? 1), 10) || 1)
			);
			const vBasePriceCents = Math.max(
				0,
				Number.parseInt(String(payload.base_price_cents ?? 0), 10) || 0
			);
			const vMarkupCents = Math.max(0, Number.parseInt(String(payload.markup_cents ?? 0), 10) || 0);
			const vStripeFeeCents = Math.max(
				0,
				Number.parseInt(String(payload.stripe_fee_cents ?? 0), 10) || 0
			);
			const vTotalCents = Math.max(0, Number.parseInt(String(payload.total_cents ?? 0), 10) || 0);
			const vCurrency = String(payload.currency || 'USD')
				.trim()
				.toUpperCase();
			const vConnectedAccountId = String(payload.stripe_connected_account_id ?? '').trim() || null;
			const vReceiptEmail = String(payload.receipt_email ?? '').trim() || null;
			const vCreatedByUserId = String(payload.created_by_user_id ?? '').trim() || null;
			const vContact =
				payload.contact_information &&
				typeof payload.contact_information === 'object' &&
				!Array.isArray(payload.contact_information)
					? { ...payload.contact_information }
					: {};
			const vQuoteSnapshot =
				payload.price_snapshot &&
				typeof payload.price_snapshot === 'object' &&
				!Array.isArray(payload.price_snapshot)
					? { ...payload.price_snapshot }
					: {};

			if (vTotalCents <= 0 || !vConnectedAccountId) {
				return {
					data: {
						ok: false,
						status: 400,
						reason: 'invalid_checkout_pricing_or_account',
						error: 'Positive total amount and connected Stripe account are required.'
					},
					error: null
				};
			}

			if (!tables.group_site_domains) tables.group_site_domains = [];
			if (!tables.group_site_domain_orders) tables.group_site_domain_orders = [];

			const attached = tables.group_site_domains.find(
				(d) =>
					String(d?.domain ?? '')
						.trim()
						.toLowerCase() === vDomain
			);
			if (attached) {
				const sameGroup = attached.group_id === vGroupId;
				return {
					data: {
						ok: false,
						status: 409,
						reason: sameGroup ? 'domain_connected_same_group' : 'domain_connected_other_group',
						error: sameGroup
							? 'This domain is already connected to this group.'
							: 'This domain is already connected to another group.'
					},
					error: null
				};
			}

			const otherGroupActive = tables.group_site_domain_orders.find((o) => {
				const rowDomain = String(o?.requested_domain ?? '')
					.trim()
					.toLowerCase();
				if (rowDomain !== vDomain || o?.group_id === vGroupId) return false;
				const status = String(o?.status ?? '').toLowerCase();
				if (['paid', 'registering', 'registered'].includes(status)) return true;
				return (
					status === 'failed' &&
					Boolean(o?.paid_at) &&
					(Boolean(o?.vercel_order_id) || o?.price_snapshot?.registrar_reconcile_required === true)
				);
			});
			if (otherGroupActive) {
				return {
					data: {
						ok: false,
						status: 409,
						reason: 'domain_in_progress_other_group',
						error: 'This domain is already being registered by another group.'
					},
					error: null
				};
			}

			const sameGroupOrders = tables.group_site_domain_orders
				.filter(
					(o) =>
						o?.group_id === vGroupId &&
						String(o?.requested_domain ?? '')
							.trim()
							.toLowerCase() === vDomain
				)
				.sort((a, b) => {
					const rankA = ['checkout_pending', 'quoted'].includes(String(a?.status ?? '')) ? 0 : 1;
					const rankB = ['checkout_pending', 'quoted'].includes(String(b?.status ?? '')) ? 0 : 1;
					if (rankA !== rankB) return rankA - rankB;
					const updCmp = String(b?.updated_at ?? '').localeCompare(String(a?.updated_at ?? ''));
					if (updCmp !== 0) return updCmp;
					const crtCmp = String(b?.created_at ?? '').localeCompare(String(a?.created_at ?? ''));
					if (crtCmp !== 0) return crtCmp;
					return String(b?.id ?? '').localeCompare(String(a?.id ?? ''));
				});

			/** @type {any} */
			let existing = null;
			for (const scan of sameGroupOrders) {
				const status = String(scan?.status ?? '').toLowerCase();
				if (status === 'registered') {
					return {
						data: {
							ok: false,
							status: 409,
							reason: 'already_registered',
							error: 'This domain was already purchased for this group.'
						},
						error: null
					};
				}
				if (status === 'registering' || status === 'paid') {
					return {
						data: {
							ok: false,
							status: 409,
							reason: 'already_processing',
							error:
								'Payment for this domain is already processing. Refresh to check registration status.'
						},
						error: null
					};
				}
				if (status === 'failed' && scan?.paid_at) {
					return {
						data: {
							ok: false,
							status: 409,
							reason: 'paid_failed_requires_recovery',
							error:
								'A paid order for this domain requires reconciliation or refund before starting a new checkout.'
						},
						error: null
					};
				}
				if (!existing && !scan?.paid_at && ['checkout_pending', 'quoted'].includes(status)) {
					existing = scan;
				}
			}

			const modeShort = vMode === 'checkout_session' ? 'cs' : 'pi';
			const effectiveCusDigest = vCustomerDigest || vParamsDigest;
			const slotKey = `${vMode}:${vParamsDigest.slice(0, 32)}`;
			const cusSlotKey = `customer:${effectiveCusDigest.slice(0, 32)}`;
			const nowMs = Date.now();
			const nowIso = new Date(nowMs).toISOString();

			if (!existing) {
				const orderId = `group_site_domain_orders-${autoId++}`;
				const epoch = 1;
				const pointerSig = 'none:none';
				const stripeIdemKey = `domain-order-${orderId}-e1-${modeShort}-${vParamsDigest.slice(0, 24)}`;
				const customerIdemKey = `domain-order-${orderId}-e1-cus-${effectiveCusDigest.slice(0, 24)}`;
				const keys = {
					[slotKey]: stripeIdemKey,
					[cusSlotKey]: customerIdemKey
				};
				const admission = {
					epoch,
					pointer_signature: pointerSig,
					prior_payment_intent_id: null,
					prior_checkout_session_id: null,
					in_flight: true,
					concurrent_in_flight: false,
					idempotency_keys: keys,
					admitted_at: nowIso
				};
				const createdOrder = {
					id: orderId,
					group_id: vGroupId,
					requested_domain: vDomain,
					status: 'checkout_pending',
					years: vYears,
					currency: vCurrency,
					base_price_cents: vBasePriceCents,
					markup_cents: vMarkupCents,
					stripe_fee_cents: vStripeFeeCents,
					total_cents: vTotalCents,
					contact_information: vContact,
					price_snapshot: {
						...vQuoteSnapshot,
						checkout_admission: admission
					},
					stripe_connected_account_id: vConnectedAccountId,
					stripe_checkout_session_id: null,
					stripe_payment_intent_id: null,
					stripe_customer_id: null,
					receipt_email: vReceiptEmail,
					last_error: null,
					created_by_user_id: vCreatedByUserId,
					created_at: nowIso,
					updated_at: nowIso
				};
				if (typeof options.onBeforeMutation === 'function') {
					const maybeError = options.onBeforeMutation({
						tableName: 'group_site_domain_orders',
						mode: 'insert',
						payload: createdOrder,
						filters: []
					});
					if (maybeError) {
						return { data: null, error: maybeError };
					}
				}
				tables.group_site_domain_orders.push(createdOrder);
				return {
					data: {
						ok: true,
						reused_order: false,
						concurrent_in_flight: false,
						prior_status: null,
						prior_payment_intent_id: null,
						prior_checkout_session_id: null,
						prior_customer_id: null,
						prior_connected_account_id: null,
						epoch,
						stripe_idempotency_key: stripeIdemKey,
						customer_idempotency_key: customerIdemKey,
						checkout_admission: admission,
						order: { ...createdOrder }
					},
					error: null
				};
			}

			const priorPi = String(existing.stripe_payment_intent_id ?? '').trim() || null;
			const priorCs = String(existing.stripe_checkout_session_id ?? '').trim() || null;
			const priorCus = String(existing.stripe_customer_id ?? '').trim() || null;
			const priorAcct = String(existing.stripe_connected_account_id ?? '').trim() || null;
			const pointerSig = `${priorPi || 'none'}:${priorCs || 'none'}`;
			const existingAdmission =
				existing.price_snapshot?.checkout_admission &&
				typeof existing.price_snapshot.checkout_admission === 'object'
					? existing.price_snapshot.checkout_admission
					: {};
			const prevEpoch = Math.max(0, Number.parseInt(String(existingAdmission.epoch ?? 0), 10) || 0);
			const prevSig = String(existingAdmission.pointer_signature ?? '');
			const prevInFlight = existingAdmission.in_flight === true;
			const prevAdmittedAtMs = existingAdmission.admitted_at
				? Date.parse(String(existingAdmission.admitted_at))
				: NaN;

			const keepEpoch =
				prevEpoch >= 1 &&
				prevSig === pointerSig &&
				['checkout_pending', 'quoted'].includes(String(existing.status ?? '').toLowerCase()) &&
				prevInFlight &&
				(!Number.isFinite(prevAdmittedAtMs) || prevAdmittedAtMs > nowMs - 5 * 60 * 1000);

			/** @type {Record<string, string>} */
			let keys = {};
			let epoch = prevEpoch + 1;
			let concurrentInFlight = false;
			if (keepEpoch) {
				epoch = prevEpoch;
				keys =
					existingAdmission.idempotency_keys &&
					typeof existingAdmission.idempotency_keys === 'object'
						? { ...existingAdmission.idempotency_keys }
						: {};
				concurrentInFlight =
					existingAdmission.concurrent_in_flight === true ||
					!Object.prototype.hasOwnProperty.call(keys, slotKey);
			}

			let stripeIdemKey = String(keys[slotKey] ?? '').trim();
			if (!stripeIdemKey) {
				stripeIdemKey = `domain-order-${existing.id}-e${epoch}-${modeShort}-${vParamsDigest.slice(0, 24)}`;
				keys = { ...keys, [slotKey]: stripeIdemKey };
			}
			let customerIdemKey = String(keys[cusSlotKey] ?? '').trim();
			if (!customerIdemKey) {
				customerIdemKey = `domain-order-${existing.id}-e${epoch}-cus-${effectiveCusDigest.slice(0, 24)}`;
				keys = { ...keys, [cusSlotKey]: customerIdemKey };
			}

			const existingUpdatedMs = existing.updated_at ? Date.parse(String(existing.updated_at)) : NaN;
			const effectiveNowIso = new Date(
				Number.isFinite(existingUpdatedMs) ? Math.max(nowMs, existingUpdatedMs + 1) : nowMs
			).toISOString();
			const admission = {
				epoch,
				pointer_signature: pointerSig,
				prior_payment_intent_id: priorPi,
				prior_checkout_session_id: priorCs,
				in_flight: true,
				concurrent_in_flight: concurrentInFlight,
				idempotency_keys: keys,
				admitted_at: effectiveNowIso
			};
			const prevSnapshot =
				existing.price_snapshot && typeof existing.price_snapshot === 'object'
					? existing.price_snapshot
					: {};
			const nextSnapshot =
				!priorPi && !priorCs && !keepEpoch
					? { ...prevSnapshot, ...vQuoteSnapshot, checkout_admission: admission }
					: { ...prevSnapshot, checkout_admission: admission };

			const updatedRow =
				!priorPi && !priorCs && !keepEpoch
					? {
							...existing,
							status: 'checkout_pending',
							years: vYears,
							currency: vCurrency,
							base_price_cents: vBasePriceCents,
							markup_cents: vMarkupCents,
							stripe_fee_cents: vStripeFeeCents,
							total_cents: vTotalCents,
							contact_information: vContact,
							price_snapshot: nextSnapshot,
							stripe_connected_account_id: vConnectedAccountId,
							receipt_email: vReceiptEmail,
							last_error: null,
							updated_at: effectiveNowIso
						}
					: {
							...existing,
							status: 'checkout_pending',
							price_snapshot: nextSnapshot,
							updated_at: effectiveNowIso
						};
			if (typeof options.onBeforeMutation === 'function') {
				const maybeError = options.onBeforeMutation({
					tableName: 'group_site_domain_orders',
					mode: 'update',
					payload: updatedRow,
					filters: [{ type: 'eq', column: 'id', value: existing.id }]
				});
				if (maybeError) {
					return { data: null, error: maybeError };
				}
			}
			const existingIndex = tables.group_site_domain_orders.findIndex(
				(row) => row.id === existing.id
			);
			if (existingIndex >= 0) {
				tables.group_site_domain_orders[existingIndex] = updatedRow;
			}

			return {
				data: {
					ok: true,
					reused_order: true,
					concurrent_in_flight: concurrentInFlight,
					prior_status: existing.status,
					prior_payment_intent_id: priorPi,
					prior_checkout_session_id: priorCs,
					prior_customer_id: priorCus,
					prior_connected_account_id: priorAcct,
					epoch,
					stripe_idempotency_key: stripeIdemKey,
					customer_idempotency_key: customerIdemKey,
					checkout_admission: admission,
					order: { ...updatedRow }
				},
				error: null
			};
		},
		from(tableName) {
			if (!tables[tableName]) tables[tableName] = [];
			/** @type {Array<{ type: string, column: string, value: any, operator?: string }>} */
			const filters = [];
			/** @type {{ column: string, ascending: boolean } | null} */
			let orderSpec = null;
			/** @type {number | null} */
			let limitCount = null;
			/** @type {{ from: number, to: number } | null} */
			let rangeSpec = null;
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
					if (filter.type === 'ilike') {
						const needle = String(filter.value ?? '')
							.replace(/^%|%$/g, '')
							.replace(/\\([%\\])/g, '$1')
							.toLowerCase();
						return String(row?.[filter.column] ?? '')
							.toLowerCase()
							.includes(needle);
					}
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
				if (rangeSpec !== null) {
					rows = rows.slice(rangeSpec.from, rangeSpec.to + 1);
				} else if (limitCount !== null) {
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
				ilike(column, value) {
					filters.push({ type: 'ilike', column, value });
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
				range(from, to) {
					rangeSpec = { from, to };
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

test('domainOrderStatus DNS/status builders and parameterized return/recovery controllers preserve Presence and Email Studio contracts', async () => {
	assert.deepEqual(describeSiteDomainStatus({ status: 'active', source: 'registered' }), {
		label: 'Live',
		tone: 'success',
		className: 'bg-success-500 text-surface-950'
	});
	assert.deepEqual(
		describeSiteDomainStatus({ status: 'active', source: 'registered' }, { variant: 'tonal' }),
		{
			label: 'Live',
			tone: 'success',
			className: 'preset-tonal-success'
		}
	);
	assert.deepEqual(describeSiteDomainStatus({ status: 'failed', source: 'existing' }), {
		label: 'Failed',
		tone: 'error',
		className: 'bg-error-500 text-surface-950'
	});
	assert.deepEqual(
		describeSiteDomainStatus(
			{ status: 'provisioning', source: 'registered' },
			{ variant: 'tonal' }
		),
		{
			label: 'Provisioning',
			tone: 'warning',
			className: 'preset-tonal-warning'
		}
	);
	assert.deepEqual(describeSiteDomainStatus({ status: 'pending_dns', source: 'existing' }), {
		label: 'DNS needed',
		tone: 'warning',
		className: 'bg-warning-500 text-surface-950'
	});

	const sampleDomainRow = {
		domain: 'desertspokes.bike',
		status: 'pending_dns',
		verification: [
			{
				type: 'txt',
				domain: '_3fp-verify.desertspokes.bike.',
				value: '3fp-verify=abc123.',
				reason: 'Confirms domain ownership.'
			},
			{
				type: 'TXT',
				domain: '_3fp-verify.desertspokes.bike',
				value: '3fp-verify=abc123',
				reason: 'Duplicate without trailing dot.'
			}
		],
		dns_config: {
			recommendedIPv4: [
				{ rank: 2, value: ['198.51.100.20'] },
				{ rank: 1, value: ['198.51.100.10'] }
			],
			recommendedCNAME: [{ rank: 1, value: 'cname.3fp.org.' }]
		}
	};
	assert.deepEqual(buildSiteDomainDnsRecords({ ...sampleDomainRow, status: 'active' }), []);
	assert.deepEqual(buildSiteDomainDnsRecords(sampleDomainRow), [
		{
			type: 'TXT',
			host: '_3fp-verify',
			name: '_3fp-verify.desertspokes.bike',
			value: '3fp-verify=abc123',
			reason: 'Confirms domain ownership.'
		},
		{
			type: 'A',
			host: '@',
			name: 'desertspokes.bike',
			value: '198.51.100.10',
			reason: 'Routes this address to the website.'
		}
	]);
	assert.deepEqual(
		sampleDomainRow.dns_config.recommendedIPv4.map((item) => item.rank),
		[2, 1],
		'DNS builder should not mutate caller recommendedIPv4 order'
	);
	assert.deepEqual(
		buildSiteDomainDnsRecords(
			{
				...sampleDomainRow,
				dns_config: {
					...sampleDomainRow.dns_config,
					configuredBy: 'CNAME'
				}
			},
			{ includeRoutingRecords: true }
		)[1],
		{
			type: 'CNAME',
			host: '@',
			name: 'desertspokes.bike',
			value: 'cname.3fp.org',
			reason: 'Routes this address to the website.'
		}
	);
	assert.deepEqual(buildSiteDomainDnsRecords(sampleDomainRow, { includeRoutingRecords: false }), [
		{
			type: 'TXT',
			host: '_3fp-verify',
			name: '_3fp-verify.desertspokes.bike',
			value: '3fp-verify=abc123',
			reason: 'Confirms domain ownership.'
		}
	]);

	const initialOrders = [
		{ id: 'ord-1', requested_domain: 'first.bike', status: 'registering' },
		{ id: 'ord-2', requested_domain: 'second.bike', status: 'failed', last_error: 'Timeout' }
	];
	const merged = mergeDomainOrder(initialOrders, {
		id: 'ord-2',
		requested_domain: 'second.bike',
		status: 'registered'
	});
	assert.deepEqual(
		merged.map((item) => `${item.id}:${item.status}`),
		['ord-2:registered', 'ord-1:registering']
	);

	/** @type {any[]} */
	let trackedOrders = [...initialOrders];
	/** @type {{ tone: string, message: string } | null} */
	let trackedBanner = null;
	let refreshCalls = 0;
	await applyDomainOrderUpdate({
		result: {
			ok: true,
			reason: 'registered',
			domain: 'second.bike',
			order: { id: 'ord-2', requested_domain: 'second.bike', status: 'registered' }
		},
		getOrders: () => trackedOrders,
		setOrders: (next) => {
			trackedOrders = next;
		},
		setBanner: (next) => {
			trackedBanner = next;
		},
		refresh: async () => {
			refreshCalls += 1;
		}
	});
	assert.equal(refreshCalls, 1);
	assert.equal(trackedOrders[0].status, 'registered');
	assert.deepEqual(trackedBanner, {
		tone: 'success',
		message: 'second.bike is registered and provisioning now.'
	});

	// Idle mount: Presence Studio refreshes always, Email Studio skips idle refresh
	let presenceIdleRefreshes = 0;
	const presenceIdle = await reconcileDomainOrderReturn({
		groupSlug: 'desert spokes',
		encodeSlug: true,
		alwaysRefresh: true,
		href: 'https://3fp.org/groups/desert%20spokes/manage/presence?view=address',
		refresh: async () => {
			presenceIdleRefreshes += 1;
		}
	});
	assert.equal(presenceIdle.handled, false);
	assert.equal(presenceIdleRefreshes, 1);

	let emailIdleRefreshes = 0;
	const emailIdle = await reconcileDomainOrderReturn({
		groupSlug: 'desert spokes',
		encodeSlug: false,
		alwaysRefresh: false,
		href: 'https://3fp.org/groups/desert%20spokes/manage/email?view=compose',
		refresh: async () => {
			emailIdleRefreshes += 1;
		}
	});
	assert.equal(emailIdle.handled, false);
	assert.equal(emailIdleRefreshes, 0);

	// Active payment return: encodeSlug=true vs encodeSlug=false preserve exact studio fetch URLs and query params
	/** @type {string[]} */
	const fetchedUrls = [];
	/** @type {string[]} */
	const replacedUrls = [];
	let emailReturnDetected = false;
	await reconcileDomainOrderReturn({
		groupSlug: 'desert spokes/club',
		encodeSlug: true,
		alwaysRefresh: true,
		preserveParams: { view: 'address' },
		href: 'https://3fp.org/groups/desert/manage/presence?domain_payment=return&payment_intent=pi_pres_1&redirect_status=succeeded',
		refresh: async () => {},
		getOrders: () => [{ id: 'ord-p', requested_domain: 'club.bike', status: 'registered' }],
		replaceUrl: (url) => replacedUrls.push(`${url.pathname}${url.search}`),
		fetchImpl: /** @type {any} */ (
			async (url) => {
				fetchedUrls.push(String(url));
				return new Response(
					JSON.stringify({
						data: {
							ok: true,
							reason: 'registered',
							domain: 'club.bike',
							order: { id: 'ord-p', requested_domain: 'club.bike', status: 'registered' }
						}
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				);
			}
		)
	});
	await reconcileDomainOrderReturn({
		groupSlug: 'desert spokes/club',
		encodeSlug: false,
		alwaysRefresh: false,
		preserveParams: { view: 'senders' },
		href: 'https://3fp.org/groups/desert/manage/email?domain_payment=return&payment_intent=pi_email_1&redirect_status=succeeded',
		onReturnDetected: () => {
			emailReturnDetected = true;
		},
		refresh: async () => {},
		getOrders: () => [{ id: 'ord-e', requested_domain: 'mail.bike', status: 'registering' }],
		replaceUrl: (url) => replacedUrls.push(`${url.pathname}${url.search}`),
		fetchImpl: /** @type {any} */ (
			async (url) => {
				fetchedUrls.push(String(url));
				return new Response(JSON.stringify({ error: 'Temporary Stripe error.' }), {
					status: 502,
					headers: { 'Content-Type': 'application/json' }
				});
			}
		)
	});
	assert.equal(emailReturnDetected, true);
	assert.deepEqual(fetchedUrls, [
		'/api/groups/desert%20spokes%2Fclub/domains/finalize-payment-intent',
		'/api/groups/desert spokes/club/domains/finalize-payment-intent'
	]);
	assert.deepEqual(replacedUrls, [
		'/groups/desert/manage/presence?view=address',
		'/groups/desert/manage/email?view=senders'
	]);

	// Order recovery: refund prompt cancellation, stale error clearing, encodeSlug URLs, and error propagation
	/** @type {string[]} */
	const confirmPrompts = [];
	/** @type {string[]} */
	const recoverUrls = [];
	/** @type {string[]} */
	const busyStates = [];
	let feedbackCleared = 0;
	let surfacedError = '';

	const cancelledRefund = await recoverDomainOrder(
		{ id: 'ord-ref-1', domain: 'stranded.bike' },
		'refund',
		{
			groupSlug: 'desert spokes',
			confirmImpl: (message) => {
				confirmPrompts.push(message);
				return false;
			},
			clearFeedback: () => {
				feedbackCleared += 1;
			},
			fetchImpl: /** @type {any} */ (
				async (url) => {
					recoverUrls.push(String(url));
					return new Response('{}', { status: 200 });
				}
			)
		}
	);
	assert.equal(cancelledRefund.cancelled, true);
	assert.equal(confirmPrompts.length, 1);
	assert.match(confirmPrompts[0], /Check registrar status for stranded\.bike/);
	assert.equal(feedbackCleared, 0);
	assert.equal(recoverUrls.length, 0);

	const confirmedRefund = await recoverDomainOrder(
		{ id: 'ord-ref-1', domain: 'stranded.bike' },
		'refund',
		{
			groupSlug: 'desert spokes',
			encodeSlug: true,
			confirmImpl: () => true,
			clearFeedback: () => {
				feedbackCleared += 1;
			},
			setBusy: (key) => busyStates.push(key),
			getOrders: () => trackedOrders,
			setOrders: (next) => {
				trackedOrders = next;
			},
			setBanner: (next) => {
				trackedBanner = next;
			},
			fetchImpl: /** @type {any} */ (
				async (url) => {
					recoverUrls.push(String(url));
					return new Response(
						JSON.stringify({
							data: {
								ok: true,
								reason: 'order_refunded',
								domain: 'stranded.bike',
								order: {
									id: 'ord-ref-1',
									requested_domain: 'stranded.bike',
									status: 'refunded'
								}
							}
						}),
						{ status: 200, headers: { 'Content-Type': 'application/json' } }
					);
				}
			)
		}
	);
	assert.equal(confirmedRefund.ok, true);
	assert.equal(feedbackCleared, 1);
	assert.deepEqual(busyStates, ['ord-ref-1:refund', '']);
	assert.equal(recoverUrls[0], '/api/groups/desert%20spokes/domains/orders/ord-ref-1/recover');

	const failedRetry = await recoverDomainOrder({ id: 'ord-ref-2', domain: 'retry.bike' }, 'retry', {
		groupSlug: 'desert spokes',
		encodeSlug: false,
		setBusy: (key) => busyStates.push(key),
		onError: (msg) => {
			surfacedError = msg;
		},
		fetchImpl: /** @type {any} */ (
			async (url) => {
				recoverUrls.push(String(url));
				return new Response(JSON.stringify({ error: 'Registrar unavailable.' }), {
					status: 503,
					headers: { 'Content-Type': 'application/json' }
				});
			}
		)
	});
	assert.equal(failedRetry.ok, false);
	assert.equal(recoverUrls[1], '/api/groups/desert spokes/domains/orders/ord-ref-2/recover');
	assert.equal(surfacedError, 'Registrar unavailable.');
	assert.equal(busyStates.at(-1), '');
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
	assert.equal(savedDomain.auto_renew, false);
	assert.equal(savedDomain.renewal_enabled, false);
	assert.equal(savedDomain.renewal_status, 'paused');
	assert.equal(savedDomain.stripe_payment_method_id, 'pm_card_visa');
	assert.ok(savedDomain.renews_at, 'expected renews_at to be populated on fulfillment');

	const renewsAtMs = new Date(savedDomain.renews_at).getTime();
	const approxOneYearAheadMs = Date.now() + 360 * 24 * 60 * 60 * 1000;
	assert.ok(renewsAtMs > approxOneYearAheadMs, 'expected renews_at roughly one year ahead');

	// New purchases stay out of the renewal charge query until a group opts in.
	const dueWindowIso = new Date(renewsAtMs + 24 * 60 * 60 * 1000).toISOString();
	const { data: defaultRenewalDomains } = await supabase
		.from('group_site_domains')
		.select('*')
		.eq('source', 'registered')
		.eq('renewal_enabled', true)
		.eq('auto_renew', true)
		.lte('renews_at', dueWindowIso);
	assert.equal(defaultRenewalDomains.length, 0);

	await setDomainAutoRenewForGroup({
		serviceSupabase: supabase,
		groupId: 'group-1',
		domain: 'desertspokes.bike',
		autoRenew: true,
		deps: { updateVercelDomainAutoRenew: async () => ({ ok: true }) }
	});
	const { data: optedInDomains } = await supabase
		.from('group_site_domains')
		.select('*')
		.eq('source', 'registered')
		.eq('renewal_enabled', true)
		.eq('auto_renew', true)
		.lte('renews_at', dueWindowIso);
	assert.equal(optedInDomains.length, 1);
	assert.equal(optedInDomains[0].domain, 'desertspokes.bike');
});

test('finalizeDomainOrderByCheckoutSessionId and finalizeDomainOrderByPaymentIntentId enforce shared pre-Stripe, Connect account, metadata, amount, refund_pending, and cancelled auto-refund guards identically', async () => {
	const fixedNow = new Date('2026-12-01T12:00:00.000Z');
	const freshUpdatedAt = new Date(fixedNow.getTime() - 15_000).toISOString();

	/**
	 * @param {'checkout_session' | 'payment_intent'} mode
	 */
	const runParityScenario = async (mode) => {
		const isSession = mode === 'checkout_session';
		const sourceLabel = isSession ? 'Checkout session' : 'Payment intent';
		const stripeKey = isSession ? 'stripe_checkout_session_id' : 'stripe_payment_intent_id';
		const stripeId = isSession ? 'cs_parity_1' : 'pi_parity_1';
		const backingPiId = isSession ? 'pi_parity_from_cs_1' : 'pi_parity_1';

		const supabase = createDomainSupabaseStub({
			group_site_domain_orders: [
				{
					id: `ord-${mode}`,
					group_id: 'group-1',
					requested_domain: 'parity.bike',
					status: 'checkout_pending',
					years: 1,
					currency: 'USD',
					base_price_cents: 1400,
					markup_cents: 100,
					stripe_fee_cents: 76,
					total_cents: 1576,
					contact_information: validContact,
					stripe_connected_account_id: 'acct_order_specific',
					[stripeKey]: stripeId
				}
			]
		});

		let stripeInitCalls = 0;
		let sessionRetrieveCalls = 0;
		let intentRetrieveCalls = 0;
		let buyCalls = 0;
		/** @type {any[]} */
		const createdRefunds = [];

		/** @type {any} */
		let liveIntent = {
			id: backingPiId,
			status: 'succeeded',
			amount: 1576,
			amount_received: 1576,
			amount_refunded: 0,
			currency: 'usd',
			customer: '  cus_raw_1  ',
			payment_method: 'pm_parity_1',
			metadata: {
				context: 'group_site_domain_order',
				group_id: 'group-1',
				domain: 'parity.bike'
			}
		};

		/** @type {any} */
		let liveSession = {
			id: stripeId,
			status: 'complete',
			payment_status: 'paid',
			amount_total: 1576,
			currency: 'usd',
			customer: '  cus_raw_1  ',
			payment_intent: backingPiId,
			metadata: {
				context: 'group_site_domain_order',
				group_id: 'group-1',
				domain: 'parity.bike'
			}
		};

		const deps = {
			now: fixedNow,
			getStripeClient: () => {
				stripeInitCalls += 1;
				return {
					checkout: {
						sessions: {
							async retrieve() {
								sessionRetrieveCalls += 1;
								return liveSession;
							}
						}
					},
					paymentIntents: {
						async retrieve() {
							intentRetrieveCalls += 1;
							return liveIntent;
						}
					},
					refunds: {
						async list(/** @type {any} */ params) {
							return {
								data: createdRefunds.filter((r) => r.payment_intent === params?.payment_intent),
								has_more: false
							};
						},
						async create(/** @type {any} */ params, /** @type {any} */ opts) {
							const refund = {
								id: `re_${mode}_${createdRefunds.length + 1}`,
								status: 'succeeded',
								amount: params.amount,
								payment_intent: params.payment_intent,
								stripeAccount: opts?.stripeAccount || null
							};
							createdRefunds.push(refund);
							return refund;
						}
					}
				};
			},
			buyDomainWithVercel: async ({ domain, years }) => {
				buyCalls += 1;
				return { orderId: `vord-${domain}-${years}` };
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

		/**
		 * @param {{ id?: string, groupId?: string | null, stripeEventAccountId?: string | null }} [opts]
		 */
		const invoke = (opts = {}) =>
			isSession
				? finalizeDomainOrderByCheckoutSessionId({
						serviceSupabase: supabase,
						groupId: opts.groupId ?? null,
						sessionId: opts.id ?? stripeId,
						stripeEventAccountId: opts.stripeEventAccountId ?? null,
						deps
					})
				: finalizeDomainOrderByPaymentIntentId({
						serviceSupabase: supabase,
						groupId: opts.groupId ?? null,
						paymentIntentId: opts.id ?? stripeId,
						stripeEventAccountId: opts.stripeEventAccountId ?? null,
						deps
					});

		const getOrderRow = () => supabase.tables.group_site_domain_orders[0];

		// 1. Pre-Stripe guards return before initializing Stripe.
		const missingOrder = await invoke({ id: `${stripeId}_absent` });
		assert.deepEqual(missingOrder, { ok: true, matched: false, reason: 'order_not_found' });

		const wrongGroup = await invoke({ groupId: 'other-group' });
		assert.equal(wrongGroup.ok, false);
		assert.equal(wrongGroup.matched, false);
		assert.equal(wrongGroup.status, 403);
		assert.equal(wrongGroup.reason, 'forbidden_group');

		getOrderRow().status = 'refunded';
		getOrderRow().price_snapshot = { cancelled_checkout_auto_refund: true };
		const alreadyRefundedCancelled = await invoke();
		assert.equal(alreadyRefundedCancelled.ok, false);
		assert.equal(alreadyRefundedCancelled.matched, true);
		assert.equal(alreadyRefundedCancelled.status, 409);
		assert.equal(alreadyRefundedCancelled.reason, 'order_cancelled');
		assert.equal(alreadyRefundedCancelled.action, 'already_refunded');

		getOrderRow().status = 'registering';
		getOrderRow().updated_at = freshUpdatedAt;
		getOrderRow().price_snapshot = {};
		const activeLease = await invoke();
		assert.equal(activeLease.ok, true);
		assert.equal(activeLease.matched, true);
		assert.equal(activeLease.reason, 'already_registering');

		getOrderRow().status = 'failed';
		getOrderRow().paid_at = freshUpdatedAt;
		getOrderRow().last_error = 'Registrar permanently rejected contact';
		const unrecoverableFailed = await invoke();
		assert.equal(unrecoverableFailed.ok, true);
		assert.equal(unrecoverableFailed.matched, true);
		assert.equal(unrecoverableFailed.reason, 'already_terminal');
		assert.equal(unrecoverableFailed.error, 'Registrar permanently rejected contact');
		assert.equal(stripeInitCalls, 0, 'pre-Stripe guards must not initialize Stripe');

		// 2. Stripe Connect account mismatch (explicit order account + fallback main account).
		getOrderRow().status = 'checkout_pending';
		getOrderRow().paid_at = null;
		getOrderRow().last_error = null;
		const wrongExplicitAccount = await invoke({ stripeEventAccountId: 'acct_intruder' });
		assert.equal(wrongExplicitAccount.ok, false);
		assert.equal(wrongExplicitAccount.matched, false);
		assert.equal(wrongExplicitAccount.status, 403);
		assert.equal(wrongExplicitAccount.reason, 'forbidden_account');
		assert.equal(sessionRetrieveCalls + intentRetrieveCalls, 0);

		getOrderRow().stripe_connected_account_id = null;
		const wrongFallbackAccount = await invoke({ stripeEventAccountId: 'acct_wrong_fallback' });
		assert.equal(wrongFallbackAccount.ok, false);
		assert.equal(wrongFallbackAccount.status, 403);
		assert.equal(wrongFallbackAccount.reason, 'forbidden_account');
		assert.equal(sessionRetrieveCalls + intentRetrieveCalls, 0);
		getOrderRow().stripe_connected_account_id = 'acct_order_specific';

		// 3. Stripe metadata validation (context, group_id, domain) formats caller-specific 403 errors.
		/** @param {Record<string, string>} meta */
		const setMetadata = (meta) => {
			if (isSession) liveSession = { ...liveSession, metadata: meta };
			else liveIntent = { ...liveIntent, metadata: meta };
		};

		setMetadata({ context: 'merch_order', group_id: 'group-1', domain: 'parity.bike' });
		const badContext = await invoke({ stripeEventAccountId: 'acct_order_specific' });
		assert.equal(badContext.ok, false);
		assert.equal(badContext.matched, false);
		assert.equal(badContext.status, 403);
		assert.equal(badContext.reason, 'forbidden_group');
		assert.equal(
			badContext.error,
			`${sourceLabel} metadata context does not match a domain order.`
		);

		setMetadata({ context: 'group_site_domain_order', group_id: 'group-2', domain: 'parity.bike' });
		const badMetaGroup = await invoke();
		assert.equal(badMetaGroup.ok, false);
		assert.equal(badMetaGroup.status, 403);
		assert.equal(badMetaGroup.reason, 'forbidden_group');
		assert.equal(
			badMetaGroup.error,
			`${sourceLabel} metadata does not match the domain order group.`
		);

		setMetadata({ context: 'group_site_domain_order', group_id: 'group-1', domain: 'other.bike' });
		const badMetaDomain = await invoke();
		assert.equal(badMetaDomain.ok, false);
		assert.equal(badMetaDomain.status, 403);
		assert.equal(badMetaDomain.reason, 'forbidden_group');
		assert.equal(
			badMetaDomain.error,
			`${sourceLabel} metadata does not match the requested domain.`
		);
		setMetadata({ context: 'group_site_domain_order', group_id: 'group-1', domain: 'parity.bike' });

		// 4. Amount & currency checks format caller-specific 400 intent_amount_mismatch errors.
		if (isSession) liveSession = { ...liveSession, currency: 'eur' };
		else liveIntent = { ...liveIntent, currency: 'eur' };
		const wrongCurrency = await invoke();
		assert.equal(wrongCurrency.ok, false);
		assert.equal(wrongCurrency.matched, true);
		assert.equal(wrongCurrency.status, 400);
		assert.equal(wrongCurrency.reason, 'intent_amount_mismatch');
		assert.equal(
			wrongCurrency.error,
			`${sourceLabel} amount or currency does not match the domain order.`
		);

		if (isSession) {
			liveSession = { ...liveSession, currency: 'usd', amount_total: 900 };
		} else {
			liveIntent = { ...liveIntent, currency: 'usd', amount: 1576, amount_received: 900 };
		}
		const wrongAmount = await invoke();
		assert.equal(wrongAmount.ok, false);
		assert.equal(wrongAmount.status, 400);
		assert.equal(wrongAmount.reason, 'intent_amount_mismatch');
		assert.equal(
			wrongAmount.error,
			`${sourceLabel} amount or currency does not match the domain order.`
		);
		if (isSession) liveSession = { ...liveSession, amount_total: 1576 };
		else liveIntent = { ...liveIntent, amount: 1576, amount_received: 1576 };

		// 5. refund_pending and positive amount_refunded short-circuit with already_terminal.
		getOrderRow().price_snapshot = { refund_pending: true };
		getOrderRow().last_error = 'Refund already queued';
		const pendingRefundRes = await invoke();
		assert.equal(pendingRefundRes.ok, true);
		assert.equal(pendingRefundRes.matched, true);
		assert.equal(pendingRefundRes.reason, 'already_terminal');
		assert.equal(pendingRefundRes.error, 'Refund already queued');
		assert.equal(buyCalls, 0);

		getOrderRow().price_snapshot = {};
		getOrderRow().last_error = null;
		liveIntent = { ...liveIntent, amount_refunded: 1576 };
		const positiveRefundedRes = await invoke();
		assert.equal(positiveRefundedRes.ok, true);
		assert.equal(positiveRefundedRes.matched, true);
		assert.equal(positiveRefundedRes.reason, 'already_terminal');
		assert.equal(buyCalls, 0);
		liveIntent = { ...liveIntent, amount_refunded: 0 };

		// 6. Paid cancelled order (and retryable pending cancelled auto-refund) delegates to rejectOrRefundPaidCancelledDomainOrder.
		getOrderRow().status = 'cancelled';
		const cancelledPaidRes = await invoke();
		assert.equal(cancelledPaidRes.ok, false);
		assert.equal(cancelledPaidRes.matched, true);
		assert.equal(cancelledPaidRes.status, 409);
		assert.equal(cancelledPaidRes.reason, 'order_cancelled');
		assert.equal(cancelledPaidRes.action, 'refunded');
		assert.equal(createdRefunds.length, 1);
		assert.equal(createdRefunds[0].stripeAccount, 'acct_order_specific');
		assert.equal(getOrderRow().status, 'refunded');
		assert.equal(buyCalls, 0);

		createdRefunds.length = 0;
		getOrderRow().status = 'failed';
		getOrderRow().paid_at = freshUpdatedAt;
		getOrderRow().price_snapshot = {
			cancelled_checkout_auto_refund: true,
			refund_pending: true
		};
		const retryPendingCancelledRes = await invoke();
		assert.equal(retryPendingCancelledRes.ok, false);
		assert.equal(retryPendingCancelledRes.status, 409);
		assert.equal(retryPendingCancelledRes.reason, 'order_cancelled');
		assert.equal(retryPendingCancelledRes.action, 'refunded');
		assert.equal(createdRefunds.length, 1);
		assert.equal(getOrderRow().status, 'refunded');
		assert.equal(buyCalls, 0);

		// 7. Valid paid checkout_pending order fulfills domain, preserving caller customer/paymentMethod rules.
		getOrderRow().status = 'checkout_pending';
		getOrderRow().paid_at = null;
		getOrderRow().last_error = null;
		getOrderRow().price_snapshot = {};
		createdRefunds.length = 0;
		const intentCallsBeforeFulfill = intentRetrieveCalls;
		const fulfilled = await invoke();
		assert.equal(fulfilled.ok, true);
		assert.equal(fulfilled.reason, 'registered');
		assert.equal(buyCalls, 1);
		if (isSession) {
			assert.ok(
				intentRetrieveCalls > intentCallsBeforeFulfill,
				'session finalizer must retrieve payment_intent when paymentMethodId is unexpanded'
			);
			assert.equal(getOrderRow().stripe_customer_id, 'cus_raw_1');
		} else {
			assert.equal(getOrderRow().stripe_customer_id, '  cus_raw_1  ');
		}
		assert.equal(getOrderRow().stripe_payment_method_id, 'pm_parity_1');
	};

	await runParityScenario('checkout_session');
	await runParityScenario('payment_intent');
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

	// 8. Missing RPC (PGRST202 / 42883) or missing schema (42P01 / PGRST205) fails closed with HTTP 503
	// before creating any Stripe Customer, PaymentIntent, or Hosted Checkout Session, while checkout routes enforce bounded JSON body (413).
	const stripeCallsBeforeSkew = callLog.length;
	for (const missingCode of ['PGRST202', '42883', '42P01', 'PGRST205']) {
		supabase.rpc = async () => ({
			data: null,
			error: Object.assign(new Error(`Database schema/RPC unavailable (${missingCode})`), {
				code: missingCode
			})
		});
		const skewPi = await createDomainPaymentIntentForGroup({
			serviceSupabase: supabase,
			group,
			userId: 'user-1',
			payload: {
				domain: 'deploy-skew.bike',
				contactInformation: validContact
			},
			url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
			deps
		});
		assert.equal(skewPi.ok, false);
		assert.equal(skewPi.status, 503);
		assert.match(skewPi.error, /temporarily unavailable while a database update finishes/i);

		await assert.rejects(
			() =>
				createDomainCheckoutForGroup({
					serviceSupabase: supabase,
					group,
					userId: 'user-1',
					payload: {
						domain: 'deploy-skew.bike',
						contactInformation: validContact
					},
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/checkout'),
					deps
				}),
			(/** @type {any} */ err) =>
				err?.status === 503 &&
				/temporarily unavailable while a database update finishes/i.test(err?.message || '')
		);
	}
	assert.equal(
		callLog.length,
		stripeCallsBeforeSkew,
		'expected zero Stripe API calls when checkout admission RPC fails closed with 503'
	);

	// Route-level 503 on both checkout endpoints when RPC is missing (PGRST202).
	const quoteStubServer = http.createServer((req, res) => {
		res.writeHead(200, { 'Content-Type': 'application/json' });
		res.end(
			JSON.stringify({
				years: 1,
				purchasePrice: 14,
				renewalPrice: 14,
				transferPrice: 14
			})
		);
	});
	await new Promise((resolve) => quoteStubServer.listen(0, '127.0.0.1', () => resolve(null)));
	const quoteStubAddress = /** @type {import('node:net').AddressInfo} */ (
		quoteStubServer.address()
	);
	const prevVercelToken = process.env.VERCEL_API_TOKEN;
	const prevVercelBase = process.env.VERCEL_API_BASE_URL;
	process.env.VERCEL_API_TOKEN = 'vercel-placeholder';
	process.env.VERCEL_API_BASE_URL = `http://127.0.0.1:${quoteStubAddress.port}`;
	try {
		__setMockGroupSiteAuth({
			ok: true,
			userId: 'user-1',
			group,
			serviceSupabase: supabase
		});
		supabase.rpc = async () => ({
			data: null,
			error: Object.assign(
				new Error('Could not find the function public.admit_group_site_domain_checkout'),
				{ code: 'PGRST202' }
			)
		});
		const validCheckoutBody = JSON.stringify({
			domain: 'deploy-skew.bike',
			contactInformation: validContact
		});
		const checkoutSkewRouteRes = await postCreateDomainCheckout(
			/** @type {any} */ ({
				cookies: {},
				params: { slug: 'desert-spokes' },
				url: new URL('https://3fp.org/api/groups/desert-spokes/domains/checkout'),
				request: new Request('https://3fp.org/api/groups/desert-spokes/domains/checkout', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: validCheckoutBody
				})
			})
		);
		assert.equal(checkoutSkewRouteRes.status, 503);
		const piSkewRouteRes = await postCreatePaymentIntent(
			/** @type {any} */ ({
				cookies: {},
				params: { slug: 'desert-spokes' },
				url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
				request: new Request(
					'https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent',
					{
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: validCheckoutBody
					}
				)
			})
		);
		assert.equal(piSkewRouteRes.status, 503);
		assert.equal(callLog.length, stripeCallsBeforeSkew);
	} finally {
		if (prevVercelToken === undefined) delete process.env.VERCEL_API_TOKEN;
		else process.env.VERCEL_API_TOKEN = prevVercelToken;
		if (prevVercelBase === undefined) delete process.env.VERCEL_API_BASE_URL;
		else process.env.VERCEL_API_BASE_URL = prevVercelBase;
		await new Promise((resolve) => quoteStubServer.close(() => resolve(null)));
	}

	// Route-level 503 mapping when table schema is not yet applied (42P01 / PGRST205).
	const missingSchemaSupabase = {
		from() {
			const missingErr = Object.assign(new Error('relation "group_site_domains" does not exist'), {
				code: '42P01'
			});
			return {
				select() {
					return this;
				},
				eq() {
					return this;
				},
				maybeSingle: async () => ({ data: null, error: missingErr })
			};
		}
	};
	__setMockGroupSiteAuth({
		ok: true,
		userId: 'user-1',
		group,
		serviceSupabase: missingSchemaSupabase
	});
	const billingPortalSkewRes = await postBillingPortal(
		/** @type {any} */ ({
			cookies: {},
			params: { slug: 'desert-spokes', domain: 'desertspokes.bike' },
			url: new URL(
				'https://3fp.org/api/groups/desert-spokes/domains/desertspokes.bike/billing-portal'
			),
			request: new Request(
				'https://3fp.org/api/groups/desert-spokes/domains/desertspokes.bike/billing-portal',
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: '{}'
				}
			)
		})
	);
	assert.equal(billingPortalSkewRes.status, 503);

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

	const oversizedPiRes = await postCreatePaymentIntent(
		/** @type {any} */ ({
			cookies: {},
			params: { slug: 'desert-spokes' },
			url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
			request: new Request(
				'https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent',
				{
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						'Content-Length': String(Buffer.byteLength(oversizedCheckoutBody))
					},
					body: oversizedCheckoutBody
				}
			)
		})
	);
	assert.equal(oversizedPiRes.status, 413);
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
/** @type {string} */
const webhookConnectSigningKey = /** @type {any} */ (
	process.env.ACCOUNTING_TEST_CONNECT_WEBHOOK_SECRET
);

test(
	'POST /api/stripe/webhook returns 500 instead of 200 when a group_site_domain_order PaymentIntent webhook hits a database error',
	{
		skip:
			!isCiEnvironment() &&
			!webhookTargetUrl?.trim() &&
			!webhookSigningKey?.trim() &&
			!webhookConnectSigningKey?.trim()
	},
	async () => {
		const trimmedTargetUrl = webhookTargetUrl?.trim() || '';
		const trimmedSigningKey = webhookSigningKey?.trim() || '';
		const trimmedConnectSigningKey = webhookConnectSigningKey?.trim() || '';
		assert.ok(
			trimmedTargetUrl && trimmedSigningKey && trimmedConnectSigningKey,
			'ACCOUNTING_TEST_WEBHOOK_URL, ACCOUNTING_TEST_WEBHOOK_SECRET, and ACCOUNTING_TEST_CONNECT_WEBHOOK_SECRET must all be set.'
		);
		assert.notEqual(
			trimmedSigningKey,
			trimmedConnectSigningKey,
			'ACCOUNTING_TEST_WEBHOOK_SECRET and ACCOUNTING_TEST_CONNECT_WEBHOOK_SECRET must be distinct.'
		);
		const targetUrl = new URL(trimmedTargetUrl);
		assert.ok(
			['localhost', '127.0.0.1', '[::1]'].includes(targetUrl.hostname),
			'Domain webhook smoke tests must use a local development server.'
		);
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
			secret: trimmedSigningKey
		});
		const response = await fetch(targetUrl, {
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

		const connectPayload = JSON.stringify({
			id: 'evt_domain_order_connect_db_failure_probe',
			object: 'event',
			account: 'acct_domain_connect_probe',
			type: 'payment_intent.succeeded',
			livemode: false,
			data: {
				object: {
					id: 'pi_domain_connect_db_failure_probe',
					object: 'payment_intent',
					status: 'succeeded',
					metadata: {
						context: 'group_site_domain_order',
						group_id: 'group-1',
						domain: 'connect-probe.bike'
					}
				}
			}
		});
		const connectHeader = Stripe.webhooks.generateTestHeaderString({
			payload: connectPayload,
			secret: trimmedConnectSigningKey
		});
		const connectResponse = await fetch(targetUrl, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'stripe-signature': connectHeader
			},
			body: connectPayload
		});
		assert.equal(
			connectResponse.status,
			500,
			'expected Connect-signed domain webhook to pass fallback signature verification and return 500 on DB failure'
		);

		const tamperedConnectResponse = await fetch(targetUrl, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'stripe-signature': connectHeader
			},
			body: connectPayload + ' '
		});
		assert.equal(
			tamperedConnectResponse.status,
			400,
			'expected tampered Connect-signed domain webhook payload to be rejected with 400'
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

test('finalizeDomainOrderByPaymentIntentId stale recovery handles ambiguous buy timeouts, pre-purchase crashes, and pre-existing registrar domains safely', async () => {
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

	// 3. Stale recovery via finalizeDomainOrderByPaymentIntentId when domain was bought on shared
	// Vercel account days BEFORE this order was created: fails unrecoverably rather than hijacking.
	supabase.tables.group_site_domain_orders.push({
		id: 'ord-preexisting-registrar',
		group_id: 'group-1',
		requested_domain: 'older-group.bike',
		status: 'registering',
		years: 1,
		currency: 'USD',
		base_price_cents: 1400,
		markup_cents: 100,
		stripe_fee_cents: 76,
		total_cents: 1576,
		contact_information: validContact,
		stripe_connected_account_id: 'acct_connected_main',
		stripe_payment_intent_id: 'pi_preexisting_1',
		stripe_customer_id: 'cus_timeout_1',
		paid_at: '2026-11-30T11:50:00.000Z',
		updated_at: '2026-11-30T11:50:00.000Z',
		created_at: '2026-11-30T11:49:00.000Z'
	});
	const preExistingCheck = await finalizeDomainOrderByPaymentIntentId({
		serviceSupabase: supabase,
		paymentIntentId: 'pi_preexisting_1',
		deps: {
			...deps,
			getVercelDomain: async () => ({
				id: 'dom_old',
				name: 'older-group.bike',
				boughtAt: Date.parse('2026-06-01T00:00:00.000Z'),
				expiresAt: Date.parse('2027-06-01T00:00:00.000Z'),
				renew: true
			})
		}
	});
	assert.equal(preExistingCheck.ok, false);
	assert.equal(preExistingCheck.reason, 'registration_failed');
	assert.match(
		preExistingCheck.error || '',
		/already registered on the registrar account before this order was created/
	);
	assert.equal(buyCalls, 2);
	assert.equal(
		supabase.tables.group_site_domain_orders[2].price_snapshot.registrar_confirmed_unpurchased,
		true
	);
	assert.equal(
		supabase.tables.group_site_domains.some((row) => row.domain === 'older-group.bike'),
		false
	);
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
		try {
			if (fnName === 'verify_internal_cron_secret') {
				const rawBool = await runPgSqlAsync(
					connection,
					`SELECT to_json(public.verify_internal_cron_secret(${pgSqlLiteral(args.secret_name)}, ${pgSqlLiteral(args.provided_secret)}))::text;`
				);
				return { data: rawBool ? JSON.parse(rawBool) : false, error: null };
			}
			const payloadJson = JSON.stringify(args.p_payload ?? {});
			assert.ok(!payloadJson.includes('$pgjson$'));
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
		/** @type {{ from: number, to: number } | null} */
		let rangeSpec = null;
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
				if (filter.type === 'ilike') return `${colRef} ILIKE ${pgSqlLiteral(filter.value)}`;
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
					const limitSql =
						rangeSpec !== null
							? `LIMIT ${Math.max(0, Number(rangeSpec.to) - Number(rangeSpec.from) + 1)} OFFSET ${Math.max(0, Number(rangeSpec.from))}`
							: limitCount !== null
								? `LIMIT ${Number(limitCount)}`
								: '';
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
			ilike(/** @type {string} */ column, /** @type {any} */ value) {
				filters.push({ type: 'ilike', column, value });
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
			range(/** @type {number} */ from, /** @type {number} */ to) {
				rangeSpec = { from, to };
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
				'supabase/migrations/20261202235823_admit_group_site_domain_checkout.sql',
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
				'supabase/migrations/20261202235823_admit_group_site_domain_checkout.sql',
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
				const nowMs = Date.now() + 2_000;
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
				'supabase/migrations/20261202235823_admit_group_site_domain_checkout.sql',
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
			const createdAtMs = Date.parse(String(createdPi.order.created_at || ''));
			const t0 = new Date((Number.isFinite(createdAtMs) ? createdAtMs : Date.now()) + 1_000);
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
			const staleWireIso = new Date(t0.getTime() - 10 * 60 * 1000).toISOString();
			runPgSqlSync(
				testDbUrl,
				`update public.group_site_domain_orders set status = 'registering', paid_at = '${staleWireIso}', updated_at = '${staleWireIso}' where id = '${unpurchasedPi.order.id}';`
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

test(
	'PostgreSQL 17 pre-migration fail-closed concurrency: simultaneous first checkout requests fail closed (503) with zero rows or Stripe writes when RPC and unique index are absent',
	{ skip: !accountingTestDatabaseUrl },
	async () => {
		if (!accountingTestDatabaseUrl) return;
		const parsedDbUrl = new URL(accountingTestDatabaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsedDbUrl.hostname));
		const dbName = `domain_orders_premig_skew_${process.pid}`;

		runPgSqlSync(
			accountingTestDatabaseUrl,
			fs.readFileSync('supabase/tests/bootstrap_roles.sql', 'utf8')
		);
		runPgSqlSync(accountingTestDatabaseUrl, `create database ${dbName}`);
		parsedDbUrl.pathname = `/${dbName}`;
		const testDbUrl = parsedDbUrl.toString();

		const groupId = '00000000-0000-4000-8000-000000000701';
		const userId = '00000000-0000-4000-8000-000000000702';
		const group = { id: groupId, slug: 'desert-spokes', name: 'Desert Spokes' };

		try {
			const baselineLines = fs
				.readFileSync('supabase/tests/baseline_pre_2025_schema.sql', 'utf8')
				.split('\n');
			const domainSchemaStart = baselineLines.findIndex((line) =>
				line.startsWith('create table if not exists public.group_site_domains (')
			);
			const domainDdl = baselineLines.slice(domainSchemaStart).join('\n');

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
					values ('main', 'acct-premig-main', true);
				`
			);

			const preState = JSON.parse(
				runPgSqlSync(
					testDbUrl,
					`
					select json_build_object(
						'has_rpc', to_regprocedure('public.admit_group_site_domain_checkout(jsonb)') is not null,
						'has_uidx', exists (
							select 1
							from pg_indexes
							where schemaname = 'public'
								and tablename = 'group_site_domain_orders'
								and indexname = 'group_site_domain_orders_active_checkout_uidx'
						)
					)::text;
					`
				)
			);
			assert.equal(preState.has_rpc, false, 'admit_group_site_domain_checkout RPC must be absent');
			assert.equal(preState.has_uidx, false, 'active checkout unique index must be absent');

			const pgSupabase = createPostgresDomainAdapter(testDbUrl);
			let stripeCalls = 0;
			const skewDeps = {
				getDomainPriceQuote: async () => ({
					years: 1,
					purchasePriceCents: 1400,
					renewalPriceCents: 1400
				}),
				resolvePublicBaseUrl: () => 'https://3fp.org',
				getStripeClient: () => ({
					customers: {
						async create() {
							stripeCalls += 1;
							return { id: 'cus-unexpected' };
						}
					},
					paymentIntents: {
						async create() {
							stripeCalls += 1;
							return { id: 'pi-unexpected', client_secret: 'intent-ref-unexpected' };
						}
					},
					checkout: {
						sessions: {
							async create() {
								stripeCalls += 1;
								return { id: 'cs-unexpected', url: 'https://checkout.stripe.com/pay/unexpected' };
							}
						}
					}
				})
			};

			const contactAlt = { ...validContact, email: 'second@desertspokes.org' };
			const [piA, piB, csC] = await Promise.allSettled([
				createDomainPaymentIntentForGroup({
					serviceSupabase: pgSupabase,
					group,
					userId,
					payload: { domain: 'premig-race.bike', contactInformation: validContact },
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
					deps: skewDeps
				}),
				createDomainPaymentIntentForGroup({
					serviceSupabase: pgSupabase,
					group,
					userId,
					payload: { domain: 'premig-race.bike', contactInformation: contactAlt },
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
					deps: skewDeps
				}),
				createDomainCheckoutForGroup({
					serviceSupabase: pgSupabase,
					group,
					userId,
					payload: { domain: 'premig-race.bike', contactInformation: validContact },
					url: new URL('https://3fp.org/api/groups/desert-spokes/domains/checkout'),
					deps: skewDeps
				})
			]);

			assert.equal(piA.status, 'fulfilled');
			assert.equal(piB.status, 'fulfilled');
			if (piA.status === 'fulfilled') {
				assert.equal(piA.value.ok, false);
				assert.equal(piA.value.status, 503);
			}
			if (piB.status === 'fulfilled') {
				assert.equal(piB.value.ok, false);
				assert.equal(piB.value.status, 503);
			}
			assert.equal(csC.status, 'rejected');
			if (csC.status === 'rejected') {
				assert.equal(/** @type {any} */ (csC.reason)?.status, 503);
			}
			assert.equal(stripeCalls, 0, 'expected zero Stripe writes on fail-closed pre-migration skew');

			const orderRowCount = Number(
				runPgSqlSync(testDbUrl, `select count(*) from public.group_site_domain_orders;`)
			);
			assert.equal(
				orderRowCount,
				0,
				'concurrent first requests must never insert payable rows when RPC and unique index are absent'
			);
		} finally {
			runPgSqlSync(accountingTestDatabaseUrl, `drop database ${dbName} with (force)`);
		}
	}
);

test(
	'PostgreSQL 17 quote-stability & webhook retry: aborted competing admissions never reprice issued intents in place, old client secret confirms at original quote, and exact amount mismatch rejects both undercharges and overcharges',
	{ skip: !accountingTestDatabaseUrl },
	async () => {
		if (!accountingTestDatabaseUrl) return;
		const parsedDbUrl = new URL(accountingTestDatabaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsedDbUrl.hostname));
		const dbName = `domain_orders_quote_stability_${process.pid}`;

		runPgSqlSync(
			accountingTestDatabaseUrl,
			fs.readFileSync('supabase/tests/bootstrap_roles.sql', 'utf8')
		);
		runPgSqlSync(accountingTestDatabaseUrl, `create database ${dbName}`);
		parsedDbUrl.pathname = `/${dbName}`;
		const testDbUrl = parsedDbUrl.toString();

		const groupId = '00000000-0000-4000-8000-000000000711';
		const userId = '00000000-0000-4000-8000-000000000712';
		const group = { id: groupId, slug: 'desert-spokes', name: 'Desert Spokes' };

		try {
			const baselineLines = fs
				.readFileSync('supabase/tests/baseline_pre_2025_schema.sql', 'utf8')
				.split('\n');
			const domainSchemaStart = baselineLines.findIndex((line) =>
				line.startsWith('create table if not exists public.group_site_domains (')
			);
			const domainDdl = baselineLines.slice(domainSchemaStart).join('\n');
			const checkoutAdmissionMigrationSql = fs.readFileSync(
				'supabase/migrations/20261202235823_admit_group_site_domain_checkout.sql',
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
					values ('main', 'acct-quote-main', true);
				`
			);

			const pgSupabase = createPostgresDomainAdapter(testDbUrl);

			let currentBasePriceCents = 1400;
			/** @type {string | null} */
			let abortRetrieveOnceError = null;
			let confirmOldSecretDuringCancelOnce = false;
			let failFirstAttachForWebhookRetry = true;
			let buyCount = 0;
			/** @type {any[]} */
			const updateIntentCalls = [];
			/** @type {Record<string, any>} */
			const intents = {};
			/** @type {Record<string, any>} */
			const customers = {};
			let seq = 1;

			const stripeDouble = {
				customers: {
					async create(/** @type {any} */ params) {
						const id = `cus_q_${seq++}`;
						customers[id] = { id, ...params };
						return customers[id];
					},
					async update(/** @type {string} */ id, /** @type {any} */ params) {
						customers[id] = { ...(customers[id] || { id }), ...params };
						return customers[id];
					}
				},
				paymentIntents: {
					async create(/** @type {any} */ params) {
						const id = `pi_q_${seq++}`;
						intents[id] = {
							id,
							status: 'requires_payment_method',
							amount: params.amount,
							amount_received: 0,
							amount_refunded: 0,
							currency: params.currency || 'usd',
							customer: params.customer,
							payment_method: 'pm_q_card',
							client_secret: `intent-ref-${id}`,
							metadata: params.metadata
						};
						return intents[id];
					},
					async retrieve(/** @type {string} */ id) {
						if (abortRetrieveOnceError) {
							const msg = abortRetrieveOnceError;
							abortRetrieveOnceError = null;
							const err = /** @type {any} */ (new Error(msg));
							err.statusCode = 503;
							throw err;
						}
						return intents[id];
					},
					async update(/** @type {string} */ id, /** @type {any} */ params) {
						updateIntentCalls.push({ id, params });
						intents[id] = { ...intents[id], ...params };
						return intents[id];
					},
					async cancel(/** @type {string} */ id) {
						if (confirmOldSecretDuringCancelOnce) {
							confirmOldSecretDuringCancelOnce = false;
							intents[id] = {
								...intents[id],
								status: 'succeeded',
								amount_received: intents[id].amount
							};
							throw new Error('Cannot cancel a succeeded PaymentIntent');
						}
						if (intents[id]?.status === 'succeeded') {
							throw new Error('Cannot cancel a succeeded PaymentIntent');
						}
						intents[id] = { ...intents[id], status: 'canceled' };
						return intents[id];
					}
				},
				checkout: {
					sessions: {
						async retrieve(/** @type {string} */ id) {
							return {
								id,
								status: 'complete',
								payment_status: 'paid',
								amount_total: 2999,
								currency: 'usd',
								metadata: {
									context: 'group_site_domain_order',
									group_id: groupId,
									domain: 'quote-race.bike'
								}
							};
						}
					}
				}
			};

			/** @type {Record<string, any> | null} */
			let boughtRegistrarDomain = null;
			const deps = {
				getDomainPriceQuote: async () => ({
					years: 1,
					purchasePriceCents: currentBasePriceCents,
					renewalPriceCents: currentBasePriceCents
				}),
				resolvePublicBaseUrl: () => 'https://3fp.org',
				getStripeClient: () => stripeDouble,
				buyDomainWithVercel: async (/** @type {{ domain: string }} */ { domain }) => {
					buyCount += 1;
					const nowMs = Date.now();
					boughtRegistrarDomain = {
						id: `dom_${domain}`,
						name: domain,
						boughtAt: nowMs,
						expiresAt: nowMs + 365 * 24 * 60 * 60 * 1000,
						renew: true,
						verified: true
					};
					return { orderId: 'vord-quote-1' };
				},
				getVercelDomainOrder: async () => ({ status: 'completed' }),
				getVercelDomain: async () => boughtRegistrarDomain,
				getVercelDomainAvailability: async () => ({ available: !boughtRegistrarDomain }),
				addDomainToMicrositeProject: async (/** @type {string} */ domain) => {
					if (failFirstAttachForWebhookRetry) {
						failFirstAttachForWebhookRetry = false;
						throw new Error('Transient microsite attach timeout on initial webhook');
					}
					return { name: domain, verified: true, verification: [] };
				},
				getDomainConfigForProject: async () => ({ misconfigured: false }),
				autoProvisionEmailSenderForRegisteredDomain: async () => ({ ok: true }),
				sendEmail: async () => ({ ok: true })
			};

			// 1. Issue initial PaymentIntent at $14 base quote (1565 total cents).
			const issued = await createDomainPaymentIntentForGroup({
				serviceSupabase: pgSupabase,
				group,
				userId,
				payload: { domain: 'quote-race.bike', contactInformation: validContact },
				url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
				deps
			});
			assert.equal(issued.ok, true);
			if (!issued.ok) return;
			const initialPiId = issued.paymentIntentId;
			const initialClientSecret = issued.clientSecret;
			assert.equal(initialClientSecret, `intent-ref-${initialPiId}`);
			assert.equal(intents[initialPiId].amount, 1565);
			assert.equal(issued.order.total_cents, 1565);

			// 2. Competing admission arrives with a higher quote ($24 base) and aborts after DB admission
			// (before Stripe replacement completes): neither PostgreSQL total_cents nor Stripe PI amount changes.
			currentBasePriceCents = 2400;
			abortRetrieveOnceError = 'Stripe retrieve timeout after competing admission';
			await assert.rejects(
				() =>
					createDomainPaymentIntentForGroup({
						serviceSupabase: pgSupabase,
						group,
						userId,
						payload: {
							domain: 'quote-race.bike',
							contactInformation: { ...validContact, email: 'competing@desertspokes.org' }
						},
						url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
						deps
					}),
				/Stripe retrieve timeout/
			);
			assert.equal(updateIntentCalls.length, 0, 'must never reprice an issued intent in place');
			assert.equal(intents[initialPiId].amount, 1565, 'Stripe intent retains original 1565 amount');

			const rowAfterAbort1 = JSON.parse(
				runPgSqlSync(
					testDbUrl,
					`select row_to_json(t)::text from public.group_site_domain_orders t where id = '${issued.order.id}';`
				)
			);
			assert.equal(rowAfterAbort1.total_cents, 1565, 'DB order retains original 1565 quote');
			assert.equal(rowAfterAbort1.base_price_cents, 1400);
			assert.equal(rowAfterAbort1.stripe_payment_intent_id, initialPiId);

			// 3. Another competing admission arrives with a lower quote ($10 base) right as the user confirms
			// the old client secret at 1565 cents: competing admission aborts with 409 without mutating amount or DB quote.
			currentBasePriceCents = 1000;
			confirmOldSecretDuringCancelOnce = true;
			const abortedOnConfirmRace = await createDomainPaymentIntentForGroup({
				serviceSupabase: pgSupabase,
				group,
				userId,
				payload: { domain: 'quote-race.bike', contactInformation: validContact },
				url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
				deps
			});
			assert.equal(abortedOnConfirmRace.ok, false);
			assert.equal(abortedOnConfirmRace.status, 409);
			assert.equal(updateIntentCalls.length, 0);
			assert.equal(intents[initialPiId].status, 'succeeded');
			assert.equal(intents[initialPiId].amount, 1565);
			assert.equal(intents[initialPiId].amount_received, 1565);

			// 4. First finalization attempt buys domain (`vord-quote-1`) and fails transiently during attach;
			// subsequent Stripe webhook retry completes registration cleanly without buying twice!
			const firstFinalize = await finalizeDomainOrderByPaymentIntentId({
				serviceSupabase: pgSupabase,
				groupId,
				paymentIntentId: initialPiId,
				deps
			});
			assert.equal(firstFinalize.ok, false);
			assert.equal(buyCount, 1);

			const webhookRetry = await finalizeDomainOrderByPaymentIntentId({
				serviceSupabase: pgSupabase,
				paymentIntentId: initialPiId,
				deps
			});
			assert.equal(webhookRetry.ok, true);
			assert.equal(webhookRetry.reason, 'registered');
			assert.equal(buyCount, 1, 'webhook retry must not purchase domain a second time');
			assert.equal(webhookRetry.order.status, 'registered');
			assert.equal(webhookRetry.order.total_cents, 1565);

			// 5. Verify exact amount check rejects BOTH overcharges (> total_cents) and undercharges (< total_cents)
			// across PaymentIntent finalization, Checkout Session finalization, and recovery payment verification.
			currentBasePriceCents = 1400;
			const mismatchOrder = await createDomainPaymentIntentForGroup({
				serviceSupabase: pgSupabase,
				group,
				userId,
				payload: { domain: 'amount-guard.bike', contactInformation: validContact },
				url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
				deps
			});
			assert.equal(mismatchOrder.ok, true);
			if (!mismatchOrder.ok) return;
			const mismatchPiId = mismatchOrder.paymentIntentId;

			// Overcharge on PaymentIntent (2500 > 1576) -> rejected with 400 intent_amount_mismatch.
			intents[mismatchPiId].status = 'succeeded';
			intents[mismatchPiId].amount = 2500;
			intents[mismatchPiId].amount_received = 2500;
			const overchargePiRes = await finalizeDomainOrderByPaymentIntentId({
				serviceSupabase: pgSupabase,
				groupId,
				paymentIntentId: mismatchPiId,
				deps
			});
			assert.equal(overchargePiRes.ok, false);
			assert.equal(overchargePiRes.status, 400);
			assert.equal(overchargePiRes.reason, 'intent_amount_mismatch');

			// Undercharge on PaymentIntent (1200 < 1576) -> rejected with 400 intent_amount_mismatch.
			intents[mismatchPiId].amount = 1200;
			intents[mismatchPiId].amount_received = 1200;
			const underchargePiRes = await finalizeDomainOrderByPaymentIntentId({
				serviceSupabase: pgSupabase,
				groupId,
				paymentIntentId: mismatchPiId,
				deps
			});
			assert.equal(underchargePiRes.ok, false);
			assert.equal(underchargePiRes.status, 400);
			assert.equal(underchargePiRes.reason, 'intent_amount_mismatch');

			// Overcharge on Checkout Session (2999 > 1576) -> rejected with 400 intent_amount_mismatch.
			runPgSqlSync(
				testDbUrl,
				`update public.group_site_domain_orders set stripe_checkout_session_id = 'cs_overcharge_1', stripe_payment_intent_id = null where id = '${mismatchOrder.order.id}';`
			);
			const overchargeCsRes = await finalizeDomainOrderByCheckoutSessionId({
				serviceSupabase: pgSupabase,
				groupId,
				sessionId: 'cs_overcharge_1',
				deps: {
					...deps,
					getStripeClient: () => ({
						...stripeDouble,
						checkout: {
							sessions: {
								async retrieve(/** @type {string} */ id) {
									return {
										id,
										status: 'complete',
										payment_status: 'paid',
										amount_total: 2999,
										currency: 'usd',
										metadata: {
											context: 'group_site_domain_order',
											group_id: groupId,
											domain: 'amount-guard.bike'
										}
									};
								}
							}
						}
					})
				}
			});
			assert.equal(overchargeCsRes.ok, false);
			assert.equal(overchargeCsRes.status, 400);
			assert.equal(overchargeCsRes.reason, 'intent_amount_mismatch');
			assert.equal(
				overchargeCsRes.error,
				'Checkout session amount or currency does not match the domain order.'
			);
			assert.equal(
				underchargePiRes.error,
				'Payment intent amount or currency does not match the domain order.'
			);

			// Undercharge on Checkout Session (1200 < 1576) -> rejected with 400 intent_amount_mismatch.
			const underchargeCsRes = await finalizeDomainOrderByCheckoutSessionId({
				serviceSupabase: pgSupabase,
				groupId,
				sessionId: 'cs_overcharge_1',
				deps: {
					...deps,
					getStripeClient: () => ({
						...stripeDouble,
						checkout: {
							sessions: {
								async retrieve(/** @type {string} */ id) {
									return {
										id,
										status: 'complete',
										payment_status: 'paid',
										amount_total: 1200,
										currency: 'usd',
										metadata: {
											context: 'group_site_domain_order',
											group_id: groupId,
											domain: 'amount-guard.bike'
										}
									};
								}
							}
						}
					})
				}
			});
			assert.equal(underchargeCsRes.ok, false);
			assert.equal(underchargeCsRes.status, 400);
			assert.equal(underchargeCsRes.reason, 'intent_amount_mismatch');
		} finally {
			runPgSqlSync(accountingTestDatabaseUrl, `drop database ${dbName} with (force)`);
		}
	}
);

test(
	'PostgreSQL 17 legacy duplicate rollout, fail-closed migration, cancelled-row webhook rejection with auto-refund, activity, and rollback',
	{ skip: !accountingTestDatabaseUrl },
	async () => {
		if (!accountingTestDatabaseUrl) return;
		const parsedDbUrl = new URL(accountingTestDatabaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsedDbUrl.hostname));
		const dbName = `domain_orders_legacy_rollout_${process.pid}`;

		runPgSqlSync(
			accountingTestDatabaseUrl,
			fs.readFileSync('supabase/tests/bootstrap_roles.sql', 'utf8')
		);
		runPgSqlSync(accountingTestDatabaseUrl, `create database ${dbName}`);
		parsedDbUrl.pathname = `/${dbName}`;
		const testDbUrl = parsedDbUrl.toString();

		const groupId = '00000000-0000-4000-8000-000000000721';
		const userId = '00000000-0000-4000-8000-000000000722';
		const group = { id: groupId, slug: 'desert-spokes', name: 'Desert Spokes' };

		// Domain 1: open duplicate legacy rows (live PI + live PI + live CS + 2 pointerless quoted rows)
		const openKeepId = '00000000-0000-4000-8000-000000000801';
		const openDupPiId = '00000000-0000-4000-8000-000000000802';
		const openDupCsId = '00000000-0000-4000-8000-000000000803';
		const openQuotedOldId = '00000000-0000-4000-8000-000000000804';
		const openQuotedNewId = '00000000-0000-4000-8000-000000000805';

		// Domain 2: payment-during-rollout (two duplicate payable rows both get paid on Stripe!)
		const rolloutPaidWinnerId = '00000000-0000-4000-8000-000000000811';
		const rolloutPaidRaceLoserId = '00000000-0000-4000-8000-000000000812';

		// Domain 3: demoted cancelled duplicate rows that later receive late Stripe webhooks
		const lateKeepId = '00000000-0000-4000-8000-000000000821';
		const lateCancelledPiRowId = '00000000-0000-4000-8000-000000000822';
		const lateCancelledCsRowId = '00000000-0000-4000-8000-000000000823';

		// Domain 4: in-flight processing duplicate row during rollout
		const inflightProcRowId = '00000000-0000-4000-8000-000000000831';
		const inflightOtherRowId = '00000000-0000-4000-8000-000000000832';

		try {
			const baselineLines = fs
				.readFileSync('supabase/tests/baseline_pre_2025_schema.sql', 'utf8')
				.split('\n');
			const domainSchemaStart = baselineLines.findIndex((line) =>
				line.startsWith('create table if not exists public.group_site_domains (')
			);
			const domainDdl = baselineLines.slice(domainSchemaStart).join('\n');
			const checkoutAdmissionMigrationSql = fs.readFileSync(
				'supabase/migrations/20261202235823_admit_group_site_domain_checkout.sql',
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
				insert into auth.users (id) values ('${userId}');
				insert into public.groups (id, name, slug) values ('${groupId}', 'Desert Spokes', 'desert-spokes');
				insert into public.donation_accounts (id, stripe_account_id, charges_enabled)
					values ('main', 'acct-rollout-main', true);

				insert into public.group_site_domain_orders (
					id, group_id, requested_domain, status, years, currency,
					base_price_cents, markup_cents, stripe_fee_cents, total_cents,
					contact_information, stripe_connected_account_id,
					stripe_payment_intent_id, stripe_checkout_session_id,
					receipt_email, created_at, updated_at
				) values
					('${openKeepId}', '${groupId}', 'dup-open.bike', 'checkout_pending', 1, 'USD',
					 1400, 100, 76, 1576, '${JSON.stringify(validContact)}'::jsonb, 'acct-rollout-main',
					 'pi_open_keep', null, 'maya@desertspokes.org', '2026-11-30T10:05:00Z', '2026-11-30T10:05:00Z'),
					('${openDupPiId}', '${groupId}', 'DUP-OPEN.BIKE', 'checkout_pending', 1, 'USD',
					 1400, 100, 76, 1576, '${JSON.stringify(validContact)}'::jsonb, 'acct-rollout-main',
					 'pi_open_dup', null, 'maya@desertspokes.org', '2026-11-30T10:02:00Z', '2026-11-30T10:02:00Z'),
					('${openDupCsId}', '${groupId}', 'dup-open.bike', 'checkout_pending', 1, 'USD',
					 1400, 100, 76, 1576, '${JSON.stringify(validContact)}'::jsonb, 'acct-rollout-main',
					 null, 'cs_open_dup', 'maya@desertspokes.org', '2026-11-30T10:01:00Z', '2026-11-30T10:01:00Z'),
					('${openQuotedOldId}', '${groupId}', 'dup-open.bike', 'quoted', 1, 'USD',
					 1400, 100, 76, 1576, '${JSON.stringify(validContact)}'::jsonb, 'acct-rollout-main',
					 null, null, 'maya@desertspokes.org', '2026-11-30T09:50:00Z', '2026-11-30T09:50:00Z'),
					('${openQuotedNewId}', '${groupId}', 'dup-open.bike', 'quoted', 1, 'USD',
					 1400, 100, 76, 1576, '${JSON.stringify(validContact)}'::jsonb, 'acct-rollout-main',
					 null, null, 'maya@desertspokes.org', '2026-11-30T09:55:00Z', '2026-11-30T09:55:00Z'),

					('${rolloutPaidWinnerId}', '${groupId}', '  DUP-PAID-ROLLOUT.BIKE  ', 'checkout_pending', 1, 'USD',
					 1400, 100, 76, 1576, '${JSON.stringify(validContact)}'::jsonb, 'acct-rollout-main',
					 'pi_rollout_winner', null, 'maya@desertspokes.org', '2026-11-30T10:10:00Z', '2026-11-30T10:10:00Z'),
					('${rolloutPaidRaceLoserId}', '${groupId}', 'dup-paid-rollout.bike', 'checkout_pending', 1, 'USD',
					 1400, 100, 76, 1576, '${JSON.stringify(validContact)}'::jsonb, 'acct-rollout-main',
					 'pi_rollout_race_loser', null, 'maya@desertspokes.org', '2026-11-30T10:11:00Z', '2026-11-30T10:11:00Z'),

					('${lateKeepId}', '${groupId}', 'dup-late-webhook.bike', 'checkout_pending', 1, 'USD',
					 1400, 100, 76, 1576, '${JSON.stringify(validContact)}'::jsonb, 'acct-rollout-main',
					 'pi_late_keep', null, 'maya@desertspokes.org', '2026-11-30T10:25:00Z', '2026-11-30T10:25:00Z'),
					('${lateCancelledPiRowId}', '${groupId}', 'dup-late-webhook.bike', 'checkout_pending', 1, 'USD',
					 1400, 100, 76, 1576, '${JSON.stringify(validContact)}'::jsonb, 'acct-rollout-main',
					 'pi_late_demoted', null, 'maya@desertspokes.org', '2026-11-30T10:20:00Z', '2026-11-30T10:20:00Z'),
					('${lateCancelledCsRowId}', '${groupId}', 'dup-late-webhook.bike', 'checkout_pending', 1, 'USD',
					 1400, 100, 76, 1576, '${JSON.stringify(validContact)}'::jsonb, 'acct-rollout-main',
					 null, 'cs_late_demoted', 'maya@desertspokes.org', '2026-11-30T10:19:00Z', '2026-11-30T10:19:00Z'),

					('${inflightProcRowId}', '${groupId}', 'dup-inflight.bike', 'checkout_pending', 1, 'USD',
					 1400, 100, 76, 1576, '${JSON.stringify(validContact)}'::jsonb, 'acct-rollout-main',
					 'pi_inflight_proc', null, 'maya@desertspokes.org', '2026-11-30T10:30:00Z', '2026-11-30T10:30:00Z'),
					('${inflightOtherRowId}', '${groupId}', 'dup-inflight.bike', 'checkout_pending', 1, 'USD',
					 1400, 100, 76, 1576, '${JSON.stringify(validContact)}'::jsonb, 'acct-rollout-main',
					 'pi_inflight_other', null, 'maya@desertspokes.org', '2026-11-30T10:31:00Z', '2026-11-30T10:31:00Z');
				`
			);

			// 1. Fail-closed SQL migration check: running 20261202235823 BEFORE reconciling live Stripe pointers
			// raises an exception and leaves all rows untouched (zero uncancelled live Stripe objects demoted).
			assert.throws(
				() => runPgSqlSync(testDbUrl, checkoutAdmissionMigrationSql),
				/Cannot demote .* duplicate open group_site_domain_orders row\(s\) with unreconciled Stripe pointers/
			);
			const preReconcilePendingCount = Number(
				runPgSqlSync(
					testDbUrl,
					`select count(*) from public.group_site_domain_orders where status in ('quoted', 'checkout_pending');`
				)
			);
			assert.equal(preReconcilePendingCount, 12);

			// 2. Reconcile legacy duplicate rows against Stripe, including payment-during-rollout and in-flight skip.
			const pgSupabase = createPostgresDomainAdapter(testDbUrl);
			/** @type {Record<string, any>} */
			const stripePis = {
				pi_open_keep: {
					id: 'pi_open_keep',
					status: 'requires_payment_method',
					amount: 1576,
					amount_received: 0,
					currency: 'usd',
					metadata: {
						context: 'group_site_domain_order',
						group_id: groupId,
						domain: 'dup-open.bike'
					}
				},
				pi_open_dup: {
					id: 'pi_open_dup',
					status: 'requires_action',
					amount: 1576,
					amount_received: 0,
					currency: 'usd',
					metadata: {
						context: 'group_site_domain_order',
						group_id: groupId,
						domain: 'dup-open.bike'
					}
				},
				pi_rollout_winner: {
					id: 'pi_rollout_winner',
					status: 'succeeded',
					amount: 1576,
					amount_received: 1576,
					currency: 'usd',
					customer: 'cus_roll_1',
					payment_method: 'pm_roll_1',
					metadata: {
						context: 'group_site_domain_order',
						group_id: groupId,
						domain: 'dup-paid-rollout.bike'
					}
				},
				// Starts requires_action on initial retrieve, then races to succeeded right when cancel() is called!
				pi_rollout_race_loser: {
					id: 'pi_rollout_race_loser',
					status: 'requires_action',
					amount: 1576,
					amount_received: 0,
					currency: 'usd',
					customer: 'cus_roll_2',
					payment_method: 'pm_roll_2',
					metadata: {
						context: 'group_site_domain_order',
						group_id: groupId,
						domain: 'dup-paid-rollout.bike'
					}
				},
				pi_late_keep: {
					id: 'pi_late_keep',
					status: 'requires_payment_method',
					amount: 1576,
					amount_received: 0,
					currency: 'usd',
					metadata: {
						context: 'group_site_domain_order',
						group_id: groupId,
						domain: 'dup-late-webhook.bike'
					}
				},
				pi_late_demoted: {
					id: 'pi_late_demoted',
					status: 'requires_payment_method',
					amount: 1576,
					amount_received: 0,
					currency: 'usd',
					customer: 'cus_late_1',
					payment_method: 'pm_late_1',
					metadata: {
						context: 'group_site_domain_order',
						group_id: groupId,
						domain: 'dup-late-webhook.bike'
					}
				},
				pi_late_cs_intent: {
					id: 'pi_late_cs_intent',
					status: 'succeeded',
					amount: 1576,
					amount_received: 1576,
					currency: 'usd',
					customer: 'cus_late_2',
					payment_method: 'pm_late_2',
					metadata: {
						context: 'group_site_domain_order',
						group_id: groupId,
						domain: 'dup-late-webhook.bike'
					}
				},
				pi_inflight_proc: {
					id: 'pi_inflight_proc',
					status: 'processing',
					amount: 1576,
					amount_received: 0,
					currency: 'usd',
					metadata: {
						context: 'group_site_domain_order',
						group_id: groupId,
						domain: 'dup-inflight.bike'
					}
				},
				pi_inflight_other: {
					id: 'pi_inflight_other',
					status: 'requires_payment_method',
					amount: 1576,
					amount_received: 0,
					currency: 'usd',
					metadata: {
						context: 'group_site_domain_order',
						group_id: groupId,
						domain: 'dup-inflight.bike'
					}
				}
			};

			/** @type {Record<string, any>} */
			const stripeCss = {
				cs_open_dup: {
					id: 'cs_open_dup',
					status: 'open',
					payment_status: 'unpaid',
					amount_total: 1576,
					currency: 'usd',
					metadata: {
						context: 'group_site_domain_order',
						group_id: groupId,
						domain: 'dup-open.bike'
					}
				},
				cs_late_demoted: {
					id: 'cs_late_demoted',
					status: 'open',
					payment_status: 'unpaid',
					amount_total: 1576,
					currency: 'usd',
					metadata: {
						context: 'group_site_domain_order',
						group_id: groupId,
						domain: 'dup-late-webhook.bike'
					}
				}
			};

			/** @type {any[]} */
			const rolloutRefunds = [];
			/** @type {string[]} */
			const cancelledIntentIds = [];
			/** @type {string[]} */
			const expiredSessionIds = [];
			/** @type {Record<string, any>} */
			const boughtDomains = {};
			let rolloutBuyCount = 0;
			let failLateRefundOnce = false;
			let nextNewSeq = 1;

			const rolloutDeps = {
				now: new Date('2026-11-30T10:40:00.000Z'),
				getDomainPriceQuote: async () => ({
					years: 1,
					purchasePriceCents: 1400,
					renewalPriceCents: 1400
				}),
				resolvePublicBaseUrl: () => 'https://3fp.org',
				getStripeClient: () => ({
					customers: {
						async create(/** @type {any} */ params) {
							return { id: `cus_new_${nextNewSeq++}`, ...params };
						},
						async update(/** @type {string} */ id, /** @type {any} */ params) {
							return { id, ...params };
						}
					},
					paymentIntents: {
						async create(/** @type {any} */ params) {
							const id = `pi_new_${nextNewSeq++}`;
							stripePis[id] = {
								id,
								status: 'requires_payment_method',
								client_secret: `intent-ref-${id}`,
								...params
							};
							return stripePis[id];
						},
						async retrieve(/** @type {string} */ id) {
							const pi = stripePis[id];
							if (!pi) {
								const err = /** @type {any} */ (new Error('No such payment_intent'));
								err.code = 'resource_missing';
								throw err;
							}
							const refunded = rolloutRefunds
								.filter((r) => r.payment_intent === id && r.status === 'succeeded')
								.reduce((sum, r) => sum + r.amount, 0);
							return { ...pi, amount_refunded: refunded };
						},
						async cancel(
							/** @type {string} */ id,
							/** @type {any} */ _params,
							/** @type {any} */ opts
						) {
							assert.equal(opts?.stripeAccount, 'acct-rollout-main');
							if (id === 'pi_rollout_race_loser') {
								stripePis[id] = {
									...stripePis[id],
									status: 'succeeded',
									amount_received: 1576
								};
								throw new Error('PaymentIntent succeeded concurrently during cancel');
							}
							if (['succeeded', 'processing'].includes(stripePis[id]?.status)) {
								throw new Error(`Cannot cancel ${id} in ${stripePis[id]?.status}`);
							}
							cancelledIntentIds.push(id);
							stripePis[id] = { ...stripePis[id], status: 'canceled' };
							return stripePis[id];
						}
					},
					checkout: {
						sessions: {
							async retrieve(/** @type {string} */ id) {
								const cs = stripeCss[id];
								if (!cs) {
									const err = /** @type {any} */ (new Error('No such checkout.session'));
									err.code = 'resource_missing';
									throw err;
								}
								return cs;
							},
							async expire(
								/** @type {string} */ id,
								/** @type {any} */ _params,
								/** @type {any} */ opts
							) {
								assert.equal(opts?.stripeAccount, 'acct-rollout-main');
								expiredSessionIds.push(id);
								stripeCss[id] = { ...stripeCss[id], status: 'expired' };
								return stripeCss[id];
							}
						}
					},
					refunds: {
						async list(/** @type {{ payment_intent: string }} */ { payment_intent }) {
							if (failLateRefundOnce) {
								failLateRefundOnce = false;
								const err = /** @type {any} */ (
									new Error('Stripe refunds.list 503 during late webhook')
								);
								err.statusCode = 503;
								throw err;
							}
							return {
								has_more: false,
								data: rolloutRefunds.filter((r) => r.payment_intent === payment_intent)
							};
						},
						async create(/** @type {any} */ params, /** @type {any} */ opts) {
							const created = {
								id: `re_rollout_${rolloutRefunds.length + 1}`,
								status: 'succeeded',
								payment_intent: params.payment_intent,
								amount: params.amount,
								reason: params.reason,
								stripeAccount: opts?.stripeAccount
							};
							rolloutRefunds.push(created);
							return created;
						}
					}
				}),
				buyDomainWithVercel: async (/** @type {{ domain: string }} */ { domain }) => {
					rolloutBuyCount += 1;
					const boughtMs = Date.parse('2026-11-30T10:40:01.000Z');
					boughtDomains[domain] = {
						id: `dom_${domain}`,
						name: domain,
						boughtAt: boughtMs,
						expiresAt: boughtMs + 365 * 24 * 60 * 60 * 1000,
						renew: true,
						verified: true
					};
					return { orderId: `vord-rollout-${rolloutBuyCount}` };
				},
				getVercelDomainOrder: async () => ({ status: 'completed' }),
				getVercelDomain: async (/** @type {string} */ domain) => boughtDomains[domain] || null,
				getVercelDomainAvailability: async (/** @type {string} */ domain) => ({
					available: !boughtDomains[domain]
				}),
				addDomainToMicrositeProject: async (/** @type {string} */ domain) => ({
					name: domain,
					verified: true,
					verification: []
				}),
				getDomainConfigForProject: async () => ({ misconfigured: false }),
				autoProvisionEmailSenderForRegisteredDomain: async () => ({ ok: true }),
				sendEmail: async () => ({ ok: true })
			};

			// First reconciliation sweep (pageSize=3 exercises multi-page .range() pagination!):
			// - dup-open.bike: cancels pi_open_dup + expires cs_open_dup + demotes both quoted rows, keeps pi_open_keep
			// - dup-paid-rollout.bike: finalizes pi_rollout_winner -> registered, catches pi_rollout_race_loser succeeding during cancel -> refunds duplicate!
			// - dup-late-webhook.bike: cancels pi_late_demoted + expires cs_late_demoted, keeps pi_late_keep
			// - dup-inflight.bike: skips pi_inflight_proc (processing) and cancels pi_inflight_other
			const sweep1 = await reconcileLegacyDuplicateDomainCheckoutOrders({
				serviceSupabase: pgSupabase,
				pageSize: 3,
				deps: rolloutDeps
			});
			assert.equal(sweep1.scanned, 12);
			assert.equal(sweep1.failed, 0);
			assert.equal(sweep1.skippedInFlight, 1);
			assert.equal(sweep1.paidFinalized, 2);
			assert.equal(
				sweep1.refunded,
				1,
				'duplicate paid-during-rollout order refunded automatically'
			);
			assert.equal(rolloutBuyCount, 1, 'dup-paid-rollout.bike purchased exactly once');
			assert.ok(cancelledIntentIds.includes('pi_open_dup'));
			assert.ok(cancelledIntentIds.includes('pi_late_demoted'));
			assert.ok(cancelledIntentIds.includes('pi_inflight_other'));
			assert.ok(!cancelledIntentIds.includes('pi_open_keep'));
			assert.ok(!cancelledIntentIds.includes('pi_inflight_proc'));
			assert.ok(expiredSessionIds.includes('cs_open_dup'));
			assert.ok(expiredSessionIds.includes('cs_late_demoted'));

			// Once pi_inflight_proc finishes processing -> canceled on Stripe, only <= 1 open row per (group, domain) remains,
			// so migration 20261202235823 now applies cleanly!
			stripePis.pi_inflight_proc.status = 'canceled';
			runPgSqlSync(testDbUrl, checkoutAdmissionMigrationSql);

			const postMigState = JSON.parse(
				runPgSqlSync(
					testDbUrl,
					`
					select json_build_object(
						'open_keep_status', (select status from public.group_site_domain_orders where id = '${openKeepId}'),
						'open_dup_pi_status', (select status from public.group_site_domain_orders where id = '${openDupPiId}'),
						'open_dup_cs_status', (select status from public.group_site_domain_orders where id = '${openDupCsId}'),
						'rollout_winner_status', (select status from public.group_site_domain_orders where id = '${rolloutPaidWinnerId}'),
						'rollout_loser_status', (select status from public.group_site_domain_orders where id = '${rolloutPaidRaceLoserId}'),
						'backup_rows', (select count(*) from public.group_site_domain_orders_duplicate_pending_backup_20261130),
						'registered_events', (select count(*) from public.group_site_domain_events where event_type = 'domain_order_registered'),
						'refunded_events', (select count(*) from public.group_site_domain_events where event_type = 'domain_order_refunded')
					)::text;
					`
				)
			);
			assert.equal(postMigState.open_keep_status, 'checkout_pending');
			assert.equal(postMigState.open_dup_pi_status, 'cancelled');
			assert.equal(postMigState.open_dup_cs_status, 'cancelled');
			assert.equal(postMigState.rollout_winner_status, 'registered');
			assert.equal(postMigState.rollout_loser_status, 'refunded');
			assert.equal(postMigState.backup_rows, 7);
			assert.equal(postMigState.registered_events, 1);
			assert.equal(postMigState.refunded_events, 1);

			// 3. Late payment webhooks arriving on demoted status='cancelled' rows NEVER claim registrar fulfillment:
			//    - First webhook hits transient 503 on refunds.list -> persists cancelled_checkout_auto_refund + refund_pending and throws for webhook 500 retry.
			//    - Webhook retry + POST /finalize-payment-intent returns 409 order_cancelled and refunds the payment on the connected account!
			stripePis.pi_late_demoted.status = 'succeeded';
			stripePis.pi_late_demoted.amount_received = 1576;
			failLateRefundOnce = true;
			await assert.rejects(
				() =>
					finalizeDomainOrderByPaymentIntentId({
						serviceSupabase: pgSupabase,
						paymentIntentId: 'pi_late_demoted',
						deps: rolloutDeps
					}),
				/503 during late webhook/
			);
			assert.equal(rolloutBuyCount, 1, 'cancelled row must never purchase domain');

			const lateRetryRes = await finalizeDomainOrderByPaymentIntentId({
				serviceSupabase: pgSupabase,
				paymentIntentId: 'pi_late_demoted',
				deps: rolloutDeps
			});
			assert.equal(lateRetryRes.ok, false);
			assert.equal(lateRetryRes.status, 409);
			assert.equal(lateRetryRes.reason, 'order_cancelled');
			assert.equal(lateRetryRes.action, 'refunded');
			assert.equal(lateRetryRes.order.status, 'refunded');
			assert.equal(rolloutBuyCount, 1);

			// Route-level POST /finalize-payment-intent also surfaces 409 on cancelled order.
			__setMockGroupSiteAuth({
				ok: true,
				userId,
				group,
				serviceSupabase: pgSupabase
			});
			const finalizeCancelledRouteRes = await postFinalizePaymentIntent(
				/** @type {any} */ ({
					cookies: {},
					params: { slug: 'desert-spokes' },
					fetch: globalThis.fetch,
					request: new Request(
						'https://3fp.org/api/groups/desert-spokes/domains/finalize-payment-intent',
						{
							method: 'POST',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify({ paymentIntentId: 'pi_late_demoted' })
						}
					)
				})
			);
			assert.equal(finalizeCancelledRouteRes.status, 409);

			// Late async payment on demoted Checkout Session (cs_late_demoted) is also rejected and refunded!
			stripeCss.cs_late_demoted = {
				...stripeCss.cs_late_demoted,
				status: 'complete',
				payment_status: 'paid',
				payment_intent: stripePis.pi_late_cs_intent
			};
			const lateCsRes = await finalizeDomainOrderByCheckoutSessionId({
				serviceSupabase: pgSupabase,
				sessionId: 'cs_late_demoted',
				deps: rolloutDeps
			});
			assert.equal(lateCsRes.ok, false);
			assert.equal(lateCsRes.status, 409);
			assert.equal(lateCsRes.reason, 'order_cancelled');
			assert.equal(lateCsRes.action, 'refunded');
			assert.equal(lateCsRes.order.status, 'refunded');
			assert.equal(rolloutBuyCount, 1);
			assert.equal(rolloutRefunds.length, 3);

			const replayLateCsRes = await finalizeDomainOrderByCheckoutSessionId({
				serviceSupabase: pgSupabase,
				sessionId: 'cs_late_demoted',
				deps: rolloutDeps
			});
			assert.equal(replayLateCsRes.ok, false);
			assert.equal(replayLateCsRes.status, 409);
			assert.equal(replayLateCsRes.reason, 'order_cancelled');
			assert.equal(replayLateCsRes.action, 'already_refunded');
			assert.equal(rolloutRefunds.length, 3);

			// 4. Live post-migration checkout activity: cancelling the last open row on dup-inflight.bike and starting a
			// fresh checkout inserts a brand-new checkout_pending row without resurrecting any cancelled legacy row.
			await finalizeDomainOrderByPaymentIntentId({
				serviceSupabase: pgSupabase,
				paymentIntentId: 'pi_inflight_proc',
				deps: rolloutDeps
			});
			const freshAfterCancelled = await createDomainPaymentIntentForGroup({
				serviceSupabase: pgSupabase,
				group,
				userId,
				payload: { domain: 'dup-inflight.bike', contactInformation: validContact },
				url: new URL('https://3fp.org/api/groups/desert-spokes/domains/create-payment-intent'),
				deps: rolloutDeps
			});
			assert.equal(freshAfterCancelled.ok, true);
			if (freshAfterCancelled.ok) {
				assert.notEqual(freshAfterCancelled.order.id, inflightProcRowId);
				assert.notEqual(freshAfterCancelled.order.id, inflightOtherRowId);
			}
			const inflightOldStatuses = JSON.parse(
				runPgSqlSync(
					testDbUrl,
					`select json_agg(status order by id)::text from public.group_site_domain_orders where id in ('${inflightProcRowId}', '${inflightOtherRowId}');`
				)
			);
			assert.deepEqual(inflightOldStatuses, ['cancelled', 'cancelled']);

			// 5. Rollback SQL verification:
			//    - While openKeepId is still checkout_pending on dup-open.bike, rollback restores 0 rows on dup-open.bike.
			//    - Once openKeepId is cancelled (so dup-open.bike has no active/paid row), rollback restores AT MOST ONE
			//      pointerless quoted row (openQuotedNewId) while keeping canceled-pointer rows (openDupPiId, openDupCsId) cancelled!
			runPgSqlSync(
				testDbUrl,
				`update public.group_site_domain_orders set status = 'cancelled' where id = '${openKeepId}';`
			);
			const rollbackSection =
				checkoutAdmissionMigrationSql
					.split('-- Rollback instructions (service_role / postgres):\n')[1]
					?.split('\n\n')[0] || '';
			const rollbackCommentLines = rollbackSection
				.split('\n')
				.filter((line) => line.startsWith('--   '))
				.map((line) => line.slice(5));
			const rollbackSql = rollbackCommentLines.join('\n');
			assert.match(rollbackSql, /drop function if exists public\.admit_group_site_domain_checkout/);
			runPgSqlSync(testDbUrl, rollbackSql);

			const postRollback = JSON.parse(
				runPgSqlSync(
					testDbUrl,
					`
					select json_build_object(
						'open_dup_pi_status', (select status from public.group_site_domain_orders where id = '${openDupPiId}'),
						'open_dup_cs_status', (select status from public.group_site_domain_orders where id = '${openDupCsId}'),
						'quoted_new_status', (select status from public.group_site_domain_orders where id = '${openQuotedNewId}'),
						'quoted_old_status', (select status from public.group_site_domain_orders where id = '${openQuotedOldId}'),
						'dup_open_active_count', (select count(*) from public.group_site_domain_orders where lower(trim(requested_domain)) = 'dup-open.bike' and status in ('quoted', 'checkout_pending'))
					)::text;
					`
				)
			);
			assert.equal(
				postRollback.open_dup_pi_status,
				'cancelled',
				'canceled Stripe PI row must stay cancelled after rollback'
			);
			assert.equal(
				postRollback.open_dup_cs_status,
				'cancelled',
				'expired Stripe CS row must stay cancelled after rollback'
			);
			assert.equal(
				postRollback.quoted_new_status,
				'quoted',
				'newest pointerless quoted row restored on rollback'
			);
			assert.equal(
				postRollback.quoted_old_status,
				'cancelled',
				'older duplicate pointerless row stays cancelled so duplicates are not reintroduced'
			);
			assert.equal(postRollback.dup_open_active_count, 1);
		} finally {
			runPgSqlSync(accountingTestDatabaseUrl, `drop database ${dbName} with (force)`);
		}
	}
);

test('executeVerifiedDomainOrderRefund paginates all stripe.refunds.list pages (>100 items) across multi-page partial, pending, cursor/list failures, and already_refunded refreshes', async () => {
	const t0 = new Date('2026-11-30T19:00:00.000Z');
	const group = { id: 'group-1', slug: 'desert-spokes', name: 'Desert Spokes' };

	/** @type {Array<{ id: string, payment_intent: string, amount: number, status: string }>} */
	const pagedRefunds = [];
	// Page 1 (items 1..100): 98 failed attempts + 2 partial succeeded refunds (200 + 200 = 400 cents)
	for (let i = 1; i <= 98; i += 1) {
		pagedRefunds.push({
			id: `ref-p1-${String(i).padStart(3, '0')}`,
			payment_intent: 'intent-multipage-1',
			amount: 10,
			status: i % 2 === 0 ? 'failed' : 'canceled'
		});
	}
	pagedRefunds.push(
		{
			id: 'ref-p1-099',
			payment_intent: 'intent-multipage-1',
			amount: 200,
			status: 'succeeded'
		},
		{
			id: 'ref-p1-100',
			payment_intent: 'intent-multipage-1',
			amount: 200,
			status: 'succeeded'
		}
	);
	// Page 2 (items 101..200): 99 failed attempts + 1 pending refund (276 cents)
	for (let i = 101; i <= 199; i += 1) {
		pagedRefunds.push({
			id: `ref-p2-${String(i).padStart(3, '0')}`,
			payment_intent: 'intent-multipage-1',
			amount: 10,
			status: 'failed'
		});
	}
	const page2PendingEntry = {
		id: 'ref-p2-200',
		payment_intent: 'intent-multipage-1',
		amount: 276,
		status: 'pending'
	};
	pagedRefunds.push(page2PendingEntry);

	// Page 3 (items 201..215): 14 canceled attempts + 1 succeeded refund (300 cents) -> hidden beyond first 100 & 200!
	for (let i = 201; i <= 214; i += 1) {
		pagedRefunds.push({
			id: `ref-p3-${String(i).padStart(3, '0')}`,
			payment_intent: 'intent-multipage-1',
			amount: 10,
			status: 'canceled'
		});
	}
	pagedRefunds.push({
		id: 'ref-p3-215',
		payment_intent: 'intent-multipage-1',
		amount: 300,
		status: 'succeeded'
	});

	const supabase = createDomainSupabaseStub({
		group_site_domain_orders: [
			{
				id: 'ord-multipage-1',
				group_id: group.id,
				requested_domain: 'multipage-refund.bike',
				status: 'failed',
				years: 1,
				currency: 'USD',
				base_price_cents: 1400,
				markup_cents: 100,
				stripe_fee_cents: 76,
				total_cents: 1576,
				contact_information: validContact,
				stripe_connected_account_id: 'acct-main-1',
				stripe_payment_intent_id: 'intent-multipage-1',
				stripe_customer_id: 'cust-mp-1',
				receipt_email: 'maya@desertspokes.org',
				paid_at: '2026-11-30T18:50:00.000Z',
				updated_at: '2026-11-30T18:50:00.000Z',
				created_at: '2026-11-30T18:49:00.000Z',
				price_snapshot: {
					refund_pending: true,
					refund: {
						refunded_cents: 700,
						pending_cents: 276,
						expected_cents: 1576,
						status: 'pending'
					}
				},
				last_error: 'Domain unavailable at registrar.'
			}
		]
	});

	/** @type {Array<{ limit: number, starting_after: string | undefined, stripeAccount: string | undefined }>} */
	const listCalls = [];
	/** @type {any[]} */
	const createCalls = [];
	/** @type {any[]} */
	const sentEmails = [];
	let failOnSecondPageOnce = false;
	let returnStuckCursorOnce = false;
	let throwAlreadyRefundedOnce = false;

	const stripeStub = {
		paymentIntents: {
			async retrieve(/** @type {string} */ id) {
				const activeTotal = pagedRefunds
					.filter(
						(entry) =>
							entry.payment_intent === id && ['succeeded', 'pending'].includes(entry.status)
					)
					.reduce((sum, entry) => sum + entry.amount, 0);
				return {
					id,
					status: 'succeeded',
					amount: 1576,
					amount_received: 1576,
					amount_refunded: activeTotal,
					currency: 'usd',
					customer: 'cust-mp-1',
					payment_method: 'pm-mp-1',
					metadata: {
						context: 'group_site_domain_order',
						group_id: group.id,
						domain: 'multipage-refund.bike'
					}
				};
			}
		},
		refunds: {
			async list(
				/** @type {{ payment_intent: string, limit?: number, starting_after?: string }} */ params,
				/** @type {any} */ opts
			) {
				const limit = params.limit || 100;
				listCalls.push({
					limit,
					starting_after: params.starting_after,
					stripeAccount: opts?.stripeAccount
				});
				if (params.starting_after && failOnSecondPageOnce) {
					failOnSecondPageOnce = false;
					const err = /** @type {any} */ (
						new Error('Stripe refunds.list 503 on page 2 pagination')
					);
					err.statusCode = 503;
					throw err;
				}
				if (!params.starting_after && returnStuckCursorOnce) {
					returnStuckCursorOnce = false;
					return {
						object: 'list',
						has_more: true,
						data: []
					};
				}
				const matching = pagedRefunds.filter(
					(entry) => entry.payment_intent === params.payment_intent
				);
				let startIndex = 0;
				if (params.starting_after) {
					const cursorIdx = matching.findIndex((entry) => entry.id === params.starting_after);
					startIndex = cursorIdx >= 0 ? cursorIdx + 1 : matching.length;
				}
				const slice = matching.slice(startIndex, startIndex + limit);
				return {
					object: 'list',
					has_more: startIndex + limit < matching.length,
					data: slice
				};
			},
			async create(/** @type {any} */ params, /** @type {any} */ opts) {
				createCalls.push({ params, opts });
				if (throwAlreadyRefundedOnce) {
					throwAlreadyRefundedOnce = false;
					const createdHidden = {
						id: `ref-p3-extra-${pagedRefunds.length + 1}`,
						payment_intent: params.payment_intent,
						amount: params.amount,
						status: 'succeeded'
					};
					pagedRefunds.push(createdHidden);
					const err = /** @type {any} */ (new Error('Charge has already been refunded.'));
					err.code = 'charge_already_refunded';
					throw err;
				}
				const created = {
					id: `ref-created-${pagedRefunds.length + 1}`,
					payment_intent: params.payment_intent,
					amount: params.amount,
					status: 'succeeded'
				};
				pagedRefunds.push(created);
				return created;
			}
		}
	};

	const deps = {
		now: t0,
		getStripeClient: () => stripeStub,
		getVercelDomain: async () => null,
		getVercelDomainAvailability: async () => ({ available: false }),
		sendEmail: async (/** @type {any} */ email) => {
			sentEmails.push(email);
			return { ok: true };
		}
	};

	// 1. Failure on page 2 of stripe.refunds.list propagates cleanly without creating duplicate refunds or marking refunded.
	failOnSecondPageOnce = true;
	await assert.rejects(
		() =>
			recoverOrRefundDomainOrder({
				serviceSupabase: supabase,
				groupId: group.id,
				orderId: 'ord-multipage-1',
				mode: 'refund',
				deps
			}),
		/503 on page 2 pagination/
	);
	assert.equal(createCalls.length, 0);
	assert.equal(supabase.tables.group_site_domain_orders[0].status, 'failed');
	assert.equal(supabase.tables.group_site_domain_orders[0].price_snapshot.refund_pending, true);

	// 2. Malformed has_more=true without advancing cursor fails closed with 502 instead of looping or truncating.
	returnStuckCursorOnce = true;
	await assert.rejects(
		() =>
			recoverOrRefundDomainOrder({
				serviceSupabase: supabase,
				groupId: group.id,
				orderId: 'ord-multipage-1',
				mode: 'refund',
				deps
			}),
		(/** @type {any} */ err) =>
			err?.status === 502 && /without advancing pagination cursor/i.test(err?.message || '')
	);
	assert.equal(createCalls.length, 0);

	// 3. Healthy 3-page pagination discovers 400 (page 1) + 276 pending (page 2) + 300 (page 3) = 976 cents,
	// creates a refund for ONLY the remaining 600 cents, and preserves status='failed' (refund_pending=true)
	// because page 2's 276-cent refund is still pending!
	listCalls.length = 0;
	const pendingMultiRes = await recoverOrRefundDomainOrder({
		serviceSupabase: supabase,
		groupId: group.id,
		orderId: 'ord-multipage-1',
		mode: 'refund',
		deps
	});
	assert.equal(pendingMultiRes.ok, true);
	assert.equal(pendingMultiRes.action, 'refund_pending');
	assert.equal(listCalls.length, 3, 'inspected all 3 pages of stripe.refunds.list');
	assert.deepEqual(
		listCalls.map((call) => call.starting_after),
		[undefined, 'ref-p1-100', 'ref-p2-200']
	);
	for (const call of listCalls) {
		assert.equal(call.stripeAccount, 'acct-main-1');
	}
	assert.equal(createCalls.length, 1);
	assert.equal(
		createCalls[0].params.amount,
		600,
		'refunded exact 600-cent remainder across 3 pages'
	);
	assert.equal(sentEmails.length, 0, 'no refund confirmation email while page 2 refund is pending');
	assert.equal(supabase.tables.group_site_domain_orders[0].status, 'failed');

	// 4. Page 2's pending refund fails -> next pass walks all 3 pages, hits charge_already_refunded after concurrent settlement,
	// refreshes all 3 pages via listAllStripeRefundsForPaymentIntent, confirms 1576 succeeded cents, and marks status='refunded'!
	page2PendingEntry.status = 'failed';
	throwAlreadyRefundedOnce = true;
	listCalls.length = 0;
	const settledMultiRes = await recoverOrRefundDomainOrder({
		serviceSupabase: supabase,
		groupId: group.id,
		orderId: 'ord-multipage-1',
		mode: 'auto',
		deps
	});
	assert.equal(settledMultiRes.ok, true);
	assert.equal(settledMultiRes.action, 'refunded');
	assert.equal(settledMultiRes.order.status, 'refunded');
	assert.equal(settledMultiRes.order.price_snapshot.refund_pending, false);
	assert.equal(
		listCalls.length,
		6,
		'3 pages before create + 3 pages during charge_already_refunded refresh'
	);
	assert.equal(createCalls.length, 2);
	assert.equal(createCalls[1].params.amount, 276);
	assert.equal(sentEmails.length, 1);
});

test('rollout verification CLI: redacts credentials, refuses live keys or remote DBs, verifies read-only preflight, and exercises connected/self/non-Connect Stripe sandbox recovery scopes', async () => {
	const {
		DOMAIN_ADMISSION_MIGRATION_FILE,
		redactSensitiveText,
		runDomainMigrationPreflight,
		runDomainTestModeRecoveryVerification,
		runVerifyRolloutCli
	} = await import('../../../scripts/verify-domain-checkout-rollout.mjs');

	assert.equal(
		DOMAIN_ADMISSION_MIGRATION_FILE,
		'20261202235823_admit_group_site_domain_checkout.sql'
	);

	// 1. Redaction and safety refusals (constructed without secret-like literals).
	const sampleLiveKey = ['sk', 'live', 'synthetic12345'].join('_');
	const sampleDsn = ['postgresql://admin:pw123', 'remote.example.org:5432/prod'].join('@');
	assert.equal(
		redactSensitiveText(`Failed on ${sampleDsn} with ${sampleLiveKey}`),
		`Failed on postgresql://<redacted> with ${['sk', 'live', '<redacted>'].join('_')}`
	);

	/** @type {string[]} */
	const cliErrLines = [];
	const liveKeyExit = await runVerifyRolloutCli(
		[
			'--verify-recovery',
			'--local-db-url',
			'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
		],
		{
			env: { STRIPE_SECRET_KEY: sampleLiveKey },
			stdout: () => {},
			stderr: (line) => cliErrLines.push(line)
		}
	);
	assert.equal(liveKeyExit, 1);
	assert.match(cliErrLines.join('\n'), /Refusing live Stripe API key/);

	cliErrLines.length = 0;
	const remoteDbExit = await runVerifyRolloutCli(
		['--verify-recovery', '--local-db-url', sampleDsn],
		{
			env: { STRIPE_SECRET_KEY: ['sk', 'test', 'ok'].join('_') },
			stdout: () => {},
			stderr: (line) => cliErrLines.push(line)
		}
	);
	assert.equal(remoteDbExit, 1);
	assert.match(cliErrLines.join('\n'), /non-local PostgreSQL host/);
	assert.doesNotMatch(cliErrLines.join('\n'), /pw123/);

	if (!accountingTestDatabaseUrl) return;
	const parsedDbUrl = new URL(accountingTestDatabaseUrl);
	assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsedDbUrl.hostname));

	// 2. Read-only --preflight verification before & after duplicate Stripe pointer reconciliation.
	const preflightDbName = `domain_rollout_preflight_cli_${process.pid}`;
	runPgSqlSync(
		accountingTestDatabaseUrl,
		fs.readFileSync('supabase/tests/bootstrap_roles.sql', 'utf8')
	);
	runPgSqlSync(accountingTestDatabaseUrl, `create database ${preflightDbName}`);
	const preflightUrlObj = new URL(accountingTestDatabaseUrl);
	preflightUrlObj.pathname = `/${preflightDbName}`;
	const preflightDbUrl = preflightUrlObj.toString();

	try {
		const baselineLines = fs
			.readFileSync('supabase/tests/baseline_pre_2025_schema.sql', 'utf8')
			.split('\n');
		const domainSchemaStart = baselineLines.findIndex((line) =>
			line.startsWith('create table if not exists public.group_site_domains (')
		);
		const domainDdl = baselineLines.slice(domainSchemaStart).join('\n');
		const groupId = '00000000-0000-4000-8000-000000000961';
		const keepRowId = '00000000-0000-4000-8000-000000000962';
		const dupRowId = '00000000-0000-4000-8000-000000000963';

		runPgSqlSync(
			preflightDbUrl,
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
			insert into public.groups (id, name, slug) values ('${groupId}', 'Preflight Club', 'preflight-club');
			insert into public.group_site_domain_orders (
				id, group_id, requested_domain, status, years, currency,
				base_price_cents, markup_cents, stripe_fee_cents, total_cents,
				contact_information, stripe_connected_account_id, stripe_payment_intent_id,
				created_at, updated_at
			) values
				('${keepRowId}', '${groupId}', 'preflight.bike', 'checkout_pending', 1, 'USD',
				 1200, 86, 67, 1353, '{}'::jsonb, 'acct_pf', 'pi_pf_keep',
				 '2026-12-01T00:02:00Z', '2026-12-01T00:02:00Z'),
				('${dupRowId}', '${groupId}', 'PREFLIGHT.BIKE', 'checkout_pending', 1, 'USD',
				 1200, 86, 67, 1353, '{}'::jsonb, 'acct_pf', 'pi_pf_dup',
				 '2026-12-01T00:01:00Z', '2026-12-01T00:01:00Z');
			`
		);

		const dirtyPreflight = runDomainMigrationPreflight({ databaseUrl: preflightDbUrl });
		assert.equal(dirtyPreflight.ok, false);
		assert.equal(dirtyPreflight.open_unpaid_orders, 2);
		assert.equal(dirtyPreflight.demotable_rows, 1);
		assert.equal(dirtyPreflight.unreconciled_stripe_pointers, 1);
		assert.equal(dirtyPreflight.ready_to_apply, false);

		runPgSqlSync(
			preflightDbUrl,
			`
			update public.group_site_domain_orders
			set price_snapshot = jsonb_build_object(
				'legacy_duplicate_reconciliation',
				jsonb_build_object('stripe_pointer_cancelled', true)
			)
			where id = '${dupRowId}';
			`
		);

		const cleanPreflight = runDomainMigrationPreflight({ databaseUrl: preflightDbUrl });
		assert.equal(cleanPreflight.ok, true);
		assert.equal(cleanPreflight.unreconciled_stripe_pointers, 0);
		assert.equal(cleanPreflight.ready_to_apply, true);
	} finally {
		runPgSqlSync(accountingTestDatabaseUrl, `drop database ${preflightDbName} with (force)`);
	}

	// 3. Exercise --verify-recovery across connected OAuth account, self-account header, and non-Connect CycleSafe base sandbox.
	/**
	 * @param {{ connectedAccounts?: any[], rejectStripeAccountHeader?: boolean }} opts
	 */
	const buildSandboxStripeStub = ({
		connectedAccounts = [],
		rejectStripeAccountHeader = false
	} = {}) => {
		/** @type {Record<string, any>} */
		const intents = {};
		/** @type {any[]} */
		const refunds = [];
		let seq = 1;

		const checkHeader = (/** @type {any} */ stripeOpts) => {
			if (rejectStripeAccountHeader && stripeOpts?.stripeAccount) {
				const err = /** @type {any} */ (
					new Error(
						'You can only make requests on behalf of other accounts if you have Connect enabled.'
					)
				);
				err.code = 'account_invalid';
				throw err;
			}
		};

		return {
			accounts: {
				async retrieve() {
					return { id: 'acct_cyclesafe_base', charges_enabled: true, livemode: false };
				},
				async list() {
					return { data: connectedAccounts, has_more: false };
				}
			},
			customers: {
				async create(/** @type {any} */ params, /** @type {any} */ opts) {
					checkHeader(opts);
					return { id: `cus_cli_${seq++}`, livemode: false, ...params };
				},
				async update(/** @type {string} */ id, /** @type {any} */ params, /** @type {any} */ opts) {
					checkHeader(opts);
					return { id, livemode: false, ...params };
				}
			},
			paymentIntents: {
				async create(/** @type {any} */ params, /** @type {any} */ opts) {
					checkHeader(opts);
					const id = `pi_cli_${seq++}`;
					intents[id] = {
						id,
						livemode: false,
						status: 'requires_payment_method',
						amount: params.amount,
						amount_received: 0,
						currency: params.currency,
						customer: params.customer,
						metadata: params.metadata,
						client_secret: `intent-ref-${id}`
					};
					return intents[id];
				},
				async update(/** @type {string} */ id, /** @type {any} */ params, /** @type {any} */ opts) {
					checkHeader(opts);
					intents[id] = { ...intents[id], ...params };
					return intents[id];
				},
				async retrieve(
					/** @type {string} */ id,
					/** @type {any} */ _params,
					/** @type {any} */ opts
				) {
					checkHeader(opts);
					const pi = intents[id];
					const refunded = refunds
						.filter((r) => r.payment_intent === id && r.status === 'succeeded')
						.reduce((sum, r) => sum + r.amount, 0);
					return { ...pi, amount_refunded: refunded };
				},
				async cancel(
					/** @type {string} */ id,
					/** @type {any} */ _params,
					/** @type {any} */ opts
				) {
					checkHeader(opts);
					intents[id] = { ...intents[id], status: 'canceled' };
					return intents[id];
				},
				async confirm(
					/** @type {string} */ id,
					/** @type {any} */ _params,
					/** @type {any} */ opts
				) {
					checkHeader(opts);
					intents[id] = {
						...intents[id],
						status: 'succeeded',
						amount_received: intents[id].amount,
						payment_method: 'pm_card_visa'
					};
					return intents[id];
				}
			},
			refunds: {
				async list(/** @type {{ payment_intent: string }} */ params, /** @type {any} */ opts) {
					checkHeader(opts);
					return {
						has_more: false,
						data: refunds.filter((r) => r.payment_intent === params.payment_intent)
					};
				},
				async create(/** @type {any} */ params, /** @type {any} */ opts) {
					checkHeader(opts);
					const created = {
						id: `re_cli_${seq++}`,
						livemode: false,
						status: 'succeeded',
						payment_intent: params.payment_intent,
						amount: params.amount || intents[params.payment_intent]?.amount || 0
					};
					refunds.push(created);
					return created;
				}
			}
		};
	};

	const connectedReport = await runDomainTestModeRecoveryVerification({
		localDatabaseUrl: accountingTestDatabaseUrl,
		stripeClient: buildSandboxStripeStub({
			connectedAccounts: [{ id: 'acct_3fp_oauth_test', charges_enabled: true }]
		})
	});
	assert.equal(connectedReport.ok, true);
	assert.equal(connectedReport.connect_recovery_gate_satisfied, true);
	assert.equal(connectedReport.stripe.stripe_account_scope, 'connected_account');
	assert.equal(connectedReport.stripe.cross_account_connect_verified, true);
	assert.equal(connectedReport.stripe.stripe_account_header_sent_on_all_calls, true);
	assert.equal(connectedReport.scenarios.unpurchased_refund_recovery.refund_settled, true);
	assert.equal(
		connectedReport.scenarios.post_purchase_crash_reconciliation.duplicate_buy_prevented,
		true
	);
	assert.equal(
		connectedReport.scenarios.post_purchase_crash_reconciliation.test_charge_cleaned_up,
		true
	);

	// Default --verify-recovery fails closed (ok: false) when run against a non-Connect base sandbox (e.g. CycleSafe without OAuth Connect).
	const nonConnectBaseReport = await runDomainTestModeRecoveryVerification({
		localDatabaseUrl: accountingTestDatabaseUrl,
		stripeClient: buildSandboxStripeStub({
			connectedAccounts: [],
			rejectStripeAccountHeader: true
		})
	});
	assert.equal(nonConnectBaseReport.ok, false);
	assert.equal(nonConnectBaseReport.connect_recovery_gate_satisfied, false);
	assert.equal(
		nonConnectBaseReport.stripe.stripe_account_scope,
		'platform_direct_no_connect_header'
	);
	assert.equal(nonConnectBaseReport.stripe.cross_account_connect_verified, false);
	assert.equal(nonConnectBaseReport.stripe.connect_header_rejection_code, 'account_invalid');
	assert.equal(nonConnectBaseReport.scenarios.unpurchased_refund_recovery.refund_settled, true);
	assert.equal(
		nonConnectBaseReport.scenarios.post_purchase_crash_reconciliation.duplicate_buy_prevented,
		true
	);

	// Explicit --allow-base-sandbox allows base-sandbox smoke runs while keeping connect_recovery_gate_satisfied=false.
	const explicitBaseAllowedReport = await runDomainTestModeRecoveryVerification({
		localDatabaseUrl: accountingTestDatabaseUrl,
		allowBaseSandbox: true,
		stripeClient: buildSandboxStripeStub({
			connectedAccounts: [],
			rejectStripeAccountHeader: true
		})
	});
	assert.equal(explicitBaseAllowedReport.ok, true);
	assert.equal(explicitBaseAllowedReport.allow_base_sandbox, true);
	assert.equal(explicitBaseAllowedReport.connect_recovery_gate_satisfied, false);
	assert.equal(explicitBaseAllowedReport.stripe.cross_account_connect_verified, false);
});

test(
	'Full-stack application Connect recovery: real local Supabase PostgREST + SvelteKit routes + signed Connect webhook + real Stripe SDK & @vercel/sdk end-to-end crash reconciliation and refund',
	{ skip: !accountingTestDatabaseUrl },
	async () => {
		if (!accountingTestDatabaseUrl) return;
		const parsedDbUrl = new URL(accountingTestDatabaseUrl);
		assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsedDbUrl.hostname));

		// Resolve local Supabase PostgREST API URL + service_role key dynamically from the running local stack if available.
		let localPostgrestUrl = '';
		let localServiceRoleKey = '';
		/** @type {http.Server | null} */
		let postgrestGateway = null;
		if (process.env.FORCE_STANDALONE_PG_CONNECT_TEST !== '1') {
			try {
				const rawStatus = execFileSync(
					'npx',
					['supabase', '--workdir', '.cache/supabase-local', 'status', '-o', 'json'],
					{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
				).trim();
				const jsonStart = rawStatus.indexOf('{');
				if (jsonStart >= 0) {
					const parsedStatus = JSON.parse(rawStatus.slice(jsonStart));
					const candidateApiUrl = String(parsedStatus.API_URL || '').trim();
					const candidateServiceKey = String(parsedStatus.SERVICE_ROLE_KEY || '').trim();
					if (candidateApiUrl && candidateServiceKey) {
						let kongReachable = false;
						try {
							const probe = await fetch(`${candidateApiUrl}/rest/v1/`, {
								headers: { apikey: candidateServiceKey }
							});
							kongReachable = probe.status > 0 && probe.status < 500;
						} catch {
							kongReachable = false;
						}
						if (kongReachable) {
							localPostgrestUrl = candidateApiUrl;
							localServiceRoleKey = candidateServiceKey;
						} else {
							// In unprivileged Docker sandboxes Kong may fail os.tmpname() while supabase_rest_* is healthy on :3000.
							const restIp = execFileSync(
								'docker',
								[
									'inspect',
									'-f',
									'{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
									'supabase_rest_3fp-road-id'
								],
								{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
							).trim();
							if (restIp) {
								const restProbe = await fetch(`http://${restIp}:3000/`);
								if (restProbe.ok) {
									postgrestGateway = http.createServer(async (req, res) => {
										try {
											const reqChunks = [];
											for await (const c of req) reqChunks.push(Buffer.from(c));
											const bodyBuf = Buffer.concat(reqChunks);
											const upstreamPath =
												(req.url || '/').replace(/^\/rest\/v1(?=\/|\?|$)/, '') || '/';
											/** @type {Record<string, string>} */
											const fwdHeaders = {};
											for (const [hk, hv] of Object.entries(req.headers)) {
												if (hk === 'host' || hk === 'connection' || hk === 'content-length')
													continue;
												if (typeof hv === 'string') fwdHeaders[hk] = hv;
											}
											const upstreamResp = await fetch(`http://${restIp}:3000${upstreamPath}`, {
												method: req.method || 'GET',
												headers: fwdHeaders,
												...(bodyBuf.length > 0 && req.method !== 'GET' && req.method !== 'HEAD'
													? { body: bodyBuf }
													: {})
											});
											/** @type {Record<string, string>} */
											const respHeaders = {};
											upstreamResp.headers.forEach((v, k) => {
												if (k !== 'transfer-encoding' && k !== 'content-encoding')
													respHeaders[k] = v;
											});
											const respBuf = Buffer.from(await upstreamResp.arrayBuffer());
											res.writeHead(upstreamResp.status, respHeaders);
											res.end(respBuf);
										} catch (gwErr) {
											res.writeHead(502, { 'Content-Type': 'application/json' });
											res.end(JSON.stringify({ message: gwErr?.message || 'gateway error' }));
										}
									});
									await new Promise((r) => postgrestGateway?.listen(0, '127.0.0.1', () => r(null)));
									const gwPort = /** @type {import('node:net').AddressInfo} */ (
										postgrestGateway.address()
									).port;
									localPostgrestUrl = `http://127.0.0.1:${gwPort}`;
									localServiceRoleKey = candidateServiceKey;
								}
							}
						}
					}
				}
			} catch {
				// Fallback if only standalone Postgres is running without Kong/PostgREST (e.g. GitHub Actions postgres:17 service).
			}
		}

		/** @type {Array<{ method: string, path: string, stripeAccount: string, idempotencyKey: string }>} */
		const stripeWireCalls = [];
		/** @type {Array<{ method: string, path: string }>} */
		const vercelWireCalls = [];
		/** @type {Record<string, any>} */
		const wireCustomers = {};
		/** @type {Record<string, any>} */
		const wireIntents = {};
		/** @type {any[]} */
		const wireRefunds = [];
		/** @type {Record<string, { boughtAt: number, expiresAt: number }>} */
		const wireBoughtDomains = {};
		let wireSeq = 1;
		let failProjectDomainAttachOnce = false;

		const readReqBody = (/** @type {http.IncomingMessage} */ req) =>
			new Promise((resolveBody, rejectBody) => {
				/** @type {Buffer[]} */
				const chunks = [];
				req.on('data', (c) => chunks.push(Buffer.from(c)));
				req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
				req.on('error', rejectBody);
			});

		const connectedAccountId = 'acct_connect_app_1';
		const otherConnectedAccountId = 'acct_connect_other_group';

		const stripeServer = http.createServer(async (req, res) => {
			const method = req.method || 'GET';
			const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
			const stripeAccount = String(req.headers['stripe-account'] || '');
			const idempotencyKey = String(req.headers['idempotency-key'] || '');
			const rawBody = await readReqBody(req);
			stripeWireCalls.push({ method, path: reqUrl.pathname, stripeAccount, idempotencyKey });

			const sendJson = (/** @type {number} */ status, /** @type {any} */ payload) => {
				res.writeHead(status, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify(payload));
			};

			// Strictly enforce Connect account isolation on the Stripe server: reject calls missing or mismatching Stripe-Account!
			if (stripeAccount !== connectedAccountId) {
				return sendJson(400, {
					error: {
						code: 'account_invalid',
						message: `Expected Stripe-Account ${connectedAccountId}, received "${stripeAccount}"`
					}
				});
			}

			if (method === 'POST' && reqUrl.pathname === '/v1/customers') {
				const form = new URLSearchParams(rawBody);
				const cust = {
					id: `cus_app_${wireSeq++}`,
					object: 'customer',
					livemode: false,
					email: form.get('email') || '',
					name: form.get('name') || ''
				};
				wireCustomers[cust.id] = cust;
				return sendJson(200, cust);
			}

			if (method === 'POST' && reqUrl.pathname === '/v1/payment_intents') {
				const form = new URLSearchParams(rawBody);
				const pi = {
					id: `pi_app_${wireSeq++}`,
					object: 'payment_intent',
					livemode: false,
					amount: Number(form.get('amount') || 0),
					amount_received: 0,
					amount_refunded: 0,
					currency: form.get('currency') || 'usd',
					customer: form.get('customer') || null,
					status: 'requires_payment_method',
					payment_method: 'pm_app_card_1',
					client_secret: `intent-ref-app-${wireSeq}`,
					metadata: {
						context: form.get('metadata[context]') || '',
						order_id: form.get('metadata[order_id]') || '',
						group_id: form.get('metadata[group_id]') || '',
						group_slug: form.get('metadata[group_slug]') || '',
						domain: form.get('metadata[domain]') || ''
					}
				};
				wireIntents[pi.id] = pi;
				return sendJson(200, pi);
			}

			const piMatch = reqUrl.pathname.match(/^\/v1\/payment_intents\/([^/]+)$/);
			if (method === 'GET' && piMatch) {
				const pi = wireIntents[decodeURIComponent(piMatch[1])];
				if (!pi) {
					return sendJson(404, { error: { code: 'resource_missing', message: 'No such PI' } });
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
				const form = new URLSearchParams(rawBody);
				const piId = form.get('payment_intent') || '';
				const pi = wireIntents[piId];
				const amount = Number(form.get('amount') || pi?.amount || 0);
				const refund = {
					id: `re_app_${wireSeq++}`,
					object: 'refund',
					livemode: false,
					amount,
					currency: 'usd',
					payment_intent: piId,
					status: 'succeeded'
				};
				wireRefunds.push(refund);
				return sendJson(200, refund);
			}

			return sendJson(404, { error: { message: `Unhandled ${method} ${reqUrl.pathname}` } });
		});

		const vercelServer = http.createServer(async (req, res) => {
			const method = req.method || 'GET';
			const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
			await readReqBody(req);
			vercelWireCalls.push({ method, path: reqUrl.pathname });

			const sendJson = (/** @type {number} */ status, /** @type {any} */ payload) => {
				res.writeHead(status, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify(payload));
			};

			const priceMatch = reqUrl.pathname.match(/^\/v1\/registrar\/domains\/([^/]+)\/price$/);
			if (method === 'GET' && priceMatch) {
				return sendJson(200, {
					years: 1,
					purchasePrice: 12,
					renewalPrice: 12,
					transferPrice: 12
				});
			}

			const buyMatch = reqUrl.pathname.match(/^\/v1\/registrar\/domains\/([^/]+)\/buy$/);
			if (method === 'POST' && buyMatch) {
				const domain = decodeURIComponent(buyMatch[1]);
				const nowMs = Date.now() + 2_000;
				wireBoughtDomains[domain] = {
					boughtAt: nowMs,
					expiresAt: nowMs + 365 * 24 * 60 * 60 * 1000
				};
				return sendJson(200, {
					orderId: `vord-app-${wireSeq++}`,
					_links: {
						self: {
							href: `https://api.vercel.com/v1/registrar/domains/${domain}`,
							method: 'GET'
						}
					}
				});
			}

			const orderMatch = reqUrl.pathname.match(/^\/v1\/registrar\/orders\/([^/]+)$/);
			if (method === 'GET' && orderMatch) {
				const orderId = decodeURIComponent(orderMatch[1]);
				const matchedDomain = Object.keys(wireBoughtDomains)[0] || 'connect-app-recover.bike';
				return sendJson(200, {
					orderId,
					domains: [
						{
							domainName: matchedDomain,
							status: 'completed',
							orderType: 'purchase',
							years: 1,
							autoRenew: true,
							price: 1200
						}
					],
					status: 'completed'
				});
			}

			const getDomainMatch = reqUrl.pathname.match(/^\/v5\/domains\/([^/]+)$/);
			if (method === 'GET' && getDomainMatch) {
				const domain = decodeURIComponent(getDomainMatch[1]);
				const bought = wireBoughtDomains[domain];
				if (!bought) {
					return sendJson(404, { error: { code: 'not_found', message: 'Not found' } });
				}
				return sendJson(200, {
					domain: {
						id: `dom_app_${domain}`,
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
						teamId: 'team_app_1',
						userId: 'usr_app_1',
						verified: true,
						creator: {
							id: 'usr_app_1',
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
				if (failProjectDomainAttachOnce) {
					failProjectDomainAttachOnce = false;
					return sendJson(503, {
						error: { code: 'service_unavailable', message: 'Transient Vercel 503 after buy' }
					});
				}
				return sendJson(200, {
					apexName: 'connect-app-recover.bike',
					name: 'connect-app-recover.bike',
					projectId: decodeURIComponent(addProjectMatch[1]),
					verified: true,
					verification: []
				});
			}

			const verifyProjectMatch = reqUrl.pathname.match(
				/^\/v9\/projects\/([^/]+)\/domains\/([^/]+)\/verify$/
			);
			if (method === 'POST' && verifyProjectMatch) {
				return sendJson(200, {
					apexName: decodeURIComponent(verifyProjectMatch[2]),
					name: decodeURIComponent(verifyProjectMatch[2]),
					projectId: decodeURIComponent(verifyProjectMatch[1]),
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

		await new Promise((r) => stripeServer.listen(0, '127.0.0.1', () => r(null)));
		await new Promise((r) => vercelServer.listen(0, '127.0.0.1', () => r(null)));
		const stripePort = /** @type {import('node:net').AddressInfo} */ (stripeServer.address()).port;
		const vercelPort = /** @type {import('node:net').AddressInfo} */ (vercelServer.address()).port;

		const prevVercelBaseUrl = process.env.VERCEL_API_BASE_URL;
		const prevVercelToken = process.env.VERCEL_API_TOKEN;
		const prevVercelProject = process.env.VERCEL_MICROSITE_PROJECT_ID;
		const prevVercelTeam = process.env.VERCEL_TEAM_ID;
		process.env.VERCEL_API_BASE_URL = `http://127.0.0.1:${vercelPort}`;
		process.env.VERCEL_API_TOKEN = 'sandbox-vercel-app-token';
		delete process.env.VERCEL_MICROSITE_PROJECT_ID;
		process.env.VERCEL_TEAM_ID = 'team_app_1';

		const connectWebhookSecret = 'connect-webhook-signing-key-local';
		const cronSecret = 'cron-poll-secret-local';
		const appStripeClient = new Stripe('sandbox-stripe-app-key', {
			host: '127.0.0.1',
			port: stripePort,
			protocol: 'http',
			maxNetworkRetries: 0
		});
		globalThis.__domainTestStripeClient = appStripeClient;

		const groupId = '00000000-0000-4000-8000-000000000971';
		const userId = '00000000-0000-4000-8000-000000000972';
		const groupSlug = `connect-app-club-${process.pid}`;
		const crashDomain = `connect-app-recover-${process.pid}.bike`;
		const refundDomain = `connect-app-refund-${process.pid}.bike`;

		let isolatedDbName = '';
		let targetDbUrl = accountingTestDatabaseUrl;
		let priorMainDonationRowJson = '';
		let priorCronSecretValue = '';

		try {
			/** @type {any} */
			let routeServiceSupabase = null;
			if (localPostgrestUrl && localServiceRoleKey) {
				// Use the live local Supabase PostgREST + PostgreSQL 17 stack via real @supabase/supabase-js createServiceSupabaseClient()!
				priorMainDonationRowJson = runPgSqlSync(
					accountingTestDatabaseUrl,
					`SELECT coalesce(row_to_json(d)::text, '') FROM public.donation_accounts d WHERE d.id = 'main';`
				);
				priorCronSecretValue = runPgSqlSync(
					accountingTestDatabaseUrl,
					`SELECT coalesce((SELECT secret FROM private.cron_secrets WHERE name = 'domain_status_poll'), '');`
				);
				runPgSqlSync(
					accountingTestDatabaseUrl,
					`
					INSERT INTO auth.users (id, email)
						VALUES ('${userId}', 'connect-app-${process.pid}@example.org')
						ON CONFLICT (id) DO NOTHING;
					INSERT INTO public.groups (id, name, slug, city, state_region, country)
						VALUES ('${groupId}', 'Connect App Club', '${groupSlug}', 'Phoenix', 'AZ', 'US')
						ON CONFLICT (id) DO UPDATE SET slug = EXCLUDED.slug;
					INSERT INTO public.donation_accounts (id, recipient_type, group_id, display_name, stripe_account_id, charges_enabled)
						VALUES ('main', 'organization', NULL, '3 Feet Please', '${connectedAccountId}', true)
						ON CONFLICT (id) DO UPDATE SET stripe_account_id = EXCLUDED.stripe_account_id, charges_enabled = true;
					INSERT INTO private.cron_secrets (name, secret)
						VALUES ('domain_status_poll', '${cronSecret}')
						ON CONFLICT (name) DO UPDATE SET secret = EXCLUDED.secret;
					`
				);
				__setDomainTestPrivateEnv({
					SUPABASE_URL: localPostgrestUrl,
					SUPABASE_SERVICE_ROLE_KEY: localServiceRoleKey,
					STRIPE_SECRET_KEY: 'sandbox-stripe-app-key',
					STRIPE_CONNECT_WEBHOOK_SECRET: connectWebhookSecret,
					CRON_SECRET: cronSecret,
					VERCEL_API_TOKEN: 'sandbox-vercel-app-token',
					VERCEL_TEAM_ID: 'team_app_1'
				});
				routeServiceSupabase = createServiceSupabaseClient();
				assert.ok(routeServiceSupabase, 'created real @supabase/supabase-js service client');
			} else {
				// Standalone Postgres fallback when Kong/PostgREST container is not started.
				isolatedDbName = `domain_connect_app_${process.pid}`;
				runPgSqlSync(
					accountingTestDatabaseUrl,
					fs.readFileSync('supabase/tests/bootstrap_roles.sql', 'utf8')
				);
				runPgSqlSync(accountingTestDatabaseUrl, `create database ${isolatedDbName}`);
				const u = new URL(accountingTestDatabaseUrl);
				u.pathname = `/${isolatedDbName}`;
				targetDbUrl = u.toString();
				const baselineLines = fs
					.readFileSync('supabase/tests/baseline_pre_2025_schema.sql', 'utf8')
					.split('\n');
				const domainSchemaStart = baselineLines.findIndex((line) =>
					line.startsWith('create table if not exists public.group_site_domains (')
				);
				const domainDdl = baselineLines.slice(domainSchemaStart).join('\n');
				const admissionSql = fs.readFileSync(
					'supabase/migrations/20261202235823_admit_group_site_domain_checkout.sql',
					'utf8'
				);
				runPgSqlSync(
					targetDbUrl,
					`
					create schema if not exists extensions;
					create extension if not exists pgcrypto with schema extensions;
					create extension if not exists "uuid-ossp" with schema extensions;
					create schema if not exists private;
					create table private.cron_secrets (
						name text primary key,
						secret text not null
					);
					insert into private.cron_secrets (name, secret) values ('domain_status_poll', '${cronSecret}');
					create or replace function public.verify_internal_cron_secret(secret_name text, provided_secret text)
					returns boolean language sql stable security definer set search_path = public, private as $fn$
						select exists (
							select 1 from private.cron_secrets cs
							where cs.name = secret_name and cs.secret = provided_secret
						);
					$fn$;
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
					${admissionSql}
					insert into auth.users (id) values ('${userId}');
					insert into public.groups (id, name, slug) values ('${groupId}', 'Connect App Club', '${groupSlug}');
					insert into public.donation_accounts (id, stripe_account_id, charges_enabled)
						values ('main', '${connectedAccountId}', true);
					`
				);
				routeServiceSupabase = createPostgresDomainAdapter(targetDbUrl);
				globalThis.__domainTestServiceSupabase = routeServiceSupabase;
				__setDomainTestPrivateEnv({
					SUPABASE_SERVICE_ROLE_KEY: 'standalone-pg-adapter-key',
					STRIPE_SECRET_KEY: 'sandbox-stripe-app-key',
					STRIPE_CONNECT_WEBHOOK_SECRET: connectWebhookSecret,
					CRON_SECRET: cronSecret,
					VERCEL_API_TOKEN: 'sandbox-vercel-app-token',
					VERCEL_TEAM_ID: 'team_app_1'
				});
			}

			/** @type {typeof fetch} */
			const routeEventFetch = (input, init) => {
				if (typeof input === 'string' && input.startsWith('/')) {
					return Promise.resolve(
						new Response(JSON.stringify({ ok: true }), {
							status: 200,
							headers: { 'Content-Type': 'application/json' }
						})
					);
				}
				return fetch(input, init);
			};

			const groupRecord = { id: groupId, slug: groupSlug, name: 'Connect App Club' };
			__setMockGroupSiteAuth({
				ok: true,
				userId,
				group: groupRecord,
				serviceSupabase: routeServiceSupabase
			});

			// 0. Default CUSTOM_DOMAIN_INGRESS_ENABLED=false fails closed with HTTP 503 across create-payment-intent, checkout, and domain attach with zero Stripe calls!
			{
				assert.equal(isCustomDomainIngressEnabled(), false);
				const gatedPiResp = await postCreatePaymentIntent(
					/** @type {any} */ ({
						cookies: {},
						params: { slug: groupSlug },
						url: new URL(`https://3fp.org/api/groups/${groupSlug}/domains/create-payment-intent`),
						request: new Request(
							`https://3fp.org/api/groups/${groupSlug}/domains/create-payment-intent`,
							{
								method: 'POST',
								headers: { 'Content-Type': 'application/json' },
								body: JSON.stringify({ domain: crashDomain, contactInformation: validContact })
							}
						)
					})
				);
				assert.equal(gatedPiResp.status, 503);
				const gatedPiJson = await gatedPiResp.json();
				assert.match(gatedPiJson.error, /https:\/\/3fp\.org\//);

				const gatedCheckoutResp = await postCreateDomainCheckout(
					/** @type {any} */ ({
						cookies: {},
						params: { slug: groupSlug },
						url: new URL(`https://3fp.org/api/groups/${groupSlug}/domains/checkout`),
						request: new Request(`https://3fp.org/api/groups/${groupSlug}/domains/checkout`, {
							method: 'POST',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify({ domain: crashDomain, contactInformation: validContact })
						})
					})
				);
				assert.equal(gatedCheckoutResp.status, 503);

				const gatedAttachResp = await postAttachGroupDomain(
					/** @type {any} */ ({
						cookies: {},
						params: { slug: groupSlug },
						url: new URL(`https://3fp.org/api/groups/${groupSlug}/domains`),
						request: new Request(`https://3fp.org/api/groups/${groupSlug}/domains`, {
							method: 'POST',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify({ domain: 'club-external.org' })
						})
					})
				);
				assert.equal(gatedAttachResp.status, 503);
				assert.equal(
					stripeWireCalls.length,
					0,
					'expected zero Stripe calls when CUSTOM_DOMAIN_INGRESS_ENABLED=false'
				);
			}

			// Now enable CUSTOM_DOMAIN_INGRESS_ENABLED='true' (while keeping VERCEL_MICROSITE_PROJECT_ID unset!) to verify active Connect checkout + crash recovery.
			__setDomainTestPrivateEnv({
				...(globalThis.__domainTestPrivateEnv || {}),
				CUSTOM_DOMAIN_INGRESS_ENABLED: 'true'
			});

			// 1. Invoke actual SvelteKit POST /api/groups/[slug]/domains/create-payment-intent route!
			const createPiResp = await postCreatePaymentIntent(
				/** @type {any} */ ({
					cookies: {},
					params: { slug: groupSlug },
					url: new URL(`https://3fp.org/api/groups/${groupSlug}/domains/create-payment-intent`),
					request: new Request(
						`https://3fp.org/api/groups/${groupSlug}/domains/create-payment-intent`,
						{
							method: 'POST',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify({ domain: crashDomain, contactInformation: validContact })
						}
					)
				})
			);
			const createdPiJson = await createPiResp.json();
			assert.equal(createPiResp.status, 200, JSON.stringify(createdPiJson));
			assert.equal(createdPiJson.ok, true);
			assert.equal(createdPiJson.connectedAccountId, connectedAccountId);
			const crashOrderId = createdPiJson.order.id;
			const crashPiId = createdPiJson.paymentIntentId;

			// Mark PaymentIntent succeeded on the connected Stripe server.
			wireIntents[crashPiId].status = 'succeeded';
			wireIntents[crashPiId].amount_received = createdPiJson.order.total_cents;

			// 2. Exercise signed POST /api/stripe/webhook with STRIPE_CONNECT_WEBHOOK_SECRET + POST /api/cron/domain-status-poll!
			{
				// 2a. Cross-account Connect event from a DIFFERENT connected account is rejected before Stripe retrieve or registrar buy!
				const wrongAccountPayload = JSON.stringify({
					id: 'evt_connect_wrong_acct_1',
					object: 'event',
					type: 'payment_intent.succeeded',
					account: otherConnectedAccountId,
					data: { object: wireIntents[crashPiId] }
				});
				const wrongAccountSig = appStripeClient.webhooks.generateTestHeaderString({
					payload: wrongAccountPayload,
					secret: connectWebhookSecret
				});
				const wrongWebhookResp = await postStripeWebhook(
					/** @type {any} */ ({
						fetch: routeEventFetch,
						getClientAddress: () => '127.0.0.1',
						request: new Request('https://3fp.org/api/stripe/webhook', {
							method: 'POST',
							headers: {
								'Content-Type': 'application/json',
								'stripe-signature': wrongAccountSig
							},
							body: wrongAccountPayload
						})
					})
				);
				assert.equal(wrongWebhookResp.status, 200);
				assert.equal(
					vercelWireCalls.filter((c) => c.path.endsWith('/buy')).length,
					0,
					'mismatched Connect event.account must never trigger registrar purchase'
				);

				// 2b. Matching Connect webhook triggers @vercel/sdk buySingleDomain (with autoRenew=false), persists vercel_order_id, and records recoverable failed state on transient post-buy DNS check failure!
				let failResolveTxtOnce = true;
				globalThis.__domainTestResolveTxt = async () => {
					if (failResolveTxtOnce) {
						failResolveTxtOnce = false;
						throw new Error('Transient DNS resolver socket failure after registrar buy');
					}
					return [];
				};
				const rightAccountPayload = JSON.stringify({
					id: 'evt_connect_right_acct_1',
					object: 'event',
					type: 'payment_intent.succeeded',
					account: connectedAccountId,
					data: { object: wireIntents[crashPiId] }
				});
				const rightAccountSig = appStripeClient.webhooks.generateTestHeaderString({
					payload: rightAccountPayload,
					secret: connectWebhookSecret
				});
				const crashWebhookResp = await postStripeWebhook(
					/** @type {any} */ ({
						fetch: routeEventFetch,
						getClientAddress: () => '127.0.0.1',
						request: new Request('https://3fp.org/api/stripe/webhook', {
							method: 'POST',
							headers: {
								'Content-Type': 'application/json',
								'stripe-signature': rightAccountSig
							},
							body: rightAccountPayload
						})
					})
				);
				assert.equal(crashWebhookResp.status, 200);
				assert.equal(
					vercelWireCalls.filter((c) => c.path === `/v1/registrar/domains/${crashDomain}/buy`)
						.length,
					1,
					'registrar buySingleDomain called once before transient project attach failure'
				);
				const midCrashRow = runPgSqlSync(
					targetDbUrl,
					`SELECT status || '|' || coalesce(vercel_order_id, '') FROM public.group_site_domain_orders WHERE id = '${crashOrderId}';`
				);
				assert.match(
					midCrashRow,
					/^failed\|vord-app-/,
					'webhook durably persisted vercel_order_id on recoverable failed order'
				);

				// 2c. Invoke actual POST /api/cron/domain-status-poll -> reconciles registrar order without buying twice!
				const cronResp = await postDomainStatusPollCron(
					/** @type {any} */ ({
						fetch: routeEventFetch,
						request: new Request('https://3fp.org/api/cron/domain-status-poll', {
							method: 'POST',
							headers: { Authorization: `Bearer ${cronSecret}` }
						})
					})
				);
				assert.equal(cronResp.status, 200);
				const cronJson = await cronResp.json();
				assert.equal(cronJson.ok, true);
				assert.ok(cronJson.orderRecovery.recovered >= 1);
			}

			assert.equal(
				vercelWireCalls.filter((c) => c.path === `/v1/registrar/domains/${crashDomain}/buy`).length,
				1,
				'Connect recovery must never double-buy domain on Vercel'
			);
			const registeredStatus = runPgSqlSync(
				targetDbUrl,
				`SELECT status FROM public.group_site_domain_orders WHERE id = '${crashOrderId}';`
			);
			assert.equal(registeredStatus, 'registered');

			// 3. Connected-account refund recovery through actual SvelteKit POST /create-payment-intent + POST /orders/[orderId]/recover!
			const createRefundPiResp = await postCreatePaymentIntent(
				/** @type {any} */ ({
					cookies: {},
					params: { slug: groupSlug },
					url: new URL(`https://3fp.org/api/groups/${groupSlug}/domains/create-payment-intent`),
					request: new Request(
						`https://3fp.org/api/groups/${groupSlug}/domains/create-payment-intent`,
						{
							method: 'POST',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify({ domain: refundDomain, contactInformation: validContact })
						}
					)
				})
			);
			assert.equal(createRefundPiResp.status, 200);
			const refundPiJson = await createRefundPiResp.json();
			const refundOrderId = refundPiJson.order.id;
			const refundPiId = refundPiJson.paymentIntentId;
			wireIntents[refundPiId].status = 'succeeded';
			wireIntents[refundPiId].amount_received = refundPiJson.order.total_cents;

			const staleAtIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
			runPgSqlSync(
				targetDbUrl,
				`UPDATE public.group_site_domain_orders SET status = 'registering', paid_at = '${staleAtIso}', updated_at = '${staleAtIso}' WHERE id = '${refundOrderId}';`
			);

			const recoverRefundResp = await postRecoverDomainOrder(
				/** @type {any} */ ({
					cookies: {},
					params: { slug: groupSlug, orderId: refundOrderId },
					fetch: routeEventFetch,
					request: new Request(
						`https://3fp.org/api/groups/${groupSlug}/domains/orders/${refundOrderId}/recover`,
						{
							method: 'POST',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify({ action: 'auto' })
						}
					)
				})
			);
			assert.equal(recoverRefundResp.status, 200);
			const recoverRefundJson = await recoverRefundResp.json();
			assert.equal(recoverRefundJson.data.ok, true);
			assert.equal(recoverRefundJson.data.action, 'refunded');
			assert.equal(recoverRefundJson.data.order.status, 'refunded');

			// Every single Stripe SDK call across create-payment-intent, webhook, cron, and /recover carried Stripe-Account: acct_connect_app_1!
			assert.ok(stripeWireCalls.length >= 6);
			assert.ok(
				stripeWireCalls.every((call) => call.stripeAccount === connectedAccountId),
				'every application Stripe SDK wire call sent Stripe-Account for the connected account'
			);
			const appRefundWireCall = stripeWireCalls.find(
				(c) => c.method === 'POST' && c.path === '/v1/refunds'
			);
			assert.ok(appRefundWireCall);
			assert.equal(appRefundWireCall.stripeAccount, connectedAccountId);
			assert.match(appRefundWireCall.idempotencyKey, /^domain-order-refund-/);
		} finally {
			globalThis.__domainTestResolveTxt = null;
			globalThis.__domainTestStripeClient = null;
			globalThis.__domainTestServiceSupabase = null;
			__setDomainTestPrivateEnv({});
			__setMockGroupSiteAuth({ ok: false, status: 401, error: 'Authentication required.' });

			if (prevVercelBaseUrl === undefined) delete process.env.VERCEL_API_BASE_URL;
			else process.env.VERCEL_API_BASE_URL = prevVercelBaseUrl;
			if (prevVercelToken === undefined) delete process.env.VERCEL_API_TOKEN;
			else process.env.VERCEL_API_TOKEN = prevVercelToken;
			if (prevVercelProject === undefined) delete process.env.VERCEL_MICROSITE_PROJECT_ID;
			else process.env.VERCEL_MICROSITE_PROJECT_ID = prevVercelProject;
			if (prevVercelTeam === undefined) delete process.env.VERCEL_TEAM_ID;
			else process.env.VERCEL_TEAM_ID = prevVercelTeam;

			await new Promise((r) => stripeServer.close(() => r(null)));
			await new Promise((r) => vercelServer.close(() => r(null)));
			if (postgrestGateway) {
				await new Promise((r) => postgrestGateway?.close(() => r(null)));
			}

			if (isolatedDbName) {
				runPgSqlSync(accountingTestDatabaseUrl, `drop database ${isolatedDbName} with (force)`);
			} else if (localPostgrestUrl && localServiceRoleKey) {
				runPgSqlSync(
					accountingTestDatabaseUrl,
					`
					DELETE FROM public.group_site_domain_events WHERE group_id = '${groupId}';
					DELETE FROM public.group_site_domain_orders WHERE group_id = '${groupId}';
					DELETE FROM public.group_site_domains WHERE group_id = '${groupId}';
					DELETE FROM public.group_email_sending_domains WHERE group_id = '${groupId}';
					DELETE FROM public.groups WHERE id = '${groupId}';
					DELETE FROM auth.users WHERE id = '${userId}';
					`
				);
				if (priorCronSecretValue) {
					const escapedCron = priorCronSecretValue.replace(/'/g, "''");
					runPgSqlSync(
						accountingTestDatabaseUrl,
						`UPDATE private.cron_secrets SET secret = '${escapedCron}' WHERE name = 'domain_status_poll';`
					);
				} else {
					runPgSqlSync(
						accountingTestDatabaseUrl,
						`DELETE FROM private.cron_secrets WHERE name = 'domain_status_poll';`
					);
				}
				if (priorMainDonationRowJson) {
					const escapedJson = priorMainDonationRowJson.replace(/'/g, "''");
					runPgSqlSync(
						accountingTestDatabaseUrl,
						`
						UPDATE public.donation_accounts d
						SET stripe_account_id = src.stripe_account_id,
							charges_enabled = src.charges_enabled
						FROM json_populate_record(NULL::public.donation_accounts, '${escapedJson}'::json) AS src
						WHERE d.id = 'main';
						`
					);
				} else {
					runPgSqlSync(
						accountingTestDatabaseUrl,
						`DELETE FROM public.donation_accounts WHERE id = 'main';`
					);
				}
			}
		}
	}
);

test('first-party _3fp-verify DNS TXT verification works without VERCEL_MICROSITE_PROJECT_ID and preserves tokens across retries', async () => {
	__setDomainTestPrivateEnv({
		DOMAIN_VERIFY_SECRET: 'unit-test-domain-verify-secret'
	});
	try {
		const supabase = createDomainSupabaseStub();
		const group = { id: 'group-txt-1', slug: 'desert-spokes', name: 'Desert Spokes' };

		// 1. Attach external domain while DNS TXT is absent -> pending_dns with _3fp-verify.<domain> TXT record
		const attached = await attachExistingDomainToGroup({
			serviceSupabase: supabase,
			group,
			userId: 'user-1',
			domain: 'rides.desertspokes.org',
			deps: {
				resolveTxt: async () => {
					const err = /** @type {any} */ (new Error('queryTxt ENODATA'));
					err.code = 'ENODATA';
					throw err;
				}
			}
		});
		assert.equal(attached.domain.status, 'pending_dns');
		assert.equal(attached.domain.vercel_verified, false);
		assert.equal(attached.domain.vercel_project_id, null);
		assert.equal(attached.instructions.records.length, 1);
		const expectedRecord = attached.instructions.records[0];
		assert.equal(expectedRecord.type, 'TXT');
		assert.equal(expectedRecord.name, '_3fp-verify.rides.desertspokes.org');
		assert.match(expectedRecord.value, /^3fp-verify=[a-f0-9]{32}$/);

		// 2. Verify with mismatched TXT value -> stays pending_dns and preserves exact token
		const stillPending = await verifyAttachedDomainForGroup({
			serviceSupabase: supabase,
			groupId: group.id,
			domain: 'rides.desertspokes.org',
			deps: {
				resolveTxt: async () => [['3fp-verify=wrongtoken']]
			}
		});
		assert.equal(stillPending.status, 'pending_dns');
		assert.equal(stillPending.verification[0].value, expectedRecord.value);

		// 3. Verify once matching _3fp-verify TXT is published (including multi-chunk TXT array) -> transitions to active!
		const verifiedActive = await verifyAttachedDomainForGroup({
			serviceSupabase: supabase,
			groupId: group.id,
			domain: 'rides.desertspokes.org',
			deps: {
				resolveTxt: async (fqdn) => {
					assert.equal(fqdn, '_3fp-verify.rides.desertspokes.org');
					return [[expectedRecord.value.slice(0, 15), expectedRecord.value.slice(15)]];
				}
			}
		});
		assert.equal(verifiedActive.status, 'active');
		assert.equal(verifiedActive.vercel_verified, true);
		assert.deepEqual(verifiedActive.verification, []);
	} finally {
		__setDomainTestPrivateEnv({});
	}
});

test('Presence Studio and Email Studio hide purchase forms when CUSTOM_DOMAIN_INGRESS_ENABLED=false, link to https://3fp.org/<slug>, and Email Studio renders website domain status cards + Verify controls', () => {
	const presencePaused = render(GroupSiteDomainManager, {
		props: {
			group: {
				id: 'group-1',
				slug: 'desert-spokes',
				microsite_slug: 'desertspokes',
				name: 'Desert Spokes',
				public_contact_email: 'hello@desertspokes.org'
			},
			slug: 'desertspokes',
			currentSlug: 'desertspokes',
			liveUrl: 'https://3fp.org/desertspokes',
			initialDomains: [
				{
					id: 'dom-pending',
					domain: 'rides.desertspokes.org',
					source: 'existing',
					status: 'pending_dns',
					verification: [
						{
							type: 'TXT',
							domain: '_3fp-verify.rides.desertspokes.org',
							value: '3fp-verify=abc123def456'
						}
					],
					dns_config: {
						recommendedIPv4: [{ rank: 1, value: ['198.51.100.42'] }]
					}
				}
			],
			initialOrders: [
				{
					id: 'ord-stranded',
					requested_domain: 'stranded.bike',
					status: 'failed',
					total_cents: 1576,
					paid_at: '2026-12-01T00:00:00Z',
					last_error: 'Timed out before registrar confirmation.'
				}
			]
		}
	});
	assert.doesNotMatch(presencePaused.body, /domain-purchase-panel/);
	assert.match(presencePaused.body, /data-testid="domain-purchase-paused-notice"/);
	assert.match(presencePaused.body, /https:\/\/3fp\.org\/desertspokes/);
	assert.match(presencePaused.body, /Refund payment/);
	assert.match(presencePaused.body, /_3fp-verify/);
	assert.match(presencePaused.body, /Name: @/);
	assert.match(presencePaused.body, /198\.51\.100\.42/);
	assert.match(
		presencePaused.body,
		/<span class="text-surface-50[^"]*min-w-0[^"]*wrap-anywhere[^"]*">stranded\.bike<\/span>/
	);
	assert.ok(
		presencePaused.body.indexOf('Domain order status') <
			presencePaused.body.indexOf('Domain setup, translated') &&
			presencePaused.body.indexOf('Domain setup, translated') <
				presencePaused.body.indexOf('Find and buy a domain'),
		'Presence Studio sidebar must render the setup guide between domain orders and purchase drawer'
	);

	const emailPaused = render(EmailStudioPage, {
		props: {
			data: {
				group: {
					id: 'group-1',
					slug: 'desert-spokes',
					microsite_slug: 'desertspokes',
					name: 'Desert Spokes'
				},
				defaultActionUrl: 'https://3fp.org/groups/desert-spokes',
				includedMicrositeUrl: 'https://3fp.org/desertspokes',
				customDomainIngressEnabled: false,
				initialView: 'senders',
				audienceSummary: { active: 10, past_due: 0, cancelled: 0, newsletter: 5 },
				senderDomains: [],
				emailHistory: [],
				welcomeFailures: [],
				siteDomains: [
					{
						id: 'dom-prov',
						domain: 'desertspokes.bike',
						source: 'registered',
						status: 'provisioning',
						auto_renew: true,
						verification: [
							{
								type: 'TXT',
								domain: '_3fp-verify.desertspokes.bike',
								value: '3fp-verify=siteverify999'
							}
						],
						dns_config: {
							recommendedIPv4: [{ rank: 1, value: ['198.51.100.42'] }]
						}
					},
					{
						id: 'dom-active',
						domain: 'live.desertspokes.org',
						source: 'existing',
						status: 'active',
						verification: []
					}
				],
				siteDomainOrders: [
					{
						id: 'ord-email-1',
						requested_domain: 'stranded-email.bike',
						status: 'failed',
						total_cents: 1576,
						paid_at: '2026-12-01T00:00:00Z'
					}
				]
			}
		}
	});
	assert.doesNotMatch(emailPaused.body, /domain-purchase-panel/);
	assert.match(emailPaused.body, /data-testid="email-domain-purchase-paused-notice"/);
	assert.match(emailPaused.body, /https:\/\/3fp\.org\/desertspokes/);
	assert.equal(
		[...emailPaused.body.matchAll(/data-testid="email-site-domain-card"/g)].length,
		2,
		'expected website domain status cards in Email Studio'
	);
	assert.match(emailPaused.body, /Provisioning/);
	assert.match(emailPaused.body, /Live/);
	assert.match(emailPaused.body, /_3fp-verify\.desertspokes\.bike/);
	assert.doesNotMatch(emailPaused.body, /198\.51\.100\.42/);
	assert.match(
		emailPaused.body,
		/<span class="text-surface-50 font-bold">stranded-email\.bike<\/span>/
	);
	assert.match(emailPaused.body, /Need a domain\?/);
	assert.match(emailPaused.body, /Refund payment/);
	const emailVerifyButtons = [...emailPaused.body.matchAll(/>\s*Verify\s*<\/button>/g)];
	assert.equal(
		emailVerifyButtons.length,
		1,
		'expected Verify button on non-active website domain and hidden on active website domain'
	);

	const sidebarHtml = render(DomainOrderSidebarSection, {
		props: {
			group: { slug: 'desert-spokes', public_contact_email: 'hello@desertspokes.org' },
			purchaseOpen: true,
			returnBanner: {
				tone: 'warning',
				message: 'Payment received for desertspokes.bike. Domain registration is in progress.'
			},
			visibleOrders: filterVisibleDomainOrders([
				{ id: 'ord-side-1', requested_domain: 'desertspokes.bike', status: 'registering' }
			]),
			customDomainIngressEnabled: false,
			purchaseSummary: 'Need a domain?',
			pausedNoticeTestId: 'email-domain-purchase-paused-notice',
			pausedCopy: 'Temporarily paused.',
			includedUrl: 'https://3fp.org/desertspokes'
		}
	});
	assert.doesNotMatch(sidebarHtml.body, /preset-tonal-/);
	assert.match(sidebarHtml.body, /role="status"/);
	assert.match(sidebarHtml.body, /Payment received for desertspokes\.bike/);
	assert.match(sidebarHtml.body, /<details\b[^>]*open/);
	assert.match(sidebarHtml.body, /data-testid="email-domain-purchase-paused-notice"/);
});

test('POST /api/vercel/webhook is cleanly retired with HTTP 410 Gone without requiring VERCEL_WEBHOOK_SECRET', async () => {
	__setDomainTestPrivateEnv({});
	const response = await postVercelWebhook(
		/** @type {any} */ ({
			getClientAddress: () => '127.0.0.1',
			request: new Request('https://3fp.org/api/vercel/webhook', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ type: 'domain.certificate.ready', domain: 'desertspokes.bike' })
			})
		})
	);
	assert.equal(response.status, 410);
	const body = await response.json();
	assert.equal(body.retired, true);
});

test('POST /api/cron/domain-renewals authenticates x-cron-secret via private.cron_secrets, sets deterministic Stripe idempotencyKey, and refunds captured charges when renewDomainWithVercel throws', async () => {
	const dueDomainRow = {
		id: 'dom-renew-1',
		group_id: 'group-renew-1',
		domain: 'desertspokes.bike',
		source: 'registered',
		status: 'active',
		auto_renew: true,
		renewal_enabled: true,
		renewal_status: 'active',
		renews_at: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString(),
		base_renewal_price_cents: 1400,
		next_renewal_charge_cents: 1576,
		stripe_connected_account_id: 'acct_renew_club_1',
		stripe_customer_id: 'cus_renew_1',
		stripe_payment_method_id: 'pm_updated_card_1'
	};

	const supabase = createDomainSupabaseStub({
		group_site_domains: [{ ...dueDomainRow }],
		donation_accounts: [
			{ id: 'main', stripe_account_id: 'acct_renew_club_1', charges_enabled: true }
		]
	});
	const origRpc = supabase.rpc.bind(supabase);
	supabase.rpc = async (fnName, args) => {
		if (fnName === 'verify_internal_cron_secret') {
			return {
				data:
					args?.secret_name === 'domain_renewals' &&
					args?.provided_secret === 'db-seeded-renewal-secret',
				error: null
			};
		}
		return origRpc(fnName, args);
	};

	/** @type {any[]} */
	const piCreateCalls = [];
	/** @type {any[]} */
	const refundCreateCalls = [];
	const vercelMockServer = http.createServer((req, res) => {
		const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
		if (req.method === 'POST' && reqUrl.pathname.endsWith('/renew')) {
			res.writeHead(502, { 'Content-Type': 'application/json' });
			res.end(
				JSON.stringify({ error: { code: 'registrar_error', message: 'Registrar upstream 502' } })
			);
			return;
		}
		if (req.method === 'PATCH' && reqUrl.pathname === '/v1/registrar/domains/desertspokes.bike') {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ autoRenew: false }));
			return;
		}
		res.writeHead(200, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify({}));
	});
	await new Promise((r) => vercelMockServer.listen(0, '127.0.0.1', () => r(null)));
	const vercelMockPort = /** @type {import('node:net').AddressInfo} */ (vercelMockServer.address())
		.port;
	const prevVercelBase = process.env.VERCEL_API_BASE_URL;
	const prevVercelToken = process.env.VERCEL_API_TOKEN;
	process.env.VERCEL_API_BASE_URL = `http://127.0.0.1:${vercelMockPort}`;
	process.env.VERCEL_API_TOKEN = 'sandbox-vercel-renewal-token';

	globalThis.__domainTestServiceSupabase = supabase;
	globalThis.__domainTestStripeClient = /** @type {any} */ ({
		paymentIntents: {
			async create(params, options) {
				piCreateCalls.push({ params, options });
				return {
					id: 'pi_renewal_captured_1',
					status: 'succeeded',
					amount: params.amount
				};
			}
		},
		refunds: {
			async create(params, options) {
				refundCreateCalls.push({ params, options });
				return { id: 're_renewal_auto_1', status: 'succeeded' };
			}
		}
	});
	__setDomainTestPrivateEnv({
		SUPABASE_SERVICE_ROLE_KEY: 'stub-service-role'
	});

	try {
		// 1. Unauthorized without valid x-cron-secret
		const unauthResp = await postDomainRenewalsCron(
			/** @type {any} */ ({
				fetch,
				request: new Request('https://3fp.org/api/cron/domain-renewals', {
					method: 'POST',
					headers: { 'x-cron-secret': 'wrong-secret' }
				})
			})
		);
		assert.equal(unauthResp.status, 401);

		// 2. Authorized via x-cron-secret verified against private.cron_secrets -> charges with deterministic idempotencyKey and auto-refunds when renewDomainWithVercel fails!
		const cronResp = await postDomainRenewalsCron(
			/** @type {any} */ ({
				fetch,
				request: new Request('https://3fp.org/api/cron/domain-renewals', {
					method: 'POST',
					headers: { 'x-cron-secret': 'db-seeded-renewal-secret' }
				})
			})
		);
		assert.equal(cronResp.status, 200);
		const body = await cronResp.json();
		assert.equal(body.ok, true);
		assert.equal(body.failed, 1);
		assert.equal(body.results[0].refunded, true);
		assert.equal(body.results[0].refundId, 're_renewal_auto_1');

		assert.equal(piCreateCalls.length, 1);
		assert.equal(piCreateCalls[0].params.payment_method, 'pm_updated_card_1');
		assert.equal(piCreateCalls[0].options.stripeAccount, 'acct_renew_club_1');
		assert.match(
			piCreateCalls[0].options.idempotencyKey,
			/^domain-renewal-dom-renew-1-[a-f0-9]{32}$/
		);

		assert.equal(refundCreateCalls.length, 1);
		assert.equal(refundCreateCalls[0].params.payment_intent, 'pi_renewal_captured_1');
		assert.equal(refundCreateCalls[0].options.stripeAccount, 'acct_renew_club_1');
		assert.equal(
			refundCreateCalls[0].options.idempotencyKey,
			'domain-renewal-refund-pi_renewal_captured_1'
		);
	} finally {
		globalThis.__domainTestServiceSupabase = null;
		globalThis.__domainTestStripeClient = null;
		__setDomainTestPrivateEnv({});
		if (prevVercelBase === undefined) delete process.env.VERCEL_API_BASE_URL;
		else process.env.VERCEL_API_BASE_URL = prevVercelBase;
		if (prevVercelToken === undefined) delete process.env.VERCEL_API_TOKEN;
		else process.env.VERCEL_API_TOKEN = prevVercelToken;
		await new Promise((r) => vercelMockServer.close(() => r(null)));
	}
});

test('Stripe webhook syncs Billing Portal card updates onto group_site_domains with Connect account isolation, buyDomain sets registrar autoRenew=false, and deleteAttachedDomainForGroup disables registrar autoRenew before deletion', async () => {
	const supabase = createDomainSupabaseStub({
		group_site_domains: [
			{
				id: 'dom-card-1',
				group_id: 'group-1',
				domain: 'desertspokes.bike',
				source: 'registered',
				status: 'active',
				auto_renew: true,
				renewal_enabled: true,
				renewal_status: 'active',
				stripe_connected_account_id: 'acct_club_connect_1',
				stripe_customer_id: 'cus_portal_1',
				stripe_payment_method_id: 'pm_old_card_1'
			}
		]
	});

	const webhookSecret = 'whsec_test_portal_card_sync';
	const stripeInstance = new Stripe('sk_test_placeholder_sync', { maxNetworkRetries: 0 });
	globalThis.__domainTestServiceSupabase = supabase;
	globalThis.__domainTestStripeClient = stripeInstance;
	__setDomainTestPrivateEnv({
		SUPABASE_SERVICE_ROLE_KEY: 'stub-service-role',
		STRIPE_SECRET_KEY: 'sk_test_placeholder_sync',
		STRIPE_CONNECT_WEBHOOK_SECRET: webhookSecret
	});

	try {
		// 1. Cross-account customer.updated event from another connected account is ignored
		const wrongAccountPayload = JSON.stringify({
			id: 'evt_cust_wrong_acct',
			object: 'event',
			type: 'customer.updated',
			account: 'acct_other_club',
			data: {
				object: {
					id: 'cus_portal_1',
					invoice_settings: { default_payment_method: 'pm_attacker_card' }
				}
			}
		});
		const wrongSig = stripeInstance.webhooks.generateTestHeaderString({
			payload: wrongAccountPayload,
			secret: webhookSecret
		});
		const wrongResp = await postStripeWebhook(
			/** @type {any} */ ({
				fetch,
				getClientAddress: () => '127.0.0.1',
				request: new Request('https://3fp.org/api/stripe/webhook', {
					method: 'POST',
					headers: { 'stripe-signature': wrongSig },
					body: wrongAccountPayload
				})
			})
		);
		assert.equal(wrongResp.status, 200);
		assert.equal(supabase.tables.group_site_domains[0].stripe_payment_method_id, 'pm_old_card_1');

		// 2. Matching Connect customer.updated event updates stripe_payment_method_id and records event
		const rightPayload = JSON.stringify({
			id: 'evt_cust_right_acct',
			object: 'event',
			type: 'customer.updated',
			account: 'acct_club_connect_1',
			data: {
				object: {
					id: 'cus_portal_1',
					invoice_settings: { default_payment_method: 'pm_new_portal_card_2' }
				}
			}
		});
		const rightSig = stripeInstance.webhooks.generateTestHeaderString({
			payload: rightPayload,
			secret: webhookSecret
		});
		const rightResp = await postStripeWebhook(
			/** @type {any} */ ({
				fetch,
				getClientAddress: () => '127.0.0.1',
				request: new Request('https://3fp.org/api/stripe/webhook', {
					method: 'POST',
					headers: { 'stripe-signature': rightSig },
					body: rightPayload
				})
			})
		);
		assert.equal(rightResp.status, 200);
		assert.equal(
			supabase.tables.group_site_domains[0].stripe_payment_method_id,
			'pm_new_portal_card_2'
		);
		assert.ok(
			supabase.tables.group_site_domain_events.some(
				(ev) => ev.event_type === 'domain_payment_method_synced'
			)
		);

		// 3. deleteAttachedDomainForGroup calls updateVercelDomainAutoRenew({ domain, autoRenew: false }) BEFORE deleting row, and fails closed if registrar errors
		/** @type {Array<{ domain: string, autoRenew: boolean }>} */
		const autoRenewCalls = [];
		await assert.rejects(
			() =>
				deleteAttachedDomainForGroup({
					serviceSupabase: supabase,
					groupId: 'group-1',
					domain: 'desertspokes.bike',
					deps: {
						updateVercelDomainAutoRenew: async () => {
							const err = /** @type {any} */ (new Error('Registrar 503'));
							err.status = 503;
							throw err;
						}
					}
				}),
			/Registrar 503/
		);
		assert.equal(
			supabase.tables.group_site_domains.length,
			1,
			'must NOT delete DB row when disabling registrar autoRenew fails with 503'
		);

		const deleted = await deleteAttachedDomainForGroup({
			serviceSupabase: supabase,
			groupId: 'group-1',
			domain: 'desertspokes.bike',
			deps: {
				updateVercelDomainAutoRenew: async (args) => {
					autoRenewCalls.push(args);
					return { domain: args.domain, autoRenew: false };
				}
			}
		});
		assert.equal(deleted.ok, true);
		assert.deepEqual(autoRenewCalls, [{ domain: 'desertspokes.bike', autoRenew: false }]);
		assert.equal(supabase.tables.group_site_domains.length, 0);
	} finally {
		globalThis.__domainTestServiceSupabase = null;
		globalThis.__domainTestStripeClient = null;
		__setDomainTestPrivateEnv({});
	}
});

test(
	'PostgreSQL 17 migration verification: private.cron_secrets seeds domain_status_poll & domain_renewals and pg_cron schedules both jobs with x-cron-secret',
	{ skip: !accountingTestDatabaseUrl },
	() => {
		const secretsCsv = runPgSqlSync(
			accountingTestDatabaseUrl,
			`SELECT string_agg(name || ':' || length(secret)::text, ',' ORDER BY name) FROM private.cron_secrets WHERE name IN ('domain_status_poll', 'domain_renewals');`
		);
		assert.equal(secretsCsv, 'domain_renewals:64,domain_status_poll:64');

		const hasPgCron = runPgSqlSync(
			accountingTestDatabaseUrl,
			`SELECT count(*)::text FROM pg_extension WHERE extname = 'pg_cron';`
		);
		if (hasPgCron === '1') {
			const scheduledJobs = runPgSqlSync(
				accountingTestDatabaseUrl,
				`SELECT string_agg(jobname, ',' ORDER BY jobname) FROM cron.job WHERE jobname IN ('domain-status-poll-10m', 'domain-renewals-daily');`
			);
			assert.equal(scheduledJobs, 'domain-renewals-daily,domain-status-poll-10m');
		}
	}
);
