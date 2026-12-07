import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';

const MOCK_MODULES = {
	'test-mock:env-public': `
		export const PUBLIC_URL_BASE = 'https://3fp.org';
		export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
		export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
		export const PUBLIC_STRIPE_PUBLISHABLE_KEY = 'pk_test_123';
	`,
	'test-mock:session': `
		export async function resolveVerifiedSession(cookies) {
			return globalThis.__membershipTestHarness.resolveVerifiedSession(cookies);
		}
	`,
	'test-mock:supabase': `
		export function createRequestSupabaseClient(accessToken) {
			return globalThis.__membershipTestHarness.createRequestSupabaseClient(accessToken);
		}
		export function createServiceSupabaseClient() {
			return globalThis.__membershipTestHarness.createServiceSupabaseClient();
		}
	`,
	'test-mock:stripe': `
		export function getStripeClient() {
			return globalThis.__membershipTestHarness.getStripeClient();
		}
		export function getStripePublishableKey() {
			return 'pk_test_123';
		}
		export function getStripeConnectClientId() {
			return 'ca_test_123';
		}
		export function createSignedConnectState(payload) {
			if (globalThis.__membershipTestHarness?.createSignedConnectState) {
				return globalThis.__membershipTestHarness.createSignedConnectState(payload);
			}
			return 'state.sig';
		}
		export function verifySignedConnectState(token) {
			if (globalThis.__membershipTestHarness?.verifySignedConnectState) {
				return globalThis.__membershipTestHarness.verifySignedConnectState(token);
			}
			return null;
		}
		export function resolvePublicBaseUrl(url) {
			if (url?.origin) return String(url.origin).replace(/\\/+$/, '');
			return 'https://3fp.org';
		}
	`,
	'test-mock:group-accounting': `
		export async function postDonationToGroupAccounting() {
			return null;
		}
		export async function handleStripeFinancialConnectionsRefreshWebhook() {
			return null;
		}
	`,
	'test-mock:email': `
		export async function sendServerEmail(payload) {
			globalThis.__membershipTestHarness.sentEmails.push(payload);
			return { ok: true };
		}
	`,
	'test-mock:group-email-domains': `
		export async function getGroupEmailSenderConfig() {
			return null;
		}
		export async function sendGroupManagedEmail(payload) {
			globalThis.__membershipTestHarness.sentEmails.push(payload);
			return { ok: true };
		}
		export async function autoProvisionEmailSenderForRegisteredDomain() {
			return null;
		}
	`,
	'test-mock:env-private': `
		export const STRIPE_WEBHOOK_SECRET = 'whsec_test_membership_webhook';
		export const STRIPE_CONNECT_WEBHOOK_SECRET = '';
		export const TURNSTILE_ENABLED = '';
	`
};

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '$app/env/public') {
			return { url: 'test-mock:env-public', shortCircuit: true };
		}
		if (specifier === '$app/env/private') {
			return { url: 'test-mock:env-private', shortCircuit: true };
		}
		if (specifier === '#lib/server/session') {
			return { url: 'test-mock:session', shortCircuit: true };
		}
		if (specifier === '#lib/server/supabaseClient') {
			return { url: 'test-mock:supabase', shortCircuit: true };
		}
		if (specifier === '#lib/server/stripe') {
			return { url: 'test-mock:stripe', shortCircuit: true };
		}
		if (specifier === '#lib/server/email') {
			return { url: 'test-mock:email', shortCircuit: true };
		}
		if (specifier === '#lib/server/groupEmailDomains') {
			return { url: 'test-mock:group-email-domains', shortCircuit: true };
		}
		if (specifier === '#lib/server/groupAccounting') {
			return { url: 'test-mock:group-accounting', shortCircuit: true };
		}
		try {
			return nextResolve(specifier, context);
		} catch (error) {
			if (!specifier.endsWith('.js')) {
				return nextResolve(`${specifier}.js`, context);
			}
			throw error;
		}
	},
	load(url, context, nextLoad) {
		if (Object.hasOwn(MOCK_MODULES, url)) {
			return {
				format: 'module',
				source: MOCK_MODULES[url],
				shortCircuit: true
			};
		}
		return nextLoad(url, context);
	}
});

const {
	applyForMembership,
	applyZeroPaymentMembership,
	approveMembershipApplication,
	cancelMembership,
	createMembershipCheckout,
	createMembershipPaymentIntent,
	finalizeMembershipPaymentIntent,
	getMembershipProgramForViewer,
	handleMembershipStripeEvent,
	joinMembership,
	requestMembershipTierChange
} = /** @type {any} */ (await import('./memberships.js'));
const { POST: postMembershipRoute } = /** @type {any} */ (
	await import('../../routes/api/groups/[slug]/membership/+server.js')
);
const { POST: postStripeWebhookRoute } = /** @type {any} */ (
	await import('../../routes/api/stripe/webhook/+server.js')
);
const { load: loadMembershipPage } = /** @type {any} */ (
	await import('../../routes/groups/[slug]/membership/+page.server.js')
);
const { sanitizeEmailHtml } = /** @type {any} */ (await import('./emailHtml.js'));
const { upsertDonationAccountForGroup } = /** @type {any} */ (await import('./donations.js'));
const { GET: getStripeConnectStart } = /** @type {any} */ (
	await import('../../routes/api/donations/connect/start/+server.js')
);
const { GET: getStripeConnectCallback } = /** @type {any} */ (
	await import('../../routes/api/donations/connect/callback/+server.js')
);

function createInMemorySupabase(tables, options = {}) {
	const { role = 'service', operations = [], shouldFailOperation = null } = options;
	let idCounter = 100;

	return {
		from(table) {
			if (
				role === 'request' &&
				(table === 'group_membership_billing' || table === 'group_membership_payment_transitions')
			) {
				throw new Error(`permission denied for table ${table}`);
			}
			if (!tables[table]) tables[table] = [];

			let mode = 'select';
			let selectOptions = null;
			let payload = null;
			let upsertConflict = null;
			const filters = [];
			const orderSpecs = [];
			let rowLimit = null;

			const matchesRow = (row) =>
				filters.every((filter) => {
					if (filter.type === 'eq') return row?.[filter.key] === filter.value;
					if (filter.type === 'neq') return row?.[filter.key] !== filter.value;
					if (filter.type === 'in') return filter.values.includes(row?.[filter.key]);
					return true;
				});

			const execute = async () => {
				operations.push({ role, table, mode });
				if (typeof shouldFailOperation === 'function') {
					const injectedError = shouldFailOperation({ role, table, mode, payload, filters });
					if (injectedError) {
						return {
							data: null,
							error: typeof injectedError === 'string' ? { message: injectedError } : injectedError
						};
					}
				}
				const store = tables[table];

				if (mode === 'insert') {
					const items = Array.isArray(payload) ? payload : [payload];
					const inserted = items.map((item) => {
						const row = {
							id: item.id || `${table}_${++idCounter}`,
							...structuredClone(item)
						};
						store.push(row);
						return structuredClone(row);
					});
					return { data: Array.isArray(payload) ? inserted : inserted[0], error: null };
				}

				if (mode === 'update') {
					const updated = [];
					for (const row of store) {
						if (matchesRow(row)) {
							Object.assign(row, structuredClone(payload));
							updated.push(structuredClone(row));
						}
					}
					return { data: updated, error: null };
				}

				if (mode === 'upsert') {
					const items = Array.isArray(payload) ? payload : [payload];
					const conflictKeys = String(upsertConflict || 'id')
						.split(',')
						.map((entry) => entry.trim())
						.filter(Boolean);
					const upserted = items.map((item) => {
						const existing = store.find((row) =>
							conflictKeys.every((key) => row?.[key] === item?.[key])
						);
						if (existing) {
							Object.assign(existing, structuredClone(item));
							return structuredClone(existing);
						}
						const created = {
							id: item.id || `${table}_${++idCounter}`,
							...structuredClone(item)
						};
						store.push(created);
						return structuredClone(created);
					});
					return { data: Array.isArray(payload) ? upserted : upserted[0], error: null };
				}

				if (mode === 'delete') {
					const remaining = [];
					const deleted = [];
					for (const row of store) {
						if (matchesRow(row)) {
							deleted.push(structuredClone(row));
						} else {
							remaining.push(row);
						}
					}
					tables[table] = remaining;
					return { data: deleted, error: null };
				}

				let rows = store.filter(matchesRow).map((row) => structuredClone(row));
				for (const spec of [...orderSpecs].reverse()) {
					rows.sort((a, b) => {
						const left = a?.[spec.column] ?? '';
						const right = b?.[spec.column] ?? '';
						if (left === right) return 0;
						const cmp = left < right ? -1 : 1;
						return spec.ascending ? cmp : -cmp;
					});
				}
				if (typeof rowLimit === 'number') {
					rows = rows.slice(0, rowLimit);
				}
				const exactCount = selectOptions?.count ? rows.length : undefined;
				if (selectOptions?.head) {
					return { data: null, count: exactCount ?? rows.length, error: null };
				}
				return {
					data: rows,
					...(exactCount !== undefined ? { count: exactCount } : {}),
					error: null
				};
			};

			const builder = {
				select(_columns, opts) {
					selectOptions = opts || null;
					return builder;
				},
				insert(nextPayload) {
					mode = 'insert';
					payload = nextPayload;
					return builder;
				},
				update(nextPayload) {
					mode = 'update';
					payload = nextPayload;
					return builder;
				},
				upsert(nextPayload, opts = {}) {
					mode = 'upsert';
					payload = nextPayload;
					upsertConflict = opts.onConflict || 'id';
					return builder;
				},
				delete() {
					mode = 'delete';
					return builder;
				},
				eq(key, value) {
					filters.push({ type: 'eq', key, value });
					return builder;
				},
				neq(key, value) {
					filters.push({ type: 'neq', key, value });
					return builder;
				},
				in(key, values) {
					filters.push({ type: 'in', key, values });
					return builder;
				},
				order(column, { ascending = true } = {}) {
					orderSpecs.push({ column, ascending });
					return builder;
				},
				limit(count) {
					rowLimit = count;
					return builder;
				},
				async single() {
					const res = await execute();
					if (res.error) return res;
					const row = Array.isArray(res.data) ? (res.data[0] ?? null) : res.data;
					if (!row) return { data: null, error: { message: 'Row not found' } };
					return { data: row, error: null };
				},
				async maybeSingle() {
					const res = await execute();
					if (res.error) return res;
					if (Array.isArray(res.data)) {
						if (res.data.length > 1) {
							return { data: null, error: { message: 'Multiple rows returned' } };
						}
						return { data: res.data[0] ?? null, error: null };
					}
					return { data: res.data ?? null, error: null };
				},
				then(onFulfilled, onRejected) {
					return execute().then(onFulfilled, onRejected);
				}
			};
			return builder;
		},

		async rpc(/** @type {string} */ fn, /** @type {Record<string, any>} */ args = {}) {
			operations.push({ role, table: fn, mode: 'rpc' });
			if (role !== 'service') {
				return {
					data: null,
					error: { code: '42501', message: `permission denied for function ${fn}` }
				};
			}
			if (typeof shouldFailOperation === 'function') {
				const injectedError = shouldFailOperation({
					role,
					table: fn,
					mode: 'rpc',
					payload: args,
					filters: []
				});
				if (injectedError) {
					return {
						data: null,
						error: typeof injectedError === 'string' ? { message: injectedError } : injectedError
					};
				}
			}

			const ensureTable = (/** @type {string} */ name) => {
				if (!tables[name]) tables[name] = [];
				return tables[name];
			};
			const cleanTrim = (/** @type {any} */ value) => {
				if (value === null || value === undefined) return null;
				const trimmed = String(value).trim();
				return trimmed || null;
			};
			const activeStatuses = ['active', 'past_due', 'paused'];
			const findActiveMembership = (
				/** @type {string} */ groupId,
				/** @type {string} */ userId
			) => {
				const matches = ensureTable('group_memberships')
					.filter(
						(/** @type {any} */ row) =>
							row?.group_id === groupId &&
							row?.user_id === userId &&
							activeStatuses.includes(row?.status)
					)
					.sort((/** @type {any} */ a, /** @type {any} */ b) => {
						const left = a?.created_at ?? '';
						const right = b?.created_at ?? '';
						if (left === right) return 0;
						return left < right ? 1 : -1;
					});
				return matches[0] || null;
			};
			const findBilling = (/** @type {string | null} */ membershipId) => {
				if (!membershipId) return null;
				return (
					ensureTable('group_membership_billing').find(
						(/** @type {any} */ row) => row?.membership_id === membershipId
					) || null
				);
			};

			const nowMs = Date.now();
			const nowIso = new Date(nowMs).toISOString();

			if (fn === 'claim_group_membership_payment_transition') {
				const groupId = args.p_group_id;
				const userId = args.p_user_id;
				const paymentKey = cleanTrim(args.p_payment_key);
				const billingType = cleanTrim(args.p_billing_type);
				if (!groupId || !userId || !paymentKey) {
					return {
						data: null,
						error: { code: '22023', message: 'group_id, user_id, and payment_key are required' }
					};
				}
				if (!billingType || !['recurring', 'one_time'].includes(billingType)) {
					return {
						data: null,
						error: { code: '22023', message: 'billing_type must be recurring or one_time' }
					};
				}

				const subId = cleanTrim(args.p_stripe_subscription_id);
				const piId = cleanTrim(args.p_stripe_payment_intent_id);
				const chargeId = cleanTrim(args.p_stripe_charge_id);
				const invoiceId = cleanTrim(args.p_stripe_invoice_id);
				const csId = cleanTrim(args.p_stripe_checkout_session_id);
				const expectedSubRaw = cleanTrim(args.p_expected_predecessor_sub_id);
				const expectedSeq =
					args.p_expected_predecessor_seq === null || args.p_expected_predecessor_seq === undefined
						? null
						: Number(args.p_expected_predecessor_seq);
				const intervalUnit = cleanTrim(args.p_interval_unit);
				const amountCents =
					args.p_amount_cents === null || args.p_amount_cents === undefined
						? null
						: Number(args.p_amount_cents);
				const forceLoser = Boolean(args.p_force_loser);

				const currentMembership = findActiveMembership(groupId, userId);
				const billing = findBilling(currentMembership?.id || null);
				const currentSubId = cleanTrim(billing?.stripe_subscription_id);

				const transitions = ensureTable('group_membership_payment_transitions');
				const winnerRows = transitions.filter(
					(/** @type {any} */ row) =>
						row?.group_id === groupId &&
						row?.user_id === userId &&
						(row?.resolution === 'winner_pending' || row?.resolution === 'winner_completed')
				);
				let latestWinnerSeq = 0;
				let completedWinnerSeq = 0;
				for (const row of winnerRows) {
					const seq = Number(row?.transition_seq) || 0;
					if (seq > latestWinnerSeq) latestWinnerSeq = seq;
					if (row?.resolution === 'winner_completed' && seq > completedWinnerSeq) {
						completedWinnerSeq = seq;
					}
				}

				const existing =
					transitions.find(
						(/** @type {any} */ row) => row?.group_id === groupId && row?.payment_key === paymentKey
					) || null;

				if (existing) {
					if (
						(subId && !existing.stripe_subscription_id) ||
						(piId && !existing.stripe_payment_intent_id) ||
						(chargeId && !existing.stripe_charge_id) ||
						(invoiceId && !existing.stripe_invoice_id) ||
						(csId && !existing.stripe_checkout_session_id)
					) {
						Object.assign(existing, {
							stripe_subscription_id: existing.stripe_subscription_id || subId,
							stripe_payment_intent_id: existing.stripe_payment_intent_id || piId,
							stripe_charge_id: existing.stripe_charge_id || chargeId,
							stripe_invoice_id: existing.stripe_invoice_id || invoiceId,
							stripe_checkout_session_id: existing.stripe_checkout_session_id || csId,
							updated_at: nowIso
						});
					}

					const resolvedMembershipId = currentMembership?.id || existing.membership_id || null;
					if (existing.resolution === 'winner_completed') {
						if (
							Number(existing.transition_seq || 0) < latestWinnerSeq ||
							(subId && currentSubId !== subId)
						) {
							return {
								data: structuredClone({
									outcome: 'superseded_historical_winner',
									transition: existing,
									membership_id: resolvedMembershipId,
									current_subscription_id: currentSubId,
									completed_seq: completedWinnerSeq
								}),
								error: null
							};
						}
						return {
							data: structuredClone({
								outcome: 'already_completed_winner',
								transition: existing,
								membership_id: resolvedMembershipId,
								current_subscription_id: currentSubId,
								completed_seq: completedWinnerSeq
							}),
							error: null
						};
					}
					if (existing.resolution === 'winner_pending') {
						return {
							data: structuredClone({
								outcome: 'winner_pending',
								transition: existing,
								membership_id: resolvedMembershipId,
								current_subscription_id: currentSubId,
								completed_seq: completedWinnerSeq
							}),
							error: null
						};
					}
					if (existing.resolution === 'loser_pending') {
						return {
							data: structuredClone({
								outcome: 'loser_pending',
								transition: existing,
								membership_id: resolvedMembershipId,
								current_subscription_id: currentSubId,
								completed_seq: completedWinnerSeq
							}),
							error: null
						};
					}
					return {
						data: structuredClone({
							outcome: 'already_reconciled_loser',
							transition: existing,
							membership_id: resolvedMembershipId,
							current_subscription_id: currentSubId,
							completed_seq: completedWinnerSeq
						}),
						error: null
					};
				}

				if (
					subId &&
					winnerRows.some(
						(/** @type {any} */ row) =>
							row?.observed_predecessor_sub_id === subId ||
							row?.expected_predecessor_sub_id === subId
					)
				) {
					return {
						data: structuredClone({
							outcome: 'superseded_historical_winner',
							transition: null,
							membership_id: currentMembership?.id || null,
							current_subscription_id: currentSubId,
							completed_seq: completedWinnerSeq
						}),
						error: null
					};
				}

				let activeWinner =
					transitions.find(
						(/** @type {any} */ row) =>
							row?.group_id === groupId &&
							row?.user_id === userId &&
							row?.resolution === 'winner_pending'
					) || null;
				/** @type {string | null} */
				let reclaimedZeroPredecessorSub = null;
				if (activeWinner && activeWinner.billing_type === 'zero') {
					const updatedMs = Date.parse(activeWinner.updated_at || activeWinner.created_at || '');
					if (Number.isFinite(updatedMs) && updatedMs < nowMs - 5 * 60 * 1000) {
						reclaimedZeroPredecessorSub = cleanTrim(activeWinner.observed_predecessor_sub_id);
						tables.group_membership_payment_transitions = transitions.filter(
							(/** @type {any} */ row) => row?.id !== activeWinner.id
						);
						activeWinner = null;
					}
				}

				const effectiveCurrentSub = currentSubId || reclaimedZeroPredecessorSub;
				const isSameCurrentSub = Boolean(subId && currentSubId === subId);
				let isLoser = false;
				/** @type {string | null} */
				let loserReason = null;

				if (forceLoser) {
					isLoser = true;
					loserReason = 'forced_stale_or_conflicting';
				} else if (activeWinner) {
					isLoser = true;
					loserReason = 'concurrent_winner_pending';
				} else if (
					!isSameCurrentSub &&
					expectedSeq !== null &&
					expectedSeq !== completedWinnerSeq
				) {
					isLoser = true;
					loserReason = 'predecessor_seq_mismatch';
				} else if (!isSameCurrentSub && expectedSubRaw !== null) {
					const expectedSub = expectedSubRaw.toLowerCase() === 'none' ? null : expectedSubRaw;
					if (expectedSub !== currentSubId && expectedSub !== effectiveCurrentSub) {
						isLoser = true;
						loserReason = 'predecessor_sub_mismatch';
					}
				}

				if (isLoser) {
					const insertedLoser = {
						id: `group_membership_payment_transitions_${++idCounter}`,
						group_id: groupId,
						user_id: userId,
						membership_id: currentMembership?.id || null,
						payment_key: paymentKey,
						transition_seq: completedWinnerSeq,
						billing_type: billingType,
						stripe_subscription_id: subId,
						stripe_payment_intent_id: piId,
						stripe_charge_id: chargeId,
						stripe_invoice_id: invoiceId,
						stripe_checkout_session_id: csId,
						expected_predecessor_sub_id: expectedSubRaw,
						expected_predecessor_seq: expectedSeq,
						observed_predecessor_sub_id: effectiveCurrentSub,
						observed_predecessor_seq: completedWinnerSeq,
						resolution: 'loser_pending',
						reconciliation_action: loserReason,
						stripe_refund_id: null,
						tier_id: args.p_tier_id || null,
						interval_unit: intervalUnit,
						amount_cents: amountCents,
						last_error: null,
						created_at: nowIso,
						updated_at: nowIso,
						completed_at: null
					};
					ensureTable('group_membership_payment_transitions').push(insertedLoser);
					return {
						data: structuredClone({
							outcome: 'loser_pending',
							reason: loserReason,
							transition: insertedLoser,
							membership_id: currentMembership?.id || null,
							current_subscription_id: currentSubId,
							completed_seq: completedWinnerSeq
						}),
						error: null
					};
				}

				const observedSub = effectiveCurrentSub !== subId ? effectiveCurrentSub : null;
				const insertedWinner = {
					id: `group_membership_payment_transitions_${++idCounter}`,
					group_id: groupId,
					user_id: userId,
					membership_id: currentMembership?.id || null,
					payment_key: paymentKey,
					transition_seq: completedWinnerSeq + 1,
					billing_type: billingType,
					stripe_subscription_id: subId,
					stripe_payment_intent_id: piId,
					stripe_charge_id: chargeId,
					stripe_invoice_id: invoiceId,
					stripe_checkout_session_id: csId,
					expected_predecessor_sub_id: expectedSubRaw,
					expected_predecessor_seq: expectedSeq,
					observed_predecessor_sub_id: observedSub,
					observed_predecessor_seq: completedWinnerSeq,
					resolution: 'winner_pending',
					reconciliation_action: null,
					stripe_refund_id: null,
					tier_id: args.p_tier_id || null,
					interval_unit: intervalUnit,
					amount_cents: amountCents,
					last_error: null,
					created_at: nowIso,
					updated_at: nowIso,
					completed_at: null
				};
				ensureTable('group_membership_payment_transitions').push(insertedWinner);
				return {
					data: structuredClone({
						outcome: 'winner_pending',
						transition: insertedWinner,
						membership_id: currentMembership?.id || null,
						current_subscription_id: currentSubId,
						completed_seq: completedWinnerSeq
					}),
					error: null
				};
			}

			if (fn === 'complete_group_membership_payment_transition') {
				const groupId = args.p_group_id;
				const userId = args.p_user_id;
				const paymentKey = cleanTrim(args.p_payment_key);
				if (!groupId || !userId || !paymentKey) {
					return {
						data: null,
						error: { code: '22023', message: 'group_id, user_id, and payment_key are required' }
					};
				}

				const row =
					ensureTable('group_membership_payment_transitions').find(
						(/** @type {any} */ entry) =>
							entry?.group_id === groupId &&
							entry?.user_id === userId &&
							entry?.payment_key === paymentKey
					) || null;
				if (!row) {
					return { data: { ok: false, reason: 'not_found' }, error: null };
				}
				if (row.resolution === 'winner_completed') {
					return {
						data: structuredClone({ ok: true, already_completed: true, transition: row }),
						error: null
					};
				}
				if (row.resolution !== 'winner_pending') {
					return {
						data: structuredClone({ ok: false, reason: 'not_winner_pending', transition: row }),
						error: null
					};
				}
				Object.assign(row, {
					resolution: 'winner_completed',
					membership_id: args.p_membership_id || row.membership_id || null,
					last_error: null,
					completed_at: nowIso,
					updated_at: nowIso
				});
				return {
					data: structuredClone({ ok: true, already_completed: false, transition: row }),
					error: null
				};
			}

			if (fn === 'mark_group_membership_loser_reconciled') {
				const groupId = args.p_group_id;
				const userId = args.p_user_id;
				const paymentKey = cleanTrim(args.p_payment_key);
				if (!groupId || !userId || !paymentKey) {
					return {
						data: null,
						error: { code: '22023', message: 'group_id, user_id, and payment_key are required' }
					};
				}
				const action = (cleanTrim(args.p_reconciliation_action) || 'reconciled').slice(0, 80);
				const refundId = cleanTrim(args.p_stripe_refund_id);
				const errorText = cleanTrim(args.p_error);

				const row =
					ensureTable('group_membership_payment_transitions').find(
						(/** @type {any} */ entry) =>
							entry?.group_id === groupId &&
							entry?.user_id === userId &&
							entry?.payment_key === paymentKey
					) || null;
				if (!row) {
					return { data: { ok: false, reason: 'not_found' }, error: null };
				}
				if (row.resolution === 'loser_reconciled') {
					return {
						data: structuredClone({
							ok: true,
							reconciled: true,
							already_reconciled: true,
							transition: row
						}),
						error: null
					};
				}
				if (row.resolution !== 'loser_pending') {
					return {
						data: structuredClone({ ok: false, reason: 'not_loser_pending', transition: row }),
						error: null
					};
				}
				if (errorText) {
					Object.assign(row, {
						stripe_refund_id: refundId || row.stripe_refund_id || null,
						last_error: errorText.slice(0, 500),
						updated_at: nowIso
					});
					return {
						data: structuredClone({ ok: true, reconciled: false, transition: row }),
						error: null
					};
				}
				Object.assign(row, {
					resolution: 'loser_reconciled',
					reconciliation_action: action,
					stripe_refund_id: refundId || row.stripe_refund_id || null,
					last_error: null,
					completed_at: nowIso,
					updated_at: nowIso
				});
				return {
					data: structuredClone({
						ok: true,
						reconciled: true,
						already_reconciled: false,
						transition: row
					}),
					error: null
				};
			}

			if (fn === 'reserve_group_membership_zero_transition') {
				const groupId = args.p_group_id;
				const userId = args.p_user_id;
				if (!groupId || !userId) {
					return {
						data: null,
						error: { code: '22023', message: 'group_id and user_id are required' }
					};
				}
				const tierId = args.p_tier_id || null;
				const intervalUnit = cleanTrim(args.p_interval_unit);

				const currentMembership = findActiveMembership(groupId, userId);
				const billing = findBilling(currentMembership?.id || null);
				const currentSubId = cleanTrim(billing?.stripe_subscription_id);

				const transitions = ensureTable('group_membership_payment_transitions');
				const activeWinner =
					transitions.find(
						(/** @type {any} */ row) =>
							row?.group_id === groupId &&
							row?.user_id === userId &&
							row?.resolution === 'winner_pending'
					) || null;

				if (activeWinner) {
					if (activeWinner.billing_type !== 'zero') {
						return {
							data: {
								ok: false,
								reason: 'winner_pending_conflict',
								current_subscription_id: currentSubId
							},
							error: null
						};
					}
					const updatedMs = Date.parse(activeWinner.updated_at || activeWinner.created_at || '');
					if (
						(activeWinner.tier_id || null) !== tierId &&
						(!Number.isFinite(updatedMs) || updatedMs > nowMs - 2 * 60 * 1000)
					) {
						return {
							data: {
								ok: false,
								reason: 'winner_pending_conflict',
								current_subscription_id: currentSubId
							},
							error: null
						};
					}
					const priorObservedSub = cleanTrim(activeWinner.observed_predecessor_sub_id);
					if (currentSubId && priorObservedSub && currentSubId !== priorObservedSub) {
						return {
							data: {
								ok: false,
								reason: 'predecessor_changed',
								current_subscription_id: currentSubId
							},
							error: null
						};
					}
					const observedSub = priorObservedSub || currentSubId;
					Object.assign(activeWinner, {
						membership_id: currentMembership?.id || activeWinner.membership_id || null,
						observed_predecessor_sub_id: observedSub,
						tier_id: tierId,
						interval_unit: intervalUnit,
						updated_at: nowIso
					});
					return {
						data: structuredClone({
							ok: true,
							reused: true,
							transition: activeWinner,
							membership: currentMembership,
							observed_predecessor_sub_id: observedSub
						}),
						error: null
					};
				}

				let completedSeq = 0;
				for (const row of transitions) {
					if (
						row?.group_id === groupId &&
						row?.user_id === userId &&
						row?.resolution === 'winner_completed'
					) {
						const seq = Number(row?.transition_seq) || 0;
						if (seq > completedSeq) completedSeq = seq;
					}
				}

				const inserted = {
					id: `group_membership_payment_transitions_${++idCounter}`,
					group_id: groupId,
					user_id: userId,
					membership_id: currentMembership?.id || null,
					payment_key: `zero:${randomUUID()}`,
					transition_seq: completedSeq + 1,
					billing_type: 'zero',
					stripe_subscription_id: null,
					stripe_payment_intent_id: null,
					stripe_charge_id: null,
					stripe_invoice_id: null,
					stripe_checkout_session_id: null,
					expected_predecessor_sub_id: null,
					expected_predecessor_seq: null,
					observed_predecessor_sub_id: currentSubId,
					observed_predecessor_seq: completedSeq,
					resolution: 'winner_pending',
					reconciliation_action: null,
					stripe_refund_id: null,
					tier_id: tierId,
					interval_unit: intervalUnit,
					amount_cents: 0,
					last_error: null,
					created_at: nowIso,
					updated_at: nowIso,
					completed_at: null
				};
				transitions.push(inserted);
				return {
					data: structuredClone({
						ok: true,
						reused: false,
						transition: inserted,
						membership: currentMembership,
						observed_predecessor_sub_id: currentSubId
					}),
					error: null
				};
			}

			if (fn === 'release_group_membership_zero_transition') {
				const groupId = args.p_group_id;
				const userId = args.p_user_id;
				const paymentKey = cleanTrim(args.p_payment_key);
				if (!groupId || !userId || !paymentKey) {
					return {
						data: null,
						error: { code: '22023', message: 'group_id, user_id, and payment_key are required' }
					};
				}
				const transitions = ensureTable('group_membership_payment_transitions');
				const row =
					transitions.find(
						(/** @type {any} */ entry) =>
							entry?.group_id === groupId &&
							entry?.user_id === userId &&
							entry?.payment_key === paymentKey
					) || null;
				if (!row || row.billing_type !== 'zero' || row.resolution !== 'winner_pending') {
					return { data: { ok: true, released: false }, error: null };
				}
				const currentMembership = findActiveMembership(groupId, userId);
				const billing = findBilling(currentMembership?.id || null);
				const currentSubId = cleanTrim(billing?.stripe_subscription_id);
				if (cleanTrim(row.observed_predecessor_sub_id) && !currentSubId) {
					return {
						data: { ok: true, released: false, preserved_for_recovery: true },
						error: null
					};
				}
				tables.group_membership_payment_transitions = transitions.filter(
					(/** @type {any} */ entry) => entry?.id !== row.id
				);
				return { data: { ok: true, released: true }, error: null };
			}

			if (fn === 'finalize_group_membership_zero_transition') {
				const groupId = args.p_group_id;
				const userId = args.p_user_id;
				const paymentKey = cleanTrim(args.p_payment_key);
				const tierId = args.p_tier_id || null;
				if (!groupId || !userId || !paymentKey || !tierId) {
					return {
						data: null,
						error: {
							code: '22023',
							message: 'group_id, user_id, payment_key, and tier_id are required'
						}
					};
				}
				const isOneTime = Boolean(args.p_is_one_time);
				const intervalUnit = isOneTime ? null : cleanTrim(args.p_interval_unit);
				const renewsAt = isOneTime ? null : cleanTrim(args.p_renews_at);
				const rawTargetStatus = cleanTrim(args.p_target_status);
				const targetStatus =
					rawTargetStatus &&
					['active', 'past_due', 'cancelled', 'expired', 'paused'].includes(rawTargetStatus)
						? rawTargetStatus
						: 'active';
				const rawSource = cleanTrim(args.p_source);
				const source =
					rawSource && ['online', 'manual_offline'].includes(rawSource) ? rawSource : 'online';
				const applicationId = args.p_application_id || null;
				const contactName = cleanTrim(args.p_contact_full_name);
				const contactEmail = cleanTrim(args.p_contact_email);
				const contactPhone = cleanTrim(args.p_contact_phone);

				const transitions = ensureTable('group_membership_payment_transitions');
				const row =
					transitions.find(
						(/** @type {any} */ entry) =>
							entry?.group_id === groupId &&
							entry?.user_id === userId &&
							entry?.payment_key === paymentKey
					) || null;
				if (!row) {
					return { data: { ok: false, reason: 'reservation_not_found' }, error: null };
				}

				const existingMembership = findActiveMembership(groupId, userId);
				const observedSub = cleanTrim(row.observed_predecessor_sub_id);

				if (row.resolution === 'winner_completed') {
					return {
						data: structuredClone({
							ok: true,
							already_completed: true,
							action: cleanTrim(row.reconciliation_action) || 'changed_immediately',
							membership: existingMembership,
							superseded_subscription_id: observedSub,
							transition: row
						}),
						error: null
					};
				}

				if (row.resolution !== 'winner_pending' || row.billing_type !== 'zero') {
					return {
						data: structuredClone({
							ok: false,
							reason: 'not_zero_winner_pending',
							transition: row
						}),
						error: null
					};
				}

				const existingBilling = findBilling(existingMembership?.id || null);
				const currentSubId = cleanTrim(existingBilling?.stripe_subscription_id);
				if (currentSubId && currentSubId !== observedSub) {
					return {
						data: {
							ok: false,
							reason: 'predecessor_changed',
							current_subscription_id: currentSubId
						},
						error: null
					};
				}

				/** @type {any} */
				let finalMembership = null;
				let action = 'changed_immediately';

				if (!existingMembership) {
					action = 'joined';
					finalMembership = {
						id: `group_memberships_${++idCounter}`,
						group_id: groupId,
						user_id: userId,
						tier_id: tierId,
						status: targetStatus,
						source,
						started_at: nowIso,
						renews_at: renewsAt,
						ends_at: null,
						cancel_at_period_end: false,
						interval_unit: intervalUnit,
						contribution_amount_cents: 0,
						created_by_owner_id: null,
						created_from_application_id: applicationId,
						created_at: nowIso,
						updated_at: nowIso,
						...(contactName ? { contact_full_name: contactName } : {}),
						...(contactEmail ? { contact_email: contactEmail } : {}),
						...(contactPhone ? { contact_phone: contactPhone } : {})
					};
					ensureTable('group_memberships').push(finalMembership);
				} else {
					if (observedSub) {
						const billingStore = ensureTable('group_membership_billing');
						if (existingBilling) {
							Object.assign(existingBilling, {
								stripe_customer_id: existingBilling.stripe_customer_id ?? null,
								stripe_subscription_id: null,
								stripe_price_id: null,
								last_payment_status: 'canceled',
								next_billing_at: null,
								updated_at: nowIso
							});
						} else {
							billingStore.push({
								id: `group_membership_billing_${++idCounter}`,
								membership_id: existingMembership.id,
								stripe_customer_id: null,
								stripe_subscription_id: null,
								stripe_price_id: null,
								last_payment_status: 'canceled',
								next_billing_at: null,
								created_at: nowIso,
								updated_at: nowIso
							});
						}
					} else if (existingBilling) {
						Object.assign(existingBilling, {
							stripe_subscription_id: null,
							stripe_price_id: null,
							next_billing_at: null,
							updated_at: nowIso
						});
					}

					for (const reqRow of ensureTable('group_membership_tier_change_requests')) {
						if (reqRow?.membership_id === existingMembership.id && reqRow?.status === 'pending') {
							Object.assign(reqRow, { status: 'cancelled', updated_at: nowIso });
						}
					}

					const nextRenewsAt = isOneTime
						? null
						: observedSub ||
							  existingMembership.tier_id !== tierId ||
							  existingMembership.interval_unit !== intervalUnit ||
							  !existingMembership.renews_at
							? renewsAt
							: existingMembership.renews_at;

					const nextStatus =
						existingMembership.status === 'active' ? targetStatus : existingMembership.status;

					Object.assign(existingMembership, {
						tier_id: tierId,
						status: nextStatus,
						contribution_amount_cents: 0,
						renews_at: nextRenewsAt,
						interval_unit: intervalUnit,
						cancel_at_period_end: false,
						ends_at: null,
						updated_at: nowIso,
						...(contactName ? { contact_full_name: contactName } : {}),
						...(contactEmail ? { contact_email: contactEmail } : {}),
						...(contactPhone ? { contact_phone: contactPhone } : {})
					});
					finalMembership = existingMembership;
				}

				if (applicationId) {
					for (const appRow of ensureTable('group_membership_applications')) {
						if (
							appRow?.id === applicationId &&
							appRow?.group_id === groupId &&
							appRow?.user_id === userId &&
							(appRow?.status === 'approved' || appRow?.status === 'payment_pending')
						) {
							Object.assign(appRow, { status: 'completed', updated_at: nowIso });
						}
					}
				}

				Object.assign(row, {
					resolution: 'winner_completed',
					reconciliation_action: action,
					membership_id: finalMembership.id,
					tier_id: tierId,
					interval_unit: intervalUnit,
					last_error: null,
					completed_at: nowIso,
					updated_at: nowIso
				});

				return {
					data: structuredClone({
						ok: true,
						already_completed: false,
						action,
						membership: finalMembership,
						superseded_subscription_id: observedSub,
						transition: row
					}),
					error: null
				};
			}

			return {
				data: null,
				error: {
					code: 'PGRST202',
					message: `Could not find the function public.${fn} in the schema cache`
				}
			};
		}
	};
}

/**
 * @param {Record<string, any>} [options]
 */
function setupHarness({
	user = { id: 'user_1', email: 'rider@example.org' },
	accessMode = 'public',
	contributionMode = 'donation',
	groupMembers = [{ group_id: 'group_1', user_id: 'owner_tbag', role: 'owner' }],
	memberships = [],
	billing = [],
	tierChangeRequests = [],
	applications = [],
	stripeMock = {},
	shouldFailOperation = null
} = {}) {
	const operations = [];
	const tables = {
		groups: [
			{
				id: 'group_1',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				website_url: 'https://biketempe.org',
				social_links: {},
				public_contact_email: 'info@biketempe.org'
			}
		],
		profiles: [
			{
				user_id: 'user_1',
				email: 'rider@example.org',
				full_name: 'Casey Rider',
				phone: null,
				admin: false,
				metadata: {}
			}
		],
		group_members: /** @type {Array<Record<string, any>>} */ (structuredClone(groupMembers)),
		donation_accounts: [
			{
				id: 'group:group_1',
				group_id: 'group_1',
				stripe_account_id: 'acct_tbag',
				charges_enabled: true
			}
		],
		group_membership_programs: [
			{
				id: 'prog_1',
				group_id: 'group_1',
				enabled: true,
				access_mode: accessMode,
				contribution_mode: contributionMode,
				default_tier_id: 'tier_free',
				policy_version: 1
			}
		],
		group_membership_tiers: [
			{
				id: 'tier_free',
				program_id: 'prog_1',
				name: 'Neighbor',
				amount_cents: 0,
				monthly_amount_cents: null,
				annual_amount_cents: null,
				currency: 'usd',
				billing_type: 'one_time',
				interval_unit: null,
				interval_count: null,
				allow_custom_amount: false,
				min_amount_cents: null,
				is_default: true,
				is_active: true,
				sort_order: 0
			},
			{
				id: 'tier_supporter',
				program_id: 'prog_1',
				name: 'Supporter',
				amount_cents: 500,
				monthly_amount_cents: 500,
				annual_amount_cents: 5000,
				currency: 'usd',
				billing_type: 'recurring',
				interval_unit: 'month',
				interval_count: 1,
				allow_custom_amount: false,
				min_amount_cents: null,
				stripe_product_id: 'prod_supporter',
				stripe_monthly_price_id: 'price_supporter_month',
				stripe_annual_price_id: 'price_supporter_year',
				stripe_account_id: 'acct_tbag',
				is_default: false,
				is_active: true,
				sort_order: 1
			},
			{
				id: 'tier_advocate',
				program_id: 'prog_1',
				name: 'Advocate',
				amount_cents: 1500,
				monthly_amount_cents: 1500,
				annual_amount_cents: 15000,
				currency: 'usd',
				billing_type: 'recurring',
				interval_unit: 'month',
				interval_count: 1,
				allow_custom_amount: false,
				min_amount_cents: null,
				stripe_product_id: 'prod_advocate',
				stripe_monthly_price_id: 'price_advocate_month',
				stripe_annual_price_id: 'price_advocate_year',
				stripe_account_id: 'acct_tbag',
				is_default: false,
				is_active: true,
				sort_order: 2
			},
			{
				id: 'tier_custom',
				program_id: 'prog_1',
				name: 'Pay What You Want',
				amount_cents: 0,
				monthly_amount_cents: 0,
				annual_amount_cents: 0,
				currency: 'usd',
				billing_type: 'recurring',
				interval_unit: 'month',
				interval_count: 1,
				allow_custom_amount: true,
				min_amount_cents: 0,
				stripe_product_id: 'prod_custom',
				stripe_account_id: 'acct_tbag',
				is_default: false,
				is_active: true,
				sort_order: 3
			},
			{
				id: 'tier_lifetime',
				program_id: 'prog_1',
				name: 'Lifetime Supporter',
				amount_cents: 10000,
				monthly_amount_cents: null,
				annual_amount_cents: null,
				currency: 'usd',
				billing_type: 'one_time',
				interval_unit: null,
				interval_count: null,
				allow_custom_amount: false,
				min_amount_cents: null,
				is_default: false,
				is_active: true,
				sort_order: 4
			}
		],
		group_membership_form_fields: [
			{
				id: 'field_1',
				program_id: 'prog_1',
				field_type: 'textarea',
				label: 'Why join?',
				required: false,
				active: true,
				sort_order: 1
			}
		],
		group_memberships: structuredClone(memberships),
		group_membership_billing: structuredClone(billing),
		group_membership_tier_change_requests: structuredClone(tierChangeRequests),
		group_membership_applications: structuredClone(applications),
		group_membership_audit_log: []
	};

	const serviceSupabase = createInMemorySupabase(tables, {
		role: 'service',
		operations,
		shouldFailOperation
	});
	const requestSupabase = createInMemorySupabase(tables, {
		role: 'request',
		operations,
		shouldFailOperation
	});

	globalThis.__membershipTestHarness = {
		tables,
		operations,
		sentEmails: [],
		async resolveVerifiedSession() {
			if (!user) return { accessToken: null, user: null };
			return { accessToken: 'token_user_1', user };
		},
		createRequestSupabaseClient() {
			return requestSupabase;
		},
		createServiceSupabaseClient() {
			return serviceSupabase;
		},
		getStripeClient() {
			return stripeMock;
		}
	};

	return {
		tables,
		operations,
		serviceSupabase,
		sentEmails: /** @type {Array<Record<string, any>>} */ (
			globalThis.__membershipTestHarness.sentEmails
		)
	};
}

test('in-place recurring upgrade reuses active membership row and cancels pending tier change requests', async () => {
	const canceledSubscriptions = [];
	const { tables } = setupHarness({
		memberships: [
			{
				id: 'mem_existing',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_free',
				status: 'active',
				source: 'online',
				started_at: '2026-01-01T00:00:00.000Z',
				renews_at: null,
				ends_at: null,
				cancel_at_period_end: false,
				interval_unit: null,
				contribution_amount_cents: 0,
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z'
			}
		],
		tierChangeRequests: [
			{
				id: 'req_pending',
				membership_id: 'mem_existing',
				requested_tier_id: 'tier_supporter',
				status: 'pending',
				created_at: '2026-02-01T00:00:00.000Z',
				updated_at: '2026-02-01T00:00:00.000Z'
			}
		],
		stripeMock: {
			paymentIntents: {
				async retrieve(id) {
					return {
						id,
						status: 'succeeded',
						customer: 'cus_new',
						invoice: 'in_new',
						metadata: {}
					};
				}
			},
			invoices: {
				async retrieve(id) {
					return {
						id,
						status: 'paid',
						paid: true,
						subscription: 'sub_new',
						payment_intent: 'pi_upgrade_1'
					};
				}
			},
			subscriptions: {
				async retrieve(id) {
					return {
						id,
						status: 'active',
						customer: 'cus_new',
						latest_invoice: {
							id: 'in_new',
							status: 'paid',
							paid: true,
							subscription: id,
							payment_intent: 'pi_upgrade_1'
						},
						metadata: {
							membership_flow: 'group_membership',
							membership_group_id: 'group_1',
							membership_user_id: 'user_1',
							membership_tier_id: 'tier_advocate',
							membership_billing_type: 'recurring',
							membership_interval_unit: 'year',
							membership_amount_cents: '15000',
							membership_tier_price_id: 'price_advocate_year'
						}
					};
				},
				async cancel(id, params, opts) {
					canceledSubscriptions.push({ id, params, opts });
					return { id, status: 'canceled' };
				}
			}
		}
	});

	const result = await finalizeMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { payment_intent_id: 'pi_upgrade_1' },
		fetchImpl: null
	});

	assert.equal(result.ok, true);
	assert.equal(result.data.completed, true);
	assert.equal(result.data.membership_id, 'mem_existing');
	assert.equal(tables.group_memberships.length, 1, 'must reuse existing membership row');
	assert.equal(tables.group_memberships[0].tier_id, 'tier_advocate');
	assert.equal(tables.group_memberships[0].interval_unit, 'year');
	assert.equal(tables.group_memberships[0].contribution_amount_cents, 15000);
	assert.ok(tables.group_memberships[0].renews_at, 'recurring upgrade sets renews_at');
	assert.equal(tables.group_membership_tier_change_requests[0].status, 'cancelled');
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, 'sub_new');
	assert.equal(canceledSubscriptions.length, 0);
});

test('upgrading to a one-time tier clears renews_at and cancels superseded subscription before clearing billing pointer', async () => {
	const callOrder = [];
	const { tables, operations } = setupHarness({
		memberships: [
			{
				id: 'mem_sub',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_supporter',
				status: 'active',
				source: 'online',
				started_at: '2026-01-01T00:00:00.000Z',
				renews_at: '2026-12-01T00:00:00.000Z',
				ends_at: null,
				cancel_at_period_end: true,
				interval_unit: 'month',
				contribution_amount_cents: 500,
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z'
			}
		],
		billing: [
			{
				id: 'bill_1',
				membership_id: 'mem_sub',
				stripe_customer_id: 'cus_old',
				stripe_subscription_id: 'sub_superseded',
				stripe_price_id: 'price_supporter_month',
				last_payment_status: 'paid'
			}
		],
		tierChangeRequests: [
			{
				id: 'req_1',
				membership_id: 'mem_sub',
				requested_tier_id: 'tier_advocate',
				status: 'pending'
			}
		],
		stripeMock: {
			paymentIntents: {
				async retrieve(id) {
					return {
						id,
						status: 'succeeded',
						customer: 'cus_lifetime',
						metadata: {
							membership_flow: 'group_membership',
							membership_group_id: 'group_1',
							membership_user_id: 'user_1',
							membership_tier_id: 'tier_lifetime',
							membership_billing_type: 'one_time',
							membership_interval_unit: '',
							membership_amount_cents: '10000'
						}
					};
				}
			},
			subscriptions: {
				async cancel(id, params, opts) {
					callOrder.push({
						step: 'stripe.subscriptions.cancel',
						id,
						stripeAccount: opts?.stripeAccount,
						idempotencyKey: opts?.idempotencyKey,
						billingSubscriptionAtCancelTime:
							tables.group_membership_billing[0]?.stripe_subscription_id,
						opsCount: operations.length
					});
					return { id, status: 'canceled' };
				}
			}
		}
	});

	const result = await finalizeMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { payment_intent_id: 'pi_lifetime_1' },
		fetchImpl: null
	});

	assert.equal(result.ok, true);
	assert.equal(result.data.completed, true);
	assert.equal(tables.group_memberships.length, 1);
	assert.equal(tables.group_memberships[0].tier_id, 'tier_lifetime');
	assert.equal(tables.group_memberships[0].renews_at, null, 'one-time tier clears renews_at');
	assert.equal(tables.group_memberships[0].interval_unit, null);
	assert.equal(tables.group_memberships[0].cancel_at_period_end, false);
	assert.equal(tables.group_memberships[0].contribution_amount_cents, 10000);
	assert.equal(tables.group_membership_tier_change_requests[0].status, 'cancelled');

	assert.equal(callOrder.length, 1);
	assert.equal(callOrder[0].id, 'sub_superseded');
	assert.equal(callOrder[0].stripeAccount, 'acct_tbag');
	assert.equal(callOrder[0].idempotencyKey, undefined);
	assert.equal(
		callOrder[0].billingSubscriptionAtCancelTime,
		'sub_superseded',
		'superseded subscription must be cancelled in Stripe first before clearing stripe_subscription_id'
	);
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);

	// Verify customer.subscription.deleted webhook for the old subscription does not cancel the upgraded membership
	const webhookResult = await handleMembershipStripeEvent({
		type: 'customer.subscription.deleted',
		account: 'acct_tbag',
		data: {
			object: {
				id: 'sub_superseded',
				status: 'canceled'
			}
		}
	});
	assert.equal(webhookResult.ok, true);
	assert.equal(webhookResult.matched, false);
	assert.equal(tables.group_memberships[0].status, 'active');
	assert.equal(tables.group_memberships[0].tier_id, 'tier_lifetime');
});

test('recurring-to-recurring custom or interval upgrade cancels prior subscription first before writing new subscription pointer', async () => {
	const cancelSnapshots = [];
	const { tables } = setupHarness({
		memberships: [
			{
				id: 'mem_rec',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_supporter',
				status: 'active',
				source: 'online',
				started_at: '2026-01-01T00:00:00.000Z',
				renews_at: '2026-02-01T00:00:00.000Z',
				ends_at: null,
				cancel_at_period_end: false,
				interval_unit: 'month',
				contribution_amount_cents: 500,
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z'
			}
		],
		billing: [
			{
				id: 'bill_rec',
				membership_id: 'mem_rec',
				stripe_customer_id: 'cus_rec',
				stripe_subscription_id: 'sub_old_monthly',
				stripe_price_id: 'price_supporter_month',
				last_payment_status: 'paid'
			}
		],
		stripeMock: {
			paymentIntents: {
				async retrieve(id) {
					return {
						id,
						status: 'succeeded',
						customer: 'cus_rec',
						invoice: 'in_custom_annual',
						metadata: {}
					};
				}
			},
			invoices: {
				async retrieve(id) {
					return {
						id,
						status: 'paid',
						paid: true,
						subscription: 'sub_new_annual',
						payment_intent: 'pi_custom_annual'
					};
				}
			},
			subscriptions: {
				async retrieve(id) {
					return {
						id,
						status: 'active',
						customer: 'cus_rec',
						latest_invoice: {
							id: 'in_custom_annual',
							status: 'paid',
							paid: true,
							subscription: id,
							payment_intent: 'pi_custom_annual'
						},
						metadata: {
							membership_flow: 'group_membership',
							membership_group_id: 'group_1',
							membership_user_id: 'user_1',
							membership_tier_id: 'tier_custom',
							membership_billing_type: 'recurring',
							membership_interval_unit: 'year',
							membership_amount_cents: '12000',
							membership_tier_price_id: 'price_custom_annual_12000'
						}
					};
				},
				async cancel(id, _params, opts) {
					cancelSnapshots.push({
						canceledId: id,
						stripeAccount: opts?.stripeAccount,
						idempotencyKey: opts?.idempotencyKey,
						storedSubscriptionId: tables.group_membership_billing[0]?.stripe_subscription_id
					});
					return { id, status: 'canceled' };
				}
			}
		}
	});

	const result = await finalizeMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { payment_intent_id: 'pi_custom_annual' },
		fetchImpl: null
	});

	assert.equal(result.ok, true);
	assert.equal(result.data.completed, true);
	assert.equal(tables.group_memberships.length, 1);
	assert.equal(tables.group_memberships[0].id, 'mem_rec');
	assert.equal(tables.group_memberships[0].tier_id, 'tier_custom');
	assert.equal(tables.group_memberships[0].interval_unit, 'year');
	assert.equal(tables.group_memberships[0].contribution_amount_cents, 12000);
	assert.equal(cancelSnapshots.length, 1);
	assert.deepEqual(cancelSnapshots[0], {
		canceledId: 'sub_old_monthly',
		stripeAccount: 'acct_tbag',
		idempotencyKey: undefined,
		storedSubscriptionId: 'sub_old_monthly'
	});
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, 'sub_new_annual');

	const deletedWebhook = await handleMembershipStripeEvent({
		type: 'customer.subscription.deleted',
		account: 'acct_tbag',
		data: { object: { id: 'sub_old_monthly', status: 'canceled' } }
	});
	assert.equal(deletedWebhook.ok, true);
	assert.equal(deletedWebhook.matched, false);
	assert.equal(tables.group_memberships[0].status, 'active');
});

test('private_request programs allow active members to create upgrade payment intents while blocking unapproved non-members', async () => {
	// 1. Active member with a completed historical application can upgrade
	const { tables } = setupHarness({
		accessMode: 'private_request',
		contributionMode: 'paid',
		memberships: [
			{
				id: 'mem_private_active',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_supporter',
				status: 'active',
				interval_unit: 'month',
				contribution_amount_cents: 500,
				created_at: '2026-01-01T00:00:00.000Z'
			}
		],
		applications: [
			{
				id: 'app_completed',
				group_id: 'group_1',
				user_id: 'user_1',
				status: 'completed',
				selected_tier_id: 'tier_supporter'
			}
		],
		stripeMock: {
			customers: {
				async create() {
					return { id: 'cus_priv' };
				}
			},
			products: {
				async update(id) {
					return { id };
				}
			},
			prices: {
				async create() {
					return { id: 'price_custom_2500' };
				}
			},
			subscriptions: {
				async create() {
					return {
						id: 'sub_priv_upgrade',
						customer: 'cus_priv',
						latest_invoice: {
							id: 'in_priv',
							payment_intent: {
								id: 'pi_priv_upgrade',
								client_secret: 'pi_priv_upgrade_secret_123'
							}
						}
					};
				}
			}
		}
	});

	const upgradeIntent = await createMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: {
			tier_id: 'tier_custom',
			billing_interval: 'month',
			custom_amount_cents: 2500,
			application_id: 'app_completed'
		},
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
	});

	assert.equal(upgradeIntent.ok, true);
	assert.equal(upgradeIntent.data.requires_payment, true);
	assert.equal(upgradeIntent.data.payment_intent_id, 'pi_priv_upgrade');
	assert.equal(upgradeIntent.data.subscription_id, 'sub_priv_upgrade');
	assert.equal(
		tables.group_membership_applications[0].status,
		'completed',
		'completed application must not revert to payment_pending'
	);

	// 2. Non-member without approved application is still blocked
	setupHarness({
		accessMode: 'private_request',
		contributionMode: 'paid',
		memberships: [],
		applications: [
			{
				id: 'app_submitted',
				group_id: 'group_1',
				user_id: 'user_1',
				status: 'submitted',
				selected_tier_id: 'tier_supporter'
			}
		]
	});

	const missingAppRes = await createMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { tier_id: 'tier_supporter', billing_interval: 'month' },
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
	});
	assert.equal(missingAppRes.ok, false);
	assert.equal(missingAppRes.status, 400);

	const unapprovedAppRes = await createMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: {
			tier_id: 'tier_supporter',
			billing_interval: 'month',
			application_id: 'app_submitted'
		},
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
	});
	assert.equal(unapprovedAppRes.ok, false);
	assert.equal(unapprovedAppRes.status, 409);
});

test('redirect finalization handles succeeded, processing, and failed states in server load and preserves recurring failures', async () => {
	const mockFetch = async (path) => {
		if (String(path).startsWith('/api/v1/groups')) {
			return {
				ok: true,
				async json() {
					return {
						data: {
							id: 'group_1',
							slug: 'tempe-bicycle-action-group',
							name: 'Tempe Bicycle Action Group'
						}
					};
				}
			};
		}
		if (String(path).includes('/membership/program')) {
			return {
				ok: true,
				async json() {
					return {
						data: {
							program: { id: 'prog_1', enabled: true, contribution_mode: 'donation' },
							tiers: []
						}
					};
				}
			};
		}
		return {
			ok: false,
			async json() {
				return {};
			}
		};
	};

	// 1. Succeeded redirect finalizes BEFORE loading group_memberships and exposes has_stripe_subscription
	{
		const { operations } = setupHarness({
			memberships: [
				{
					id: 'mem_1',
					group_id: 'group_1',
					user_id: 'user_1',
					tier_id: 'tier_free',
					status: 'active',
					created_at: '2026-01-01T00:00:00.000Z'
				}
			],
			stripeMock: {
				paymentIntents: {
					async retrieve(id) {
						return {
							id,
							status: 'succeeded',
							customer: 'cus_redir',
							invoice: 'in_redir',
							metadata: {}
						};
					}
				},
				invoices: {
					async retrieve(id) {
						return {
							id,
							status: 'paid',
							paid: true,
							subscription: 'sub_redir',
							payment_intent: 'pi_redir_ok'
						};
					}
				},
				subscriptions: {
					async retrieve(id) {
						return {
							id,
							status: 'active',
							customer: 'cus_redir',
							latest_invoice: {
								id: 'in_redir',
								status: 'paid',
								paid: true,
								subscription: id,
								payment_intent: 'pi_redir_ok'
							},
							metadata: {
								membership_flow: 'group_membership',
								membership_group_id: 'group_1',
								membership_user_id: 'user_1',
								membership_tier_id: 'tier_supporter',
								membership_billing_type: 'recurring',
								membership_interval_unit: 'month',
								membership_amount_cents: '500',
								membership_tier_price_id: 'price_supporter_month'
							}
						};
					}
				}
			}
		});

		const pageData = await loadMembershipPage({
			params: { slug: 'tempe-bicycle-action-group' },
			url: new URL(
				'https://3fp.org/groups/tempe-bicycle-action-group/membership?payment_intent=pi_redir_ok&redirect_status=succeeded'
			),
			fetch: mockFetch,
			cookies: {}
		});

		assert.equal(pageData.payment_redirect.status, 'succeeded');
		assert.equal(pageData.payment_redirect.completed, true);
		assert.equal(pageData.my_memberships.length, 1);
		assert.equal(
			pageData.my_memberships[0].tier_id,
			'tier_supporter',
			'load must return upgraded membership updated during redirect finalization'
		);
		assert.equal(pageData.has_stripe_subscription, true);

		const serviceMembershipUpdateIdx = operations.findIndex(
			(op) => op.role === 'service' && op.table === 'group_memberships' && op.mode === 'update'
		);
		const requestMembershipsSelectIdx = operations.findIndex(
			(op) => op.role === 'request' && op.table === 'group_memberships' && op.mode === 'select'
		);
		assert.ok(
			serviceMembershipUpdateIdx >= 0 && serviceMembershipUpdateIdx < requestMembershipsSelectIdx,
			'finalizeMembershipPaymentIntent must run before loading group_memberships'
		);
	}

	// 2. Processing redirect reports processing status without activating prematurely
	{
		setupHarness({
			memberships: [],
			stripeMock: {
				paymentIntents: {
					async retrieve(id) {
						return {
							id,
							status: 'processing',
							customer: 'cus_proc',
							invoice: 'in_proc',
							metadata: {}
						};
					}
				},
				invoices: {
					async retrieve(id) {
						return {
							id,
							status: 'open',
							paid: false,
							subscription: 'sub_proc',
							payment_intent: 'pi_redir_proc'
						};
					}
				},
				subscriptions: {
					async retrieve(id) {
						return {
							id,
							status: 'incomplete',
							customer: 'cus_proc',
							latest_invoice: {
								id: 'in_proc',
								status: 'open',
								paid: false,
								subscription: id,
								payment_intent: 'pi_redir_proc'
							},
							metadata: {
								membership_flow: 'group_membership',
								membership_group_id: 'group_1',
								membership_user_id: 'user_1',
								membership_tier_id: 'tier_supporter',
								membership_billing_type: 'recurring',
								membership_interval_unit: 'month',
								membership_amount_cents: '500'
							}
						};
					}
				}
			}
		});

		const pageData = await loadMembershipPage({
			params: { slug: 'tempe-bicycle-action-group' },
			url: new URL(
				'https://3fp.org/groups/tempe-bicycle-action-group/membership?payment_intent=pi_redir_proc&redirect_status=processing'
			),
			fetch: mockFetch,
			cookies: {}
		});

		assert.equal(pageData.payment_redirect.status, 'processing');
		assert.equal(pageData.payment_redirect.completed, false);
		assert.equal(pageData.my_memberships.length, 0);
	}

	// 3. Failed redirect_status skips Stripe retrieve and failed recurring PaymentIntent preserves failed status
	{
		let stripeCalled = false;
		setupHarness({
			memberships: [],
			stripeMock: {
				paymentIntents: {
					async retrieve(id) {
						stripeCalled = true;
						return {
							id,
							status: 'requires_payment_method',
							customer: 'cus_fail',
							invoice: 'in_fail',
							metadata: {}
						};
					}
				},
				invoices: {
					async retrieve(id) {
						return {
							id,
							status: 'open',
							paid: false,
							subscription: 'sub_fail',
							payment_intent: 'pi_redir_fail'
						};
					}
				},
				subscriptions: {
					async retrieve(id) {
						return {
							id,
							status: 'incomplete',
							customer: 'cus_fail',
							latest_invoice: {
								id: 'in_fail',
								status: 'open',
								paid: false,
								subscription: id,
								payment_intent: 'pi_redir_fail'
							},
							metadata: {
								membership_flow: 'group_membership',
								membership_group_id: 'group_1',
								membership_user_id: 'user_1',
								membership_tier_id: 'tier_supporter',
								membership_billing_type: 'recurring',
								membership_interval_unit: 'month',
								membership_amount_cents: '500'
							}
						};
					}
				}
			}
		});

		const failedRedirectData = await loadMembershipPage({
			params: { slug: 'tempe-bicycle-action-group' },
			url: new URL(
				'https://3fp.org/groups/tempe-bicycle-action-group/membership?payment_intent=pi_redir_fail&redirect_status=failed'
			),
			fetch: mockFetch,
			cookies: {}
		});

		assert.equal(stripeCalled, false, 'redirect_status=failed must skip Stripe finalization');
		assert.equal(failedRedirectData.payment_redirect.status, 'failed');
		assert.equal(failedRedirectData.payment_redirect.completed, false);

		const directFinalizeFailed = await finalizeMembershipPaymentIntent({
			cookies: {},
			groupSlug: 'tempe-bicycle-action-group',
			payload: { payment_intent_id: 'pi_redir_fail' },
			fetchImpl: null
		});
		assert.equal(stripeCalled, true);
		assert.equal(directFinalizeFailed.ok, true);
		assert.equal(directFinalizeFailed.data.completed, false);
		assert.equal(
			directFinalizeFailed.data.payment_status,
			'requires_payment_method',
			'failed recurring PaymentIntent status must be preserved instead of overwritten with processing'
		);

		const spoofedSucceededData = await loadMembershipPage({
			params: { slug: 'tempe-bicycle-action-group' },
			url: new URL(
				'https://3fp.org/groups/tempe-bicycle-action-group/membership?payment_intent=pi_redir_fail&redirect_status=succeeded'
			),
			fetch: mockFetch,
			cookies: {}
		});
		assert.equal(spoofedSucceededData.payment_redirect.status, 'failed');
		assert.equal(spoofedSucceededData.payment_redirect.completed, false);
	}
});

test('POST /api/groups/[slug]/membership cancels active Stripe subscription first when downgrading to a free tier and leaves billing untouched when Stripe cancel throws', async () => {
	// 1. Successful downgrade cancels in Stripe first (without idempotencyKey) before clearing stripe_subscription_id
	{
		const cancelSnapshots = [];
		const { tables } = setupHarness({
			contributionMode: 'donation',
			memberships: [
				{
					id: 'mem_paid_active',
					group_id: 'group_1',
					user_id: 'user_1',
					tier_id: 'tier_supporter',
					status: 'active',
					source: 'online',
					started_at: '2026-01-01T00:00:00.000Z',
					renews_at: '2026-02-01T00:00:00.000Z',
					ends_at: null,
					cancel_at_period_end: false,
					interval_unit: 'month',
					contribution_amount_cents: 500,
					created_at: '2026-01-01T00:00:00.000Z',
					updated_at: '2026-01-01T00:00:00.000Z'
				}
			],
			billing: [
				{
					id: 'bill_paid_active',
					membership_id: 'mem_paid_active',
					stripe_customer_id: 'cus_paid_1',
					stripe_subscription_id: 'sub_paid_active_1',
					stripe_price_id: 'price_supporter_month',
					last_payment_status: 'paid',
					next_billing_at: '2026-02-01T00:00:00.000Z'
				}
			],
			tierChangeRequests: [
				{
					id: 'req_pending_down',
					membership_id: 'mem_paid_active',
					user_id: 'user_1',
					current_tier_id: 'tier_supporter',
					requested_tier_id: 'tier_advocate',
					status: 'pending'
				}
			],
			stripeMock: {
				subscriptions: {
					async cancel(id, _params, opts) {
						cancelSnapshots.push({
							id,
							stripeAccount: opts?.stripeAccount,
							idempotencyKey: opts?.idempotencyKey,
							billingSubscriptionAtCancelTime:
								tables.group_membership_billing[0]?.stripe_subscription_id
						});
						return { id, status: 'canceled' };
					}
				}
			}
		});

		const response = await postMembershipRoute({
			params: { slug: 'tempe-bicycle-action-group' },
			cookies: {},
			request: new Request('https://3fp.org/api/groups/tempe-bicycle-action-group/membership', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ tier_id: 'tier_free' })
			})
		});

		assert.equal(response.status, 200);
		const body = await response.json();
		assert.deepEqual(body, { success: true, action: 'changed_immediately' });
		assert.equal(cancelSnapshots.length, 1);
		assert.deepEqual(cancelSnapshots[0], {
			id: 'sub_paid_active_1',
			stripeAccount: 'acct_tbag',
			idempotencyKey: undefined,
			billingSubscriptionAtCancelTime: 'sub_paid_active_1'
		});
		assert.equal(tables.group_memberships[0].tier_id, 'tier_free');
		assert.equal(tables.group_memberships[0].contribution_amount_cents, 0);
		assert.equal(tables.group_memberships[0].renews_at, null);
		assert.equal(tables.group_memberships[0].interval_unit, null);
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);
		assert.equal(tables.group_membership_tier_change_requests[0].status, 'cancelled');

		const deletedWebhook = await handleMembershipStripeEvent({
			type: 'customer.subscription.deleted',
			account: 'acct_tbag',
			data: { object: { id: 'sub_paid_active_1', status: 'canceled' } }
		});
		assert.equal(deletedWebhook.ok, true);
		assert.equal(deletedWebhook.matched, false);
		assert.equal(tables.group_memberships[0].status, 'active');
		assert.equal(tables.group_memberships[0].tier_id, 'tier_free');
	}

	// 2. Boundary (a): Stripe cancel throws -> billing row is completely unchanged and still has stripe_subscription_id
	{
		const initialBillingRow = {
			id: 'bill_paid_fail',
			membership_id: 'mem_paid_fail',
			stripe_customer_id: 'cus_paid_fail',
			stripe_subscription_id: 'sub_paid_fail_1',
			stripe_price_id: 'price_supporter_month',
			last_payment_status: 'paid',
			next_billing_at: '2026-02-01T00:00:00.000Z',
			updated_at: '2026-01-01T00:00:00.000Z'
		};
		const { tables, operations } = setupHarness({
			contributionMode: 'donation',
			memberships: [
				{
					id: 'mem_paid_fail',
					group_id: 'group_1',
					user_id: 'user_1',
					tier_id: 'tier_supporter',
					status: 'active',
					source: 'online',
					started_at: '2026-01-01T00:00:00.000Z',
					renews_at: '2026-02-01T00:00:00.000Z',
					interval_unit: 'month',
					contribution_amount_cents: 500,
					created_at: '2026-01-01T00:00:00.000Z'
				}
			],
			billing: [initialBillingRow],
			tierChangeRequests: [
				{
					id: 'req_keep_pending',
					membership_id: 'mem_paid_fail',
					user_id: 'user_1',
					current_tier_id: 'tier_supporter',
					requested_tier_id: 'tier_advocate',
					status: 'pending'
				}
			],
			stripeMock: {
				subscriptions: {
					async cancel() {
						throw new Error('Stripe API temporarily unavailable');
					},
					async retrieve(id) {
						return { id, status: 'active' };
					}
				}
			}
		});

		await assert.rejects(
			() =>
				postMembershipRoute({
					params: { slug: 'tempe-bicycle-action-group' },
					cookies: {},
					request: new Request('https://3fp.org/api/groups/tempe-bicycle-action-group/membership', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ tier_id: 'tier_free' })
					})
				}),
			(/** @type {any} */ err) => err?.status === 502
		);

		const billingWrites = operations.filter(
			(op) => op.table === 'group_membership_billing' && op.mode !== 'select'
		);
		assert.equal(billingWrites.length, 0, 'billing row must not be mutated before Stripe confirms');
		assert.deepEqual(
			tables.group_membership_billing[0],
			initialBillingRow,
			'billing row must be unchanged and still hold stripe_subscription_id when Stripe cancel throws'
		);
		assert.equal(tables.group_memberships[0].tier_id, 'tier_supporter');
		assert.equal(tables.group_memberships[0].contribution_amount_cents, 500);
		assert.equal(tables.group_membership_tier_change_requests[0].status, 'pending');
	}
});

test('donation mode zero-amount switches update existing paid membership and cancel Stripe subscription across payment-intent, checkout, and join flows', async () => {
	// 1. createMembershipPaymentIntent with $0 custom donation tier updates tier + cancels subscription
	{
		const canceledIds = [];
		const { tables } = setupHarness({
			contributionMode: 'donation',
			memberships: [
				{
					id: 'mem_don_pi',
					group_id: 'group_1',
					user_id: 'user_1',
					tier_id: 'tier_supporter',
					status: 'active',
					interval_unit: 'month',
					renews_at: '2026-02-01T00:00:00.000Z',
					contribution_amount_cents: 500,
					created_at: '2026-01-01T00:00:00.000Z'
				}
			],
			billing: [
				{
					id: 'bill_don_pi',
					membership_id: 'mem_don_pi',
					stripe_customer_id: 'cus_don_pi',
					stripe_subscription_id: 'sub_don_pi',
					stripe_price_id: 'price_supporter_month',
					last_payment_status: 'paid'
				}
			],
			stripeMock: {
				subscriptions: {
					async cancel(id) {
						canceledIds.push(id);
						return { id, status: 'canceled' };
					}
				}
			}
		});

		const res = await createMembershipPaymentIntent({
			cookies: {},
			groupSlug: 'tempe-bicycle-action-group',
			payload: {
				tier_id: 'tier_custom',
				billing_interval: 'year',
				custom_amount_cents: 0
			},
			requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
		});

		assert.equal(res.ok, true);
		assert.equal(res.data.requires_payment, false);
		assert.equal(res.data.membership.id, 'mem_don_pi');
		assert.equal(res.data.membership.tier_id, 'tier_custom');
		assert.equal(res.data.membership.interval_unit, 'year');
		assert.equal(res.data.membership.contribution_amount_cents, 0);
		assert.deepEqual(canceledIds, ['sub_don_pi']);
		assert.equal(tables.group_memberships[0].tier_id, 'tier_custom');
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);
	}

	// 2. createMembershipCheckout and joinMembership also apply requested free tier and cancel prior subscription
	{
		const canceledIds = [];
		const { tables } = setupHarness({
			contributionMode: 'donation',
			memberships: [
				{
					id: 'mem_don_co',
					group_id: 'group_1',
					user_id: 'user_1',
					tier_id: 'tier_advocate',
					status: 'active',
					interval_unit: 'month',
					renews_at: '2026-02-01T00:00:00.000Z',
					contribution_amount_cents: 1500,
					created_at: '2026-01-01T00:00:00.000Z'
				}
			],
			billing: [
				{
					id: 'bill_don_co',
					membership_id: 'mem_don_co',
					stripe_customer_id: 'cus_don_co',
					stripe_subscription_id: 'sub_don_co',
					stripe_price_id: 'price_advocate_month',
					last_payment_status: 'paid'
				}
			],
			stripeMock: {
				subscriptions: {
					async cancel(id) {
						canceledIds.push(id);
						return { id, status: 'canceled' };
					}
				}
			}
		});

		const checkoutRes = await createMembershipCheckout({
			cookies: {},
			groupSlug: 'tempe-bicycle-action-group',
			payload: {
				tier_id: 'tier_custom',
				billing_interval: 'month',
				custom_amount_cents: 0
			},
			requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
		});

		assert.equal(checkoutRes.ok, true);
		assert.equal(checkoutRes.data.requires_checkout, false);
		assert.equal(checkoutRes.data.membership.tier_id, 'tier_custom');
		assert.equal(checkoutRes.data.membership.contribution_amount_cents, 0);
		assert.deepEqual(canceledIds, ['sub_don_co']);
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);

		const joinRes = await joinMembership({
			cookies: {},
			groupSlug: 'tempe-bicycle-action-group',
			payload: { tier_id: 'tier_free' }
		});
		assert.equal(joinRes.ok, true);
		assert.equal(joinRes.data.membership.tier_id, 'tier_free');
		assert.equal(joinRes.data.membership.renews_at, null);
		assert.equal(tables.group_memberships[0].tier_id, 'tier_free');
	}
});

test('superseded subscription cancellation failure leaves billing untouched without premature writes, returns retryable error, and succeeds on retry', async () => {
	let failCancel = true;
	let cancelCalls = 0;
	const { tables, operations } = setupHarness({
		memberships: [
			{
				id: 'mem_super_retry',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_supporter',
				status: 'active',
				source: 'online',
				started_at: '2026-01-01T00:00:00.000Z',
				renews_at: '2026-02-01T00:00:00.000Z',
				interval_unit: 'month',
				contribution_amount_cents: 500,
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z'
			}
		],
		billing: [
			{
				id: 'bill_super_retry',
				membership_id: 'mem_super_retry',
				stripe_customer_id: 'cus_super_retry',
				stripe_subscription_id: 'sub_prior_active',
				stripe_price_id: 'price_supporter_month',
				last_payment_status: 'paid',
				next_billing_at: '2026-02-01T00:00:00.000Z'
			}
		],
		stripeMock: {
			paymentIntents: {
				async retrieve(id) {
					return {
						id,
						status: 'succeeded',
						customer: 'cus_super_retry',
						invoice: 'in_super_retry',
						metadata: {}
					};
				}
			},
			invoices: {
				async retrieve(id) {
					return {
						id,
						status: 'paid',
						paid: true,
						subscription: 'sub_replacement_annual',
						payment_intent: 'pi_super_retry'
					};
				}
			},
			subscriptions: {
				async retrieve(id) {
					if (id === 'sub_prior_active') {
						return { id, status: 'active' };
					}
					return {
						id,
						status: 'active',
						customer: 'cus_super_retry',
						latest_invoice: {
							id: 'in_super_retry',
							status: 'paid',
							paid: true,
							subscription: id,
							payment_intent: 'pi_super_retry'
						},
						metadata: {
							membership_flow: 'group_membership',
							membership_group_id: 'group_1',
							membership_user_id: 'user_1',
							membership_tier_id: 'tier_custom',
							membership_billing_type: 'recurring',
							membership_interval_unit: 'year',
							membership_amount_cents: '12000',
							membership_tier_price_id: 'price_custom_annual_12000',
							membership_supersedes_sub_id: 'sub_prior_active'
						}
					};
				},
				async cancel(id) {
					cancelCalls += 1;
					if (failCancel) {
						throw new Error('Transient Stripe network failure');
					}
					return { id, status: 'canceled' };
				}
			}
		}
	});

	// 1. First finalize attempt fails to cancel sub_prior_active -> zero billing writes and preserves prior tier
	const firstAttempt = await finalizeMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { payment_intent_id: 'pi_super_retry' },
		fetchImpl: null
	});
	assert.equal(firstAttempt.ok, false);
	assert.equal(firstAttempt.status, 502);
	assert.equal(cancelCalls, 1);
	const billingWritesAfterFailure = operations.filter(
		(op) => op.table === 'group_membership_billing' && op.mode !== 'select'
	);
	assert.equal(
		billingWritesAfterFailure.length,
		0,
		'billing row must not be mutated before Stripe confirms superseded subscription cancellation'
	);
	assert.equal(
		tables.group_membership_billing[0].stripe_subscription_id,
		'sub_prior_active',
		'prior subscription ID must not be lost when cancellation fails'
	);
	assert.equal(tables.group_memberships[0].tier_id, 'tier_supporter');
	assert.equal(tables.group_memberships[0].contribution_amount_cents, 500);

	// 2. Webhook invoice.paid also surfaces retryable failure while Stripe cancel is failing
	const failedWebhook = await handleMembershipStripeEvent({
		type: 'invoice.paid',
		account: 'acct_tbag',
		data: {
			object: {
				id: 'in_super_retry',
				status: 'paid',
				paid: true,
				subscription: 'sub_replacement_annual',
				customer: 'cus_super_retry'
			}
		}
	});
	assert.equal(failedWebhook.ok, false);
	assert.equal(failedWebhook.matched, true);
	assert.equal(failedWebhook.retryable, true);
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, 'sub_prior_active');
	assert.equal(tables.group_memberships[0].tier_id, 'tier_supporter');

	// 3. Once Stripe cancel recovers, retry succeeds cleanly and transitions billing + tier
	failCancel = false;
	const retryAttempt = await finalizeMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { payment_intent_id: 'pi_super_retry' },
		fetchImpl: null
	});
	assert.equal(retryAttempt.ok, true);
	assert.equal(retryAttempt.data.completed, true);
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, 'sub_replacement_annual');
	assert.equal(tables.group_memberships[0].tier_id, 'tier_custom');
	assert.equal(tables.group_memberships[0].interval_unit, 'year');
	assert.equal(tables.group_memberships[0].contribution_amount_cents, 12000);
});

test('membership page resets custom contribution inputs upon activation and uses shared client navigation helpers', () => {
	const svelteSource = readFileSync(
		new URL('../../routes/groups/[slug]/membership/+page.svelte', import.meta.url),
		'utf8'
	);

	assert.doesNotMatch(
		svelteSource,
		/from ['"]\$app\/navigation['"]/,
		'+page.svelte should import navigation helpers from #lib/client/navigation'
	);
	assert.match(
		svelteSource,
		/import\s*\{\s*refreshPageData,\s*replaceShallowState\s*\}\s*from\s*['"]#lib\/client\/navigation['"]/
	);
	assert.match(svelteSource, /function syncActivatedMembershipState\(/);
	assert.match(svelteSource, /customMonthlyInput\s*=\s*['"]['"]/);
	assert.match(svelteSource, /customAnnualInput\s*=\s*['"]['"]/);

	const syncCallMatches = svelteSource.match(/syncActivatedMembershipState\(/g) || [];
	assert.ok(
		syncCallMatches.length >= 6,
		`expected syncActivatedMembershipState definition + 5 activation call sites, found ${syncCallMatches.length}`
	);
});

test('downgrade boundary (b): Stripe cancel succeeds then DB update fails -> error surfaces, and retry is a no-op cancel (alreadyCanceled) that clears pointer', async () => {
	let stripeStatus = 'active';
	let failBillingUpsert = true;
	const cancelCalls = [];
	const retrieveCalls = [];

	const { tables } = setupHarness({
		contributionMode: 'donation',
		memberships: [
			{
				id: 'mem_db_fail',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_supporter',
				status: 'active',
				source: 'online',
				started_at: '2026-01-01T00:00:00.000Z',
				renews_at: '2026-02-01T00:00:00.000Z',
				interval_unit: 'month',
				contribution_amount_cents: 500,
				created_at: '2026-01-01T00:00:00.000Z'
			}
		],
		billing: [
			{
				id: 'bill_db_fail',
				membership_id: 'mem_db_fail',
				stripe_customer_id: 'cus_db_fail',
				stripe_subscription_id: 'sub_db_fail_1',
				stripe_price_id: 'price_supporter_month',
				last_payment_status: 'paid',
				next_billing_at: '2026-02-01T00:00:00.000Z'
			}
		],
		shouldFailOperation({ table, mode }) {
			if (
				failBillingUpsert &&
				table === 'finalize_group_membership_zero_transition' &&
				mode === 'rpc'
			) {
				return 'database write timeout';
			}
			return null;
		},
		stripeMock: {
			subscriptions: {
				async cancel(id, _params, opts) {
					cancelCalls.push({ id, opts });
					if (stripeStatus === 'canceled') {
						throw new Error("A canceled subscription can't be canceled again.");
					}
					stripeStatus = 'canceled';
					return { id, status: 'canceled' };
				},
				async retrieve(id, _params, opts) {
					retrieveCalls.push({ id, opts });
					return { id, status: stripeStatus };
				}
			}
		}
	});

	// 1. First attempt: Stripe cancel succeeds, then DB upsert fails -> error is surfaced and pointer remains stored
	await assert.rejects(
		() =>
			postMembershipRoute({
				params: { slug: 'tempe-bicycle-action-group' },
				cookies: {},
				request: new Request('https://3fp.org/api/groups/tempe-bicycle-action-group/membership', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ tier_id: 'tier_free' })
				})
			}),
		/database write timeout/
	);

	assert.equal(stripeStatus, 'canceled');
	assert.equal(cancelCalls.length, 1);
	assert.equal(cancelCalls[0].opts?.idempotencyKey, undefined);
	assert.equal(
		tables.group_membership_billing[0].stripe_subscription_id,
		'sub_db_fail_1',
		'pointer must still be present when post-cancel DB update fails'
	);
	assert.equal(tables.group_memberships[0].tier_id, 'tier_supporter');

	// 2. Retry after DB recovers: Stripe reports alreadyCanceled (via retrieve), then clears pointer and completes downgrade
	failBillingUpsert = false;
	const retryRes = await postMembershipRoute({
		params: { slug: 'tempe-bicycle-action-group' },
		cookies: {},
		request: new Request('https://3fp.org/api/groups/tempe-bicycle-action-group/membership', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ tier_id: 'tier_free' })
		})
	});

	assert.equal(retryRes.status, 200);
	assert.deepEqual(await retryRes.json(), { success: true, action: 'changed_immediately' });
	assert.equal(cancelCalls.length, 2);
	assert.equal(retrieveCalls.length, 1, 'retry confirms alreadyCanceled via retrieve');
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);
	assert.equal(tables.group_membership_billing[0].last_payment_status, 'canceled');
	assert.equal(tables.group_memberships[0].tier_id, 'tier_free');
	assert.equal(tables.group_memberships[0].contribution_amount_cents, 0);
});

test('downgrade boundary (c): webhook customer.subscription.deleted clears stored subscription pointer and ignores non-matching ids', async () => {
	const { tables } = setupHarness({
		contributionMode: 'donation',
		memberships: [
			{
				id: 'mem_webhook_reconcile',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_supporter',
				status: 'active',
				source: 'online',
				started_at: '2026-01-01T00:00:00.000Z',
				renews_at: '2026-02-01T00:00:00.000Z',
				interval_unit: 'month',
				contribution_amount_cents: 500,
				created_at: '2026-01-01T00:00:00.000Z'
			}
		],
		billing: [
			{
				id: 'bill_webhook_reconcile',
				membership_id: 'mem_webhook_reconcile',
				stripe_customer_id: 'cus_webhook_1',
				stripe_subscription_id: 'sub_stored_live',
				stripe_price_id: 'price_supporter_month',
				last_payment_status: 'paid',
				next_billing_at: '2026-02-01T00:00:00.000Z'
			}
		],
		stripeMock: {
			webhooks: {
				constructEvent(rawBody, signature, secret) {
					if (signature !== 'sig_valid' || secret !== 'whsec_test_membership_webhook') {
						throw new Error('Invalid signature');
					}
					return JSON.parse(rawBody);
				}
			}
		}
	});

	// 1. Non-matching subscription ID does nothing
	const nonMatchingEvent = {
		id: 'evt_sub_del_other',
		type: 'customer.subscription.deleted',
		account: 'acct_tbag',
		data: {
			object: {
				id: 'sub_non_matching',
				status: 'canceled'
			}
		}
	};
	const nonMatchingDirect = await handleMembershipStripeEvent(nonMatchingEvent);
	assert.equal(nonMatchingDirect.ok, true);
	assert.equal(nonMatchingDirect.matched, false);
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, 'sub_stored_live');
	assert.equal(tables.group_membership_billing[0].last_payment_status, 'paid');
	assert.equal(tables.group_memberships[0].status, 'active');

	// 2. Matching stored subscription ID via /api/stripe/webhook clears stripe_subscription_id idempotently
	const matchingPayload = JSON.stringify({
		id: 'evt_sub_del_stored',
		type: 'customer.subscription.deleted',
		account: 'acct_tbag',
		data: {
			object: {
				id: 'sub_stored_live',
				status: 'canceled',
				ended_at: 1767225600
			}
		}
	});
	const webhookRes = await postStripeWebhookRoute({
		request: new Request('https://3fp.org/api/stripe/webhook', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'stripe-signature': 'sig_valid'
			},
			body: matchingPayload
		}),
		fetch: globalThis.fetch,
		getClientAddress: () => '127.0.0.1'
	});
	assert.equal(webhookRes.status, 200);
	assert.deepEqual(await webhookRes.json(), { received: true });
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);
	assert.equal(tables.group_membership_billing[0].stripe_price_id, null);
	assert.equal(tables.group_membership_billing[0].next_billing_at, null);
	assert.equal(tables.group_membership_billing[0].last_payment_status, 'canceled');
	assert.equal(tables.group_memberships[0].status, 'cancelled');

	// 3. Replaying customer.subscription.deleted for the cleared ID is an idempotent no-op
	const replayResult = await handleMembershipStripeEvent(JSON.parse(matchingPayload));
	assert.equal(replayResult.ok, true);
	assert.equal(replayResult.matched, false);
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);
});

test('downgrade boundary (d): double-submitting free-tier downgrade coalesces concurrent cancels and omits Stripe idempotencyKey so transient 5xxs do not block retries', async () => {
	// 1. Concurrent in-process double-submit + subsequent sequential submit
	{
		const cancelInvocations = [];
		const { tables } = setupHarness({
			contributionMode: 'donation',
			memberships: [
				{
					id: 'mem_double_submit',
					group_id: 'group_1',
					user_id: 'user_1',
					tier_id: 'tier_supporter',
					status: 'active',
					source: 'online',
					started_at: '2026-01-01T00:00:00.000Z',
					renews_at: '2026-02-01T00:00:00.000Z',
					interval_unit: 'month',
					contribution_amount_cents: 500,
					created_at: '2026-01-01T00:00:00.000Z'
				}
			],
			billing: [
				{
					id: 'bill_double_submit',
					membership_id: 'mem_double_submit',
					stripe_customer_id: 'cus_double_1',
					stripe_subscription_id: 'sub_double_1',
					stripe_price_id: 'price_supporter_month',
					last_payment_status: 'paid',
					next_billing_at: '2026-02-01T00:00:00.000Z'
				}
			],
			stripeMock: {
				subscriptions: {
					async cancel(id, params, opts) {
						cancelInvocations.push({ id, params, opts });
						await new Promise((resolve) => setTimeout(resolve, 15));
						return { id, status: 'canceled' };
					}
				}
			}
		});

		const makeDowngradeRequest = () =>
			postMembershipRoute({
				params: { slug: 'tempe-bicycle-action-group' },
				cookies: {},
				request: new Request('https://3fp.org/api/groups/tempe-bicycle-action-group/membership', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ tier_id: 'tier_free' })
				})
			});

		const [res1, res2] = await Promise.all([makeDowngradeRequest(), makeDowngradeRequest()]);
		assert.equal(res1.status, 200);
		assert.equal(res2.status, 200);
		assert.equal(cancelInvocations.length, 1, 'concurrent double-submit cancels only once');
		assert.deepEqual(cancelInvocations[0].opts, {
			stripeAccount: 'acct_tbag'
		});
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);
		assert.equal(tables.group_memberships[0].tier_id, 'tier_free');

		const res3 = await makeDowngradeRequest();
		assert.equal(res3.status, 200);
		assert.deepEqual(await res3.json(), { success: true, action: 'no_change' });
		assert.equal(cancelInvocations.length, 1, 'subsequent submit does not cancel again');
	}

	// 2. Simulating Stripe 24h keyed-5xx cache proves omitting idempotencyKey lets retries recover immediately
	{
		/** @type {Map<string, Error>} */
		const cachedKeyed5xx = new Map();
		let attempt = 0;
		const { tables, serviceSupabase } = setupHarness({
			contributionMode: 'donation',
			memberships: [
				{
					id: 'mem_no_idem_key',
					group_id: 'group_1',
					user_id: 'user_1',
					tier_id: 'tier_supporter',
					status: 'active',
					interval_unit: 'month',
					contribution_amount_cents: 500,
					created_at: '2026-01-01T00:00:00.000Z'
				}
			],
			billing: [
				{
					id: 'bill_no_idem_key',
					membership_id: 'mem_no_idem_key',
					stripe_customer_id: 'cus_idem',
					stripe_subscription_id: 'sub_no_idem_1',
					stripe_price_id: 'price_supporter_month',
					last_payment_status: 'paid'
				}
			],
			stripeMock: {
				subscriptions: {
					async cancel(id, _params, opts) {
						assert.equal(opts?.idempotencyKey, undefined, 'cancel must not pass idempotencyKey');
						if (opts?.idempotencyKey && cachedKeyed5xx.has(opts.idempotencyKey)) {
							throw cachedKeyed5xx.get(opts.idempotencyKey);
						}
						attempt += 1;
						if (attempt === 1) {
							const transient500 = Object.assign(new Error('Stripe transient 500'), {
								statusCode: 500
							});
							if (opts?.idempotencyKey) cachedKeyed5xx.set(opts.idempotencyKey, transient500);
							throw transient500;
						}
						return { id, status: 'canceled' };
					},
					async retrieve(id) {
						return { id, status: 'active' };
					}
				}
			}
		});

		const freeTier = tables.group_membership_tiers.find((t) => t.id === 'tier_free');
		const first = await applyZeroPaymentMembership({
			serviceSupabase,
			groupId: 'group_1',
			userId: 'user_1',
			tier: freeTier
		});
		assert.equal(first.ok, false);
		assert.equal(first.status, 502);
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, 'sub_no_idem_1');

		const second = await applyZeroPaymentMembership({
			serviceSupabase,
			groupId: 'group_1',
			userId: 'user_1',
			tier: freeTier
		});
		assert.equal(second.ok, true);
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);
	}
});

test('supersede crash after cancelling old subscription replays cleanly via alreadyCanceled without orphaning old sub', async () => {
	let oldSubStatus = 'active';
	let crashAfterCancel = true;
	const cancelCalls = [];
	const retrieveCalls = [];

	const { tables } = setupHarness({
		memberships: [
			{
				id: 'mem_super_crash',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_supporter',
				status: 'active',
				source: 'online',
				started_at: '2026-01-01T00:00:00.000Z',
				renews_at: '2026-02-01T00:00:00.000Z',
				interval_unit: 'month',
				contribution_amount_cents: 500,
				created_at: '2026-01-01T00:00:00.000Z'
			}
		],
		billing: [
			{
				id: 'bill_super_crash',
				membership_id: 'mem_super_crash',
				stripe_customer_id: 'cus_crash',
				stripe_subscription_id: 'sub_old_crash',
				stripe_price_id: 'price_supporter_month',
				last_payment_status: 'paid',
				next_billing_at: '2026-02-01T00:00:00.000Z'
			}
		],
		shouldFailOperation({ table, mode }) {
			if (crashAfterCancel && table === 'group_membership_billing' && mode === 'upsert') {
				return 'process crashed before writing new stripe_subscription_id';
			}
			return null;
		},
		stripeMock: {
			paymentIntents: {
				async retrieve(id) {
					return {
						id,
						status: 'succeeded',
						customer: 'cus_crash',
						invoice: 'in_new_crash',
						metadata: {}
					};
				}
			},
			invoices: {
				async retrieve(id) {
					return {
						id,
						status: 'paid',
						paid: true,
						subscription: 'sub_new_crash',
						payment_intent: 'pi_new_crash'
					};
				}
			},
			subscriptions: {
				async retrieve(id, _params, opts) {
					retrieveCalls.push({ id, opts });
					if (id === 'sub_old_crash') {
						return { id, status: oldSubStatus };
					}
					return {
						id,
						status: 'active',
						customer: 'cus_crash',
						latest_invoice: {
							id: 'in_new_crash',
							status: 'paid',
							paid: true,
							subscription: id,
							payment_intent: 'pi_new_crash'
						},
						metadata: {
							membership_flow: 'group_membership',
							membership_group_id: 'group_1',
							membership_user_id: 'user_1',
							membership_tier_id: 'tier_advocate',
							membership_billing_type: 'recurring',
							membership_interval_unit: 'year',
							membership_amount_cents: '15000',
							membership_tier_price_id: 'price_advocate_year'
						}
					};
				},
				async cancel(id, _params, opts) {
					cancelCalls.push({ id, opts });
					assert.equal(opts?.idempotencyKey, undefined);
					if (oldSubStatus === 'canceled') {
						throw new Error("A canceled subscription can't be canceled again.");
					}
					oldSubStatus = 'canceled';
					return { id, status: 'canceled' };
				}
			}
		}
	});

	// Step 1 succeeds (sub_old_crash cancelled in Stripe), then DB upsert crashes
	await assert.rejects(
		() =>
			finalizeMembershipPaymentIntent({
				cookies: {},
				groupSlug: 'tempe-bicycle-action-group',
				payload: { payment_intent_id: 'pi_new_crash' },
				fetchImpl: null
			}),
		/process crashed before writing new stripe_subscription_id/
	);

	assert.equal(oldSubStatus, 'canceled', 'old subscription was cancelled in step 1');
	assert.equal(cancelCalls.length, 1);
	assert.equal(
		tables.group_membership_billing[0].stripe_subscription_id,
		'sub_old_crash',
		'old pointer remains in DB after crash so replay still sees superseded subscription'
	);
	assert.equal(tables.group_memberships[0].tier_id, 'tier_supporter');

	// Replay via invoice.paid webhook recovers cleanly: sees sub_old_crash alreadyCanceled, writes sub_new_crash
	crashAfterCancel = false;
	const replayWebhook = await handleMembershipStripeEvent({
		type: 'invoice.paid',
		account: 'acct_tbag',
		data: {
			object: {
				id: 'in_new_crash',
				status: 'paid',
				paid: true,
				subscription: 'sub_new_crash',
				customer: 'cus_crash'
			}
		}
	});

	assert.equal(replayWebhook.ok, true);
	assert.equal(replayWebhook.matched, true);
	assert.equal(cancelCalls.length, 2, 'replay re-attempts cancel and treats alreadyCanceled as ok');
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, 'sub_new_crash');
	assert.equal(tables.group_memberships[0].tier_id, 'tier_advocate');
	assert.equal(tables.group_memberships[0].interval_unit, 'year');
	assert.equal(tables.group_memberships[0].contribution_amount_cents, 15000);
});

test('late or replayed invoice.paid and checkout webhooks do not revive old subscriptions after supersede or downgrade', async () => {
	// 1. After supersede (sub_A -> sub_B): replayed invoice.paid / checkout.session.completed for sub_A
	//    neither cancels live sub_B nor reverts tier_advocate (tested when sub_A is canceled AND when sub_A is still active)
	for (const subAStatus of ['canceled', 'active']) {
		const canceledIds = [];
		const { tables } = setupHarness({
			memberships: [
				{
					id: 'mem_after_super',
					group_id: 'group_1',
					user_id: 'user_1',
					tier_id: 'tier_advocate',
					status: 'active',
					source: 'online',
					started_at: '2026-01-01T00:00:00.000Z',
					renews_at: '2027-01-01T00:00:00.000Z',
					interval_unit: 'year',
					contribution_amount_cents: 15000,
					created_at: '2026-01-01T00:00:00.000Z'
				}
			],
			billing: [
				{
					id: 'bill_after_super',
					membership_id: 'mem_after_super',
					stripe_customer_id: 'cus_ab',
					stripe_subscription_id: 'sub_B_live',
					stripe_price_id: 'price_advocate_year',
					last_payment_status: 'paid'
				}
			],
			stripeMock: {
				subscriptions: {
					async retrieve(id) {
						if (id === 'sub_A_old') {
							return {
								id: 'sub_A_old',
								status: subAStatus,
								customer: 'cus_ab',
								created: 1700000000,
								metadata: {
									membership_flow: 'group_membership',
									membership_group_id: 'group_1',
									membership_user_id: 'user_1',
									membership_tier_id: 'tier_supporter',
									membership_billing_type: 'recurring',
									membership_interval_unit: 'month',
									membership_amount_cents: '500',
									membership_tier_price_id: 'price_supporter_month'
								}
							};
						}
						if (id === 'sub_B_live') {
							return {
								id: 'sub_B_live',
								status: 'active',
								customer: 'cus_ab',
								created: 1700005000,
								metadata: {
									membership_flow: 'group_membership',
									membership_group_id: 'group_1',
									membership_user_id: 'user_1',
									membership_tier_id: 'tier_advocate',
									membership_billing_type: 'recurring',
									membership_interval_unit: 'year',
									membership_amount_cents: '15000',
									membership_tier_price_id: 'price_advocate_year',
									membership_supersedes_sub_id: 'sub_A_old'
								}
							};
						}
						throw Object.assign(new Error('No such subscription'), { code: 'resource_missing' });
					},
					async cancel(id) {
						canceledIds.push(id);
						return { id, status: 'canceled' };
					}
				}
			}
		});

		const replayedInvoice = await handleMembershipStripeEvent({
			type: 'invoice.paid',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'in_A_old',
					status: 'paid',
					paid: true,
					subscription: 'sub_A_old',
					customer: 'cus_ab'
				}
			}
		});
		assert.equal(replayedInvoice.ok, true);
		assert.equal(replayedInvoice.matched, false);
		assert.equal(canceledIds.length, 0, `live sub_B must not be cancelled (sub_A=${subAStatus})`);
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, 'sub_B_live');
		assert.equal(tables.group_memberships[0].tier_id, 'tier_advocate');
		assert.equal(tables.group_memberships[0].contribution_amount_cents, 15000);

		const replayedCheckout = await handleMembershipStripeEvent({
			type: 'checkout.session.completed',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'cs_A_old',
					payment_status: 'paid',
					status: 'complete',
					subscription: 'sub_A_old',
					customer: 'cus_ab',
					metadata: {
						membership_flow: 'group_membership',
						membership_group_id: 'group_1',
						membership_user_id: 'user_1',
						membership_tier_id: 'tier_supporter',
						membership_billing_type: 'recurring',
						membership_interval_unit: 'month',
						membership_amount_cents: '500'
					}
				}
			}
		});
		assert.equal(replayedCheckout.ok, true);
		assert.equal(replayedCheckout.matched, false);
		assert.equal(canceledIds.length, 0);
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, 'sub_B_live');
		assert.equal(tables.group_memberships[0].tier_id, 'tier_advocate');
	}

	// 2. After downgrade (sub_A -> tier_free): replayed invoice.paid / checkout.session.completed for cancelled sub_A
	//    does not revert the free tier back to sub_A's paid tier
	{
		let subAStatus = 'active';
		const { tables } = setupHarness({
			contributionMode: 'donation',
			memberships: [
				{
					id: 'mem_after_down',
					group_id: 'group_1',
					user_id: 'user_1',
					tier_id: 'tier_supporter',
					status: 'active',
					interval_unit: 'month',
					renews_at: '2026-02-01T00:00:00.000Z',
					contribution_amount_cents: 500,
					created_at: '2026-01-01T00:00:00.000Z'
				}
			],
			billing: [
				{
					id: 'bill_after_down',
					membership_id: 'mem_after_down',
					stripe_customer_id: 'cus_down',
					stripe_subscription_id: 'sub_A_downgraded',
					stripe_price_id: 'price_supporter_month',
					last_payment_status: 'paid'
				}
			],
			stripeMock: {
				subscriptions: {
					async cancel(id) {
						subAStatus = 'canceled';
						return { id, status: 'canceled' };
					},
					async retrieve(id) {
						return {
							id,
							status: subAStatus,
							customer: 'cus_down',
							metadata: {
								membership_flow: 'group_membership',
								membership_group_id: 'group_1',
								membership_user_id: 'user_1',
								membership_tier_id: 'tier_supporter',
								membership_billing_type: 'recurring',
								membership_interval_unit: 'month',
								membership_amount_cents: '500',
								membership_tier_price_id: 'price_supporter_month'
							}
						};
					}
				}
			}
		});

		const downgradeRes = await postMembershipRoute({
			params: { slug: 'tempe-bicycle-action-group' },
			cookies: {},
			request: new Request('https://3fp.org/api/groups/tempe-bicycle-action-group/membership', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ tier_id: 'tier_free' })
			})
		});
		assert.equal(downgradeRes.status, 200);
		assert.equal(tables.group_memberships[0].tier_id, 'tier_free');
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);

		const replayedInvoice = await handleMembershipStripeEvent({
			type: 'invoice.paid',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'in_A_downgraded',
					status: 'paid',
					paid: true,
					subscription: 'sub_A_downgraded',
					customer: 'cus_down'
				}
			}
		});
		assert.equal(replayedInvoice.ok, true);
		assert.equal(replayedInvoice.matched, false);
		assert.equal(tables.group_memberships[0].tier_id, 'tier_free');
		assert.equal(tables.group_memberships[0].contribution_amount_cents, 0);
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);

		const replayedCheckout = await handleMembershipStripeEvent({
			type: 'checkout.session.completed',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'cs_A_downgraded',
					payment_status: 'paid',
					status: 'complete',
					subscription: 'sub_A_downgraded',
					customer: 'cus_down',
					metadata: {
						membership_flow: 'group_membership',
						membership_group_id: 'group_1',
						membership_user_id: 'user_1',
						membership_tier_id: 'tier_supporter',
						membership_billing_type: 'recurring',
						membership_interval_unit: 'month',
						membership_amount_cents: '500'
					}
				}
			}
		});
		assert.equal(replayedCheckout.ok, true);
		assert.equal(replayedCheckout.matched, false);
		assert.equal(tables.group_memberships[0].tier_id, 'tier_free');
		assert.equal(tables.group_memberships[0].contribution_amount_cents, 0);
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);
	}
});

test('customer.subscription.deleted cancels genuine zero-dollar subscriptions and avoids overwriting concurrent free-tier switches', async () => {
	// 1. Genuine deletion of a $0 Stripe subscription cancels the membership
	{
		const { tables } = setupHarness({
			memberships: [
				{
					id: 'mem_zero_sub',
					group_id: 'group_1',
					user_id: 'user_1',
					tier_id: 'tier_custom',
					status: 'active',
					interval_unit: 'month',
					contribution_amount_cents: 0,
					created_at: '2026-01-01T00:00:00.000Z',
					updated_at: '2026-01-01T00:00:00.000Z'
				}
			],
			billing: [
				{
					id: 'bill_zero_sub',
					membership_id: 'mem_zero_sub',
					stripe_customer_id: 'cus_zero',
					stripe_subscription_id: 'sub_zero_genuine',
					last_payment_status: 'paid'
				}
			]
		});

		const deletedRes = await handleMembershipStripeEvent({
			type: 'customer.subscription.deleted',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'sub_zero_genuine',
					status: 'canceled',
					ended_at: 1767225600
				}
			}
		});
		assert.equal(deletedRes.ok, true);
		assert.equal(deletedRes.matched, true);
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);
		assert.equal(
			tables.group_memberships[0].status,
			'cancelled',
			'genuine deletion of $0 subscription must mark membership cancelled'
		);
	}

	// 2. Stale read in customer.subscription.deleted does not overwrite a concurrent free-tier switch
	{
		let injectedConcurrentFreeSwitch = false;
		const { tables } = setupHarness({
			memberships: [
				{
					id: 'mem_race_free',
					group_id: 'group_1',
					user_id: 'user_1',
					tier_id: 'tier_supporter',
					status: 'active',
					interval_unit: 'month',
					contribution_amount_cents: 500,
					created_at: '2026-01-01T00:00:00.000Z',
					updated_at: '2026-01-01T00:00:00.000Z'
				}
			],
			billing: [
				{
					id: 'bill_race_free',
					membership_id: 'mem_race_free',
					stripe_customer_id: 'cus_race',
					stripe_subscription_id: 'sub_race_1',
					last_payment_status: 'paid'
				}
			],
			shouldFailOperation({ table, mode }) {
				// Right after billing is updated by customer.subscription.deleted, simulate a concurrent
				// free-tier switch completing on group_memberships before the webhook updates group_memberships.
				if (!injectedConcurrentFreeSwitch && table === 'group_memberships' && mode === 'update') {
					injectedConcurrentFreeSwitch = true;
					Object.assign(tables.group_memberships[0], {
						tier_id: 'tier_free',
						status: 'active',
						contribution_amount_cents: 0,
						renews_at: null,
						interval_unit: null,
						updated_at: '2026-06-01T00:00:00.000Z'
					});
				}
				return null;
			}
		});

		const raceRes = await handleMembershipStripeEvent({
			type: 'customer.subscription.deleted',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'sub_race_1',
					status: 'canceled',
					ended_at: 1767225600
				}
			}
		});
		assert.equal(raceRes.ok, true);
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);
		assert.equal(
			tables.group_memberships[0].status,
			'active',
			'concurrent free-tier switch must not be overwritten with cancelled'
		);
		assert.equal(tables.group_memberships[0].tier_id, 'tier_free');
		assert.equal(tables.group_memberships[0].contribution_amount_cents, 0);
	}
});

test('applyZeroPaymentMembership preserves paused and past_due status and private_request only bypasses gate for active members', async () => {
	// 1. paused and past_due members switching to free tier in a public group keep their existing status
	for (const nonActiveStatus of ['paused', 'past_due']) {
		const { tables } = setupHarness({
			accessMode: 'public',
			contributionMode: 'donation',
			memberships: [
				{
					id: `mem_${nonActiveStatus}`,
					group_id: 'group_1',
					user_id: 'user_1',
					tier_id: 'tier_supporter',
					status: nonActiveStatus,
					interval_unit: 'month',
					contribution_amount_cents: 500,
					created_at: '2026-01-01T00:00:00.000Z'
				}
			],
			billing: [
				{
					id: `bill_${nonActiveStatus}`,
					membership_id: `mem_${nonActiveStatus}`,
					stripe_customer_id: 'cus_non_active',
					stripe_subscription_id: `sub_${nonActiveStatus}`,
					last_payment_status: nonActiveStatus
				}
			],
			stripeMock: {
				subscriptions: {
					async cancel(id) {
						return { id, status: 'canceled' };
					}
				}
			}
		});

		const res = await postMembershipRoute({
			params: { slug: 'tempe-bicycle-action-group' },
			cookies: {},
			request: new Request('https://3fp.org/api/groups/tempe-bicycle-action-group/membership', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ tier_id: 'tier_free' })
			})
		});
		assert.equal(res.status, 200);
		assert.equal(tables.group_memberships[0].tier_id, 'tier_free');
		assert.equal(
			tables.group_memberships[0].status,
			nonActiveStatus,
			`${nonActiveStatus} member must not self-reactivate by switching to a free tier`
		);
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);
	}

	// 2. paused and past_due members cannot bypass the private_request application gate
	for (const nonActiveStatus of ['paused', 'past_due']) {
		setupHarness({
			accessMode: 'private_request',
			contributionMode: 'donation',
			memberships: [
				{
					id: `mem_priv_${nonActiveStatus}`,
					group_id: 'group_1',
					user_id: 'user_1',
					tier_id: 'tier_supporter',
					status: nonActiveStatus,
					interval_unit: 'month',
					contribution_amount_cents: 500,
					created_at: '2026-01-01T00:00:00.000Z'
				}
			]
		});

		await assert.rejects(
			() =>
				postMembershipRoute({
					params: { slug: 'tempe-bicycle-action-group' },
					cookies: {},
					request: new Request('https://3fp.org/api/groups/tempe-bicycle-action-group/membership', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ tier_id: 'tier_free' })
					})
				}),
			(/** @type {any} */ err) => err?.status === 403
		);

		const checkoutBlocked = await createMembershipCheckout({
			cookies: {},
			groupSlug: 'tempe-bicycle-action-group',
			payload: { tier_id: 'tier_advocate', billing_interval: 'month' },
			requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
		});
		assert.equal(checkoutBlocked.ok, false);
		assert.equal(checkoutBlocked.status, 400);

		const intentBlocked = await createMembershipPaymentIntent({
			cookies: {},
			groupSlug: 'tempe-bicycle-action-group',
			payload: { tier_id: 'tier_advocate', billing_interval: 'month' },
			requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
		});
		assert.equal(intentBlocked.ok, false);
		assert.equal(intentBlocked.status, 400);
	}
});

test('webhook returns HTTP 500 on matched activation failure or invoice.paid bootstrap DB error instead of acknowledging with 200', async () => {
	// 1. Missing Stripe account on matched checkout.session.completed returns HTTP 500
	{
		setupHarness({
			stripeMock: {
				webhooks: {
					constructEvent(rawBody, signature, secret) {
						if (signature !== 'sig_valid' || secret !== 'whsec_test_membership_webhook') {
							throw new Error('Invalid signature');
						}
						return JSON.parse(rawBody);
					}
				}
			}
		});

		const missingAcctPayload = JSON.stringify({
			id: 'evt_missing_acct',
			type: 'checkout.session.completed',
			data: {
				object: {
					id: 'cs_missing_acct',
					payment_status: 'paid',
					status: 'complete',
					subscription: 'sub_missing_acct',
					metadata: {
						membership_flow: 'group_membership',
						membership_group_id: 'group_1',
						membership_user_id: 'user_1',
						membership_tier_id: 'tier_supporter',
						membership_billing_type: 'recurring',
						membership_interval_unit: 'month',
						membership_amount_cents: '500'
					}
				}
			}
		});

		const webhookRes = await postStripeWebhookRoute({
			request: new Request('https://3fp.org/api/stripe/webhook', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'stripe-signature': 'sig_valid'
				},
				body: missingAcctPayload
			}),
			fetch: globalThis.fetch,
			getClientAddress: () => '127.0.0.1'
		});
		assert.equal(webhookRes.status, 500);
	}

	// 2. DB error inside invoice.paid bootstrap is rethrown and returns HTTP 500 from /api/stripe/webhook
	{
		setupHarness({
			shouldFailOperation({ table, mode }) {
				if (table === 'group_memberships' && mode === 'insert') {
					return 'transient database insert error during bootstrap';
				}
				return null;
			},
			stripeMock: {
				webhooks: {
					constructEvent(rawBody) {
						return JSON.parse(rawBody);
					}
				},
				subscriptions: {
					async retrieve(id) {
						return {
							id,
							status: 'active',
							customer: 'cus_boot_err',
							metadata: {
								membership_flow: 'group_membership',
								membership_group_id: 'group_1',
								membership_user_id: 'user_1',
								membership_tier_id: 'tier_supporter',
								membership_billing_type: 'recurring',
								membership_interval_unit: 'month',
								membership_amount_cents: '500'
							}
						};
					}
				}
			}
		});

		const bootstrapFailPayload = JSON.stringify({
			id: 'evt_boot_db_fail',
			type: 'invoice.paid',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'in_boot_db_fail',
					status: 'paid',
					paid: true,
					subscription: 'sub_boot_db_fail',
					customer: 'cus_boot_err'
				}
			}
		});

		const webhookRes = await postStripeWebhookRoute({
			request: new Request('https://3fp.org/api/stripe/webhook', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'stripe-signature': 'sig_valid'
				},
				body: bootstrapFailPayload
			}),
			fetch: globalThis.fetch,
			getClientAddress: () => '127.0.0.1'
		});
		assert.equal(webhookRes.status, 500);
	}
});

test('approveMembershipApplication for a free tier cancels an existing paid Stripe subscription via applyZeroPaymentMembership', async () => {
	const canceledIds = [];
	const { tables } = setupHarness({
		user: { id: 'admin_1', email: 'admin@example.org' },
		accessMode: 'private_request',
		contributionMode: 'donation',
		memberships: [
			{
				id: 'mem_app_paid',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_supporter',
				status: 'active',
				interval_unit: 'month',
				contribution_amount_cents: 500,
				created_at: '2026-01-01T00:00:00.000Z'
			}
		],
		billing: [
			{
				id: 'bill_app_paid',
				membership_id: 'mem_app_paid',
				stripe_customer_id: 'cus_app_1',
				stripe_subscription_id: 'sub_app_existing',
				stripe_price_id: 'price_supporter_month',
				last_payment_status: 'paid'
			}
		],
		applications: [
			{
				id: 'app_free_switch',
				group_id: 'group_1',
				user_id: 'user_1',
				status: 'submitted',
				selected_tier_id: 'tier_free',
				submitted_at: '2026-03-01T00:00:00.000Z'
			}
		],
		stripeMock: {
			subscriptions: {
				async cancel(id) {
					canceledIds.push(id);
					return { id, status: 'canceled' };
				}
			}
		}
	});
	tables.profiles.push({
		user_id: 'admin_1',
		email: 'admin@example.org',
		full_name: 'Club Admin',
		phone: null,
		admin: true,
		metadata: {}
	});

	const approveRes = await approveMembershipApplication({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		applicationId: 'app_free_switch',
		payload: { review_notes: 'Approved switch to Neighbor tier' },
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/manage/membership'),
		fetchImpl: null
	});

	assert.equal(approveRes.ok, true);
	assert.equal(approveRes.data.requires_payment, false);
	assert.equal(approveRes.data.application.status, 'completed');
	assert.deepEqual(canceledIds, ['sub_app_existing']);
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);
	assert.equal(tables.group_memberships[0].tier_id, 'tier_free');
	assert.equal(tables.group_memberships[0].contribution_amount_cents, 0);
});

test('concurrent paid replacements elect a single durable winner and cancel + refund the losing payment', async () => {
	// Part A: Two concurrent recurring upgrades reading the same predecessor sub_A
	const canceledSubs = [];
	const refundCalls = [];
	/** @type {Map<string, any>} */
	const liveStripeSubs = new Map([
		[
			'sub_A',
			{
				id: 'sub_A',
				status: 'active',
				customer: 'cus_1',
				current_period_end: 1800000000,
				metadata: {
					membership_flow: 'group_membership',
					membership_group_id: 'group_1',
					membership_tier_id: 'tier_supporter',
					membership_user_id: 'user_1',
					membership_billing_type: 'recurring',
					membership_interval_unit: 'month',
					membership_amount_cents: '500'
				}
			}
		],
		[
			'sub_B',
			{
				id: 'sub_B',
				status: 'active',
				customer: 'cus_1',
				current_period_end: 1802600000,
				latest_invoice: {
					id: 'in_B',
					status: 'paid',
					subscription: 'sub_B',
					payment_intent: { id: 'pi_B', status: 'succeeded', latest_charge: 'ch_B' }
				},
				metadata: {
					membership_flow: 'group_membership',
					membership_group_id: 'group_1',
					membership_tier_id: 'tier_advocate',
					membership_user_id: 'user_1',
					membership_billing_type: 'recurring',
					membership_interval_unit: 'month',
					membership_amount_cents: '1500',
					membership_predecessor_sub_id: 'sub_A',
					membership_predecessor_seq: '0',
					membership_supersedes_sub_id: 'sub_A'
				}
			}
		],
		[
			'sub_C',
			{
				id: 'sub_C',
				status: 'active',
				customer: 'cus_1',
				current_period_end: 1802700000,
				latest_invoice: {
					id: 'in_C',
					status: 'paid',
					subscription: 'sub_C',
					payment_intent: { id: 'pi_C', status: 'succeeded', latest_charge: 'ch_C' }
				},
				metadata: {
					membership_flow: 'group_membership',
					membership_group_id: 'group_1',
					membership_tier_id: 'tier_custom',
					membership_user_id: 'user_1',
					membership_billing_type: 'recurring',
					membership_interval_unit: 'month',
					membership_amount_cents: '2500',
					membership_predecessor_sub_id: 'sub_A',
					membership_predecessor_seq: '0',
					membership_supersedes_sub_id: 'sub_A'
				}
			}
		]
	]);

	const { tables, serviceSupabase } = setupHarness({
		memberships: [
			{
				id: 'mem_race_1',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_supporter',
				status: 'active',
				source: 'online',
				started_at: '2026-01-01T00:00:00.000Z',
				renews_at: '2026-02-01T00:00:00.000Z',
				interval_unit: 'month',
				contribution_amount_cents: 500,
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z'
			}
		],
		billing: [
			{
				membership_id: 'mem_race_1',
				stripe_account_id: 'acct_tbag',
				stripe_customer_id: 'cus_1',
				stripe_subscription_id: 'sub_A',
				last_payment_status: 'paid'
			}
		],
		stripeMock: {
			paymentIntents: {
				async retrieve(id) {
					if (id === 'pi_B') {
						return {
							id: 'pi_B',
							status: 'succeeded',
							customer: 'cus_1',
							latest_charge: 'ch_B',
							invoice: { subscription: 'sub_B' },
							metadata: {}
						};
					}
					if (id === 'pi_C') {
						return {
							id: 'pi_C',
							status: 'succeeded',
							customer: 'cus_1',
							latest_charge: 'ch_C',
							invoice: { subscription: 'sub_C' },
							metadata: {}
						};
					}
					if (id === 'pi_D') {
						return {
							id: 'pi_D',
							status: 'succeeded',
							customer: 'cus_1',
							latest_charge: 'ch_D',
							invoice: { subscription: 'sub_D' },
							metadata: {}
						};
					}
					throw new Error(`Unexpected PI ${id}`);
				}
			},
			subscriptions: {
				async retrieve(id) {
					const sub = liveStripeSubs.get(id);
					if (!sub) throw new Error(`Unknown sub ${id}`);
					return structuredClone(sub);
				},
				async cancel(id, params, requestOpts) {
					assert.equal(requestOpts?.idempotencyKey, undefined);
					canceledSubs.push(id);
					const sub = liveStripeSubs.get(id);
					if (sub) sub.status = 'canceled';
					return { id, status: 'canceled' };
				}
			},
			refunds: {
				async list() {
					return { data: [] };
				},
				async create(params, requestOpts) {
					assert.equal(requestOpts?.idempotencyKey, undefined);
					assert.equal(typeof params.amount, 'number');
					assert.ok(params.amount > 0);
					refundCalls.push(params);
					return { id: `re_${refundCalls.length}`, status: 'succeeded', amount: params.amount };
				}
			}
		}
	});

	const [resB, resC] = await Promise.all([
		finalizeMembershipPaymentIntent({
			cookies: {},
			groupSlug: 'tempe-bicycle-action-group',
			payload: { payment_intent_id: 'pi_B' }
		}),
		handleMembershipStripeEvent(
			{
				type: 'invoice.paid',
				account: 'acct_tbag',
				data: {
					object: {
						id: 'in_C',
						customer: 'cus_1',
						subscription: 'sub_C',
						payment_intent: 'pi_C',
						charge: 'ch_C',
						lines: { data: [{ period: { end: 1802700000 } }] }
					}
				}
			},
			serviceSupabase
		)
	]);

	assert.equal(resB.ok, true);
	assert.equal(resC.ok, true);

	// Exactly one live Stripe subscription remains active, matching the stored billing pointer
	const activeSubIds = [...liveStripeSubs.values()]
		.filter((sub) => sub.status === 'active')
		.map((sub) => sub.id);
	assert.equal(activeSubIds.length, 1);
	const winningSubId = activeSubIds[0];
	const losingSubId = winningSubId === 'sub_B' ? 'sub_C' : 'sub_B';
	const losingPiId = winningSubId === 'sub_B' ? 'pi_C' : 'pi_B';

	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, winningSubId);
	assert.equal(
		tables.group_memberships[0].tier_id,
		winningSubId === 'sub_B' ? 'tier_advocate' : 'tier_custom'
	);
	assert.ok(canceledSubs.includes('sub_A'), 'predecessor sub_A must be canceled');
	assert.ok(canceledSubs.includes(losingSubId), 'losing replacement subscription must be canceled');
	assert.equal(refundCalls.length, 1);
	assert.equal(refundCalls[0].payment_intent, losingPiId);
	assert.equal(refundCalls[0].reason, 'duplicate');

	const transitions = tables.group_membership_payment_transitions;
	assert.equal(transitions.length, 2);
	assert.equal(transitions.filter((row) => row.resolution === 'winner_completed').length, 1);
	assert.equal(transitions.filter((row) => row.resolution === 'loser_reconciled').length, 1);

	// Part B: Concurrent recurring upgrade vs one-time lifetime upgrade
	const currentWinnerSeq = String(
		transitions.find((row) => row.resolution === 'winner_completed').transition_seq
	);
	liveStripeSubs.set('sub_D', {
		id: 'sub_D',
		status: 'active',
		customer: 'cus_1',
		current_period_end: 1805000000,
		latest_invoice: {
			id: 'in_D',
			payment_intent: { id: 'pi_D', status: 'succeeded', latest_charge: 'ch_D' }
		},
		metadata: {
			membership_flow: 'group_membership',
			membership_group_id: 'group_1',
			membership_tier_id: 'tier_supporter',
			membership_user_id: 'user_1',
			membership_billing_type: 'recurring',
			membership_interval_unit: 'year',
			membership_amount_cents: '5000',
			membership_predecessor_sub_id: winningSubId,
			membership_predecessor_seq: currentWinnerSeq,
			membership_supersedes_sub_id: winningSubId
		}
	});

	const [resRecurring, resOneTime] = await Promise.all([
		handleMembershipStripeEvent(
			{
				type: 'invoice.paid',
				account: 'acct_tbag',
				data: {
					object: {
						id: 'in_D',
						customer: 'cus_1',
						subscription: 'sub_D',
						payment_intent: 'pi_D',
						charge: 'ch_D',
						lines: { data: [{ period: { end: 1805000000 } }] }
					}
				}
			},
			serviceSupabase
		),
		handleMembershipStripeEvent(
			{
				type: 'payment_intent.succeeded',
				account: 'acct_tbag',
				data: {
					object: {
						id: 'pi_lifetime',
						status: 'succeeded',
						customer: 'cus_1',
						latest_charge: 'ch_lifetime',
						metadata: {
							membership_flow: 'group_membership',
							membership_group_id: 'group_1',
							membership_tier_id: 'tier_lifetime',
							membership_user_id: 'user_1',
							membership_billing_type: 'one_time',
							membership_amount_cents: '10000',
							membership_predecessor_sub_id: winningSubId,
							membership_predecessor_seq: currentWinnerSeq,
							membership_supersedes_sub_id: winningSubId
						}
					}
				}
			},
			serviceSupabase
		)
	]);
	assert.equal(resRecurring.ok, true);
	assert.equal(resOneTime.ok, true);
	assert.equal(refundCalls.length, 2, 'losing payment in recurring-vs-onetime race is refunded');
	if (tables.group_memberships[0].tier_id === 'tier_lifetime') {
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);
		assert.equal(liveStripeSubs.get('sub_D')?.status, 'canceled');
	} else {
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, 'sub_D');
		assert.equal(refundCalls[1].payment_intent, 'pi_lifetime');
	}

	// Part C: Concurrent initial checkouts from brand-new user (none predecessor)
	const newUserRefunds = [];
	const newUserSubs = new Map([
		[
			'sub_init_1',
			{
				id: 'sub_init_1',
				status: 'active',
				customer: 'cus_new',
				current_period_end: 1805000000,
				latest_invoice: {
					id: 'in_init_1',
					payment_intent: { id: 'pi_init_1', status: 'succeeded' }
				},
				metadata: {
					membership_flow: 'group_membership',
					membership_group_id: 'group_1',
					membership_tier_id: 'tier_supporter',
					membership_user_id: 'user_new',
					membership_billing_type: 'recurring',
					membership_interval_unit: 'month',
					membership_amount_cents: '500',
					membership_predecessor_sub_id: 'none',
					membership_predecessor_seq: '0'
				}
			}
		],
		[
			'sub_init_2',
			{
				id: 'sub_init_2',
				status: 'active',
				customer: 'cus_new',
				current_period_end: 1805000000,
				latest_invoice: {
					id: 'in_init_2',
					payment_intent: { id: 'pi_init_2', status: 'succeeded' }
				},
				metadata: {
					membership_flow: 'group_membership',
					membership_group_id: 'group_1',
					membership_tier_id: 'tier_advocate',
					membership_user_id: 'user_new',
					membership_billing_type: 'recurring',
					membership_interval_unit: 'month',
					membership_amount_cents: '1500',
					membership_predecessor_sub_id: 'none',
					membership_predecessor_seq: '0'
				}
			}
		]
	]);

	const { tables: initTables, serviceSupabase: initDb } = setupHarness({
		user: { id: 'user_new', email: 'new@example.org' },
		stripeMock: {
			subscriptions: {
				async retrieve(id) {
					return structuredClone(newUserSubs.get(id));
				},
				async cancel(id) {
					const s = newUserSubs.get(id);
					if (s) s.status = 'canceled';
					return { id, status: 'canceled' };
				}
			},
			refunds: {
				async list() {
					return { data: [] };
				},
				async create(params) {
					newUserRefunds.push(params);
					return { id: 're_init', status: 'succeeded', amount: params.amount };
				}
			}
		}
	});

	await Promise.all([
		handleMembershipStripeEvent(
			{
				type: 'invoice.paid',
				account: 'acct_tbag',
				data: {
					object: {
						id: 'in_init_1',
						customer: 'cus_new',
						subscription: 'sub_init_1',
						payment_intent: 'pi_init_1'
					}
				}
			},
			initDb
		),
		handleMembershipStripeEvent(
			{
				type: 'invoice.paid',
				account: 'acct_tbag',
				data: {
					object: {
						id: 'in_init_2',
						customer: 'cus_new',
						subscription: 'sub_init_2',
						payment_intent: 'pi_init_2'
					}
				}
			},
			initDb
		)
	]);

	assert.equal(initTables.group_memberships.length, 1);
	assert.equal(newUserRefunds.length, 1);
	const remainingInitActive = [...newUserSubs.values()].filter((s) => s.status === 'active');
	assert.equal(remainingInitActive.length, 1);
	assert.equal(
		initTables.group_membership_billing[0].stripe_subscription_id,
		remainingInitActive[0].id
	);
});

test('interruption and crash recovery preserve winner exclusivity and finish loser cancel/refund idempotently', async () => {
	// Part A & B: Winner crash before billing upsert AND after billing upsert before membership update
	let failBillingUpsert = true;
	let failMembershipUpdate = false;
	let failLoserRefund = false;
	let failLoserMarkReconciled = false;
	let refundAlreadyCreatedInStripe = false;
	const refundCalls = [];
	const canceledSubs = [];

	const stripeSubs = new Map([
		[
			'sub_old',
			{
				id: 'sub_old',
				status: 'active',
				customer: 'cus_1',
				current_period_end: 1800000000,
				metadata: {
					membership_flow: 'group_membership',
					membership_group_id: 'group_1',
					membership_tier_id: 'tier_supporter',
					membership_user_id: 'user_1',
					membership_billing_type: 'recurring',
					membership_interval_unit: 'month',
					membership_amount_cents: '500'
				}
			}
		],
		[
			'sub_win',
			{
				id: 'sub_win',
				status: 'active',
				customer: 'cus_1',
				current_period_end: 1803000000,
				latest_invoice: {
					id: 'in_win',
					payment_intent: { id: 'pi_win', status: 'succeeded', latest_charge: 'ch_win' }
				},
				metadata: {
					membership_flow: 'group_membership',
					membership_group_id: 'group_1',
					membership_tier_id: 'tier_advocate',
					membership_user_id: 'user_1',
					membership_billing_type: 'recurring',
					membership_interval_unit: 'month',
					membership_amount_cents: '1500',
					membership_predecessor_sub_id: 'sub_old',
					membership_predecessor_seq: '0',
					membership_supersedes_sub_id: 'sub_old'
				}
			}
		],
		[
			'sub_lose_crash',
			{
				id: 'sub_lose_crash',
				status: 'active',
				customer: 'cus_1',
				current_period_end: 1803000000,
				latest_invoice: {
					id: 'in_lose',
					payment_intent: { id: 'pi_lose', status: 'succeeded', latest_charge: 'ch_lose' }
				},
				metadata: {
					membership_flow: 'group_membership',
					membership_group_id: 'group_1',
					membership_tier_id: 'tier_custom',
					membership_user_id: 'user_1',
					membership_billing_type: 'recurring',
					membership_interval_unit: 'month',
					membership_amount_cents: '3000',
					membership_predecessor_sub_id: 'sub_old',
					membership_predecessor_seq: '0',
					membership_supersedes_sub_id: 'sub_old'
				}
			}
		]
	]);

	const { tables, serviceSupabase } = setupHarness({
		memberships: [
			{
				id: 'mem_crash',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_supporter',
				status: 'active',
				source: 'online',
				started_at: '2026-01-01T00:00:00.000Z',
				renews_at: '2026-02-01T00:00:00.000Z',
				interval_unit: 'month',
				contribution_amount_cents: 500,
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z'
			}
		],
		billing: [
			{
				membership_id: 'mem_crash',
				stripe_account_id: 'acct_tbag',
				stripe_customer_id: 'cus_1',
				stripe_subscription_id: 'sub_old',
				last_payment_status: 'paid'
			}
		],
		shouldFailOperation({ table, mode, payload }) {
			if (failBillingUpsert && table === 'group_membership_billing' && mode === 'upsert') {
				return 'simulated crash before billing upsert';
			}
			if (
				failMembershipUpdate &&
				table === 'group_memberships' &&
				mode === 'update' &&
				payload?.tier_id === 'tier_advocate'
			) {
				return 'simulated crash after billing upsert before membership tier update';
			}
			if (
				failLoserMarkReconciled &&
				table === 'mark_group_membership_loser_reconciled' &&
				mode === 'rpc' &&
				!payload?.p_error
			) {
				return 'simulated crash before marking loser reconciled';
			}
			return null;
		},
		stripeMock: {
			webhooks: {
				constructEvent(rawBody) {
					return JSON.parse(rawBody);
				}
			},
			paymentIntents: {
				async retrieve(id) {
					return {
						id,
						status: 'succeeded',
						customer: 'cus_1',
						latest_charge: id === 'pi_win' ? 'ch_win' : 'ch_lose',
						invoice: { subscription: id === 'pi_win' ? 'sub_win' : 'sub_lose_crash' },
						metadata: {}
					};
				}
			},
			subscriptions: {
				async retrieve(id) {
					return structuredClone(stripeSubs.get(id));
				},
				async cancel(id) {
					canceledSubs.push(id);
					const sub = stripeSubs.get(id);
					if (sub) {
						if (sub.status === 'canceled') {
							const err = /** @type {any} */ (new Error(`No such subscription: '${id}'`));
							err.code = 'resource_missing';
							throw err;
						}
						sub.status = 'canceled';
					}
					return { id, status: 'canceled' };
				}
			},
			refunds: {
				async list({ payment_intent }) {
					if (refundAlreadyCreatedInStripe && payment_intent === 'pi_lose') {
						return { data: [{ id: 're_existing', status: 'succeeded', amount: 3000 }] };
					}
					return { data: [] };
				},
				async create(params) {
					if (failLoserRefund) {
						throw new Error('Stripe transient refund error');
					}
					refundAlreadyCreatedInStripe = true;
					refundCalls.push(params);
					return { id: 're_lose_1', status: 'succeeded', amount: params.amount };
				}
			}
		}
	});

	// Step 1: Winner claims winner_pending, cancels sub_old, then crashes before billing upsert
	await assert.rejects(
		() =>
			handleMembershipStripeEvent(
				{
					type: 'invoice.paid',
					account: 'acct_tbag',
					data: {
						object: {
							id: 'in_win',
							customer: 'cus_1',
							subscription: 'sub_win',
							payment_intent: 'pi_win'
						}
					}
				},
				serviceSupabase
			),
		/simulated crash before billing upsert/
	);
	assert.equal(stripeSubs.get('sub_old')?.status, 'canceled');
	assert.equal(tables.group_membership_payment_transitions[0].resolution, 'winner_pending');

	// Step 2: While sub_win is winner_pending, customer.subscription.deleted for sub_old arrives:
	// it clears the stale pointer if matching, and MUST NOT mark mem_crash cancelled!
	const delRes = await handleMembershipStripeEvent(
		{
			type: 'customer.subscription.deleted',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'sub_old',
					status: 'canceled',
					metadata: stripeSubs.get('sub_old')?.metadata
				}
			}
		},
		serviceSupabase
	);
	assert.equal(delRes.ok, true);
	assert.equal(tables.group_memberships[0].status, 'active');

	// Step 3: Concurrent zero-payment downgrade is rejected with 409 while winner_pending is in flight
	const zeroConflict = await applyZeroPaymentMembership({
		serviceSupabase,
		groupId: 'group_1',
		userId: 'user_1',
		tier: tables.group_membership_tiers[0],
		billingInterval: null,
		source: 'online',
		status: 'active'
	});
	assert.equal(zeroConflict.ok, false);
	assert.equal(zeroConflict.status, 409);

	// Step 4: Loser arrives while winner is still winner_pending, cancels sub_lose_crash, then refund fails -> HTTP 500
	failLoserRefund = true;
	const loseEventBody = JSON.stringify({
		id: 'evt_lose_1',
		type: 'invoice.paid',
		account: 'acct_tbag',
		data: {
			object: {
				id: 'in_lose',
				customer: 'cus_1',
				subscription: 'sub_lose_crash',
				payment_intent: 'pi_lose',
				charge: 'ch_lose'
			}
		}
	});
	const loseWebhook500 = await postStripeWebhookRoute({
		request: new Request('https://3fp.org/api/stripe/webhook', {
			method: 'POST',
			headers: { 'stripe-signature': 'sig_test' },
			body: loseEventBody
		})
	});
	assert.equal(loseWebhook500.status, 500);
	assert.equal(stripeSubs.get('sub_lose_crash')?.status, 'canceled');

	// Step 5: Loser retries when sub_lose_crash is ALREADY 'canceled' in Stripe; refund succeeds,
	// then DB crashes before marking loser_reconciled -> HTTP 500
	failLoserRefund = false;
	failLoserMarkReconciled = true;
	const loseWebhook500Db = await postStripeWebhookRoute({
		request: new Request('https://3fp.org/api/stripe/webhook', {
			method: 'POST',
			headers: { 'stripe-signature': 'sig_test' },
			body: loseEventBody
		})
	});
	assert.equal(loseWebhook500Db.status, 500);
	assert.equal(refundCalls.length, 1);

	// Step 6: Loser retries a third time; refunds.list sees existing refund so NO duplicate refund is issued,
	// and row transitions to loser_reconciled (HTTP 200)
	failLoserMarkReconciled = false;
	const loseWebhook200 = await postStripeWebhookRoute({
		request: new Request('https://3fp.org/api/stripe/webhook', {
			method: 'POST',
			headers: { 'stripe-signature': 'sig_test' },
			body: loseEventBody
		})
	});
	assert.equal(loseWebhook200.status, 200);
	assert.equal(refundCalls.length, 1, 'must not issue a second refund after crash recovery');
	const loserRow = tables.group_membership_payment_transitions.find(
		(r) => r.stripe_subscription_id === 'sub_lose_crash'
	);
	assert.equal(loserRow.resolution, 'loser_reconciled');

	// Step 7: Winner retries; billing upsert succeeds, then crashes before group_memberships.update
	failBillingUpsert = false;
	failMembershipUpdate = true;
	await assert.rejects(
		() =>
			handleMembershipStripeEvent(
				{
					type: 'invoice.paid',
					account: 'acct_tbag',
					data: {
						object: {
							id: 'in_win',
							customer: 'cus_1',
							subscription: 'sub_win',
							payment_intent: 'pi_win'
						}
					}
				},
				serviceSupabase
			),
		/simulated crash after billing upsert/
	);
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, 'sub_win');
	assert.equal(tables.group_memberships[0].tier_id, 'tier_supporter');

	// Step 8: Winner retries invoice.paid again; pendingWinnerRecovery finishes tier update & winner_completed
	failMembershipUpdate = false;
	const winRecovered = await handleMembershipStripeEvent(
		{
			type: 'invoice.paid',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'in_win',
					customer: 'cus_1',
					subscription: 'sub_win',
					payment_intent: 'pi_win',
					lines: { data: [{ period: { end: 1803000000 } }] }
				}
			}
		},
		serviceSupabase
	);
	assert.equal(winRecovered.ok, true);
	assert.equal(tables.group_memberships[0].tier_id, 'tier_advocate');
	const winnerRow = tables.group_membership_payment_transitions.find(
		(r) => r.stripe_subscription_id === 'sub_win'
	);
	assert.equal(winnerRow.resolution, 'winner_completed');
});

test('webhook replays on reconciled losers and historical winners are idempotent and sequential A -> B -> C upgrades succeed', async () => {
	const canceledSubs = [];
	const refundCalls = [];
	const stripeSubs = new Map([
		[
			'sub_seq_A',
			{
				id: 'sub_seq_A',
				status: 'active',
				customer: 'cus_seq',
				current_period_end: 1800000000,
				latest_invoice: {
					id: 'in_seq_A',
					payment_intent: { id: 'pi_seq_A', status: 'succeeded' }
				},
				metadata: {
					membership_flow: 'group_membership',
					membership_group_id: 'group_1',
					membership_tier_id: 'tier_supporter',
					membership_user_id: 'user_1',
					membership_billing_type: 'recurring',
					membership_interval_unit: 'month',
					membership_amount_cents: '500',
					membership_predecessor_sub_id: 'none',
					membership_predecessor_seq: '0'
				}
			}
		],
		[
			'sub_seq_loser',
			{
				id: 'sub_seq_loser',
				status: 'active',
				customer: 'cus_seq',
				current_period_end: 1800000000,
				latest_invoice: {
					id: 'in_seq_loser',
					payment_intent: { id: 'pi_seq_loser', status: 'succeeded' }
				},
				metadata: {
					membership_flow: 'group_membership',
					membership_group_id: 'group_1',
					membership_tier_id: 'tier_advocate',
					membership_user_id: 'user_1',
					membership_billing_type: 'recurring',
					membership_interval_unit: 'month',
					membership_amount_cents: '1500',
					membership_predecessor_sub_id: 'none',
					membership_predecessor_seq: '0'
				}
			}
		]
	]);

	const { tables, serviceSupabase } = setupHarness({
		stripeMock: {
			customers: {
				async create() {
					return { id: 'cus_seq' };
				},
				async retrieve() {
					return { id: 'cus_seq' };
				}
			},
			checkout: {
				sessions: {
					async create(params) {
						const nextId = stripeSubs.has('sub_seq_B') ? 'sub_seq_C' : 'sub_seq_B';
						stripeSubs.set(nextId, {
							id: nextId,
							status: 'active',
							customer: 'cus_seq',
							current_period_end: 1805000000,
							latest_invoice: {
								id: `in_${nextId}`,
								payment_intent: { id: `pi_${nextId}`, status: 'succeeded' }
							},
							metadata: { ...params.subscription_data.metadata }
						});
						return {
							id: `cs_${nextId}`,
							url: `https://checkout.stripe.com/${nextId}`,
							metadata: params.metadata
						};
					}
				}
			},
			subscriptions: {
				async retrieve(id) {
					return structuredClone(stripeSubs.get(id));
				},
				async cancel(id) {
					canceledSubs.push(id);
					const sub = stripeSubs.get(id);
					if (sub) sub.status = 'canceled';
					return { id, status: 'canceled' };
				}
			},
			refunds: {
				async list() {
					return { data: [] };
				},
				async create(params) {
					refundCalls.push(params);
					return { id: `re_${refundCalls.length}`, status: 'succeeded', amount: params.amount };
				}
			}
		}
	});

	// 1. Activate initial sub_seq_A
	await handleMembershipStripeEvent(
		{
			type: 'invoice.paid',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'in_seq_A',
					customer: 'cus_seq',
					subscription: 'sub_seq_A',
					payment_intent: 'pi_seq_A'
				}
			}
		},
		serviceSupabase
	);
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, 'sub_seq_A');

	// 2. Loser sub_seq_loser arrives and is reconciled once
	const loseFirst = await handleMembershipStripeEvent(
		{
			type: 'invoice.paid',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'in_seq_loser',
					customer: 'cus_seq',
					subscription: 'sub_seq_loser',
					payment_intent: 'pi_seq_loser'
				}
			}
		},
		serviceSupabase
	);
	assert.equal(loseFirst.reconciled, true);
	assert.equal(refundCalls.length, 1);

	// 3. Replaying invoice.paid AND checkout.session.completed for reconciled loser is a pure no-op
	const loseReplayInvoice = await handleMembershipStripeEvent(
		{
			type: 'invoice.paid',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'in_seq_loser',
					customer: 'cus_seq',
					subscription: 'sub_seq_loser',
					payment_intent: 'pi_seq_loser'
				}
			}
		},
		serviceSupabase
	);
	const loseReplayCheckout = await handleMembershipStripeEvent(
		{
			type: 'checkout.session.completed',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'cs_seq_loser',
					payment_status: 'paid',
					customer: 'cus_seq',
					subscription: 'sub_seq_loser',
					metadata: stripeSubs.get('sub_seq_loser')?.metadata
				}
			}
		},
		serviceSupabase
	);
	assert.equal(loseReplayInvoice.reconciled, true);
	assert.equal(loseReplayCheckout.reconciled, true);
	assert.equal(refundCalls.length, 1, 'replaying loser webhooks must not refund again');

	// 4. Sequential upgrade A -> B via createMembershipCheckout
	const checkoutB = await createMembershipCheckout({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { tier_id: 'tier_advocate', billing_interval: 'month' },
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
	});
	assert.equal(checkoutB.ok, true);
	await handleMembershipStripeEvent(
		{
			type: 'invoice.paid',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'in_sub_seq_B',
					customer: 'cus_seq',
					subscription: 'sub_seq_B',
					payment_intent: 'pi_sub_seq_B'
				}
			}
		},
		serviceSupabase
	);
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, 'sub_seq_B');
	assert.equal(refundCalls.length, 1, 'intentional upgrade A -> B must not refund A or B');

	// 5. Replaying historical winner sub_seq_A after A -> B upgrade is skipped without refunding sub_seq_A
	const replayHistoricalA = await handleMembershipStripeEvent(
		{
			type: 'invoice.paid',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'in_seq_A',
					customer: 'cus_seq',
					subscription: 'sub_seq_A',
					payment_intent: 'pi_seq_A'
				}
			}
		},
		serviceSupabase
	);
	assert.equal(replayHistoricalA.ok, true);
	assert.equal(replayHistoricalA.matched, false);
	const replayHistoricalACheckout = await handleMembershipStripeEvent(
		{
			type: 'checkout.session.completed',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'cs_seq_A',
					payment_status: 'paid',
					customer: 'cus_seq',
					subscription: 'sub_seq_A',
					metadata: stripeSubs.get('sub_seq_A')?.metadata
				}
			}
		},
		serviceSupabase
	);
	assert.equal(replayHistoricalACheckout.skipped, true);
	assert.equal(refundCalls.length, 1);
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, 'sub_seq_B');

	// 6. Sequential upgrade B -> C via createMembershipCheckout
	const checkoutC = await createMembershipCheckout({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: {
			tier_id: 'tier_custom',
			billing_interval: 'month',
			custom_amount_cents: 2200
		},
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
	});
	assert.equal(checkoutC.ok, true);
	await handleMembershipStripeEvent(
		{
			type: 'invoice.paid',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'in_sub_seq_C',
					customer: 'cus_seq',
					subscription: 'sub_seq_C',
					payment_intent: 'pi_sub_seq_C'
				}
			}
		},
		serviceSupabase
	);
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, 'sub_seq_C');
	assert.equal(tables.group_memberships[0].tier_id, 'tier_custom');
	assert.equal(refundCalls.length, 1, 'intentional upgrade B -> C must not refund B or C');
	assert.ok(canceledSubs.includes('sub_seq_A'));
	assert.ok(canceledSubs.includes('sub_seq_B'));
});

test('stale checkout or payment-intent completion after another upgrade or free downgrade is canceled and refunded without overwriting state', async () => {
	const canceledSubs = [];
	const refundCalls = [];
	/** @type {Map<string, any>} */
	const stripeSubs = new Map([
		[
			'sub_base',
			{
				id: 'sub_base',
				status: 'active',
				customer: 'cus_stale',
				current_period_end: 1800000000,
				metadata: {
					membership_flow: 'group_membership',
					membership_group_id: 'group_1',
					membership_tier_id: 'tier_supporter',
					membership_user_id: 'user_1',
					membership_billing_type: 'recurring',
					membership_interval_unit: 'month',
					membership_amount_cents: '500'
				}
			}
		]
	]);

	const { tables, serviceSupabase } = setupHarness({
		memberships: [
			{
				id: 'mem_stale',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_supporter',
				status: 'active',
				source: 'online',
				started_at: '2026-01-01T00:00:00.000Z',
				renews_at: '2026-02-01T00:00:00.000Z',
				interval_unit: 'month',
				contribution_amount_cents: 500,
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z'
			}
		],
		billing: [
			{
				membership_id: 'mem_stale',
				stripe_account_id: 'acct_tbag',
				stripe_customer_id: 'cus_stale',
				stripe_subscription_id: 'sub_base',
				last_payment_status: 'paid'
			}
		],
		stripeMock: {
			customers: {
				async retrieve() {
					return { id: 'cus_stale' };
				}
			},
			checkout: {
				sessions: {
					async create(params) {
						return {
							id: 'cs_tab1_stale',
							url: 'https://checkout.stripe.com/cs_tab1_stale',
							metadata: params.metadata,
							subscription_data: params.subscription_data
						};
					}
				}
			},
			paymentIntents: {
				async retrieve(id) {
					if (id === 'pi_stale_after_free') {
						return {
							id: 'pi_stale_after_free',
							status: 'succeeded',
							customer: 'cus_stale',
							latest_charge: 'ch_stale_free',
							invoice: { subscription: 'sub_stale_after_free' },
							metadata: {}
						};
					}
					if (id === 'pi_tab1_stale') {
						return {
							id: 'pi_tab1_stale',
							status: 'succeeded',
							customer: 'cus_stale',
							latest_charge: 'ch_tab1_stale',
							invoice: { subscription: 'sub_tab1_stale' },
							metadata: {}
						};
					}
					throw new Error(`Unexpected PI ${id}`);
				}
			},
			subscriptions: {
				async retrieve(id) {
					return structuredClone(stripeSubs.get(id));
				},
				async cancel(id) {
					canceledSubs.push(id);
					const sub = stripeSubs.get(id);
					if (sub) sub.status = 'canceled';
					return { id, status: 'canceled' };
				}
			},
			refunds: {
				async list() {
					return { data: [] };
				},
				async create(params) {
					refundCalls.push(params);
					return {
						id: `re_stale_${refundCalls.length}`,
						status: 'succeeded',
						amount: params.amount
					};
				}
			}
		}
	});

	// Tab 1 opens a checkout session while sub_base (seq 0) is active
	const staleCheckoutInit = await createMembershipCheckout({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { tier_id: 'tier_custom', billing_interval: 'month', custom_amount_cents: 1800 },
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
	});
	assert.equal(staleCheckoutInit.ok, true);

	// Tab 2 upgrades sub_base -> sub_winner first
	stripeSubs.set('sub_winner', {
		id: 'sub_winner',
		status: 'active',
		customer: 'cus_stale',
		current_period_end: 1804000000,
		latest_invoice: {
			id: 'in_winner',
			payment_intent: { id: 'pi_winner', status: 'succeeded' }
		},
		metadata: {
			membership_flow: 'group_membership',
			membership_group_id: 'group_1',
			membership_tier_id: 'tier_advocate',
			membership_user_id: 'user_1',
			membership_billing_type: 'recurring',
			membership_interval_unit: 'month',
			membership_amount_cents: '1500',
			membership_predecessor_sub_id: 'sub_base',
			membership_predecessor_seq: '0',
			membership_supersedes_sub_id: 'sub_base'
		}
	});
	await handleMembershipStripeEvent(
		{
			type: 'invoice.paid',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'in_winner',
					customer: 'cus_stale',
					subscription: 'sub_winner',
					payment_intent: 'pi_winner'
				}
			}
		},
		serviceSupabase
	);
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, 'sub_winner');

	// Now Tab 1's older checkout completes (stamped with predecessor sub_base / seq 0)
	stripeSubs.set('sub_tab1_stale', {
		id: 'sub_tab1_stale',
		status: 'active',
		customer: 'cus_stale',
		current_period_end: 1804100000,
		latest_invoice: {
			id: 'in_tab1_stale',
			status: 'paid',
			subscription: 'sub_tab1_stale',
			payment_intent: { id: 'pi_tab1_stale', status: 'succeeded' }
		},
		metadata: {
			membership_flow: 'group_membership',
			membership_group_id: 'group_1',
			membership_tier_id: 'tier_custom',
			membership_user_id: 'user_1',
			membership_billing_type: 'recurring',
			membership_interval_unit: 'month',
			membership_amount_cents: '1800',
			membership_predecessor_sub_id: 'sub_base',
			membership_predecessor_seq: '0',
			membership_supersedes_sub_id: 'sub_base'
		}
	});
	const staleRes = await handleMembershipStripeEvent(
		{
			type: 'checkout.session.completed',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'cs_tab1_stale',
					payment_status: 'paid',
					customer: 'cus_stale',
					subscription: 'sub_tab1_stale',
					metadata: stripeSubs.get('sub_tab1_stale')?.metadata
				}
			}
		},
		serviceSupabase
	);
	assert.equal(staleRes.reconciled, true);
	assert.equal(stripeSubs.get('sub_tab1_stale')?.status, 'canceled');
	assert.equal(refundCalls.length, 1);
	assert.equal(refundCalls[0].payment_intent, 'pi_tab1_stale');
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, 'sub_winner');
	assert.equal(tables.group_memberships[0].tier_id, 'tier_advocate');

	// Part B: Stale PaymentIntent created while on sub_winner (seq 1) completing AFTER user downgrades to free
	stripeSubs.set('sub_stale_after_free', {
		id: 'sub_stale_after_free',
		status: 'active',
		customer: 'cus_stale',
		current_period_end: 1805000000,
		latest_invoice: {
			id: 'in_stale_after_free',
			status: 'paid',
			subscription: 'sub_stale_after_free',
			payment_intent: { id: 'pi_stale_after_free', status: 'succeeded' }
		},
		metadata: {
			membership_flow: 'group_membership',
			membership_group_id: 'group_1',
			membership_tier_id: 'tier_supporter',
			membership_user_id: 'user_1',
			membership_billing_type: 'recurring',
			membership_interval_unit: 'year',
			membership_amount_cents: '5000',
			membership_predecessor_sub_id: 'sub_winner',
			membership_predecessor_seq: '1',
			membership_supersedes_sub_id: 'sub_winner'
		}
	});

	// User downgrades to Neighbor (tier_free) first
	const downgradeRes = await joinMembership({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { tier_id: 'tier_free' }
	});
	assert.equal(downgradeRes.ok, true);
	assert.equal(tables.group_memberships[0].tier_id, 'tier_free');
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);

	// Stale redirect completes via +page.server.js load -> reconciled without reviving paid tier
	const mockPageFetch = async (path) => {
		if (String(path).startsWith('/api/v1/groups')) {
			return {
				ok: true,
				async json() {
					return {
						data: {
							id: 'group_1',
							slug: 'tempe-bicycle-action-group',
							name: 'Tempe Bicycle Action Group'
						}
					};
				}
			};
		}
		if (String(path).includes('/membership/program')) {
			return {
				ok: true,
				async json() {
					return {
						data: {
							program: { id: 'prog_1', enabled: true, contribution_mode: 'donation' },
							tiers: []
						}
					};
				}
			};
		}
		return {
			ok: false,
			async json() {
				return {};
			}
		};
	};
	const pageData = await loadMembershipPage({
		params: { slug: 'tempe-bicycle-action-group' },
		cookies: {},
		url: new URL(
			'https://3fp.org/groups/tempe-bicycle-action-group/membership?payment_intent=pi_stale_after_free&redirect_status=succeeded'
		),
		fetch: mockPageFetch
	});
	assert.equal(pageData.payment_redirect?.status, 'reconciled');
	assert.equal(pageData.payment_redirect?.superseded, true);
	assert.equal(stripeSubs.get('sub_stale_after_free')?.status, 'canceled');
	assert.equal(refundCalls.length, 2);
	assert.equal(refundCalls[1].payment_intent, 'pi_stale_after_free');
	assert.equal(tables.group_memberships[0].tier_id, 'tier_free');
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);

	const svelteSource = readFileSync(
		new URL('../../routes/groups/[slug]/membership/+page.svelte', import.meta.url),
		'utf8'
	);
	assert.match(
		svelteSource,
		/\['approved',\s*'payment_pending'\]\.includes\(latestApplication\.status\)/
	);
	assert.match(svelteSource, /initialPaymentRedirect\?\.superseded === true/);
});

test('private_request application behavior is consistent for existing active members vs non-active statuses and admin approvals', async () => {
	/** @type {any} */
	let capturedCheckoutMetadata = null;
	const canceledSubs = [];

	const { tables, serviceSupabase } = setupHarness({
		accessMode: 'private_request',
		memberships: [
			{
				id: 'mem_priv_active',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_supporter',
				status: 'active',
				source: 'online',
				started_at: '2026-01-01T00:00:00.000Z',
				renews_at: '2026-02-01T00:00:00.000Z',
				interval_unit: 'month',
				contribution_amount_cents: 500,
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z'
			}
		],
		billing: [
			{
				membership_id: 'mem_priv_active',
				stripe_account_id: 'acct_tbag',
				stripe_customer_id: 'cus_priv',
				stripe_subscription_id: 'sub_priv_old',
				last_payment_status: 'paid'
			}
		],
		applications: [
			{
				id: 'app_completed_historical',
				group_id: 'group_1',
				user_id: 'user_1',
				status: 'completed',
				selected_tier_id: 'tier_supporter',
				submitted_at: '2025-12-15T00:00:00.000Z'
			},
			{
				id: 'app_open_upgrade',
				group_id: 'group_1',
				user_id: 'user_1',
				status: 'approved',
				selected_tier_id: 'tier_advocate',
				contact_email: 'rider@example.org',
				submitted_at: '2026-01-10T00:00:00.000Z'
			}
		],
		stripeMock: {
			customers: {
				async create() {
					return { id: 'cus_priv' };
				},
				async retrieve() {
					return { id: 'cus_priv' };
				},
				async update() {
					return { id: 'cus_priv' };
				}
			},
			products: {
				async retrieve(id) {
					return { id, active: true };
				},
				async update(id) {
					return { id, active: true };
				}
			},
			prices: {
				async retrieve(id) {
					return {
						id,
						active: true,
						currency: 'usd',
						unit_amount: 1500,
						recurring: { interval: 'month', interval_count: 1 }
					};
				},
				async create() {
					return { id: 'price_advocate_month' };
				}
			},
			checkout: {
				sessions: {
					async create(params) {
						capturedCheckoutMetadata = params.subscription_data?.metadata || params.metadata;
						return {
							id: 'cs_priv_1',
							url: 'https://checkout.stripe.com/cs_priv_1'
						};
					}
				}
			},
			subscriptions: {
				async create(params) {
					return {
						id: 'sub_priv_new',
						status: 'incomplete',
						metadata: params.metadata,
						latest_invoice: {
							id: 'in_priv_new',
							payment_intent: {
								id: 'pi_priv_new',
								status: 'requires_payment_method',
								client_secret: 'pi_priv_new_secret_123'
							}
						}
					};
				},
				async retrieve(id) {
					if (id === 'sub_priv_old') {
						return { id: 'sub_priv_old', status: 'active', customer: 'cus_priv', metadata: {} };
					}
					return {
						id: 'sub_priv_new',
						status: 'active',
						customer: 'cus_priv',
						current_period_end: 1805000000,
						latest_invoice: {
							id: 'in_priv_new',
							payment_intent: { id: 'pi_priv_new', status: 'succeeded' }
						},
						metadata: {
							membership_flow: 'group_membership',
							membership_group_id: 'group_1',
							membership_tier_id: 'tier_advocate',
							membership_user_id: 'user_1',
							membership_billing_type: 'recurring',
							membership_interval_unit: 'month',
							membership_amount_cents: '1500',
							membership_application_id: 'app_open_upgrade',
							membership_predecessor_sub_id: 'sub_priv_old',
							membership_predecessor_seq: '0',
							membership_supersedes_sub_id: 'sub_priv_old'
						}
					};
				},
				async cancel(id) {
					canceledSubs.push(id);
					return { id, status: 'canceled' };
				}
			}
		}
	});

	// 1. Existing active member calling applyForMembership receives 409 and creates no duplicate application
	const applyActiveRes = await applyForMembership({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { selected_tier_id: 'tier_advocate', answers: [] },
		fetchImpl: async () => new Response('{}', { status: 200 })
	});
	assert.equal(applyActiveRes.ok, false);
	assert.equal(applyActiveRes.status, 409);
	assert.equal(tables.group_membership_applications.length, 2);

	// 2. Passing historical completed application_id to createMembershipCheckout is ignored for active members (succeeds)
	const checkoutWithHistoricalApp = await createMembershipCheckout({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: {
			tier_id: 'tier_advocate',
			billing_interval: 'month',
			application_id: 'app_completed_historical'
		},
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
	});
	assert.equal(checkoutWithHistoricalApp.ok, true);
	assert.equal(capturedCheckoutMetadata?.membership_application_id || '', '');
	assert.equal(
		tables.group_membership_applications.find((a) => a.id === 'app_completed_historical')?.status,
		'completed'
	);

	// 3. Passing an open approved application_id attaches it -> payment_pending -> completed upon payment
	const piWithOpenApp = await createMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: {
			tier_id: 'tier_advocate',
			billing_interval: 'month',
			application_id: 'app_open_upgrade'
		},
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
	});
	assert.equal(piWithOpenApp.ok, true);
	assert.equal(
		tables.group_membership_applications.find((a) => a.id === 'app_open_upgrade')?.status,
		'payment_pending'
	);

	// 4. Manager approving a paid application sets status to approved and emails inline membership link without pre-creating Checkout Session or mutating membership early
	capturedCheckoutMetadata = null;
	tables.profiles[0].admin = true;
	tables.group_membership_applications.push({
		id: 'app_admin_paid',
		group_id: 'group_1',
		user_id: 'user_1',
		status: 'submitted',
		selected_tier_id: 'tier_advocate',
		contact_email: 'rider@example.org',
		submitted_at: '2026-01-12T00:00:00.000Z'
	});
	const adminApproveRes = await approveMembershipApplication({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		applicationId: 'app_admin_paid',
		payload: { review_notes: 'Approved tier upgrade' },
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership'),
		fetchImpl: async () => new Response('{}', { status: 200 })
	});
	assert.equal(adminApproveRes.ok, true);
	assert.equal(adminApproveRes.data.requires_payment, true);
	assert.equal(adminApproveRes.data.application.status, 'approved');
	assert.equal(
		adminApproveRes.data.payment_link,
		'https://3fp.org/groups/tempe-bicycle-action-group/membership'
	);
	assert.equal(capturedCheckoutMetadata, null);
	assert.equal(tables.group_memberships[0].tier_id, 'tier_supporter');

	// Complete the upgrade -> closes app_open_upgrade to completed and cancels sub_priv_old
	await handleMembershipStripeEvent(
		{
			type: 'invoice.paid',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'in_priv_new',
					customer: 'cus_priv',
					subscription: 'sub_priv_new',
					payment_intent: 'pi_priv_new'
				}
			}
		},
		serviceSupabase
	);
	assert.equal(
		tables.group_membership_applications.find((a) => a.id === 'app_open_upgrade')?.status,
		'completed'
	);
	assert.ok(canceledSubs.includes('sub_priv_old'));

	// 5. Non-active member (e.g. cancelled) CANNOT bypass private_request, is blocked while an open application exists, and CAN submit a new application once closed
	tables.profiles[0].admin = false;
	tables.group_memberships[0].status = 'cancelled';
	const joinCancelled = await joinMembership({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { tier_id: 'tier_free' }
	});
	assert.equal(joinCancelled.ok, false);
	assert.equal(joinCancelled.status, 403);

	const duplicateOpenRes = await applyForMembership({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { selected_tier_id: 'tier_supporter', answers: [] },
		fetchImpl: async () => new Response('{}', { status: 200 })
	});
	assert.equal(duplicateOpenRes.ok, false);
	assert.equal(duplicateOpenRes.status, 409);

	const openAdminApp = tables.group_membership_applications.find((a) => a.id === 'app_admin_paid');
	assert.ok(openAdminApp);
	openAdminApp.status = 'withdrawn';

	const applyCancelledRes = await applyForMembership({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { selected_tier_id: 'tier_supporter', answers: [] },
		fetchImpl: async () => new Response('{}', { status: 200 })
	});
	assert.equal(applyCancelledRes.ok, true);
	assert.equal(applyCancelledRes.data.status, 'submitted');
});

test('one-time Checkout Session resolves payment_intent id so paired payment_intent.succeeded webhook is idempotent', async () => {
	const refundCalls = [];
	const metadata = {
		membership_flow: 'group_membership',
		membership_group_id: 'group_1',
		membership_tier_id: 'tier_lifetime',
		membership_user_id: 'user_1',
		membership_billing_type: 'one_time',
		membership_amount_cents: '10000',
		membership_predecessor_sub_id: 'none',
		membership_predecessor_seq: '0'
	};
	const { tables, serviceSupabase } = setupHarness({
		stripeMock: {
			checkout: {
				sessions: {
					async retrieve(id) {
						assert.equal(id, 'cs_onetime_1');
						return {
							id: 'cs_onetime_1',
							payment_intent: 'pi_onetime_1',
							payment_status: 'paid'
						};
					}
				}
			},
			refunds: {
				async list() {
					return { data: [] };
				},
				async create(params) {
					refundCalls.push(params);
					return { id: 're_unexpected', status: 'succeeded' };
				}
			}
		}
	});

	const sessionRes = await handleMembershipStripeEvent(
		{
			type: 'checkout.session.completed',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'cs_onetime_1',
					payment_status: 'paid',
					customer: 'cus_onetime_1',
					payment_intent: null,
					metadata
				}
			}
		},
		serviceSupabase
	);
	assert.equal(sessionRes.ok, true);
	assert.equal(sessionRes.matched, true);

	const intentRes = await handleMembershipStripeEvent(
		{
			type: 'payment_intent.succeeded',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'pi_onetime_1',
					status: 'succeeded',
					customer: 'cus_onetime_1',
					latest_charge: 'ch_onetime_1',
					metadata
				}
			}
		},
		serviceSupabase
	);
	assert.equal(intentRes.ok, true);
	assert.equal(intentRes.already_completed, true);
	assert.equal(refundCalls.length, 0);
	assert.equal(tables.group_membership_payment_transitions.length, 1);
	assert.equal(tables.group_membership_payment_transitions[0].payment_key, 'pi:pi_onetime_1');
});

test('refundDuplicateStripePaymentSafely enforces aggregate succeeded refund accounting and retry-safe remainder recovery across partial, failed, and paginated refunds', async () => {
	const refundCreateCalls = [];
	const refundListCalls = [];
	/** @type {Array<{ id: string, status: string, amount: number }>} */
	const stripeRefundLedger = [
		{ id: 're_failed_old', status: 'failed', amount: 1500 },
		{ id: 're_canceled_old', status: 'canceled', amount: 1500 },
		{ id: 're_partial_1', status: 'succeeded', amount: 600 }
	];
	let createStage = 0;

	const losingMetadata = {
		membership_flow: 'group_membership',
		membership_group_id: 'group_1',
		membership_tier_id: 'tier_custom',
		membership_user_id: 'user_1',
		membership_billing_type: 'one_time',
		membership_amount_cents: '2000',
		membership_predecessor_sub_id: 'sub_old_base',
		membership_predecessor_seq: '0'
	};

	const { tables, serviceSupabase } = setupHarness({
		memberships: [
			{
				id: 'mem_partial_1',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_advocate',
				status: 'active',
				source: 'online',
				started_at: '2026-01-01T00:00:00.000Z',
				renews_at: '2026-02-01T00:00:00.000Z',
				interval_unit: 'month',
				contribution_amount_cents: 1500,
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z'
			}
		],
		billing: [
			{
				membership_id: 'mem_partial_1',
				stripe_account_id: 'acct_tbag',
				stripe_customer_id: 'cus_partial',
				stripe_subscription_id: 'sub_current_winner',
				last_payment_status: 'paid'
			}
		],
		stripeMock: {
			webhooks: {
				constructEvent(rawBody) {
					return JSON.parse(rawBody);
				}
			},
			paymentIntents: {
				async retrieve(id) {
					assert.equal(id, 'pi_partial_loser');
					// Captured amount_received (1500) governs over nominal amount (2000)
					return {
						id: 'pi_partial_loser',
						status: 'succeeded',
						amount: 2000,
						amount_received: 1500,
						customer: 'cus_partial',
						latest_charge: 'ch_partial_loser',
						metadata: losingMetadata
					};
				}
			},
			refunds: {
				async list(query) {
					refundListCalls.push(query);
					// Paginate 2 items at a time to exercise starting_after pagination
					const startIdx = query?.starting_after
						? stripeRefundLedger.findIndex((r) => r.id === query.starting_after) + 1
						: 0;
					const slice = stripeRefundLedger.slice(startIdx, startIdx + 2);
					return {
						data: structuredClone(slice),
						has_more: startIdx + 2 < stripeRefundLedger.length
					};
				},
				async create(params) {
					refundCreateCalls.push(params);
					createStage += 1;
					if (createStage === 1) {
						throw new Error('Transient network failure issuing remainder refund');
					}
					if (createStage === 2) {
						// Partial creation (400 instead of requested 900) -> total 600 + 400 = 1000 < 1500
						const partialSecond = { id: 're_partial_2', status: 'succeeded', amount: 400 };
						stripeRefundLedger.push(partialSecond);
						return partialSecond;
					}
					const finalSlice = {
						id: 're_partial_3',
						status: 'succeeded',
						amount: params.amount
					};
					stripeRefundLedger.push(finalSlice);
					return finalSlice;
				}
			}
		}
	});

	const eventBody = JSON.stringify({
		id: 'evt_pi_partial_loser',
		type: 'payment_intent.succeeded',
		account: 'acct_tbag',
		data: {
			object: {
				id: 'pi_partial_loser',
				status: 'succeeded',
				customer: 'cus_partial',
				latest_charge: 'ch_partial_loser',
				metadata: losingMetadata
			}
		}
	});

	// Attempt 1: Existing succeeded refund is only 600 of 1500 captured; requests remainder 900, which fails transiently -> HTTP 500 & loser_pending preserved
	const attempt1 = await postStripeWebhookRoute({
		request: new Request('https://3fp.org/api/stripe/webhook', {
			method: 'POST',
			headers: { 'stripe-signature': 'sig_test' },
			body: eventBody
		})
	});
	assert.equal(attempt1.status, 500);
	assert.equal(refundCreateCalls.length, 1);
	assert.equal(refundCreateCalls[0].amount, 900);
	assert.equal(tables.group_membership_payment_transitions[0].resolution, 'loser_pending');

	// Attempt 2: Requests 900 again, Stripe returns partial 400 (re_partial_2). Even though stripe_refund_id is persisted on loser_pending,
	// aggregate 600 + 400 = 1000 < 1500 so reconciliation MUST NOT mark complete -> HTTP 500 & loser_pending preserved!
	const attempt2 = await postStripeWebhookRoute({
		request: new Request('https://3fp.org/api/stripe/webhook', {
			method: 'POST',
			headers: { 'stripe-signature': 'sig_test' },
			body: eventBody
		})
	});
	assert.equal(attempt2.status, 500);
	assert.equal(refundCreateCalls.length, 2);
	assert.equal(refundCreateCalls[1].amount, 900);
	assert.equal(tables.group_membership_payment_transitions[0].resolution, 'loser_pending');
	assert.equal(tables.group_membership_payment_transitions[0].stripe_refund_id, 're_partial_2');

	// Attempt 3: Does NOT trust persisted stripe_refund_id; paginates refunds.list, computes aggregate 600 + 400 = 1000,
	// issues exact remaining 500 refund, proves 600 + 400 + 500 = 1500 >= 1500, and marks loser_reconciled (HTTP 200)!
	const attempt3 = await postStripeWebhookRoute({
		request: new Request('https://3fp.org/api/stripe/webhook', {
			method: 'POST',
			headers: { 'stripe-signature': 'sig_test' },
			body: eventBody
		})
	});
	assert.equal(attempt3.status, 200);
	assert.equal(refundCreateCalls.length, 3);
	assert.equal(refundCreateCalls[2].amount, 500);
	assert.equal(tables.group_membership_payment_transitions[0].resolution, 'loser_reconciled');
	assert.equal(tables.group_membership_payment_transitions[0].stripe_refund_id, 're_partial_3');
	assert.ok(refundListCalls.some((q) => Boolean(q?.starting_after)));

	// Attempt 4: Replay after loser_reconciled issues zero additional refunds
	const attempt4 = await postStripeWebhookRoute({
		request: new Request('https://3fp.org/api/stripe/webhook', {
			method: 'POST',
			headers: { 'stripe-signature': 'sig_test' },
			body: eventBody
		})
	});
	assert.equal(attempt4.status, 200);
	assert.equal(refundCreateCalls.length, 3);
});

test('reconcileLosingMembershipPayment preserves loser_pending for processing PaymentIntents and pending/requires_action refunds without over-refunding', async () => {
	const refundCreateCalls = [];
	let piStatus = 'processing';
	/** @type {Array<{ id: string, status: string, amount: number }>} */
	let refundLedger = [];
	let nextCreateStatus = 'pending';
	let throwAlreadyRefunded = false;

	const loserMeta = {
		membership_flow: 'group_membership',
		membership_group_id: 'group_1',
		membership_tier_id: 'tier_custom',
		membership_user_id: 'user_1',
		membership_billing_type: 'one_time',
		membership_amount_cents: '2500',
		membership_predecessor_sub_id: 'sub_base_1',
		membership_predecessor_seq: '0'
	};

	const { tables, serviceSupabase } = setupHarness({
		memberships: [
			{
				id: 'mem_pend_1',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_advocate',
				status: 'active',
				source: 'online',
				started_at: '2026-01-01T00:00:00.000Z',
				renews_at: '2026-02-01T00:00:00.000Z',
				interval_unit: 'month',
				contribution_amount_cents: 1500,
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z'
			}
		],
		billing: [
			{
				membership_id: 'mem_pend_1',
				stripe_account_id: 'acct_tbag',
				stripe_customer_id: 'cus_pend',
				stripe_subscription_id: 'sub_active_win',
				last_payment_status: 'paid'
			}
		],
		stripeMock: {
			paymentIntents: {
				async retrieve() {
					return {
						id: 'pi_pending_flow',
						status: piStatus,
						amount: 2500,
						amount_received: piStatus === 'succeeded' ? 2500 : 0,
						customer: 'cus_pend',
						latest_charge: piStatus === 'succeeded' ? 'ch_pend' : null,
						metadata: loserMeta
					};
				}
			},
			refunds: {
				async list() {
					return { data: structuredClone(refundLedger), has_more: false };
				},
				async create(params) {
					if (throwAlreadyRefunded) {
						const err = /** @type {any} */ (new Error('Charge ch_pend has already been refunded.'));
						err.code = 'charge_already_refunded';
						throw err;
					}
					refundCreateCalls.push(params);
					const created = {
						id: `re_pend_${refundCreateCalls.length}`,
						status: nextCreateStatus,
						amount: params.amount
					};
					refundLedger.push(created);
					return created;
				}
			}
		}
	});

	// 1. Loser arrives while PaymentIntent is still 'processing' -> loser_pending preserved, zero refunds created
	const procRes = await handleMembershipStripeEvent(
		{
			type: 'payment_intent.succeeded',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'pi_pending_flow',
					status: 'processing',
					customer: 'cus_pend',
					metadata: loserMeta
				}
			}
		},
		serviceSupabase
	);
	assert.equal(procRes.ok, false);
	assert.equal(procRes.retryable, true);
	assert.equal(refundCreateCalls.length, 0);
	assert.equal(tables.group_membership_payment_transitions[0].resolution, 'loser_pending');

	// Also verify finalizeMembershipPaymentIntent preserves loser_pending (HTTP 502) while PI is processing
	const finalizeProc = await finalizeMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { payment_intent_id: 'pi_pending_flow' }
	});
	assert.equal(finalizeProc.ok, false);
	assert.equal(finalizeProc.status, 502);
	assert.equal(refundCreateCalls.length, 0);

	// 2. PaymentIntent settles to 'succeeded', but Stripe creates refund in 'pending' status -> loser_pending preserved
	piStatus = 'succeeded';
	nextCreateStatus = 'pending';
	const pendRefundRes = await handleMembershipStripeEvent(
		{
			type: 'payment_intent.succeeded',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'pi_pending_flow',
					status: 'succeeded',
					customer: 'cus_pend',
					latest_charge: 'ch_pend',
					metadata: loserMeta
				}
			}
		},
		serviceSupabase
	);
	assert.equal(pendRefundRes.ok, false);
	assert.equal(pendRefundRes.retryable, true);
	assert.equal(refundCreateCalls.length, 1);
	assert.equal(refundCreateCalls[0].amount, 2500);
	assert.equal(tables.group_membership_payment_transitions[0].resolution, 'loser_pending');
	assert.equal(tables.group_membership_payment_transitions[0].stripe_refund_id, 're_pend_1');

	// 3. Retry while refund is still 'pending' MUST NOT create a second duplicate refund and MUST stay loser_pending
	const whilePendingRetry = await finalizeMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { payment_intent_id: 'pi_pending_flow' }
	});
	assert.equal(whilePendingRetry.ok, false);
	assert.equal(whilePendingRetry.status, 502);
	assert.equal(refundCreateCalls.length, 1);
	assert.equal(tables.group_membership_payment_transitions[0].resolution, 'loser_pending');

	// 4. Suppose pending refund fails, and a concurrent charge_already_refunded occurs while a partial+pending exists -> stays loser_pending
	refundLedger = [{ id: 're_pend_1', status: 'failed', amount: 2500 }];
	nextCreateStatus = 'requires_action';
	const reqActionRes = await finalizeMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { payment_intent_id: 'pi_pending_flow' }
	});
	assert.equal(reqActionRes.ok, false);
	assert.equal(refundCreateCalls.length, 2);
	assert.equal(refundCreateCalls[1].amount, 2500);
	assert.equal(tables.group_membership_payment_transitions[0].resolution, 'loser_pending');

	// 5. Once refund settles to 'succeeded' in Stripe, retry via charge_already_refunded/list verifies 2500 >= 2500 and marks loser_reconciled
	refundLedger = [
		{ id: 're_pend_1', status: 'failed', amount: 2500 },
		{ id: 're_pend_2', status: 'succeeded', amount: 2500 }
	];
	throwAlreadyRefunded = true;
	const settledRes = await finalizeMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { payment_intent_id: 'pi_pending_flow' }
	});
	assert.equal(settledRes.ok, true);
	assert.equal(settledRes.data.reconciled, true);
	assert.equal(settledRes.data.stripe_refund_id, 're_pend_2');
	assert.equal(tables.group_membership_payment_transitions[0].resolution, 'loser_reconciled');
});

test('paid replacement and zero-payment downgrade fall back via isMissingScopedContactColumnError when scoped contact columns are absent', async () => {
	let missingContactColumns = true;
	const updatePayloads = [];
	const { tables, serviceSupabase } = setupHarness({
		memberships: [
			{
				id: 'mem_legacy_cols',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_free',
				status: 'active',
				source: 'online',
				started_at: '2026-01-01T00:00:00.000Z',
				renews_at: null,
				interval_unit: null,
				contribution_amount_cents: 0,
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z'
			}
		],
		shouldFailOperation({ table, mode, payload }) {
			if (table === 'group_memberships' && mode === 'update') {
				updatePayloads.push(structuredClone(payload));
				if (
					missingContactColumns &&
					('contact_full_name' in (payload || {}) ||
						'contact_email' in (payload || {}) ||
						'contact_phone' in (payload || {}))
				) {
					return {
						code: 'PGRST204',
						message:
							"Could not find the 'contact_full_name' column of 'group_memberships' in the schema cache"
					};
				}
			}
			return null;
		},
		stripeMock: {
			subscriptions: {
				async retrieve(id) {
					return {
						id,
						status: 'active',
						customer: 'cus_legacy',
						current_period_end: 1805000000
					};
				},
				async cancel(id) {
					return { id, status: 'canceled' };
				}
			}
		}
	});

	const upgradeRes = await handleMembershipStripeEvent(
		{
			type: 'checkout.session.completed',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'cs_legacy_cols',
					payment_status: 'paid',
					customer: 'cus_legacy',
					subscription: 'sub_legacy_new',
					metadata: {
						membership_flow: 'group_membership',
						membership_group_id: 'group_1',
						membership_tier_id: 'tier_advocate',
						membership_user_id: 'user_1',
						membership_billing_type: 'recurring',
						membership_interval_unit: 'month',
						membership_amount_cents: '1500',
						membership_contact_name: 'Casey Cyclist',
						membership_contact_email: 'casey@example.org',
						membership_contact_phone: '555-0199',
						membership_predecessor_sub_id: 'none',
						membership_predecessor_seq: '0'
					}
				}
			}
		},
		serviceSupabase
	);
	assert.equal(upgradeRes.ok, true);
	assert.equal(tables.group_memberships[0].tier_id, 'tier_advocate');
	assert.equal(updatePayloads.length, 2);
	assert.equal('contact_full_name' in updatePayloads[0], true);
	assert.equal('contact_full_name' in updatePayloads[1], false);

	// Also verify zero-payment downgrade falls back cleanly on missing scoped contact columns
	const zeroRes = await applyZeroPaymentMembership({
		serviceSupabase,
		groupId: 'group_1',
		userId: 'user_1',
		tier: tables.group_membership_tiers[0],
		billingInterval: null,
		contactProfile: {
			contact_full_name: 'Casey Updated',
			contact_email: 'casey2@example.org',
			contact_phone: '555-0188'
		},
		source: 'online',
		status: 'active'
	});
	assert.equal(zeroRes.ok, true);
	assert.equal(tables.group_memberships[0].tier_id, 'tier_free');
	missingContactColumns = false;
});

test('applyZeroPaymentMembership serializes zero reservation with paid claims across Stripe cancel and non-subscription billing rows without leaving untracked subscriptions', async () => {
	// Scenario 1: Zero downgrade reserves `winner_pending` and pauses inside Stripe cancel of sub_A
	// while a paid successor sub_B races in via webhook -> sub_B becomes `loser_pending`, cancels sub_B,
	// and refunds sub_B while zero downgrade atomically clears billing and sets tier_free.
	{
		/** @type {() => void} */
		let releaseSubACancel = () => {};
		const subACancelEntered = new Promise((resolve) => {
			releaseSubACancel = /** @type {() => void} */ (resolve);
		});
		let signalSubACancelStarted = () => {};
		const subACancelStarted = new Promise((resolve) => {
			signalSubACancelStarted = /** @type {() => void} */ (resolve);
		});

		const stripeSubs = new Map([
			['sub_zero_pred', { id: 'sub_zero_pred', status: 'active', customer: 'cus_z1' }],
			[
				'sub_paid_challenger',
				{
					id: 'sub_paid_challenger',
					status: 'active',
					customer: 'cus_z1',
					latest_invoice: {
						id: 'in_paid_challenger',
						status: 'paid',
						paid: true,
						amount_paid: 1500,
						payment_intent: 'pi_paid_challenger',
						charge: 'ch_paid_challenger'
					}
				}
			]
		]);
		const refundCalls = [];

		const { tables, serviceSupabase } = setupHarness({
			memberships: [
				{
					id: 'mem_zero_race_1',
					group_id: 'group_1',
					user_id: 'user_1',
					tier_id: 'tier_supporter',
					status: 'active',
					source: 'online',
					started_at: '2026-01-01T00:00:00.000Z',
					renews_at: '2026-02-01T00:00:00.000Z',
					interval_unit: 'month',
					contribution_amount_cents: 500,
					created_at: '2026-01-01T00:00:00.000Z',
					updated_at: '2026-01-01T00:00:00.000Z'
				}
			],
			billing: [
				{
					id: 'bill_zero_race_1',
					membership_id: 'mem_zero_race_1',
					stripe_customer_id: 'cus_z1',
					stripe_subscription_id: 'sub_zero_pred',
					stripe_price_id: 'price_supporter_month',
					last_payment_status: 'paid',
					next_billing_at: '2026-02-01T00:00:00.000Z'
				}
			],
			stripeMock: {
				subscriptions: {
					async retrieve(id) {
						return structuredClone(stripeSubs.get(id));
					},
					async cancel(id) {
						if (id === 'sub_zero_pred') {
							signalSubACancelStarted();
							await subACancelEntered;
						}
						const sub = stripeSubs.get(id);
						if (sub) sub.status = 'canceled';
						return { id, status: 'canceled' };
					}
				},
				paymentIntents: {
					async retrieve(id) {
						return {
							id,
							status: 'succeeded',
							amount: 1500,
							amount_received: 1500,
							latest_charge: 'ch_paid_challenger'
						};
					}
				},
				refunds: {
					async list() {
						return {
							data: structuredClone(refundCalls),
							has_more: false
						};
					},
					async create(params) {
						const created = {
							id: `re_zrace_${refundCalls.length + 1}`,
							status: 'succeeded',
							amount: params.amount
						};
						refundCalls.push(created);
						return created;
					}
				}
			}
		});

		const freeTier = tables.group_membership_tiers.find((t) => t.id === 'tier_free');
		const zeroPromise = applyZeroPaymentMembership({
			serviceSupabase,
			groupId: 'group_1',
			userId: 'user_1',
			tier: freeTier
		});

		await subACancelStarted;
		assert.equal(tables.group_membership_payment_transitions.length, 1);
		assert.equal(tables.group_membership_payment_transitions[0].billing_type, 'zero');
		assert.equal(tables.group_membership_payment_transitions[0].resolution, 'winner_pending');

		// Paid challenger arrives while zero downgrade is paused mid-Stripe-cancel
		const challengerWebhook = await handleMembershipStripeEvent(
			{
				type: 'checkout.session.completed',
				account: 'acct_tbag',
				data: {
					object: {
						id: 'cs_paid_challenger',
						payment_status: 'paid',
						status: 'complete',
						customer: 'cus_z1',
						subscription: 'sub_paid_challenger',
						metadata: {
							membership_flow: 'group_membership',
							membership_group_id: 'group_1',
							membership_tier_id: 'tier_advocate',
							membership_user_id: 'user_1',
							membership_billing_type: 'recurring',
							membership_interval_unit: 'month',
							membership_amount_cents: '1500',
							membership_supersedes_sub_id: 'sub_zero_pred',
							membership_predecessor_sub_id: 'sub_zero_pred',
							membership_predecessor_seq: '0'
						}
					}
				}
			},
			serviceSupabase
		);

		assert.equal(challengerWebhook.ok, true);
		assert.equal(challengerWebhook.superseded_loser, true);
		assert.equal(challengerWebhook.reconciled, true);
		assert.equal(stripeSubs.get('sub_paid_challenger')?.status, 'canceled');
		assert.equal(refundCalls.length, 1);
		assert.equal(refundCalls[0].amount, 1500);

		releaseSubACancel();
		const zeroDone = await zeroPromise;
		assert.equal(zeroDone.ok, true);
		assert.equal(zeroDone.action, 'changed_immediately');
		assert.equal(stripeSubs.get('sub_zero_pred')?.status, 'canceled');
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);
		assert.equal(tables.group_memberships[0].tier_id, 'tier_free');
		assert.equal(tables.group_memberships[0].contribution_amount_cents, 0);
	}

	// Scenario 2: Existing free/one-time billing row (`stripe_subscription_id: null`):
	// (2a) Paid upgrade sub_new_from_free holds `winner_pending` -> concurrent applyZeroPaymentMembership
	// rejects with 409 BEFORE running any billing upsert, so sub_new_from_free is never overwritten with null.
	// (2b) Zero reservation holds `winner_pending` first -> concurrent paid `invoice.paid` for sub_new_from_free_2
	// is classified as `loser_pending` (`concurrent_winner_pending`), canceled + refunded, and never published.
	{
		const canceledNoSubIds = [];
		const refundedNoSubCalls = [];
		const { tables, serviceSupabase } = setupHarness({
			memberships: [
				{
					id: 'mem_free_to_paid_race',
					group_id: 'group_1',
					user_id: 'user_1',
					tier_id: 'tier_custom',
					status: 'active',
					source: 'online',
					started_at: '2026-01-01T00:00:00.000Z',
					renews_at: null,
					interval_unit: null,
					contribution_amount_cents: 1000,
					created_at: '2026-01-01T00:00:00.000Z',
					updated_at: '2026-01-01T00:00:00.000Z'
				}
			],
			billing: [
				{
					id: 'bill_free_to_paid_race',
					membership_id: 'mem_free_to_paid_race',
					stripe_customer_id: 'cus_f2p',
					stripe_subscription_id: null,
					stripe_price_id: null,
					last_payment_status: 'paid',
					next_billing_at: null
				}
			],
			stripeMock: {
				subscriptions: {
					async retrieve(id) {
						return {
							id,
							status: canceledNoSubIds.includes(id) ? 'canceled' : 'active',
							customer: 'cus_f2p',
							current_period_end: 1805000000
						};
					},
					async cancel(id) {
						canceledNoSubIds.push(id);
						return { id, status: 'canceled' };
					}
				},
				paymentIntents: {
					async retrieve(id) {
						return {
							id,
							status: 'succeeded',
							amount: 1500,
							amount_received: 1500,
							latest_charge: `ch_${id}`
						};
					}
				},
				refunds: {
					async list() {
						return {
							data: refundedNoSubCalls.map((call, idx) => ({
								id: `re_nosub_${idx + 1}`,
								amount: call.amount,
								status: 'succeeded'
							})),
							has_more: false
						};
					},
					async create(payload) {
						refundedNoSubCalls.push(payload);
						return {
							id: `re_nosub_${refundedNoSubCalls.length}`,
							amount: payload.amount,
							status: 'succeeded'
						};
					}
				}
			}
		});

		// (2a) Paid claim already holds `winner_pending` while writing sub_new_from_free
		tables.group_membership_payment_transitions = [
			{
				id: 'tr_paid_win_pending',
				group_id: 'group_1',
				user_id: 'user_1',
				membership_id: 'mem_free_to_paid_race',
				payment_key: 'sub:sub_new_from_free',
				transition_seq: 1,
				billing_type: 'recurring',
				stripe_subscription_id: 'sub_new_from_free',
				expected_predecessor_sub_id: 'none',
				expected_predecessor_seq: 0,
				observed_predecessor_sub_id: null,
				observed_predecessor_seq: 0,
				resolution: 'winner_pending',
				tier_id: 'tier_advocate',
				interval_unit: 'month',
				amount_cents: 1500,
				created_at: new Date().toISOString(),
				updated_at: new Date().toISOString()
			}
		];
		tables.group_membership_billing[0].stripe_subscription_id = 'sub_new_from_free';

		const freeTier = tables.group_membership_tiers.find((t) => t.id === 'tier_free');
		const zeroBlocked = await applyZeroPaymentMembership({
			serviceSupabase,
			groupId: 'group_1',
			userId: 'user_1',
			tier: freeTier
		});

		assert.equal(zeroBlocked.ok, false);
		assert.equal(zeroBlocked.status, 409);
		assert.equal(
			tables.group_membership_billing[0].stripe_subscription_id,
			'sub_new_from_free',
			'concurrent zero downgrade must never null out an in-flight paid successor subscription'
		);
		assert.equal(tables.group_memberships[0].tier_id, 'tier_custom');

		// (2b) Reset to non-subscription billing row and reserve zero transition FIRST, then fire paid webhook
		tables.group_membership_payment_transitions = [];
		tables.group_membership_billing[0].stripe_subscription_id = null;

		const { reserveZeroMembershipTransition, finalizeZeroMembershipTransition } =
			await import('./membershipPaymentTransitions.js');
		const zeroRes = await reserveZeroMembershipTransition(serviceSupabase, {
			groupId: 'group_1',
			userId: 'user_1',
			tierId: 'tier_free'
		});
		assert.equal(zeroRes.ok, true);
		assert.equal(zeroRes.transition.resolution, 'winner_pending');

		const concurrentPaidRes = await handleMembershipStripeEvent(
			{
				id: 'evt_nosub_paid_interleave',
				type: 'invoice.paid',
				account: 'acct_tbag',
				data: {
					object: {
						id: 'in_nosub_paid_interleave',
						customer: 'cus_f2p',
						subscription: 'sub_new_from_free_2',
						payment_intent: 'pi_new_from_free_2',
						amount_paid: 1500,
						subscription_details: {
							metadata: {
								membership_flow: 'group_membership',
								membership_group_id: 'group_1',
								membership_user_id: 'user_1',
								membership_tier_id: 'tier_advocate',
								membership_billing_type: 'recurring',
								membership_interval_unit: 'month',
								membership_amount_cents: '1500',
								membership_predecessor_sub_id: 'none',
								membership_predecessor_seq: '0'
							}
						}
					}
				}
			},
			{ serviceSupabase }
		);
		assert.equal(concurrentPaidRes.superseded_loser, true);
		assert.equal(concurrentPaidRes.reconciled, true);
		assert.deepEqual(canceledNoSubIds, ['sub_new_from_free_2']);
		assert.equal(refundedNoSubCalls.length, 1);

		const zeroFinal = await finalizeZeroMembershipTransition(serviceSupabase, {
			groupId: 'group_1',
			userId: 'user_1',
			paymentKey: zeroRes.transition.payment_key,
			tierId: 'tier_free',
			source: 'online'
		});
		assert.equal(zeroFinal.ok, true);
		assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);
		assert.equal(tables.group_memberships[0].tier_id, 'tier_free');
	}
});

test('finalizeZeroMembershipTransition rolls back atomically on mid-finalization failure, survives customer.subscription.deleted, and completes on retry', async () => {
	let subStatus = 'active';
	let failMembershipUpdateOnce = true;
	const refundCalls = [];

	const { tables, serviceSupabase } = setupHarness({
		memberships: [
			{
				id: 'mem_atomic_zero',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_supporter',
				status: 'active',
				source: 'online',
				started_at: '2026-01-01T00:00:00.000Z',
				renews_at: '2026-02-01T00:00:00.000Z',
				interval_unit: 'month',
				contribution_amount_cents: 500,
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z'
			}
		],
		billing: [
			{
				id: 'bill_atomic_zero',
				membership_id: 'mem_atomic_zero',
				stripe_customer_id: 'cus_atomic',
				stripe_subscription_id: 'sub_atomic_old',
				stripe_price_id: 'price_supporter_month',
				last_payment_status: 'paid',
				next_billing_at: '2026-02-01T00:00:00.000Z'
			}
		],
		tierChangeRequests: [
			{
				id: 'req_pending_1',
				membership_id: 'mem_atomic_zero',
				requested_tier_id: 'tier_advocate',
				effective_at_cycle_end: true,
				status: 'pending',
				created_at: '2026-01-05T00:00:00.000Z',
				updated_at: '2026-01-05T00:00:00.000Z'
			}
		],
		applications: [
			{
				id: 'app_approved_zero',
				group_id: 'group_1',
				user_id: 'user_1',
				selected_tier_id: 'tier_free',
				status: 'approved',
				created_at: '2026-01-05T00:00:00.000Z',
				updated_at: '2026-01-05T00:00:00.000Z'
			}
		],
		shouldFailOperation({ table, mode }) {
			if (
				failMembershipUpdateOnce &&
				table === 'finalize_group_membership_zero_transition' &&
				mode === 'rpc'
			) {
				return 'simulated crash after billing clear before membership update';
			}
			return null;
		},
		stripeMock: {
			subscriptions: {
				async cancel(id) {
					if (id === 'sub_atomic_old') {
						if (subStatus === 'canceled') {
							throw new Error("A canceled subscription can't be canceled again.");
						}
						subStatus = 'canceled';
					}
					return { id, status: 'canceled' };
				},
				async retrieve(id) {
					if (id === 'sub_atomic_old') {
						return { id, status: subStatus };
					}
					return {
						id,
						status: 'active',
						customer: 'cus_atomic',
						latest_invoice: {
							id: 'in_intruder',
							status: 'paid',
							paid: true,
							amount_paid: 1500,
							payment_intent: 'pi_intruder',
							charge: 'ch_intruder'
						}
					};
				}
			},
			paymentIntents: {
				async retrieve(id) {
					return {
						id,
						status: 'succeeded',
						amount: 1500,
						amount_received: 1500,
						latest_charge: 'ch_intruder'
					};
				}
			},
			refunds: {
				async list() {
					return { data: structuredClone(refundCalls), has_more: false };
				},
				async create(params) {
					const r = { id: 're_intruder_1', status: 'succeeded', amount: params.amount };
					refundCalls.push(r);
					return r;
				}
			}
		}
	});

	const freeTier = tables.group_membership_tiers.find((t) => t.id === 'tier_free');

	// 1. Attempt 1 cancels sub_atomic_old in Stripe, then crashes during group_memberships.update ->
	//    billing and tier_change_requests roll back atomically while zero winner_pending stays durable!
	await assert.rejects(
		() =>
			applyZeroPaymentMembership({
				serviceSupabase,
				groupId: 'group_1',
				userId: 'user_1',
				tier: freeTier,
				applicationId: 'app_approved_zero'
			}),
		/simulated crash after billing clear before membership update/
	);

	assert.equal(subStatus, 'canceled');
	assert.equal(
		tables.group_membership_billing[0].stripe_subscription_id,
		'sub_atomic_old',
		'atomic rollback restores stripe_subscription_id when membership update fails'
	);
	assert.equal(tables.group_membership_tier_change_requests[0].status, 'pending');
	assert.equal(tables.group_memberships[0].tier_id, 'tier_supporter');
	assert.equal(tables.group_membership_payment_transitions.length, 1);
	assert.equal(tables.group_membership_payment_transitions[0].billing_type, 'zero');
	assert.equal(tables.group_membership_payment_transitions[0].resolution, 'winner_pending');
	assert.equal(
		tables.group_membership_payment_transitions[0].observed_predecessor_sub_id,
		'sub_atomic_old'
	);

	// 2. While zero winner_pending is recovering, customer.subscription.deleted for sub_atomic_old arrives ->
	//    clears billing pointer without flipping membership status to 'cancelled'!
	const subDelRes = await handleMembershipStripeEvent(
		{
			type: 'customer.subscription.deleted',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'sub_atomic_old',
					status: 'canceled'
				}
			}
		},
		serviceSupabase
	);
	assert.equal(subDelRes.ok, true);
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);
	assert.equal(tables.group_memberships[0].status, 'active');

	// 3. Concurrent paid challenger arriving during crash window is blocked by zero winner_pending and refunded
	const intruderRes = await handleMembershipStripeEvent(
		{
			type: 'checkout.session.completed',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'cs_intruder',
					payment_status: 'paid',
					status: 'complete',
					customer: 'cus_atomic',
					subscription: 'sub_intruder',
					metadata: {
						membership_flow: 'group_membership',
						membership_group_id: 'group_1',
						membership_tier_id: 'tier_advocate',
						membership_user_id: 'user_1',
						membership_billing_type: 'recurring',
						membership_interval_unit: 'month',
						membership_amount_cents: '1500',
						membership_predecessor_sub_id: 'sub_atomic_old',
						membership_predecessor_seq: '0'
					}
				}
			}
		},
		serviceSupabase
	);
	assert.equal(intruderRes.ok, true);
	assert.equal(intruderRes.superseded_loser, true);
	assert.equal(refundCalls.length, 1);
	assert.equal(refundCalls[0].amount, 1500);

	// 4. Retry after DB recovers reuses zero winner_pending, sees alreadyCanceled, and finalizes atomically
	failMembershipUpdateOnce = false;
	const retryZero = await applyZeroPaymentMembership({
		serviceSupabase,
		groupId: 'group_1',
		userId: 'user_1',
		tier: freeTier,
		applicationId: 'app_approved_zero'
	});
	assert.equal(retryZero.ok, true);
	assert.equal(retryZero.action, 'changed_immediately');
	assert.equal(retryZero.superseded_subscription_id, 'sub_atomic_old');
	assert.equal(tables.group_membership_billing[0].stripe_subscription_id, null);
	assert.equal(tables.group_memberships[0].tier_id, 'tier_free');
	assert.equal(tables.group_memberships[0].contribution_amount_cents, 0);
	assert.equal(tables.group_membership_tier_change_requests[0].status, 'cancelled');
	assert.equal(tables.group_membership_applications[0].status, 'completed');
	const zeroRow = tables.group_membership_payment_transitions.find(
		(r) => r.billing_type === 'zero'
	);
	assert.equal(zeroRow?.resolution, 'winner_completed');
});

test('concurrent loser replays and charge.amount_captured precedence never finalize pending/partial refunds or double-refund', async () => {
	const refundCreateCalls = [];
	/** @type {Array<{ id: string, status: string, amount: number }>} */
	let refundLedger = [];
	let crossWorkerAlreadyRefunded = true;

	const loserMeta = {
		membership_flow: 'group_membership',
		membership_group_id: 'group_1',
		membership_tier_id: 'tier_custom',
		membership_user_id: 'user_1',
		membership_billing_type: 'one_time',
		membership_amount_cents: '2000',
		membership_predecessor_sub_id: 'sub_old_1',
		membership_predecessor_seq: '0'
	};

	const { tables, serviceSupabase } = setupHarness({
		memberships: [
			{
				id: 'mem_conc_replay',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_advocate',
				status: 'active',
				source: 'online',
				started_at: '2026-01-01T00:00:00.000Z',
				renews_at: '2026-02-01T00:00:00.000Z',
				interval_unit: 'month',
				contribution_amount_cents: 1500,
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z'
			}
		],
		billing: [
			{
				membership_id: 'mem_conc_replay',
				stripe_account_id: 'acct_tbag',
				stripe_customer_id: 'cus_conc',
				stripe_subscription_id: 'sub_winner_current',
				last_payment_status: 'paid'
			}
		],
		stripeMock: {
			paymentIntents: {
				async retrieve() {
					// Nominal intent.amount is 2000 with amount_received omitted; charge.amount_captured is 1400
					return {
						id: 'pi_conc_loser',
						status: 'succeeded',
						amount: 2000,
						customer: 'cus_conc',
						latest_charge: 'ch_conc_loser',
						metadata: loserMeta
					};
				}
			},
			charges: {
				async retrieve(id) {
					assert.equal(id, 'ch_conc_loser');
					return {
						id: 'ch_conc_loser',
						status: 'succeeded',
						paid: true,
						captured: true,
						amount: 2000,
						amount_captured: 1400
					};
				}
			},
			refunds: {
				async list() {
					return { data: structuredClone(refundLedger), has_more: false };
				},
				async create(params) {
					refundCreateCalls.push(params);
					if (crossWorkerAlreadyRefunded) {
						const err = /** @type {any} */ (
							new Error('Charge ch_conc_loser has already been refunded.')
						);
						err.code = 'charge_already_refunded';
						throw err;
					}
					await new Promise((resolve) => setTimeout(resolve, 15));
					const created = {
						id: `re_conc_${refundCreateCalls.length}`,
						status: 'succeeded',
						amount: params.amount
					};
					refundLedger.push(created);
					return created;
				}
			}
		}
	});

	// 1. Cross-worker race: Stripe throws charge_already_refunded while another worker's 600-cent partial + 800-cent pending refund is in flight -> stays loser_pending!
	refundLedger = [
		{ id: 're_ext_partial', status: 'succeeded', amount: 600 },
		{ id: 're_ext_pending', status: 'pending', amount: 800 }
	];
	const pendingRaceRes = await handleMembershipStripeEvent(
		{
			type: 'payment_intent.succeeded',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'pi_conc_loser',
					status: 'succeeded',
					customer: 'cus_conc',
					latest_charge: 'ch_conc_loser',
					metadata: loserMeta
				}
			}
		},
		serviceSupabase
	);
	assert.equal(pendingRaceRes.ok, false);
	assert.equal(pendingRaceRes.retryable, true);
	assert.equal(refundCreateCalls.length, 0);
	assert.equal(tables.group_membership_payment_transitions[0].resolution, 'loser_pending');

	// 2. Pending refund fails (`status: 'failed'`); now webhook + finalizeMembershipPaymentIntent race concurrently!
	//    Both coalesce into a single 800-cent remainder refund (600 + 800 = 1400 === charge.amount_captured) and mark loser_reconciled!
	refundLedger = [
		{ id: 're_ext_partial', status: 'succeeded', amount: 600 },
		{ id: 're_ext_pending', status: 'failed', amount: 800 }
	];
	crossWorkerAlreadyRefunded = false;

	const [webhookReplay, finalizeReplay] = await Promise.all([
		handleMembershipStripeEvent(
			{
				type: 'payment_intent.succeeded',
				account: 'acct_tbag',
				data: {
					object: {
						id: 'pi_conc_loser',
						status: 'succeeded',
						customer: 'cus_conc',
						latest_charge: 'ch_conc_loser',
						metadata: loserMeta
					}
				}
			},
			serviceSupabase
		),
		finalizeMembershipPaymentIntent({
			cookies: {},
			groupSlug: 'tempe-bicycle-action-group',
			payload: { payment_intent_id: 'pi_conc_loser' }
		})
	]);

	assert.equal(webhookReplay.ok, true);
	assert.equal(webhookReplay.reconciled, true);
	assert.equal(finalizeReplay.ok, true);
	assert.equal(finalizeReplay.data.reconciled, true);
	assert.equal(
		refundCreateCalls.length,
		1,
		'concurrent webhook + finalize coalesces duplicate refund creation'
	);
	assert.equal(
		refundCreateCalls[0].amount,
		800,
		'uses charge.amount_captured (1400) minus succeeded (600) = 800, not nominal intent.amount (2000)'
	);
	assert.equal(tables.group_membership_payment_transitions[0].resolution, 'loser_reconciled');
});

test('private paid custom/annual applications store chosen terms, reject invalid paid custom amounts and duplicate open applications, and enforce approved tier (403), saved terms, and one-time charges', async () => {
	/** @type {Array<Record<string, any>>} */
	const createdCheckoutSessions = [];
	/** @type {Array<Record<string, any>>} */
	const createdSubscriptions = [];
	/** @type {Array<Record<string, any>>} */
	const createdPaymentIntents = [];

	const { tables, sentEmails } = setupHarness({
		accessMode: 'private_request',
		contributionMode: 'paid',
		stripeMock: {
			customers: {
				async create() {
					return { id: 'cus_custom_1' };
				},
				async retrieve() {
					return { id: 'cus_custom_1' };
				},
				async update() {
					return { id: 'cus_custom_1' };
				}
			},
			products: {
				async retrieve(id) {
					return { id, active: true };
				},
				async create() {
					return { id: 'prod_lifetime_created', active: true };
				},
				async update(id) {
					return { id, active: true };
				}
			},
			prices: {
				async create(params) {
					return {
						id: `price_dyn_${params.unit_amount}_${params.recurring?.interval || 'once'}`,
						unit_amount: params.unit_amount,
						recurring: params.recurring || null
					};
				}
			},
			checkout: {
				sessions: {
					async create(params) {
						createdCheckoutSessions.push(params);
						return {
							id: `cs_inline_${createdCheckoutSessions.length}`,
							url: `https://checkout.stripe.com/cs_inline_${createdCheckoutSessions.length}`
						};
					}
				}
			},
			subscriptions: {
				async create(params) {
					createdSubscriptions.push(params);
					return {
						id: `sub_inline_${createdSubscriptions.length}`,
						status: 'incomplete',
						metadata: params.metadata,
						latest_invoice: {
							id: 'in_inline_1',
							payment_intent: {
								id: 'pi_sub_inline_1',
								status: 'requires_payment_method',
								client_secret: 'pi_sub_inline_1_secret'
							}
						}
					};
				}
			},
			paymentIntents: {
				async create(params) {
					createdPaymentIntents.push(params);
					return {
						id: `pi_once_${createdPaymentIntents.length}`,
						status: 'requires_payment_method',
						amount: params.amount,
						client_secret: `pi_once_${createdPaymentIntents.length}_secret`
					};
				}
			}
		}
	});

	// 1. Paid mode custom tier application rejects missing or zero custom_amount_cents
	const zeroCustomRes = await applyForMembership({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: {
			selected_tier_id: 'tier_custom',
			billing_interval: 'year',
			custom_amount_cents: 0,
			answers: []
		},
		fetchImpl: async () => new Response('{}', { status: 200 })
	});
	assert.equal(zeroCustomRes.ok, false);
	assert.equal(zeroCustomRes.status, 400);
	assert.equal(tables.group_membership_applications.length, 0);

	// 2. Paid mode custom annual application stores billing_interval and custom_amount_cents
	const validCustomAppRes = await applyForMembership({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: {
			selected_tier_id: 'tier_custom',
			billing_interval: 'year',
			custom_amount_cents: 7500,
			contact_full_name: 'Casey Rider',
			contact_email: 'rider@example.org',
			answers: []
		},
		fetchImpl: async () => new Response('{}', { status: 200 })
	});
	assert.equal(validCustomAppRes.ok, true);
	assert.equal(validCustomAppRes.data.status, 'submitted');
	assert.equal(tables.group_membership_applications.length, 1);
	const savedApp = tables.group_membership_applications[0];
	assert.equal(savedApp.billing_interval, 'year');
	assert.equal(savedApp.custom_amount_cents, 7500);

	// 3. Duplicate open application is blocked across open statuses
	for (const openStatus of ['submitted', 'under_review']) {
		savedApp.status = openStatus;
		const duplicateRes = await applyForMembership({
			cookies: {},
			groupSlug: 'tempe-bicycle-action-group',
			payload: {
				selected_tier_id: 'tier_supporter',
				billing_interval: 'month',
				answers: []
			},
			fetchImpl: async () => new Response('{}', { status: 200 })
		});
		assert.equal(duplicateRes.ok, false);
		assert.equal(duplicateRes.status, 409);
		assert.equal(tables.group_membership_applications.length, 1);
	}

	// 4. Approving paid private application sets status = 'approved', creates zero Stripe sessions, and emails clickable HTTPS link
	sentEmails.length = 0;
	tables.profiles[0].admin = true;
	const approveRes = await approveMembershipApplication({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		applicationId: savedApp.id,
		payload: { review_notes: 'Welcome aboard!' },
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/manage/membership'),
		fetchImpl: async () => new Response('{}', { status: 200 })
	});
	assert.equal(approveRes.ok, true);
	assert.equal(approveRes.data.application.status, 'approved');
	assert.equal(approveRes.data.requires_payment, true);
	assert.equal(
		approveRes.data.payment_link,
		'https://3fp.org/groups/tempe-bicycle-action-group/membership'
	);
	assert.equal(createdCheckoutSessions.length, 0);
	assert.equal(sentEmails.length, 1);
	assert.match(
		sentEmails[0].html,
		/href="https:\/\/3fp\.org\/groups\/tempe-bicycle-action-group\/membership"/
	);

	// 5. Calling createMembershipCheckout or createMembershipPaymentIntent with an unapproved tier ID returns HTTP 403
	tables.profiles[0].admin = false;
	const mismatchedCheckoutRes = await createMembershipCheckout({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: {
			tier_id: 'tier_supporter',
			billing_interval: 'month',
			application_id: savedApp.id
		},
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
	});
	assert.equal(mismatchedCheckoutRes.ok, false);
	assert.equal(mismatchedCheckoutRes.status, 403);

	const mismatchedPiRes = await createMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: {
			tier_id: 'tier_advocate',
			billing_interval: 'month',
			application_id: savedApp.id
		},
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
	});
	assert.equal(mismatchedPiRes.ok, false);
	assert.equal(mismatchedPiRes.status, 403);

	// 6. Calling checkout and payment-intent with approved tier enforces saved billing_interval ('year') and custom_amount_cents (7500) even when tampered
	const lockedCheckoutRes = await createMembershipCheckout({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: {
			tier_id: 'tier_custom',
			billing_interval: 'month',
			custom_amount_cents: 500,
			application_id: savedApp.id
		},
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
	});
	assert.equal(lockedCheckoutRes.ok, true);
	assert.equal(createdCheckoutSessions.length, 1);
	assert.equal(createdCheckoutSessions[0].mode, 'subscription');
	assert.equal(createdCheckoutSessions[0].line_items[0].price_data.unit_amount, 7500);
	assert.equal(createdCheckoutSessions[0].line_items[0].price_data.recurring.interval, 'year');

	const lockedPiRes = await createMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: {
			tier_id: 'tier_custom',
			billing_interval: 'month',
			custom_amount_cents: 500,
			application_id: savedApp.id
		},
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
	});
	assert.equal(lockedPiRes.ok, true);
	assert.equal(createdSubscriptions.length, 1);
	assert.equal(createdSubscriptions[0].metadata.membership_interval_unit, 'year');
	assert.equal(createdSubscriptions[0].metadata.membership_amount_cents, '7500');

	// 7. Approved one-time tier charges once (mode: 'payment', no recurring) in Checkout and standalone PaymentIntent
	savedApp.status = 'rejected';
	const oneTimeAppRes = await applyForMembership({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: {
			selected_tier_id: 'tier_lifetime',
			answers: []
		},
		fetchImpl: async () => new Response('{}', { status: 200 })
	});
	assert.equal(oneTimeAppRes.ok, true);
	const oneTimeApp = tables.group_membership_applications.find(
		(row) => row.id === oneTimeAppRes.data.id
	);
	assert.ok(oneTimeApp);

	tables.profiles[0].admin = true;
	const approveOneTimeRes = await approveMembershipApplication({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		applicationId: oneTimeApp.id,
		payload: {},
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/manage/membership'),
		fetchImpl: async () => new Response('{}', { status: 200 })
	});
	assert.equal(approveOneTimeRes.ok, true);
	assert.equal(approveOneTimeRes.data.application.status, 'approved');
	assert.equal(approveOneTimeRes.data.requires_payment, true);

	tables.profiles[0].admin = false;
	const oneTimeCheckoutRes = await createMembershipCheckout({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: {
			tier_id: 'tier_lifetime',
			application_id: oneTimeApp.id
		},
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
	});
	assert.equal(oneTimeCheckoutRes.ok, true);
	const lastSession = createdCheckoutSessions.at(-1);
	assert.ok(lastSession);
	assert.equal(lastSession.mode, 'payment');
	assert.equal('recurring' in lastSession.line_items[0].price_data, false);
	assert.equal(lastSession.line_items[0].price_data.unit_amount, 10000);
	assert.equal(lastSession.subscription_data, undefined);
	assert.equal(lastSession.payment_intent_data?.metadata?.membership_billing_type, 'one_time');
	assert.equal(lastSession.payment_intent_data?.metadata?.membership_interval_unit, '');

	const oneTimePiRes = await createMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: {
			tier_id: 'tier_lifetime',
			application_id: oneTimeApp.id
		},
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
	});
	assert.equal(oneTimePiRes.ok, true);
	assert.equal(oneTimePiRes.data.payment_mode, 'payment');
	assert.equal(oneTimePiRes.data.subscription_id, null);
	assert.equal(createdPaymentIntents.length, 1);
	assert.equal(createdPaymentIntents[0].amount, 10000);
});

test('Stripe Connect start, callback, and upsert block account replacement with active_membership_billing while allowing same-account onboarding and external Stripe redirect', async () => {
	let nextOauthStripeUserId = 'acct_replacement_999';
	const { tables } = setupHarness({
		stripeMock: {
			oauth: {
				async token() {
					return { stripe_user_id: nextOauthStripeUserId };
				}
			},
			accounts: {
				async retrieve(id) {
					return {
						id,
						charges_enabled: true,
						payouts_enabled: true,
						email: 'treasurer@biketempe.org'
					};
				}
			}
		}
	});

	tables.profiles[0].admin = true;
	/** @type {any} */ (globalThis).__membershipTestHarness.createSignedConnectState = (payload) =>
		Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
	/** @type {any} */ (globalThis).__membershipTestHarness.verifySignedConnectState = (token) => {
		try {
			return JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8'));
		} catch {
			return null;
		}
	};

	const returnTo = '/groups/tempe-bicycle-action-group/manage/membership?view=program';

	// 1. Starting OAuth while connected (charges_enabled: true) and active paid tiers exist blocks replacement with active_membership_billing
	await assert.rejects(
		() =>
			getStripeConnectStart({
				url: new URL(
					`https://3fp.org/api/donations/connect/start?recipient=group&group=tempe-bicycle-action-group&return_to=${encodeURIComponent(returnTo)}`
				),
				cookies: {}
			}),
		(/** @type {any} */ err) => {
			assert.equal(err?.status, 303);
			assert.equal(
				err?.location,
				'/groups/tempe-bicycle-action-group/manage/membership?view=program&stripe=error&reason=active_membership_billing'
			);
			return true;
		}
	);

	// 2. Completing OAuth callback with a DIFFERENT stripe_account_id during active billing blocks swap with active_membership_billing
	const signedState = Buffer.from(
		JSON.stringify({
			type: 'group',
			slug: 'tempe-bicycle-action-group',
			userId: 'user_1',
			returnTo
		}),
		'utf8'
	).toString('base64url');

	await assert.rejects(
		() =>
			getStripeConnectCallback({
				url: new URL(
					`https://3fp.org/api/donations/connect/callback?code=ac_test_swap&state=${encodeURIComponent(signedState)}`
				),
				cookies: {}
			}),
		(/** @type {any} */ err) => {
			assert.equal(err?.status, 303);
			assert.equal(
				err?.location,
				'/groups/tempe-bicycle-action-group/manage/membership?view=program&stripe=error&reason=active_membership_billing'
			);
			return true;
		}
	);
	assert.equal(tables.donation_accounts[0].stripe_account_id, 'acct_tbag');

	// 3. Direct upsertDonationAccountForGroup also blocks swapping to another stripe_account_id
	await assert.rejects(
		() =>
			upsertDonationAccountForGroup(tables.groups[0], {
				id: 'acct_replacement_999',
				charges_enabled: true,
				payouts_enabled: true,
				email: 'other@example.org'
			}),
		(/** @type {any} */ err) => {
			assert.equal(err?.code, 'active_membership_billing');
			return true;
		}
	);

	// 4. When charges_enabled is false (onboarding incomplete), starting OAuth redirects cleanly to https://connect.stripe.com and callback for the SAME account succeeds
	tables.donation_accounts[0].charges_enabled = false;
	await assert.rejects(
		() =>
			getStripeConnectStart({
				url: new URL(
					`https://3fp.org/api/donations/connect/start?recipient=group&group=tempe-bicycle-action-group&return_to=${encodeURIComponent(returnTo)}`
				),
				cookies: {}
			}),
		(/** @type {any} */ err) => {
			assert.equal(err?.status, 303);
			assert.match(err?.location || '', /^https:\/\/connect\.stripe\.com\/oauth\/authorize\?/);
			return true;
		}
	);

	nextOauthStripeUserId = 'acct_tbag';
	await assert.rejects(
		() =>
			getStripeConnectCallback({
				url: new URL(
					`https://3fp.org/api/donations/connect/callback?code=ac_test_finish&state=${encodeURIComponent(signedState)}`
				),
				cookies: {}
			}),
		(/** @type {any} */ err) => {
			assert.equal(err?.status, 303);
			assert.equal(
				err?.location,
				'/groups/tempe-bicycle-action-group/manage/membership?view=program&stripe=connected'
			);
			return true;
		}
	);
	assert.equal(tables.donation_accounts[0].stripe_account_id, 'acct_tbag');
	assert.equal(tables.donation_accounts[0].charges_enabled, true);
});

test('payment outcome emails retain clickable HTTPS links after sanitization and newly ensured default programs start disabled', async () => {
	const { tables, serviceSupabase, sentEmails } = setupHarness({
		stripeMock: {
			subscriptions: {
				async retrieve() {
					return {
						id: 'sub_email_check',
						status: 'active',
						customer: 'cus_email_check',
						current_period_end: 1805000000,
						latest_invoice: {
							id: 'in_email_ok',
							payment_intent: { id: 'pi_email_ok', status: 'succeeded' }
						},
						metadata: {
							membership_flow: 'group_membership',
							membership_group_id: 'group_1',
							membership_tier_id: 'tier_supporter',
							membership_user_id: 'user_1',
							membership_billing_type: 'recurring',
							membership_interval_unit: 'month',
							membership_amount_cents: '500',
							membership_predecessor_sub_id: 'none',
							membership_predecessor_seq: '0'
						}
					};
				}
			}
		}
	});

	tables.group_members.push({
		group_id: 'group_1',
		user_id: 'owner_email_1',
		role: 'owner'
	});
	tables.profiles.push({
		user_id: 'owner_email_1',
		email: 'owner@biketempe.org',
		full_name: 'Owner Tempe',
		phone: null,
		admin: false,
		metadata: {}
	});

	sentEmails.length = 0;
	const paidEventRes = await handleMembershipStripeEvent(
		{
			type: 'invoice.paid',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'in_email_ok',
					customer: 'cus_email_check',
					subscription: 'sub_email_check',
					payment_intent: 'pi_email_ok'
				}
			}
		},
		serviceSupabase
	);
	assert.equal(paidEventRes.ok, true);
	assert.ok(sentEmails.length >= 2);

	const memberSuccessEmail = sentEmails.find((e) => e.to === 'rider@example.org');
	const ownerSuccessEmail = sentEmails.find(
		(e) => Array.isArray(e.to) && e.to.includes('owner@biketempe.org')
	);
	assert.ok(memberSuccessEmail);
	assert.ok(ownerSuccessEmail);

	const sanitizedMemberSuccess = sanitizeEmailHtml(memberSuccessEmail.html);
	assert.match(
		sanitizedMemberSuccess,
		/href="https:\/\/3fp\.org\/groups\/tempe-bicycle-action-group\/membership"/
	);
	assert.match(
		sanitizedMemberSuccess,
		/href="https:\/\/3fp\.org\/groups\/tempe-bicycle-action-group"/
	);
	assert.equal(
		ownerSuccessEmail.branding?.actionUrl,
		'https://3fp.org/groups/tempe-bicycle-action-group/manage/membership/unsubscribe-owner-payments'
	);

	// Trigger payment failure notification and verify HTTPS links survive sanitization
	sentEmails.length = 0;
	const failedEventRes = await handleMembershipStripeEvent(
		{
			type: 'invoice.payment_failed',
			account: 'acct_tbag',
			data: {
				object: {
					id: 'in_email_fail',
					customer: 'cus_email_check',
					subscription: 'sub_email_check',
					payment_intent: 'pi_email_fail'
				}
			}
		},
		serviceSupabase
	);
	assert.equal(failedEventRes.ok, true);
	const memberFailureEmail = sentEmails.find((e) => e.to === 'rider@example.org');
	const ownerFailureEmail = sentEmails.find(
		(e) => Array.isArray(e.to) && e.to.includes('owner@biketempe.org')
	);
	assert.ok(memberFailureEmail);
	assert.ok(ownerFailureEmail);
	const sanitizedFailure = sanitizeEmailHtml(memberFailureEmail.html);
	assert.match(
		sanitizedFailure,
		/href="https:\/\/3fp\.org\/groups\/tempe-bicycle-action-group\/membership"/
	);
	assert.equal(
		ownerFailureEmail.branding?.actionUrl,
		'https://3fp.org/groups/tempe-bicycle-action-group/manage/membership/unsubscribe-owner-payments'
	);

	// Verify unseeded group creates default program with enabled: false
	tables.group_membership_programs = [];
	tables.group_membership_tiers = [];
	tables.profiles[0].admin = true;
	const programRes = await getMembershipProgramForViewer({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		includeInactive: true
	});
	assert.equal(programRes.ok, true);
	assert.equal(programRes.data?.program?.enabled, false);
});

test('ensureProgram defaults newly created membership programs to enabled: false', async () => {
	const { tables } = setupHarness({
		user: { id: 'owner_1', email: 'owner@biketempe.org' },
		groupMembers: [{ group_id: 'group_1', user_id: 'owner_1', role: 'owner' }]
	});
	tables.group_membership_programs = [];
	tables.group_membership_tiers = [];

	const result = await getMembershipProgramForViewer({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		includeInactive: true
	});

	assert.equal(result.ok, true);
	assert.equal(result.data.can_manage, true);
	assert.equal(result.data.program.enabled, false);
	assert.equal(tables.group_membership_programs.length, 1);
	assert.equal(tables.group_membership_programs[0].enabled, false);
});

test('unclaimed groups reject new membership enrollments with HTTP 409 while preserving existing member cancellation and history', async () => {
	const { tables } = setupHarness({
		groupMembers: [],
		memberships: [
			{
				id: 'mem_existing_unclaimed',
				group_id: 'group_1',
				user_id: 'user_1',
				tier_id: 'tier_free',
				status: 'active',
				source: 'online',
				interval_unit: null,
				contribution_amount_cents: 0,
				cancel_at_period_end: false,
				started_at: '2026-01-15T00:00:00.000Z',
				created_at: '2026-01-15T00:00:00.000Z',
				updated_at: '2026-01-15T00:00:00.000Z'
			}
		]
	});

	const joinRes = await joinMembership({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { tier_id: 'tier_free' }
	});
	assert.equal(joinRes.ok, false);
	assert.equal(joinRes.status, 409);

	const applyRes = await applyForMembership({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { selected_tier_id: 'tier_free', answers: [] }
	});
	assert.equal(applyRes.ok, false);
	assert.equal(applyRes.status, 409);

	const checkoutRes = await createMembershipCheckout({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { tier_id: 'tier_supporter', billing_interval: 'month' },
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
	});
	assert.equal(checkoutRes.ok, false);
	assert.equal(checkoutRes.status, 409);

	const intentRes = await createMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { tier_id: 'tier_supporter', billing_interval: 'month' },
		requestUrl: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership')
	});
	assert.equal(intentRes.ok, false);
	assert.equal(intentRes.status, 409);

	const tierChangeRes = await requestMembershipTierChange({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { membership_id: 'mem_existing_unclaimed', requested_tier_id: 'tier_supporter' }
	});
	assert.equal(tierChangeRes.ok, false);
	assert.equal(tierChangeRes.status, 409);

	await assert.rejects(
		() =>
			postMembershipRoute({
				params: { slug: 'tempe-bicycle-action-group' },
				cookies: {},
				request: new Request('https://3fp.org/api/groups/tempe-bicycle-action-group/membership', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ tier_id: 'tier_free' })
				})
			}),
		(/** @type {any} */ err) => err?.status === 409
	);

	// Existing members on an unclaimed group can still view my_memberships and cancel
	const pageData = await loadMembershipPage({
		params: { slug: 'tempe-bicycle-action-group' },
		url: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership'),
		cookies: {},
		setHeaders: () => {},
		fetch: async (input) => {
			const target = String(input);
			if (target.includes('/api/v1/groups')) {
				return new Response(JSON.stringify({ data: tables.groups[0] }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			const viewerProgram = await getMembershipProgramForViewer({
				cookies: {},
				groupSlug: 'tempe-bicycle-action-group',
				includeInactive: false
			});
			return new Response(JSON.stringify(viewerProgram), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}
	});
	assert.equal(pageData.is_claimed, false);
	assert.equal(pageData.program_data.program, null);
	assert.deepEqual(pageData.program_data.tiers, []);
	assert.equal(pageData.my_memberships.length, 1);
	assert.equal(pageData.my_memberships[0].id, 'mem_existing_unclaimed');

	const cancelRes = await cancelMembership({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { membership_id: 'mem_existing_unclaimed', resume: false }
	});
	assert.equal(cancelRes.ok, true);
	assert.equal(tables.group_memberships[0].status, 'cancelled');

	// Resuming a cancelled membership on an unclaimed group is rejected with 409
	tables.group_memberships[0].status = 'active';
	tables.group_memberships[0].cancel_at_period_end = true;
	const resumeRes = await cancelMembership({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: { membership_id: 'mem_existing_unclaimed', resume: true }
	});
	assert.equal(resumeRes.ok, false);
	assert.equal(resumeRes.status, 409);

	// Configured program and tier rows remain preserved for future owners
	assert.equal(tables.group_membership_programs.length, 1);
	assert.equal(tables.group_membership_tiers.length, 5);
});

test('loadMembershipPage auto_follow=1 activates single public free tier and redirects cleanly without PII', async () => {
	const tables = {
		groups: [
			{
				id: 'group_free_follow',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				is_published: true
			}
		],
		group_members: [{ group_id: 'group_free_follow', user_id: 'owner_1', role: 'owner' }],
		profiles: [
			{
				user_id: 'user_1',
				full_name: 'Alex Rider',
				email: 'alex@example.com',
				phone: '555-0100'
			}
		],
		donation_accounts: [],
		group_membership_programs: [
			{
				id: 'prog_free_follow',
				group_id: 'group_free_follow',
				enabled: true,
				access_mode: 'public',
				contribution_mode: 'donation',
				policy_markdown: '',
				policy_version: 1
			}
		],
		group_membership_tiers: [
			{
				id: 'tier_free_only',
				program_id: 'prog_free_follow',
				name: 'Community Member',
				amount_cents: 0,
				monthly_amount_cents: 0,
				annual_amount_cents: 0,
				allow_custom_amount: false,
				is_active: true,
				sort_order: 0
			}
		],
		group_membership_form_fields: [],
		group_memberships: /** @type {Array<Record<string, any>>} */ ([]),
		group_membership_applications: [],
		group_membership_tier_change_requests: [],
		group_membership_billing: [],
		group_membership_payment_transitions: []
	};

	const serviceClient = createInMemorySupabase(tables, { role: 'service' });
	const requestClient = createInMemorySupabase(tables, { role: 'request' });
	globalThis.__membershipTestHarness = {
		sentEmails: [],
		resolveVerifiedSession: async () => ({
			user: { id: 'user_1', email: 'alex@example.com' },
			accessToken: 'tok_user_1'
		}),
		createServiceSupabaseClient: () => serviceClient,
		createRequestSupabaseClient: () => requestClient,
		getStripeClient: () => {
			throw new Error('Stripe should not be called for free auto-follow');
		}
	};

	let thrownRedirect = null;
	try {
		await loadMembershipPage({
			params: { slug: 'tempe-bicycle-action-group' },
			url: new URL('https://3fp.org/groups/tempe-bicycle-action-group/membership?auto_follow=1'),
			cookies: {},
			setHeaders: () => {},
			fetch: async (input) => {
				const target = String(input);
				if (target.includes('/api/v1/groups')) {
					return new Response(JSON.stringify({ data: tables.groups[0] }), {
						status: 200,
						headers: { 'content-type': 'application/json' }
					});
				}
				const viewerProgram = await getMembershipProgramForViewer({
					cookies: {},
					groupSlug: 'tempe-bicycle-action-group',
					includeInactive: false
				});
				return new Response(JSON.stringify(viewerProgram), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
		});
	} catch (err) {
		thrownRedirect = err;
	}

	assert.ok(thrownRedirect, 'Expected 303 redirect after auto_follow activation');
	assert.equal(thrownRedirect.status, 303);
	assert.equal(thrownRedirect.location, '/groups/tempe-bicycle-action-group/membership');
	assert.equal(tables.group_memberships.length, 1);
	assert.equal(tables.group_memberships[0].tier_id, 'tier_free_only');
	assert.equal(tables.group_memberships[0].status, 'active');
});

test('finalizeMembershipPaymentIntent persists final edited contact details even when webhook already completed activation', async () => {
	const tables = {
		groups: [
			{
				id: 'group_contact_sync',
				slug: 'tempe-bicycle-action-group',
				name: 'Tempe Bicycle Action Group',
				is_published: true
			}
		],
		group_members: [{ group_id: 'group_contact_sync', user_id: 'owner_1', role: 'owner' }],
		profiles: [
			{
				user_id: 'user_1',
				full_name: null,
				email: 'user1@example.com',
				phone: null
			}
		],
		donation_accounts: [
			{
				group_id: 'group_contact_sync',
				stripe_account_id: 'acct_contact_1',
				charges_enabled: true
			}
		],
		group_membership_programs: [
			{
				id: 'prog_contact_sync',
				group_id: 'group_contact_sync',
				enabled: true,
				access_mode: 'public',
				contribution_mode: 'donation',
				policy_markdown: '',
				policy_version: 1
			}
		],
		group_membership_tiers: [
			{
				id: 'tier_supporter_sync',
				program_id: 'prog_contact_sync',
				name: 'Supporter',
				amount_cents: 2500,
				monthly_amount_cents: 0,
				annual_amount_cents: 0,
				allow_custom_amount: false,
				is_active: true,
				sort_order: 0
			}
		],
		group_membership_form_fields: [],
		group_memberships: [
			{
				id: 'mem_already_activated',
				group_id: 'group_contact_sync',
				user_id: 'user_1',
				tier_id: 'tier_supporter_sync',
				status: 'active',
				source: 'online',
				contact_full_name: 'Old Name',
				contact_email: 'old@example.com',
				contact_phone: '555-0000'
			}
		],
		group_membership_applications: [],
		group_membership_tier_change_requests: [],
		group_membership_billing: [
			{
				id: 'bill_1',
				membership_id: 'mem_already_activated',
				stripe_payment_intent_id: 'pi_sync_1',
				billing_state: 'active'
			}
		],
		group_membership_payment_transitions: [
			{
				id: 'tr_1',
				group_id: 'group_contact_sync',
				user_id: 'user_1',
				payment_key: 'pi:pi_sync_1',
				resolution: 'winner_completed',
				transition_seq: 1,
				membership_id: 'mem_already_activated'
			}
		]
	};

	const serviceClient = createInMemorySupabase(tables, { role: 'service' });
	const requestClient = createInMemorySupabase(tables, { role: 'request' });
	globalThis.__membershipTestHarness = {
		sentEmails: [],
		resolveVerifiedSession: async () => ({
			user: { id: 'user_1', email: 'user1@example.com' },
			accessToken: 'tok_user_1'
		}),
		createServiceSupabaseClient: () => serviceClient,
		createRequestSupabaseClient: () => requestClient,
		getStripeClient: () => ({
			paymentIntents: {
				retrieve: async () => ({
					id: 'pi_sync_1',
					status: 'succeeded',
					amount: 2500,
					currency: 'usd',
					metadata: {
						membership_kind: 'group_membership',
						membership_group_id: 'group_contact_sync',
						membership_program_id: 'prog_contact_sync',
						membership_tier_id: 'tier_supporter_sync',
						membership_user_id: 'user_1',
						membership_billing_type: 'one_time',
						membership_full_name: 'Old Name',
						membership_email: 'old@example.com',
						membership_phone: '555-0000'
					}
				})
			}
		})
	};

	const res = await finalizeMembershipPaymentIntent({
		cookies: {},
		groupSlug: 'tempe-bicycle-action-group',
		payload: {
			payment_intent_id: 'pi_sync_1',
			profile: {
				full_name: 'Updated Cyclist',
				email: 'updated@example.com',
				phone: '555-9999'
			}
		}
	});

	assert.equal(res.ok, true);
	assert.equal(tables.group_memberships[0].contact_full_name, 'Updated Cyclist');
	assert.equal(tables.group_memberships[0].contact_email, 'updated@example.com');
	assert.equal(tables.group_memberships[0].contact_phone, '555-9999');
	assert.equal(tables.profiles[0].full_name, 'Updated Cyclist');
	assert.equal(tables.profiles[0].phone, null);
	// Existing non-blank global email is preserved
	assert.equal(tables.profiles[0].email, 'user1@example.com');
});

test('all six membership transition helpers fail closed when serviceSupabase.rpc is missing or returns an RPC error', async () => {
	const {
		claimMembershipPaymentTransition,
		completeMembershipPaymentTransition,
		markMembershipLoserReconciled,
		reserveZeroMembershipTransition,
		releaseZeroMembershipTransition,
		finalizeZeroMembershipTransition
	} = await import('./membershipPaymentTransitions.js');

	const nonRpcClient = {
		from() {
			throw new Error('non-RPC fallback table query must not be invoked');
		}
	};

	const rpcCalls = [
		() =>
			claimMembershipPaymentTransition(nonRpcClient, {
				groupId: 'group_1',
				userId: 'user_1',
				paymentKey: 'sub:sub_fail_closed',
				billingType: 'recurring'
			}),
		() =>
			completeMembershipPaymentTransition(nonRpcClient, {
				groupId: 'group_1',
				userId: 'user_1',
				paymentKey: 'sub:sub_fail_closed',
				membershipId: 'mem_1'
			}),
		() =>
			markMembershipLoserReconciled(nonRpcClient, {
				groupId: 'group_1',
				userId: 'user_1',
				paymentKey: 'sub:sub_fail_closed'
			}),
		() =>
			reserveZeroMembershipTransition(nonRpcClient, {
				groupId: 'group_1',
				userId: 'user_1',
				tierId: 'tier_free'
			}),
		() =>
			releaseZeroMembershipTransition(nonRpcClient, {
				groupId: 'group_1',
				userId: 'user_1',
				paymentKey: 'zero:fail-closed-key'
			}),
		() =>
			finalizeZeroMembershipTransition(nonRpcClient, {
				groupId: 'group_1',
				userId: 'user_1',
				paymentKey: 'zero:fail-closed-key',
				tierId: 'tier_free'
			})
	];

	for (const invoke of rpcCalls) {
		await assert.rejects(invoke, /Service Supabase client with \.rpc\(\) is required/);
	}

	// Early no-op for blank keys in releaseZeroMembershipTransition is preserved before calling RPC
	const blankRelease = await releaseZeroMembershipTransition(nonRpcClient, {
		groupId: 'group_1',
		userId: 'user_1',
		paymentKey: '   '
	});
	assert.deepEqual(blankRelease, { ok: true, released: false });

	// RPC errors (including PGRST202 and 42883) fail closed without falling back to table queries
	for (const rpcError of [
		{ code: 'PGRST202', message: 'function not found' },
		{ code: '42883', message: 'undefined_function' },
		{ code: '42501', message: 'permission denied for function' }
	]) {
		const failingRpcClient = {
			from() {
				throw new Error('non-RPC fallback table query must not be invoked');
			},
			async rpc() {
				return { data: null, error: rpcError };
			}
		};

		await assert.rejects(
			() =>
				claimMembershipPaymentTransition(failingRpcClient, {
					groupId: 'group_1',
					userId: 'user_1',
					paymentKey: 'sub:sub_rpc_err',
					billingType: 'recurring'
				}),
			new RegExp(rpcError.message)
		);
		await assert.rejects(
			() =>
				completeMembershipPaymentTransition(failingRpcClient, {
					groupId: 'group_1',
					userId: 'user_1',
					paymentKey: 'sub:sub_rpc_err'
				}),
			new RegExp(rpcError.message)
		);
		await assert.rejects(
			() =>
				markMembershipLoserReconciled(failingRpcClient, {
					groupId: 'group_1',
					userId: 'user_1',
					paymentKey: 'sub:sub_rpc_err'
				}),
			new RegExp(rpcError.message)
		);
		await assert.rejects(
			() =>
				reserveZeroMembershipTransition(failingRpcClient, {
					groupId: 'group_1',
					userId: 'user_1',
					tierId: 'tier_free'
				}),
			new RegExp(rpcError.message)
		);
		await assert.rejects(
			() =>
				releaseZeroMembershipTransition(failingRpcClient, {
					groupId: 'group_1',
					userId: 'user_1',
					paymentKey: 'zero:rpc-err-key'
				}),
			new RegExp(rpcError.message)
		);
		await assert.rejects(
			() =>
				finalizeZeroMembershipTransition(failingRpcClient, {
					groupId: 'group_1',
					userId: 'user_1',
					paymentKey: 'zero:rpc-err-key',
					tierId: 'tier_free'
				}),
			new RegExp(rpcError.message)
		);
	}
});
