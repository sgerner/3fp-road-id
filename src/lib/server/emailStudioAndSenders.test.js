import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { createServer as createViteServer } from 'vite';
import { MAX_EMAIL_HTML_LENGTH } from '#lib/groups/emailEditor.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {import('vite').ViteDevServer | null} */
let vite = null;
/** @type {string | null} */
let viteCacheDir = null;

/**
 * Lightweight in-memory Supabase table query mock for unit tests.
 * @param {Record<string, any[]>} initialTables
 */
function createMockSupabase(initialTables) {
	/** @type {Record<string, any[]>} */
	const tables = {};
	for (const [name, rows] of Object.entries(initialTables)) {
		tables[name] = rows.map((row) => structuredClone(row));
	}
	let nextId = 1;

	function makeQuery(tableName) {
		/** @type {Array<(row: any) => boolean>} */
		const filters = [];
		/** @type {Array<{ column: string, ascending: boolean }>} */
		const orders = [];
		/** @type {number | null} */
		let limitCount = null;
		/** @type {'select' | 'insert' | 'update' | 'delete'} */
		let mode = 'select';
		/** @type {any} */
		let mutationPayload = null;
		let expectSingle = false;
		let expectMaybeSingle = false;

		function applyFilters(rows) {
			return rows.filter((row) => filters.every((fn) => fn(row)));
		}

		function applyOrdersAndLimit(rows) {
			let result = [...rows];
			if (orders.length) {
				result.sort((left, right) => {
					for (const order of orders) {
						const a = left?.[order.column];
						const b = right?.[order.column];
						if (a === b) continue;
						const cmp = a > b ? 1 : -1;
						return order.ascending ? cmp : -cmp;
					}
					return 0;
				});
			}
			if (limitCount !== null) {
				result = result.slice(0, limitCount);
			}
			return result;
		}

		function execute() {
			const rows = tables[tableName] || (tables[tableName] = []);
			if (mode === 'insert') {
				const list = Array.isArray(mutationPayload) ? mutationPayload : [mutationPayload];
				const inserted = list.map((item) => {
					const row = { id: item.id || `row_${nextId++}`, ...structuredClone(item) };
					rows.push(row);
					return structuredClone(row);
				});
				if (expectSingle) return { data: inserted[0] ?? null, error: null };
				if (expectMaybeSingle) return { data: inserted[0] ?? null, error: null };
				return { data: inserted, error: null };
			}
			if (mode === 'update') {
				const matched = applyFilters(rows);
				const updated = matched.map((row) => {
					Object.assign(row, structuredClone(mutationPayload));
					return structuredClone(row);
				});
				if (expectSingle) {
					return updated.length
						? { data: updated[0], error: null }
						: { data: null, error: { message: 'Row not found' } };
				}
				if (expectMaybeSingle) return { data: updated[0] ?? null, error: null };
				return { data: updated, error: null };
			}
			if (mode === 'delete') {
				const matched = new Set(applyFilters(rows));
				tables[tableName] = rows.filter((row) => !matched.has(row));
				return { data: null, error: null };
			}
			const selected = applyOrdersAndLimit(applyFilters(rows)).map((row) => structuredClone(row));
			if (expectSingle) {
				return selected.length
					? { data: selected[0], error: null }
					: { data: null, error: { message: 'Row not found' } };
			}
			if (expectMaybeSingle) return { data: selected[0] ?? null, error: null };
			return { data: selected, error: null };
		}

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
			delete() {
				mode = 'delete';
				return builder;
			},
			eq(column, value) {
				filters.push((row) => row?.[column] === value);
				return builder;
			},
			neq(column, value) {
				filters.push((row) => row?.[column] !== value);
				return builder;
			},
			in(column, values) {
				const set = new Set(values);
				filters.push((row) => set.has(row?.[column]));
				return builder;
			},
			order(column, { ascending = true } = {}) {
				orders.push({ column, ascending });
				return builder;
			},
			limit(n) {
				limitCount = n;
				return builder;
			},
			single() {
				expectSingle = true;
				return Promise.resolve(execute());
			},
			maybeSingle() {
				expectMaybeSingle = true;
				return Promise.resolve(execute());
			},
			then(resolve, reject) {
				return Promise.resolve(execute()).then(resolve, reject);
			}
		};
		return builder;
	}

	return {
		tables,
		from(tableName) {
			return makeQuery(tableName);
		},
		async rpc(fnName, params = {}) {
			const domains =
				tables.group_email_sending_domains || (tables.group_email_sending_domains = []);
			const campaigns = tables.group_membership_emails || (tables.group_membership_emails = []);

			if (fnName === 'update_group_email_sending_domain') {
				const existing = domains.find(
					(row) => row.id === params.p_domain_id && row.group_id === params.p_group_id
				);
				if (!existing) return { data: { status: 'not_found' }, error: null };
				const nextIsDefault = params.p_set_is_default
					? Boolean(params.p_is_default ?? existing.is_default)
					: existing.is_default === true;
				if (nextIsDefault) {
					for (const row of domains) {
						if (row.group_id === params.p_group_id && row.id !== existing.id && row.is_default) {
							row.is_default = false;
							row.updated_at = params.p_updated_at || row.updated_at;
						}
					}
				}
				if (params.p_set_from_name) existing.from_name = params.p_from_name;
				if (params.p_set_from_local_part) existing.from_local_part = params.p_from_local_part;
				if (params.p_set_reply_to_email) existing.reply_to_email = params.p_reply_to_email;
				existing.is_default = nextIsDefault;
				existing.updated_at = params.p_updated_at || existing.updated_at;
				return {
					data: { status: 'updated', domain: structuredClone(existing) },
					error: null
				};
			}

			if (fnName === 'delete_group_email_sending_domain') {
				const existingIdx = domains.findIndex(
					(row) => row.id === params.p_domain_id && row.group_id === params.p_group_id
				);
				if (existingIdx < 0) return { data: { status: 'not_found' }, error: null };
				const existing = domains[existingIdx];
				const blocking = campaigns.find(
					(row) =>
						row.group_id === params.p_group_id &&
						(row.status === 'scheduled' || row.status === 'sending') &&
						String(row?.audience_filters?.sender_domain_id || '') === String(existing.id)
				);
				if (blocking) {
					return {
						data: { status: 'in_use', blocking_campaign_id: blocking.id },
						error: null
					};
				}
				domains.splice(existingIdx, 1);
				let promotedDefaultId = null;
				if (existing.is_default === true) {
					const remaining = domains
						.filter((row) => row.group_id === params.p_group_id)
						.sort((left, right) => {
							const leftVerified = left.ses_verified_for_sending ? 1 : 0;
							const rightVerified = right.ses_verified_for_sending ? 1 : 0;
							if (leftVerified !== rightVerified) return rightVerified - leftVerified;
							if (left.updated_at !== right.updated_at) {
								return right.updated_at > left.updated_at ? 1 : -1;
							}
							return String(left.id).localeCompare(String(right.id));
						});
					if (remaining[0]) {
						remaining[0].is_default = true;
						remaining[0].updated_at = params.p_updated_at || remaining[0].updated_at;
						promotedDefaultId = remaining[0].id;
					}
				}
				return {
					data: {
						status: 'deleted',
						id: existing.id,
						promoted_default_id: promotedDefaultId
					},
					error: null
				};
			}

			throw new Error(`Unexpected RPC: ${fnName}`);
		}
	};
}

before(async () => {
	viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), '3fp-email-studio-test-'));
	const privateEnvExports = `
		export const AWS_REGION = 'us-east-2';
		export const AWS_ACCESS_KEY_ID = 'test-access-key';
		export const AWS_SECRET_ACCESS_KEY = 'test-secret-key';
		export const AWS_SES_FROM_ADDRESS = 'hello@3fp.org';
		export const SES_FROM_EMAIL = 'hello@3fp.org';
		export const SUPABASE_URL = '';
		export const SUPABASE_SERVICE_ROLE_KEY = 'service-role-secret-for-tests';
		export const INTERNAL_API_SECRET = 'internal-api-secret-for-tests';
		export const EMAIL_UNSUBSCRIBE_SECRET = 'unsubscribe-secret-for-tests';
		export const CRON_SECRET = 'env-cron-secret-fallback';
		export const MEMBERSHIP_EMAIL_CRON_SECRET = '';
		export const VERCEL_CRON_SECRET = '';
		export const VERCEL_TOKEN = '';
		export const VERCEL_TEAM_ID = '';
		export const STRIPE_SECRET_KEY = '';
		export const env = {};
	`;
	const publicEnvExports = `
		export const PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
		export const PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
		export const PUBLIC_URL_BASE = 'https://3fp.org';
		export const env = { PUBLIC_URL_BASE: 'https://3fp.org' };
	`;

	vite = await createViteServer({
		root: repoRoot,
		cacheDir: viteCacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'silent',
		optimizeDeps: {
			noDiscovery: true
		},
		server: {
			middlewareMode: true,
			hmr: false,
			ws: false,
			watch: null
		},
		resolve: {
			alias: {
				'#lib': path.join(repoRoot, 'src/lib'),
				$lib: path.join(repoRoot, 'src/lib')
			}
		},
		plugins: [
			{
				name: 'mock-sveltekit-virtuals',
				resolveId(id) {
					if (
						id === '$env/dynamic/private' ||
						id === '$env/static/private' ||
						id === '$app/env/private' ||
						id === '$env/dynamic/public' ||
						id === '$env/static/public' ||
						id === '$app/env/public' ||
						id === '$app/navigation' ||
						id === '$app/environment'
					) {
						return `\0virtual:${id}`;
					}
					return null;
				},
				load(id) {
					if (
						id === '\0virtual:$env/dynamic/private' ||
						id === '\0virtual:$env/static/private' ||
						id === '\0virtual:$app/env/private'
					) {
						return privateEnvExports;
					}
					if (
						id === '\0virtual:$env/dynamic/public' ||
						id === '\0virtual:$env/static/public' ||
						id === '\0virtual:$app/env/public'
					) {
						return publicEnvExports;
					}
					if (id === '\0virtual:$app/navigation') {
						return 'export const beforeNavigate = () => {}; export const replaceState = () => {}; export const goto = async () => {}; export const refreshAll = async () => {};';
					}
					if (id === '\0virtual:$app/environment') {
						return 'export const browser = false; export const dev = false;';
					}
					return null;
				}
			},
			svelte({ preprocess: vitePreprocess() })
		]
	});
});

after(async () => {
	if (vite) await vite.close();
	if (viteCacheDir) fs.rmSync(viteCacheDir, { recursive: true, force: true });
});

test('partial drafts save with empty subject/body and default blank campaign_name, while schedule and send-now reject them with 400', async () => {
	assert.ok(vite, 'expected Vite SSR server');
	const membershipsMod = await vite.ssrLoadModule('/src/lib/server/memberships.js');
	const mockSupabase = createMockSupabase({
		group_membership_emails: [],
		group_email_sending_domains: [
			{
				id: 'dom_verified',
				group_id: 'grp_1',
				domain: 'bikeclub.org',
				from_local_part: 'hello',
				from_name: 'Bike Club',
				ses_verified_for_sending: true,
				is_default: true
			}
		],
		group_membership_audit_log: []
	});
	const authOverride = {
		ok: true,
		group: { id: 'grp_1', slug: 'bike-club', name: 'Bike Club' },
		userId: 'user_1',
		serviceSupabase: mockSupabase
	};

	// Create draft with blank campaign_name, empty subject, and empty body
	const created = await membershipsMod.createMembershipEmailCampaign({
		groupSlug: 'bike-club',
		authOverride,
		payload: {
			campaign_name: '   ',
			subject_template: '',
			body_template: '',
			audience_filters: {
				statuses: ['active'],
				sender_domain_id: 'dom_verified',
				editor: { blocks: [] }
			}
		}
	});
	assert.equal(created.ok, true);
	assert.equal(created.data.campaign_name, 'Untitled campaign');
	assert.equal(created.data.subject_template, '');
	assert.equal(created.data.body_template, '');

	// Reject oversized body_template even on partial draft save
	const oversized = await membershipsMod.updateMembershipEmailCampaign({
		groupSlug: 'bike-club',
		emailId: created.data.id,
		authOverride,
		payload: {
			campaign_name: 'Big draft',
			subject_template: '',
			body_template: 'x'.repeat(MAX_EMAIL_HTML_LENGTH + 1),
			audience_filters: {}
		}
	});
	assert.equal(oversized.ok, false);
	assert.equal(oversized.status, 400);

	// Schedule rejects empty subject with 400
	const futureIso = new Date(Date.now() + 600_000).toISOString();
	const schedNoSubject = await membershipsMod.scheduleMembershipEmailCampaign({
		groupSlug: 'bike-club',
		emailId: created.data.id,
		authOverride,
		payload: { scheduled_at: futureIso }
	});
	assert.equal(schedNoSubject.ok, false);
	assert.equal(schedNoSubject.status, 400);
	assert.match(schedNoSubject.error, /subject/i);

	// Send-now rejects empty subject with 400
	const sendNoSubject = await membershipsMod.sendMembershipEmailCampaignNow({
		groupSlug: 'bike-club',
		emailId: created.data.id,
		authOverride
	});
	assert.equal(sendNoSubject.ok, false);
	assert.equal(sendNoSubject.status, 400);
	assert.match(sendNoSubject.error, /subject/i);

	// Update with subject but empty body/blocks -> still rejected on schedule and send-now with 400
	const withSubjectOnly = await membershipsMod.updateMembershipEmailCampaign({
		groupSlug: 'bike-club',
		emailId: created.data.id,
		authOverride,
		payload: {
			campaign_name: 'Partial draft',
			subject_template: 'Saturday ride update',
			body_template: '',
			audience_filters: {
				statuses: ['active'],
				sender_domain_id: 'dom_verified',
				editor: { blocks: [] }
			}
		}
	});
	assert.equal(withSubjectOnly.ok, true);

	const schedNoBody = await membershipsMod.scheduleMembershipEmailCampaign({
		groupSlug: 'bike-club',
		emailId: created.data.id,
		authOverride,
		payload: { scheduled_at: futureIso }
	});
	assert.equal(schedNoBody.ok, false);
	assert.equal(schedNoBody.status, 400);
	assert.match(schedNoBody.error, /content/i);

	const sendNoBody = await membershipsMod.sendMembershipEmailCampaignNow({
		groupSlug: 'bike-club',
		emailId: created.data.id,
		authOverride
	});
	assert.equal(sendNoBody.ok, false);
	assert.equal(sendNoBody.status, 400);
	assert.match(sendNoBody.error, /content/i);
});

test('sender domain PATCH updates from_name/reply_to_email/is_default and DELETE enforces 409 when referenced by scheduled or sending campaigns', async () => {
	assert.ok(vite, 'expected Vite SSR server');
	const domainsMod = await vite.ssrLoadModule('/src/lib/server/groupEmailDomains.js');
	const mockSupabase = createMockSupabase({
		group_email_sending_domains: [
			{
				id: 'dom_1',
				group_id: 'grp_1',
				domain: 'club.org',
				from_local_part: 'hello',
				from_name: 'Old Name',
				reply_to_email: 'hello@club.org',
				is_default: true,
				ses_verified_for_sending: true,
				updated_at: '2026-12-01T00:00:00Z'
			},
			{
				id: 'dom_2',
				group_id: 'grp_1',
				domain: 'rides.club.org',
				from_local_part: 'rides',
				from_name: 'Club Rides',
				reply_to_email: 'rides@rides.club.org',
				is_default: false,
				ses_verified_for_sending: false,
				updated_at: '2026-12-02T00:00:00Z'
			}
		],
		group_membership_emails: [
			{
				id: 'camp_sched',
				group_id: 'grp_1',
				status: 'scheduled',
				audience_filters: { sender_domain_id: 'dom_1' }
			},
			{
				id: 'camp_draft',
				group_id: 'grp_1',
				status: 'draft',
				audience_filters: { sender_domain_id: 'dom_2' }
			}
		]
	});

	const requireManager = async () => ({
		ok: true,
		group: { id: 'grp_1', slug: 'bike-club', name: 'Bike Club' },
		userId: 'user_1',
		serviceSupabase: mockSupabase
	});

	// Update from_name and reply_to_email
	const edited = await domainsMod.updateGroupEmailSendingDomain({
		groupSlug: 'bike-club',
		domainId: 'dom_1',
		payload: { from_name: 'Cedar City Riders', reply_to_email: 'board@club.org' },
		deps: { requireManager }
	});
	assert.equal(edited.ok, true);
	assert.equal(edited.data.from_name, 'Cedar City Riders');
	assert.equal(edited.data.reply_to_email, 'board@club.org');

	// Reject invalid reply_to_email
	const badReplyTo = await domainsMod.updateGroupEmailSendingDomain({
		groupSlug: 'bike-club',
		domainId: 'dom_1',
		payload: { reply_to_email: 'not-an-email' },
		deps: { requireManager }
	});
	assert.equal(badReplyTo.ok, false);
	assert.equal(badReplyTo.status, 400);

	// Switch default to dom_2 -> unsets dom_1
	const switched = await domainsMod.updateGroupEmailSendingDomain({
		groupSlug: 'bike-club',
		domainId: 'dom_2',
		payload: { is_default: true },
		deps: { requireManager }
	});
	assert.equal(switched.ok, true);
	assert.equal(switched.data.is_default, true);
	assert.equal(
		mockSupabase.tables.group_email_sending_domains.find((r) => r.id === 'dom_1').is_default,
		false
	);

	// Deleting dom_1 is blocked with 409 because camp_sched references it
	const blockedDelete = await domainsMod.deleteGroupEmailSendingDomain({
		groupSlug: 'bike-club',
		domainId: 'dom_1',
		deps: { requireManager }
	});
	assert.equal(blockedDelete.ok, false);
	assert.equal(blockedDelete.status, 409);
	assert.match(blockedDelete.error, /scheduled or sending/i);

	// Deleting dom_2 (only referenced by a draft) succeeds and promotes dom_1 back to default
	const deleted = await domainsMod.deleteGroupEmailSendingDomain({
		groupSlug: 'bike-club',
		domainId: 'dom_2',
		deps: { requireManager }
	});
	assert.equal(deleted.ok, true);
	assert.equal(deleted.data.deleted, true);
	assert.equal(deleted.data.promoted_default_id, 'dom_1');
	assert.equal(mockSupabase.tables.group_email_sending_domains.length, 1);
	assert.equal(mockSupabase.tables.group_email_sending_domains[0].id, 'dom_1');
	assert.equal(mockSupabase.tables.group_email_sending_domains[0].is_default, true);

	// RPC errors surface directly instead of being ignored
	const failingRpcSupabase = {
		rpc: async () => ({ data: null, error: { message: 'simulated atomic rollback failure' } })
	};
	const failingRequireManager = async () => ({
		ok: true,
		group: { id: 'grp_1', slug: 'bike-club', name: 'Bike Club' },
		userId: 'user_1',
		serviceSupabase: failingRpcSupabase
	});
	const failedUpdate = await domainsMod.updateGroupEmailSendingDomain({
		groupSlug: 'bike-club',
		domainId: 'dom_1',
		payload: { is_default: true },
		deps: { requireManager: failingRequireManager }
	});
	assert.equal(failedUpdate.ok, false);
	assert.equal(failedUpdate.status, 500);
	assert.match(failedUpdate.error, /simulated atomic rollback failure/);

	const failedDelete = await domainsMod.deleteGroupEmailSendingDomain({
		groupSlug: 'bike-club',
		domainId: 'dom_1',
		deps: { requireManager: failingRequireManager }
	});
	assert.equal(failedDelete.ok, false);
	assert.equal(failedDelete.status, 500);
	assert.match(failedDelete.error, /simulated atomic rollback failure/);
});

test('manage/email SSR renders Not saved badge, single header actions, and expanded DNS details for unverified senders', async () => {
	assert.ok(vite, 'expected Vite SSR server');
	const { render: ssrRender } = await vite.ssrLoadModule('svelte/server');
	const ManageEmailPage = (
		await vite.ssrLoadModule('/src/routes/groups/[slug]/manage/email/+page.svelte')
	).default;

	const baseData = {
		group: { id: 'grp_1', slug: 'bike-club', name: 'Cedar City Riders' },
		emailHistory: [],
		audienceSummary: { active: 142, past_due: 0, cancelled: 0, newsletter: 10 },
		senderDomains: [
			{
				id: 'dom_unverified',
				domain: 'bikeclub.org',
				from_local_part: 'hello',
				from_name: 'Cedar City Riders',
				from_email_address: 'hello@bikeclub.org',
				formatted_from_address: '"Cedar City Riders" <hello@bikeclub.org>',
				ses_verified_for_sending: false,
				is_default: true,
				dns_records: [
					{ type: 'TXT', name: '_3fp-verify.bikeclub.org', value: '3fp-domain-verification=tok' }
				]
			}
		],
		initialView: 'compose'
	};

	const composeHtml = ssrRender(ManageEmailPage, { props: { data: baseData } }).body;
	assert.match(composeHtml, /Not saved/);
	assert.doesNotMatch(composeHtml, /data-testid="save-status-badge"[^>]*>.*Saved<\/span>/);
	assert.equal((composeHtml.match(/>New email</g) || []).length, 1);
	assert.equal((composeHtml.match(/Save draft/g) || []).length, 1);

	const sendersHtml = ssrRender(ManageEmailPage, {
		props: { data: { ...baseData, initialView: 'senders' } }
	}).body;
	assert.match(sendersHtml, /<details[^>]*\bopen\b/);
	assert.match(sendersHtml, />\s*Edit\s*</);
	assert.match(sendersHtml, />\s*Remove\s*</);
});
