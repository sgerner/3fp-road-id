import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { createServer as createViteServer } from 'vite';
import {
	blocksFromBodyTemplate,
	injectCampaignRecipientFooter,
	renderCampaignHtml
} from '#lib/groups/emailEditor.js';
import { recoverStaleEmailCampaignClaims } from '#lib/server/emailCampaignState.js';
import {
	buildDomainVerificationRecordName,
	buildDomainVerificationRecordValue,
	extractBareEmailAddress,
	formatRfc5322FromAddress,
	isReservedEmailSenderDomain,
	matchesDomainVerificationTxtRecords
} from '#lib/server/emailDomainRules.js';
import {
	getGroupNewsPostBySlug,
	listPublishedGroupNewsSummaries,
	loadGroupNewsArchive
} from '#lib/server/groupNewsArchive.js';
import {
	canViewerReadPrivateGroupNews,
	listGroupUpdateDeliverySummaries,
	listGroupUpdateEmailRecipients
} from '#lib/server/groupNewsCore.js';
import {
	applyGroupNewsSearchFilter,
	listPublicGroupNewsSummaries,
	normalizeGroupNewsSearch,
	tokenizeGroupNewsSearch
} from '#lib/server/groupNewsPublic.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {import('vite').ViteDevServer | null} */
let vite = null;
/** @type {string | null} */
let viteCacheDir = null;

before(async () => {
	viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), '3fp-email-hardening-test-'));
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
		export const env = {
			AWS_REGION: 'us-east-2',
			AWS_ACCESS_KEY_ID: 'test-access-key',
			AWS_SECRET_ACCESS_KEY: 'test-secret-key',
			AWS_SES_FROM_ADDRESS: 'hello@3fp.org',
			SES_FROM_EMAIL: 'hello@3fp.org',
			SUPABASE_URL: '',
			SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret-for-tests',
			INTERNAL_API_SECRET: 'internal-api-secret-for-tests',
			EMAIL_UNSUBSCRIBE_SECRET: 'unsubscribe-secret-for-tests',
			CRON_SECRET: 'env-cron-secret-fallback'
		};
	`;
	const publicEnvExports = `
		export const PUBLIC_SUPABASE_URL = 'https://ci-placeholder.supabase.co';
		export const PUBLIC_SUPABASE_ANON_KEY = 'ci-placeholder';
		export const PUBLIC_URL_BASE = 'https://3fp.org';
		export const env = {
			PUBLIC_URL_BASE: 'https://3fp.org',
			PUBLIC_SUPABASE_URL: 'https://ci-placeholder.supabase.co',
			PUBLIC_SUPABASE_ANON_KEY: 'ci-placeholder'
		};
	`;
	const virtualModules = {
		'$app/forms': `
			export function enhance() {
				return { destroy() {} };
			}
		`,
		'$app/navigation': `
			export function beforeNavigate() {}
			export async function goto() {}
			export async function invalidateAll() {}
			export async function refreshAll() {}
			export function replaceState() {}
		`,
		'$app/state': `
			export const page = {
				url: new URL('https://3fp.org/groups/tbag/news')
			};
		`,
		'$app/env/private': privateEnvExports,
		'$env/dynamic/private': privateEnvExports,
		'$env/static/private': privateEnvExports,
		'$app/env/public': publicEnvExports,
		'$env/dynamic/public': publicEnvExports,
		'$env/static/public': publicEnvExports
	};

	vite = await createViteServer({
		root: repoRoot,
		cacheDir: viteCacheDir,
		configFile: false,
		appType: 'custom',
		logLevel: 'error',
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
				name: 'email-hardening-virtual-modules',
				resolveId(id) {
					if (id in virtualModules) return `\0${id}`;
					return null;
				},
				load(id) {
					if (id.startsWith('\0')) {
						const key = id.slice(1);
						if (key in virtualModules) {
							return virtualModules[/** @type {keyof typeof virtualModules} */ (key)];
						}
					}
					return null;
				}
			},
			svelte({ preprocess: vitePreprocess() })
		]
	});
});

after(async () => {
	if (vite) {
		await vite.close();
		vite = null;
	}
	if (viteCacheDir) {
		fs.rmSync(viteCacheDir, { recursive: true, force: true });
		viteCacheDir = null;
	}
});

test('Requirement 1 & 2: sender domain rules block reserved domains, cross-group claims, and unverified SES MailFrom mutation until _3fp-verify TXT matches', async () => {
	assert.equal(isReservedEmailSenderDomain('3fp.org'), true);
	assert.equal(isReservedEmailSenderDomain('news.3fp.org'), true);
	assert.equal(isReservedEmailSenderDomain('3fp.bike'), true);
	assert.equal(isReservedEmailSenderDomain('amazonses.com'), true);
	assert.equal(isReservedEmailSenderDomain('project.supabase.co'), true);
	assert.equal(isReservedEmailSenderDomain('preview.vercel.app'), true);
	assert.equal(isReservedEmailSenderDomain('biketempe.org'), false);

	assert.equal(buildDomainVerificationRecordName('biketempe.org'), '_3fp-verify.biketempe.org');
	const expectedTxt = buildDomainVerificationRecordValue('tok_abc1234567890123');
	assert.equal(expectedTxt, '3fp-domain-verification=tok_abc1234567890123');
	assert.equal(
		matchesDomainVerificationTxtRecords([['v=spf1 ~all']], 'tok_abc1234567890123'),
		false
	);
	assert.equal(matchesDomainVerificationTxtRecords([[expectedTxt]], 'tok_abc1234567890123'), true);

	assert.ok(vite, 'expected Vite SSR server');
	const domainsMod = await vite.ssrLoadModule('/src/lib/server/groupEmailDomains.js');

	/** @type {string[]} */
	const sesCommandsCalled = [];
	const mockSesClient = {
		async send(command) {
			const commandName = command?.constructor?.name || 'UnknownCommand';
			sesCommandsCalled.push(commandName);
			if (commandName === 'CreateEmailIdentityCommand') {
				const err = new Error('Identity already exists');
				err.name = 'AlreadyExistsException';
				throw err;
			}
			if (commandName === 'GetEmailIdentityCommand') {
				return {
					VerifiedForSendingStatus: true,
					DkimAttributes: {
						Status: 'SUCCESS',
						Tokens: ['dkimtok1', 'dkimtok2', 'dkimtok3']
					},
					MailFromAttributes: {
						MailFromDomain: 'ounces.biketempe.org',
						MailFromDomainStatus: 'SUCCESS'
					}
				};
			}
			if (commandName === 'PutEmailIdentityMailFromAttributesCommand') {
				return {};
			}
			return {};
		}
	};

	/** @type {Record<string, any>[]} */
	const domainTable = [
		{
			id: 'dom_other',
			group_id: 'group_other',
			domain: 'claimedclub.org',
			from_local_part: 'hello',
			mail_from_domain: 'ounces.claimedclub.org',
			verification_token: 'tok_other_group_123456'
		}
	];

	function createDomainDbStub() {
		return {
			from(table) {
				if (table === 'group_site_domains') {
					return {
						select() {
							return this;
						},
						eq() {
							return this;
						},
						then(resolve, reject) {
							return Promise.resolve({ data: [], error: null }).then(resolve, reject);
						}
					};
				}
				if (table === 'group_email_sending_domains') {
					/** @type {Record<string, any>} */
					const state = { filters: {}, ilikeCol: '', ilikeVal: '' };
					const resolveRows = () => {
						const matches = domainTable.filter((row) => {
							if (state.ilikeCol === 'domain') {
								return row.domain.toLowerCase() === state.ilikeVal;
							}
							return Object.entries(state.filters).every(([k, v]) => row[k] === v);
						});
						return Promise.resolve({ data: matches, error: null });
					};
					const savePayload = (payload, matchExistingId = '') => ({
						select() {
							return {
								single() {
									const conflict = domainTable.find(
										(r) =>
											r.domain.toLowerCase() === String(payload.domain || '').toLowerCase() &&
											r.group_id !== payload.group_id
									);
									if (conflict) {
										return Promise.resolve({
											data: null,
											error: {
												code: '23505',
												message:
													'duplicate key value violates unique constraint "group_email_sending_domains_domain_lower_uidx"'
											}
										});
									}
									const existingIdx = matchExistingId
										? domainTable.findIndex((r) => r.id === matchExistingId)
										: domainTable.findIndex(
												(r) =>
													r.group_id === payload.group_id &&
													r.domain.toLowerCase() === String(payload.domain || '').toLowerCase()
											);
									const saved = {
										id:
											existingIdx >= 0
												? domainTable[existingIdx].id
												: `dom_${domainTable.length + 1}`,
										...(existingIdx >= 0 ? domainTable[existingIdx] : {}),
										...payload
									};
									if (existingIdx >= 0) domainTable[existingIdx] = saved;
									else domainTable.push(saved);
									return Promise.resolve({ data: saved, error: null });
								}
							};
						}
					});
					return {
						select() {
							return this;
						},
						eq(col, val) {
							state.filters[col] = val;
							return this;
						},
						ilike(col, val) {
							state.ilikeCol = col;
							state.ilikeVal = String(val || '').toLowerCase();
							return this;
						},
						limit() {
							return resolveRows();
						},
						then(resolve, reject) {
							return resolveRows().then(resolve, reject);
						},
						maybeSingle() {
							const match =
								domainTable.find((row) =>
									Object.entries(state.filters).every(([k, v]) => row[k] === v)
								) ?? null;
							return Promise.resolve({ data: match, error: null });
						},
						insert(payload) {
							return savePayload(payload);
						},
						upsert(payload) {
							return savePayload(payload);
						},
						update(payload) {
							let updatedId = '';
							return {
								eq(col, val) {
									if (col === 'id') updatedId = String(val || '');
									return this;
								},
								neq() {
									return this;
								},
								select() {
									return savePayload(payload, updatedId).select();
								},
								then(resolve, reject) {
									return Promise.resolve({ data: payload, error: null }).then(resolve, reject);
								}
							};
						}
					};
				}
				throw new Error(`Unexpected table: ${table}`);
			},
			async rpc(fnName, params = {}) {
				if (fnName !== 'upsert_group_email_sending_domain') {
					throw new Error(`Unexpected RPC: ${fnName}`);
				}
				const payload = {
					group_id: params.p_group_id,
					domain: params.p_domain,
					verification_token: params.p_verification_token,
					mail_from_subdomain: params.p_mail_from_subdomain,
					from_name: params.p_from_name,
					from_local_part: params.p_from_local_part,
					reply_to_email: params.p_reply_to_email,
					is_default: params.p_is_default,
					status: params.p_status,
					ses_identity_arn: params.p_ses_identity_arn,
					ses_verified_for_sending: params.p_ses_verified_for_sending,
					ses_dkim_status: params.p_ses_dkim_status,
					ses_mail_from_status: params.p_ses_mail_from_status,
					dns_records: params.p_dns_records,
					verification_details: params.p_verification_details,
					error_text: params.p_error_text,
					created_by: params.p_created_by,
					updated_at: params.p_updated_at,
					last_synced_at: params.p_last_synced_at,
					last_verified_at: params.p_last_verified_at
				};
				const conflict = domainTable.find(
					(r) =>
						r.domain.toLowerCase() === String(payload.domain || '').toLowerCase() &&
						r.group_id !== payload.group_id
				);
				if (conflict) {
					return {
						data: null,
						error: {
							code: '23505',
							message:
								'duplicate key value violates unique constraint "group_email_sending_domains_domain_lower_uidx"'
						}
					};
				}
				const existingIdx = params.p_existing_id
					? domainTable.findIndex((r) => r.id === params.p_existing_id)
					: domainTable.findIndex(
							(r) =>
								r.group_id === payload.group_id &&
								r.domain.toLowerCase() === String(payload.domain || '').toLowerCase()
						);
				if (params.p_existing_id && existingIdx < 0) {
					return { data: { status: 'not_found' }, error: null };
				}
				if (payload.is_default) {
					for (const row of domainTable) {
						if (row.group_id === payload.group_id && row.id !== params.p_existing_id) {
							row.is_default = false;
						}
					}
				}
				const saved = {
					id: existingIdx >= 0 ? domainTable[existingIdx].id : `dom_${domainTable.length + 1}`,
					...(existingIdx >= 0 ? domainTable[existingIdx] : {}),
					...payload
				};
				if (existingIdx >= 0) domainTable[existingIdx] = saved;
				else domainTable.push(saved);
				return { data: { status: 'saved', domain: saved }, error: null };
			}
		};
	}

	const db = createDomainDbStub();
	const mockRequireManager = (serviceSupabase) => async () => ({
		ok: true,
		userId: 'user_owner',
		group: { id: 'group_alpha', slug: 'alpha', name: 'Alpha Bike Club' },
		serviceSupabase
	});

	// 1) Reserved platform domain -> 400 without touching SES
	const reservedRes = await domainsMod.upsertGroupEmailSendingDomain({
		groupSlug: 'alpha',
		payload: { domain: '3fp.org', from_local_part: 'hello' },
		deps: {
			requireManager: mockRequireManager(db),
			sesClient: mockSesClient,
			resolveTxt: async () => []
		}
	});
	assert.equal(reservedRes.ok, false);
	assert.equal(reservedRes.status, 400);
	assert.equal(sesCommandsCalled.length, 0, 'reserved domain must not invoke SES');

	// 2) Cross-group already claimed domain (case-insensitive) -> 409 without touching SES
	const claimedRes = await domainsMod.upsertGroupEmailSendingDomain({
		groupSlug: 'alpha',
		payload: { domain: 'ClaimedClub.org', from_local_part: 'hello' },
		deps: {
			requireManager: mockRequireManager(db),
			sesClient: mockSesClient,
			resolveTxt: async () => []
		}
	});
	assert.equal(claimedRes.ok, false);
	assert.equal(claimedRes.status, 409);
	assert.equal(sesCommandsCalled.length, 0, 'cross-group domain must not invoke SES');

	// 3) Negative security case: SES says VerifiedForSendingStatus=true, but _3fp-verify TXT is absent.
	// Must NOT call PutEmailIdentityMailFromAttributesCommand and must keep ses_verified_for_sending=false!
	const unverifiedRes = await domainsMod.upsertGroupEmailSendingDomain({
		groupSlug: 'alpha',
		payload: {
			domain: 'biketempe.org',
			from_local_part: 'hello',
			from_name: 'Tempe Bicycle Action Group'
		},
		deps: {
			requireManager: mockRequireManager(db),
			sesClient: mockSesClient,
			resolveTxt: async () => [['v=spf1 include:amazonses.com ~all']]
		}
	});
	assert.equal(unverifiedRes.ok, true);
	assert.equal(
		sesCommandsCalled.includes('PutEmailIdentityMailFromAttributesCommand'),
		false,
		'must not mutate SES MailFromDomain before _3fp-verify TXT ownership proof'
	);
	assert.equal(unverifiedRes.data.ses_verified_for_sending, false);
	assert.equal(unverifiedRes.data.status, 'pending_dns');
	const ownershipDnsRecord = unverifiedRes.data.dns_records.find(
		(rec) => rec.type === 'TXT' && rec.name === '_3fp-verify.biketempe.org'
	);
	assert.ok(ownershipDnsRecord, 'expected _3fp-verify TXT instruction in dns_records');
	assert.match(ownershipDnsRecord.value, /^3fp-domain-verification=[a-f0-9]{32}$/);

	// 4) Once _3fp-verify TXT record matches verification_token, MailFromDomain IS configured and domain becomes verified!
	sesCommandsCalled.length = 0;
	const verifiedRes = await domainsMod.verifyGroupEmailSendingDomain({
		groupSlug: 'alpha',
		domainId: unverifiedRes.data.id,
		deps: {
			requireManager: mockRequireManager(db),
			sesClient: mockSesClient,
			resolveTxt: async (hostname) =>
				hostname === '_3fp-verify.biketempe.org' ? [[ownershipDnsRecord.value]] : []
		}
	});
	assert.equal(verifiedRes.ok, true);
	assert.equal(
		sesCommandsCalled.includes('PutEmailIdentityMailFromAttributesCommand'),
		true,
		'expected PutEmailIdentityMailFromAttributesCommand after TXT ownership proof succeeds'
	);
	assert.equal(verifiedRes.data.ses_verified_for_sending, true);
	assert.equal(verifiedRes.data.status, 'verified');
	assert.equal(
		verifiedRes.data.formatted_from_address,
		'"Tempe Bicycle Action Group" <hello@biketempe.org>'
	);

	// 5) PostgreSQL 42703 errors fail directly across modified functions without fallback retries
	const undefinedColumnDomainError = {
		code: '42703',
		message: 'column "verification_token" of relation "group_email_sending_domains" does not exist'
	};
	let domainPersistAttempts = 0;
	const failingDomainPersistDb = {
		from(table) {
			if (table === 'group_site_domains') {
				return {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					then(resolve, reject) {
						return Promise.resolve({ data: [], error: null }).then(resolve, reject);
					}
				};
			}
			if (table === 'group_email_sending_domains') {
				return {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					neq() {
						return this;
					},
					ilike() {
						return Promise.resolve({ data: [], error: null });
					},
					update() {
						return {
							eq() {
								return this;
							},
							neq() {
								return this;
							},
							then(resolve, reject) {
								return Promise.resolve({ data: null, error: null }).then(resolve, reject);
							}
						};
					},
					insert() {
						domainPersistAttempts += 1;
						return {
							select() {
								return {
									single() {
										return Promise.resolve({
											data: null,
											error: undefinedColumnDomainError
										});
									}
								};
							}
						};
					}
				};
			}
			throw new Error(`Unexpected table: ${table}`);
		},
		async rpc(fnName) {
			if (fnName !== 'upsert_group_email_sending_domain') {
				throw new Error(`Unexpected RPC: ${fnName}`);
			}
			domainPersistAttempts += 1;
			return { data: null, error: undefinedColumnDomainError };
		}
	};
	const domainErrorRes = await domainsMod.upsertGroupEmailSendingDomain({
		groupSlug: 'alpha',
		payload: { domain: 'legacyclub.org', from_local_part: 'rides' },
		deps: {
			requireManager: mockRequireManager(failingDomainPersistDb),
			sesClient: mockSesClient,
			resolveTxt: async () => []
		}
	});
	assert.equal(domainPersistAttempts, 1, 'must not retry sender domain insert on 42703');
	assert.equal(domainErrorRes.ok, false);
	assert.equal(domainErrorRes.status, 500);
	assert.match(domainErrorRes.error, /verification_token.*does not exist/);

	const undefinedAudienceError = {
		code: '42703',
		message: 'column group_membership_emails.audience_filters does not exist'
	};
	let recoveryAttempts = 0;
	await assert.rejects(
		() =>
			recoverStaleEmailCampaignClaims({
				serviceSupabase: {
					from() {
						return {
							update() {
								return this;
							},
							eq() {
								return this;
							},
							lt() {
								return this;
							},
							or() {
								return this;
							},
							select() {
								recoveryAttempts += 1;
								return Promise.resolve({ data: null, error: undefinedAudienceError });
							}
						};
					}
				},
				now: new Date('2026-12-05T12:00:00Z')
			}),
		/audience_filters does not exist/
	);
	assert.equal(recoveryAttempts, 1, 'must not retry stale campaign recovery unfiltered on 42703');

	const membershipsMod = await vite.ssrLoadModule('/src/lib/server/memberships.js');
	let historyAttempts = 0;
	const historyErrorRes = await membershipsMod.listMembershipEmailHistory({
		groupSlug: 'alpha',
		authOverride: {
			ok: true,
			userId: 'user_owner',
			group: { id: 'group_alpha', slug: 'alpha', name: 'Alpha Bike Club' },
			serviceSupabase: {
				from() {
					return {
						select() {
							return this;
						},
						eq() {
							return this;
						},
						or() {
							return this;
						},
						order() {
							return this;
						},
						limit() {
							historyAttempts += 1;
							return Promise.resolve({ data: null, error: undefinedAudienceError });
						}
					};
				}
			}
		}
	});
	assert.equal(historyAttempts, 1, 'must not retry email history query unfiltered on 42703');
	assert.equal(historyErrorRes.ok, false);
	assert.equal(historyErrorRes.status, 400);
	assert.match(historyErrorRes.error, /audience_filters does not exist/);

	let scheduledAttempts = 0;
	await assert.rejects(
		() =>
			membershipsMod.processScheduledMembershipEmails({
				now: new Date('2026-12-05T12:00:00Z'),
				serviceSupabase: {
					from() {
						let isUpdate = false;
						return {
							update() {
								isUpdate = true;
								return this;
							},
							select() {
								if (isUpdate) return Promise.resolve({ data: [], error: null });
								return this;
							},
							eq() {
								return this;
							},
							lt() {
								return this;
							},
							lte() {
								return this;
							},
							or() {
								return this;
							},
							order() {
								return this;
							},
							limit() {
								scheduledAttempts += 1;
								return Promise.resolve({ data: null, error: undefinedAudienceError });
							}
						};
					}
				}
			}),
		/audience_filters does not exist/
	);
	assert.equal(scheduledAttempts, 1, 'must not retry due scheduled emails unfiltered on 42703');

	let deliverySummaryAttempts = 0;
	await assert.rejects(
		() =>
			listGroupUpdateDeliverySummaries(
				{
					from() {
						return {
							select() {
								return this;
							},
							eq() {
								return this;
							},
							contains() {
								return this;
							},
							order() {
								deliverySummaryAttempts += 1;
								return Promise.resolve({ data: null, error: undefinedAudienceError });
							}
						};
					}
				},
				'group_alpha',
				['post_1']
			),
		(/** @type {any} */ err) =>
			err?.code === '42703' && /audience_filters does not exist/.test(String(err?.message))
	);
	assert.equal(
		deliverySummaryAttempts,
		1,
		'must not retry group update delivery summaries unfiltered on 42703'
	);
});

test('Requirement 3: RFC 5322 display names format cleanly and manage/email renders untruncated DKIM hostnames with Copy name & Copy value', async () => {
	assert.equal(
		formatRfc5322FromAddress('Tempe Bike Action', 'hello@biketempe.org'),
		'"Tempe Bike Action" <hello@biketempe.org>'
	);
	assert.equal(
		formatRfc5322FromAddress('3FP: Tempe, AZ', 'hello@biketempe.org'),
		'"3FP: Tempe, AZ" <hello@biketempe.org>'
	);
	assert.equal(
		formatRfc5322FromAddress('Line1\r\nBcc: attacker@evil.test', 'hello@biketempe.org'),
		'"Line1 Bcc: attacker@evil.test" <hello@biketempe.org>'
	);
	assert.equal(
		extractBareEmailAddress('"3FP: Tempe, AZ" <hello@biketempe.org>'),
		'hello@biketempe.org'
	);

	assert.ok(vite, 'expected Vite SSR server');
	const { render: ssrRender } = await vite.ssrLoadModule('svelte/server');
	const ManageEmailPage = (
		await vite.ssrLoadModule('/src/routes/groups/[slug]/manage/email/+page.svelte')
	).default;

	const longDkimName =
		'verylongdkimselector7f8a9b0c1d2e3f4g5h6i7j8k._domainkey.sub.tempebicycleactiongroup.org';
	const baseEmailData = {
		group: { id: 'group_tbag', slug: 'tbag', name: 'Tempe Bicycle Action Group' },
		emailHistory: [
			{
				id: 'camp_sched_1',
				campaign_name: 'Friday Ride Bulletin',
				subject_template: 'Friday Ride Bulletin',
				body_template: '<h2>Ride Details</h2><p>Roll out at 7pm.</p>',
				status: 'scheduled',
				scheduled_at: '2026-12-10T18:00:00Z',
				audience_filters: {}
			}
		],
		audienceSummary: {
			active: 12,
			past_due: 1,
			cancelled: 0,
			newsletter: 5
		},
		senderDomains: [
			{
				id: 'dom_1',
				domain: 'sub.tempebicycleactiongroup.org',
				from_local_part: 'hello',
				from_name: 'Tempe Bicycle Action Group',
				from_email_address: 'hello@sub.tempebicycleactiongroup.org',
				formatted_from_address:
					'"Tempe Bicycle Action Group" <hello@sub.tempebicycleactiongroup.org>',
				status: 'pending_dns',
				is_default: true,
				dns_records: [
					{
						id: 'dkim-1',
						type: 'CNAME',
						name: longDkimName,
						value: 'verylongdkimselector.dkim.amazonses.com'
					}
				]
			}
		]
	};

	const sendersRendered = ssrRender(ManageEmailPage, {
		props: { data: { ...baseEmailData, initialView: 'senders' } }
	});
	assert.match(sendersRendered.body, new RegExp(longDkimName.replace(/\./g, '\\.')));
	assert.match(sendersRendered.body, /Copy name/);
	assert.match(sendersRendered.body, /Copy value/);

	const campaignsRendered = ssrRender(ManageEmailPage, {
		props: { data: { ...baseEmailData, initialView: 'campaigns' } }
	});
	assert.match(campaignsRendered.body, /Unschedule/);
	assert.match(campaignsRendered.body, /Cancel/);
});

test('Requirement 4, 5, & 7: membership email queue partitions group_update rows, supports unschedule/cancel, parses legacy body_template, and injects pre-</body> member/subscriber footers with POST-gated opt-out', async () => {
	// 1) Fallback hydration of HTML and Markdown body_template when audience_filters.editor is absent
	const htmlBlocks = blocksFromBodyTemplate(
		'<h2>Volunteer Call</h2><p>Join our bike valet crew.</p><p><a href="https://3fp.org/volunteer">Sign up</a></p>'
	);
	assert.equal(
		htmlBlocks.some((b) => b.type === 'heading' && b.text === 'Volunteer Call'),
		true
	);
	assert.equal(
		htmlBlocks.some((b) => b.type === 'text' && b.text === 'Join our bike valet crew.'),
		true
	);
	assert.equal(
		htmlBlocks.some((b) => b.type === 'button' && b.url === 'https://3fp.org/volunteer'),
		true
	);

	const mdBlocks = blocksFromBodyTemplate(
		'## Trail Detour\n\nNorth bank path closed.\n\n[View detour map](https://3fp.org/map)'
	);
	assert.equal(
		mdBlocks.some((b) => b.type === 'heading' && b.text === 'Trail Detour'),
		true
	);
	assert.equal(
		mdBlocks.some((b) => b.type === 'button' && b.text === 'View detour map'),
		true
	);

	// 2) Pre-</body> recipient-specific attribution & unsubscribe links
	const baseHtml = renderCampaignHtml({
		draft: {
			subject: 'Monthly Member Note',
			preheader: 'Updates inside',
			blocks: [{ id: 'p1', type: 'text', text: 'See you on Sunday.' }]
		},
		group: { name: 'Tempe Bicycle Action Group' }
	});

	const memberHtml = injectCampaignRecipientFooter(baseHtml, {
		groupName: 'Tempe Bicycle Action Group',
		recipientReason:
			'You are receiving this email because you are a member of Tempe Bicycle Action Group.',
		unsubscribeUrl: 'https://3fp.org/api/groups/tbag/email/unsubscribe/m_signedtoken'
	});
	const subscriberHtml = injectCampaignRecipientFooter(baseHtml, {
		groupName: 'Tempe Bicycle Action Group',
		recipientReason:
			'You are receiving this email because you subscribed to email updates from Tempe Bicycle Action Group.',
		unsubscribeUrl:
			'https://3fp.org/api/groups/tbag/email/unsubscribe/11111111-2222-4333-8444-555555555555'
	});

	for (const html of [memberHtml, subscriberHtml]) {
		const unsubIdx = html.indexOf('/api/groups/tbag/email/unsubscribe/');
		const bodyCloseIdx = html.toLowerCase().lastIndexOf('</body>');
		const htmlCloseIdx = html.toLowerCase().lastIndexOf('</html>');
		assert.ok(unsubIdx > 0, 'expected unsubscribe link in HTML');
		assert.ok(unsubIdx < bodyCloseIdx, 'unsubscribe link must appear strictly before </body>');
		assert.ok(bodyCloseIdx < htmlCloseIdx, '</body> must precede </html>');
		assert.equal(html.trim().endsWith('</html>'), true, 'no content may trail after </html>');
	}
	assert.match(memberHtml, /member of Tempe Bicycle Action Group/);
	assert.doesNotMatch(memberHtml, /subscribed to email updates from/);
	assert.match(subscriberHtml, /subscribed to email updates from Tempe Bicycle Action Group/);

	// 3) Signed member unsubscribe tokens + POST-gated unsubscribe route + audience opt-out enforcement
	assert.ok(vite, 'expected Vite SSR server');
	const tokenMod = await vite.ssrLoadModule('/src/lib/server/emailUnsubscribeTokens.js');
	const unsubRoute = await vite.ssrLoadModule(
		'/src/routes/api/groups/[slug]/email/unsubscribe/[token]/+server.js'
	);
	const membershipsMod = await vite.ssrLoadModule('/src/lib/server/memberships.js');

	const token = tokenMod.createMemberCampaignUnsubscribeToken({
		groupId: 'group_tbag',
		groupSlug: 'tbag',
		userId: 'user_member_1',
		email: 'member1@example.org'
	});
	assert.ok(token.startsWith('m_'));
	const verified = tokenMod.verifyMemberCampaignUnsubscribeToken(token, {
		expectedGroupSlug: 'tbag'
	});
	assert.equal(verified.valid, true);
	assert.equal(verified.userId, 'user_member_1');
	assert.equal(
		tokenMod.verifyMemberCampaignUnsubscribeToken(`${token}tampered`, {
			expectedGroupSlug: 'tbag'
		}).valid,
		false
	);

	// GET renders a confirmation form without mutating state and sets referrer-policy: no-referrer
	const getConfirmRes = unsubRoute.GET({
		params: { slug: 'tbag', token }
	});
	assert.equal(getConfirmRes.status, 200);
	assert.equal(getConfirmRes.headers.get('referrer-policy'), 'no-referrer');
	const confirmHtml = await getConfirmRes.text();
	assert.match(confirmHtml, /<form method="post">/i);

	const updatedMeta = tokenMod.applyMemberGroupCampaignOptOut({}, 'group_tbag');
	assert.equal(
		tokenMod.isMemberOptedOutOfGroupCampaigns({ metadata: updatedMeta }, 'group_tbag'),
		true
	);
	assert.equal(
		tokenMod.isMemberOptedOutOfGroupCampaigns({ metadata: updatedMeta }, 'group_other'),
		false
	);

	/** @type {Record<string, any>[]} */
	const emailCampaignRows = [
		{
			id: 'camp_sched',
			group_id: 'group_tbag',
			campaign_name: 'Scheduled Member Campaign',
			subject_template: 'Hello Members',
			body_template: baseHtml,
			status: 'scheduled',
			scheduled_at: '2026-12-01T00:00:00Z',
			sent_count: 0,
			failed_count: 0,
			audience_filters: {
				statuses: ['active'],
				subscribers: true
			}
		},
		{
			id: 'camp_group_update',
			group_id: 'group_tbag',
			campaign_name: 'Update: Published News Post',
			subject_template: 'TBAG: Published News Post',
			body_template: '**TBAG** posted an update.',
			status: 'scheduled',
			scheduled_at: '2026-12-01T00:00:00Z',
			sent_count: 0,
			failed_count: 0,
			audience_filters: {
				source: 'group_update',
				group_news_post_id: 'post_1'
			}
		}
	];

	const membershipDbStub = {
		from(table) {
			if (table === 'profiles') {
				return {
					select() {
						return this;
					},
					in() {
						return Promise.resolve({
							data: [
								{
									user_id: 'user_opted_in',
									email: 'optedin@example.org',
									full_name: 'Opted In Rider',
									metadata: {}
								},
								{
									user_id: 'user_opted_out',
									email: 'optedout@example.org',
									full_name: 'Opted Out Rider',
									metadata: updatedMeta
								}
							],
							error: null
						});
					}
				};
			}
			if (table === 'group_membership_tiers') {
				return {
					select() {
						return this;
					},
					in() {
						return Promise.resolve({ data: [{ id: 'tier_1', name: 'Annual' }], error: null });
					}
				};
			}
			if (table === 'group_memberships') {
				return {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					in() {
						return this;
					},
					order() {
						return this;
					},
					limit() {
						return Promise.resolve({
							data: [
								{
									id: 'mem_in',
									group_id: 'group_tbag',
									user_id: 'user_opted_in',
									tier_id: 'tier_1',
									status: 'active'
								},
								{
									id: 'mem_out',
									group_id: 'group_tbag',
									user_id: 'user_opted_out',
									tier_id: 'tier_1',
									status: 'active'
								}
							],
							error: null
						});
					}
				};
			}
			if (table === 'group_email_subscribers') {
				return {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					order() {
						return this;
					},
					limit() {
						return Promise.resolve({
							data: [
								{
									id: 'sub_1',
									email: 'subscriber@example.org',
									first_name: 'Subscriber',
									status: 'subscribed',
									unsubscribe_token: '11111111-2222-4333-8444-555555555555'
								}
							],
							error: null
						});
					}
				};
			}
			if (table === 'group_membership_audit_log') {
				return {
					insert() {
						return Promise.resolve({ error: null });
					}
				};
			}
			if (table === 'group_membership_emails') {
				/** @type {Record<string, any>} */
				const state = { filters: {}, excludeGroupUpdate: false, pendingUpdate: null };
				return {
					select() {
						return this;
					},
					eq(col, val) {
						state.filters[col] = val;
						return this;
					},
					in(col, vals) {
						state.filters[col] = vals;
						return this;
					},
					lte() {
						return this;
					},
					or(expr) {
						if (String(expr).includes('neq.group_update')) {
							state.excludeGroupUpdate = true;
						}
						return this;
					},
					order() {
						return this;
					},
					limit() {
						const rows = emailCampaignRows.filter((row) => {
							if (state.excludeGroupUpdate && row.audience_filters?.source === 'group_update') {
								return false;
							}
							return Object.entries(state.filters).every(([k, v]) =>
								Array.isArray(v) ? v.includes(row[k]) : row[k] === v
							);
						});
						return Promise.resolve({ data: rows, error: null });
					},
					maybeSingle() {
						if (state.pendingUpdate) {
							const row = emailCampaignRows.find((r) =>
								Object.entries(state.filters).every(([k, v]) =>
									Array.isArray(v) ? v.includes(r[k]) : r[k] === v
								)
							);
							if (!row) return Promise.resolve({ data: null, error: null });
							if (state.excludeGroupUpdate && row.audience_filters?.source === 'group_update') {
								return Promise.resolve({ data: null, error: null });
							}
							Object.assign(row, state.pendingUpdate);
							return Promise.resolve({ data: { ...row }, error: null });
						}
						const row =
							emailCampaignRows.find((r) => {
								if (state.excludeGroupUpdate && r.audience_filters?.source === 'group_update') {
									return false;
								}
								return Object.entries(state.filters).every(([k, v]) =>
									Array.isArray(v) ? v.includes(r[k]) : r[k] === v
								);
							}) ?? null;
						return Promise.resolve({ data: row ? { ...row } : null, error: null });
					},
					update(payload) {
						state.pendingUpdate = payload;
						return this;
					}
				};
			}
			if (table === 'group_membership_email_sends') {
				return {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					in() {
						return Promise.resolve({ data: [], error: null });
					},
					update() {
						return this;
					},
					then(resolve, reject) {
						return Promise.resolve({ data: [], error: null }).then(resolve, reject);
					}
				};
			}
			throw new Error(`Unexpected table ${table}`);
		}
	};

	const managerAuth = {
		ok: true,
		userId: 'owner_1',
		group: { id: 'group_tbag', slug: 'tbag', name: 'Tempe Bicycle Action Group' },
		serviceSupabase: membershipDbStub
	};

	// Queue history excludes source = 'group_update'
	const history = await membershipsMod.listMembershipEmailHistory({
		groupSlug: 'tbag',
		authOverride: managerAuth
	});
	assert.equal(history.ok, true);
	assert.equal(history.data.length, 1);
	assert.equal(history.data[0].id, 'camp_sched');

	// recoverStaleEmailCampaignClaims also partitions away from source = 'group_update'
	/** @type {string[]} */
	const staleOrFilters = [];
	await recoverStaleEmailCampaignClaims({
		serviceSupabase: {
			from() {
				return {
					update() {
						return this;
					},
					eq() {
						return this;
					},
					lt() {
						return this;
					},
					or(filter) {
						staleOrFilters.push(filter);
						return this;
					},
					select() {
						return Promise.resolve({ data: [], error: null });
					}
				};
			}
		},
		now: new Date()
	});
	assert.equal(
		staleOrFilters.some((f) => f.includes('neq.group_update')),
		true
	);

	// Audience resolution honors member opt-out while keeping opted-in members & active subscribers
	const recipients = await membershipsMod.resolveEmailAudience({
		serviceSupabase: membershipDbStub,
		groupId: 'group_tbag',
		audienceFilters: { statuses: ['active'], subscribers: true }
	});
	assert.deepEqual(recipients.map((r) => r.email).sort(), [
		'optedin@example.org',
		'subscriber@example.org'
	]);

	// Unschedule (scheduled -> draft) and Cancel (draft/scheduled -> cancelled)
	const unscheduled = await membershipsMod.unscheduleMembershipEmailCampaign({
		groupSlug: 'tbag',
		emailId: 'camp_sched',
		authOverride: managerAuth
	});
	assert.equal(unscheduled.ok, true);
	assert.equal(unscheduled.data.status, 'draft');
	assert.equal(unscheduled.data.scheduled_at, null);

	// Rejects group_update rows in membership campaign unschedule/cancel
	const rejectedGroupUpdate = await membershipsMod.cancelMembershipEmailCampaign({
		groupSlug: 'tbag',
		emailId: 'camp_group_update',
		authOverride: managerAuth
	});
	assert.equal(rejectedGroupUpdate.ok, false);
	assert.equal(rejectedGroupUpdate.status, 404);

	const cancelled = await membershipsMod.cancelMembershipEmailCampaign({
		groupSlug: 'tbag',
		emailId: 'camp_sched',
		authOverride: managerAuth
	});
	assert.equal(cancelled.ok, true);
	assert.equal(cancelled.data.status, 'cancelled');
});

test('Requirement 6 & 8: membership-emails cron verifies private.cron_secrets and /api/v1/email enforces word-bounded, deduplicated limits while allowing authenticated internal group-update sends', async () => {
	assert.ok(vite, 'expected Vite SSR server');

	const cronRoute = await vite.ssrLoadModule('/src/routes/api/cron/membership-emails/+server.js');
	const unauthorizedRes = await cronRoute.POST({
		request: new Request('https://3fp.org/api/cron/membership-emails', {
			method: 'POST',
			headers: { 'x-cron-secret': 'invalid-secret' }
		}),
		url: new URL('https://3fp.org/api/cron/membership-emails'),
		fetch: globalThis.fetch
	});
	assert.equal(unauthorizedRes.status, 401);
	assert.equal(unauthorizedRes.headers.get('cache-control'), 'no-store');

	// /api/v1/email content filter & internal group-update bypass
	const emailApiMod = await vite.ssrLoadModule('/src/routes/api/v1/email/+server.ts');

	// Word-boundary check: legitimate words containing suspicious substrings ("begun", "burgundy", "cryptographic") are NOT flagged
	const cleanIssues = emailApiMod._detectContentIssues(
		'Registration Has Begun',
		'Registration has begun for our burgundy jersey ride and cryptographic Ride Tag check.',
		'<p>Registration has begun for our burgundy jersey ride and cryptographic Ride Tag check.</p>'
	);
	assert.deepEqual(cleanIssues, []);

	// Whole-word policy violation IS still flagged
	const policyIssues = emailApiMod._detectContentIssues(
		'Casino Promo',
		'Join our online casino and buy viagra today',
		'<p>Join our online casino and buy viagra today</p>'
	);
	assert.equal(
		policyIssues.some((msg) => /gambling language is not permitted/i.test(msg)),
		true
	);
	assert.equal(
		policyIssues.some((msg) => /pharmaceutical solicitation terms are not permitted/i.test(msg)),
		true
	);

	// Deduplication: 4,000-char plain text + matching 4,500-char HTML + 6 shared links is NOT double-counted as 8,500 chars / 12 links
	const sharedLinksText = Array.from(
		{ length: 6 },
		(_, idx) => `https://3fp.org/link-${idx + 1}`
	).join(' ');
	const paddedText = `${sharedLinksText} ${'cycling '.repeat(480)}`;
	const paddedHtml = `<p>${Array.from(
		{ length: 6 },
		(_, idx) => `<a href="https://3fp.org/link-${idx + 1}">Link ${idx + 1}</a>`
	).join(' ')} ${'cycling '.repeat(480)}</p>`;
	assert.ok(paddedText.length > 3500 && paddedText.length < 5000);
	assert.ok(paddedText.length + paddedHtml.length > 7500);
	assert.deepEqual(
		emailApiMod._detectContentIssues('Weekly Ride Digest', paddedText, paddedHtml, {
			explicitTextBody: paddedText,
			sanitizedHtmlBeforeAutoLinks: paddedHtml
		}),
		[]
	);

	// Public abuse limits remain strictly active (> 5,000 chars or > 9 links rejected for non-internal requests, even if spoofing context='group-update')
	const long27kMarkdownBody = `Community update: ${'Tempe bike lane progress report. '.repeat(850)} ${Array.from(
		{ length: 14 },
		(_, idx) => `https://3fp.org/update-${idx + 1}`
	).join(' ')}`;
	assert.ok(long27kMarkdownBody.length > 27000);

	const publicValidation = emailApiMod._validateRequestPayload(
		{
			to: 'member@example.org',
			subject: 'Spoofed Large Group Update',
			text: long27kMarkdownBody,
			html: `<p>${long27kMarkdownBody}</p>`,
			tags: [{ Name: 'context', Value: 'group-update' }]
		},
		{ skipPublicCaps: false }
	);
	assert.equal(
		publicValidation.errors.some((e) => /too long/i.test(e)),
		true
	);
	assert.equal(
		publicValidation.errors.some((e) => /fewer links/i.test(e)),
		true
	);

	// Unauthenticated POST spoofing context='group-update' is rejected before reaching SES
	const spoofedPublicRes = await emailApiMod.POST({
		request: new Request('https://3fp.org/api/v1/email', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				to: 'member@example.org',
				subject: 'Spoofed Large Group Update',
				text: long27kMarkdownBody,
				html: `<p>${long27kMarkdownBody}</p>`,
				tags: [{ Name: 'context', Value: 'group-update' }]
			})
		}),
		getClientAddress: () => '203.0.113.42',
		cookies: { get: () => undefined }
	});
	assert.ok([401, 403, 413, 422].includes(spoofedPublicRes.status));

	// Authenticated internal group-update validation passes 27,000-char body and 14 links cleanly
	const internalGroupUpdateValidation = emailApiMod._validateRequestPayload(
		{
			to: 'member@example.org',
			subject: 'Tempe Bicycle Action Group: Long Annual Recap',
			text: long27kMarkdownBody,
			html: `<p>${long27kMarkdownBody}</p>`,
			tags: [{ Name: 'context', Value: 'group-update' }]
		},
		{ skipPublicCaps: true }
	);
	assert.deepEqual(internalGroupUpdateValidation.errors, []);
});

test('Requirement 9: group updates resolve scoped contact_email with 42703 fallback, keep Live badge on zero-recipient publish, and render delivery counts', async () => {
	// 1) Scoped contact_email overrides global profile.email (and works when profile.email is null)
	const scopedDb = {
		from(table) {
			if (table === 'group_memberships') {
				return {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					in() {
						return this;
					},
					gt() {
						return this;
					},
					order() {
						return this;
					},
					limit() {
						return Promise.resolve({
							data: [
								{
									id: 'mem_scoped_override',
									user_id: 'u_1',
									status: 'active',
									started_at: '2026-01-01T00:00:00Z',
									ends_at: null,
									contact_email: 'club-alias@example.org',
									contact_full_name: 'Scoped Alias Name'
								},
								{
									id: 'mem_scoped_only',
									user_id: 'u_2',
									status: 'active',
									started_at: '2026-01-02T00:00:00Z',
									ends_at: null,
									contact_email: 'no-global-email@example.org',
									contact_full_name: 'Scoped Only Member'
								}
							],
							error: null
						});
					}
				};
			}
			if (table === 'profiles') {
				return {
					select() {
						return this;
					},
					in() {
						return this;
					},
					gt() {
						return this;
					},
					order() {
						return this;
					},
					limit() {
						return Promise.resolve({
							data: [
								{ user_id: 'u_1', email: 'global-u1@example.org', full_name: 'Global Name' },
								{ user_id: 'u_2', email: null, full_name: null }
							],
							error: null
						});
					}
				};
			}
			throw new Error(`Unexpected table ${table}`);
		}
	};

	const recipients = await listGroupUpdateEmailRecipients(scopedDb, 'group_tbag', {
		statuses: ['active']
	});
	assert.deepEqual(recipients, [
		{
			membership_id: 'mem_scoped_only',
			recipient_user_id: 'u_2',
			recipient_email: 'no-global-email@example.org',
			recipient_name: 'Scoped Only Member'
		},
		{
			membership_id: 'mem_scoped_override',
			recipient_user_id: 'u_1',
			recipient_email: 'club-alias@example.org',
			recipient_name: 'Scoped Alias Name'
		}
	]);

	// 2) PostgreSQL 42703 fallback when scoped contact columns do not exist yet
	let selectCalls = 0;
	const legacyMembershipDb = {
		from(table) {
			if (table === 'group_memberships') {
				let cols = '';
				return {
					select(selected) {
						cols = String(selected || '');
						selectCalls += 1;
						return this;
					},
					eq() {
						return this;
					},
					in() {
						return this;
					},
					gt() {
						return this;
					},
					order() {
						return this;
					},
					limit() {
						if (cols.includes('contact_email')) {
							return Promise.resolve({
								data: null,
								error: {
									code: '42703',
									message: 'column group_memberships.contact_email does not exist'
								}
							});
						}
						return Promise.resolve({
							data: [
								{
									id: 'mem_legacy',
									user_id: 'u_legacy',
									status: 'active',
									started_at: '2026-01-01T00:00:00Z',
									ends_at: null
								}
							],
							error: null
						});
					}
				};
			}
			if (table === 'profiles') {
				return {
					select() {
						return this;
					},
					in() {
						return this;
					},
					gt() {
						return this;
					},
					order() {
						return this;
					},
					limit() {
						return Promise.resolve({
							data: [
								{ user_id: 'u_legacy', email: 'legacy@example.org', full_name: 'Legacy Rider' }
							],
							error: null
						});
					}
				};
			}
			throw new Error(`Unexpected table ${table}`);
		}
	};
	const legacyRecipients = await listGroupUpdateEmailRecipients(legacyMembershipDb, 'group_tbag');
	assert.equal(selectCalls, 2);
	assert.equal(legacyRecipients.length, 1);
	assert.equal(legacyRecipients[0].recipient_email, 'legacy@example.org');

	// 3) Per-post delivery summary aggregation
	const summaryDb = {
		from(table) {
			if (table === 'group_membership_emails') {
				return {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					contains() {
						return this;
					},
					order() {
						return Promise.resolve({
							data: [
								{
									id: 'batch_1',
									status: 'sending',
									sent_count: 3,
									failed_count: 1,
									audience_filters: {
										source: 'group_update',
										queue_state: 'ready',
										group_news_post_id: 'post_live_1'
									}
								}
							],
							error: null
						});
					}
				};
			}
			if (table === 'group_membership_email_sends') {
				return {
					select() {
						return this;
					},
					in() {
						return Promise.resolve({
							data: [
								{ email_id: 'batch_1', send_state: 'pending' },
								{ email_id: 'batch_1', send_state: 'pending' },
								{ email_id: 'batch_1', send_state: 'sent' },
								{ email_id: 'batch_1', send_state: 'sent' },
								{ email_id: 'batch_1', send_state: 'sent' },
								{ email_id: 'batch_1', send_state: 'failed' }
							],
							error: null
						});
					}
				};
			}
			throw new Error(`Unexpected table ${table}`);
		}
	};
	const deliverySummaries = await listGroupUpdateDeliverySummaries(summaryDb, 'group_tbag', [
		'post_live_1'
	]);
	assert.deepEqual(deliverySummaries.post_live_1, {
		queued: 2,
		sent: 3,
		failed: 1,
		skipped: 0,
		batchCount: 1,
		lastStatus: 'sending'
	});

	// 4) SSR render manage/news/+page.svelte when an existing draft post was just published with 0 recipients (fail(400) with post.is_published=true)
	assert.ok(vite, 'expected Vite SSR server');
	const { render: ssrRender } = await vite.ssrLoadModule('svelte/server');
	const ManageNewsPage = (
		await vite.ssrLoadModule('/src/routes/groups/[slug]/manage/news/+page.svelte')
	).default;

	const zeroRecipientHtml = ssrRender(ManageNewsPage, {
		props: {
			data: {
				group: { id: 'group_tbag', slug: 'tbag', name: 'Tempe Bicycle Action Group' },
				posts: [
					{
						id: 'post_zero_recips',
						slug: 'spring-kickoff',
						title: 'Spring Kickoff',
						summary: 'Kickoff summary.',
						body_markdown: 'Kickoff body.',
						is_private: false,
						published_at: null,
						is_published: false,
						preview_text: 'Kickoff summary.',
						delivery_summary: {
							queued: 2,
							sent: 5,
							failed: 1,
							skipped: 0,
							batchCount: 1,
							lastStatus: 'sending'
						}
					}
				],
				deliveryByPostId: {},
				memberEmailCount: 0,
				memberEmailCountsByStatus: { active: 0, past_due: 0, cancelled: 0 },
				emailAudienceStatusOptions: ['active', 'past_due', 'cancelled'],
				selectedPost: null,
				selectedSlug: 'spring-kickoff',
				initialValues: {
					postId: 'post_zero_recips',
					title: 'Spring Kickoff',
					slug: 'spring-kickoff',
					summary: 'Kickoff summary.',
					bodyMarkdown: 'Kickoff body.',
					isPrivate: false,
					emailAudienceStatuses: ['active']
				}
			},
			form: {
				error:
					'This update was published, but there are no matching members with email addresses to send to.',
				editingSlug: 'spring-kickoff',
				emailMembers: true,
				emailAudienceStatuses: ['active'],
				post: {
					id: 'post_zero_recips',
					slug: 'spring-kickoff',
					title: 'Spring Kickoff',
					summary: 'Kickoff summary.',
					body_markdown: 'Kickoff body.',
					is_private: false,
					published_at: '2026-12-05T12:00:00Z',
					is_published: true,
					preview_text: 'Kickoff summary.'
				},
				values: {
					postId: 'post_zero_recips',
					title: 'Spring Kickoff',
					slug: 'spring-kickoff',
					summary: 'Kickoff summary.',
					bodyMarkdown: 'Kickoff body.',
					isPrivate: false,
					emailAudienceStatuses: ['active']
				}
			}
		}
	});

	assert.match(zeroRecipientHtml.body, /status-tag live[^>]*>\s*Live\s*<\/span>/);
	assert.match(zeroRecipientHtml.body, /post-status live[^>]*>\s*Live\s*<\/span>/);
	assert.match(zeroRecipientHtml.body, /Queued 2/);
	assert.match(zeroRecipientHtml.body, /Sent 5/);
	assert.match(zeroRecipientHtml.body, /Failed 1/);
});

test('Requirement 10, 11, & 12: active members and group admins read private updates while microsites enforce is_private=false, punctuated/body search works, and microsite empty search renders Clear search', async () => {
	/**
	 * @param {{ isSiteAdmin?: boolean, roles?: string[], memberships?: Array<Record<string, any>> }} [options]
	 */
	function makeViewerClient({ isSiteAdmin = false, roles = [], memberships = [] } = {}) {
		return {
			from(table) {
				if (table === 'profiles') {
					return {
						select() {
							return this;
						},
						eq() {
							return this;
						},
						maybeSingle() {
							return Promise.resolve({ data: { admin: isSiteAdmin }, error: null });
						}
					};
				}
				if (table === 'group_members') {
					return {
						select() {
							return this;
						},
						eq() {
							return this;
						},
						in() {
							return Promise.resolve({
								data: roles.map((role) => ({ role })),
								error: null
							});
						}
					};
				}
				if (table === 'group_memberships') {
					return {
						select() {
							return this;
						},
						eq() {
							return this;
						},
						then(resolve, reject) {
							return Promise.resolve({ data: memberships, error: null }).then(resolve, reject);
						}
					};
				}
				throw new Error(`Unexpected table ${table}`);
			}
		};
	}

	assert.equal(await canViewerReadPrivateGroupNews(makeViewerClient({}), 'g1', 'u_anon'), false);
	assert.equal(
		await canViewerReadPrivateGroupNews(
			makeViewerClient({
				memberships: [{ id: 'm_exp', status: 'active', ends_at: '2020-01-01T00:00:00Z' }]
			}),
			'g1',
			'u_expired'
		),
		false
	);
	assert.equal(
		await canViewerReadPrivateGroupNews(
			makeViewerClient({
				memberships: [{ id: 'm_act', status: 'active', ends_at: '2099-01-01T00:00:00Z' }]
			}),
			'g1',
			'u_active_member'
		),
		true
	);
	assert.equal(
		await canViewerReadPrivateGroupNews(
			makeViewerClient({ roles: ['admin'] }),
			'g1',
			'u_group_admin'
		),
		true
	);

	/** @type {{ eqPrivateFalse: boolean }[]} */
	const archiveLog = [];
	const archiveClient = {
		from(table) {
			if (table === 'public_profiles') {
				return {
					select() {
						return this;
					},
					in() {
						return Promise.resolve({ data: [], error: null });
					}
				};
			}
			const entry = { eqPrivateFalse: false };
			archiveLog.push(entry);
			return {
				select() {
					return this;
				},
				eq(col, val) {
					if (col === 'is_private' && val === false) entry.eqPrivateFalse = true;
					return this;
				},
				not() {
					return this;
				},
				order() {
					return this;
				},
				range() {
					return this;
				},
				or() {
					return this;
				},
				maybeSingle() {
					const row = {
						id: 'priv_1',
						group_id: 'g1',
						title: 'Private Ride Notes',
						slug: 'private-ride-notes',
						summary: 'Members only.',
						body_markdown: 'Secret route link.',
						is_private: true,
						published_at: '2026-12-01T12:00:00Z',
						created_at: '2026-12-01T12:00:00Z'
					};
					return Promise.resolve({
						data: entry.eqPrivateFalse ? null : row,
						error: null
					});
				},
				then(resolve, reject) {
					const rows = [
						{
							id: 'pub_1',
							group_id: 'g1',
							title: 'Public Ride',
							slug: 'public-ride',
							summary: 'Everyone welcome.',
							is_private: false,
							published_at: '2026-12-02T12:00:00Z',
							created_at: '2026-12-02T12:00:00Z'
						},
						...(entry.eqPrivateFalse
							? []
							: [
									{
										id: 'priv_1',
										group_id: 'g1',
										title: 'Private Ride Notes',
										slug: 'private-ride-notes',
										summary: 'Members only.',
										is_private: true,
										published_at: '2026-12-01T12:00:00Z',
										created_at: '2026-12-01T12:00:00Z'
									}
								])
					];
					return Promise.resolve({ data: rows, count: rows.length, error: null }).then(
						resolve,
						reject
					);
				}
			};
		}
	};

	const defaultArchive = await loadGroupNewsArchive(archiveClient, 'g1', {
		openSlug: 'private-ride-notes'
	});
	assert.equal(defaultArchive.posts.length, 1);
	assert.equal(defaultArchive.openPost, null);

	const memberArchive = await loadGroupNewsArchive(archiveClient, 'g1', {
		includePrivate: true,
		openSlug: 'private-ride-notes'
	});
	assert.equal(memberArchive.posts.length, 2);
	assert.equal(memberArchive.posts[1].is_private, true);
	assert.equal(memberArchive.openPost?.slug, 'private-ride-notes');

	const nonMemberOpen = await getGroupNewsPostBySlug(archiveClient, 'g1', 'private-ride-notes');
	assert.equal(nonMemberOpen, null);
	const memberSummaries = await listPublishedGroupNewsSummaries(archiveClient, 'g1', {
		includePrivate: true
	});
	assert.equal(memberSummaries.posts.length, 2);

	// Punctuated & body_markdown search (?q=Here%27s and hyphenated terms)
	assert.equal(normalizeGroupNewsSearch("  Here's   the bike-valet! "), "Here's the bike-valet");
	assert.equal(normalizeGroupNewsSearch('Here’s'), "Here's");
	assert.deepEqual(tokenizeGroupNewsSearch("Here's bike-valet"), ["Here's", 'bike-valet']);

	/** @type {string[]} */
	const capturedOrFilters = [];
	applyGroupNewsSearchFilter(
		{
			or(filter) {
				capturedOrFilters.push(filter);
				return this;
			}
		},
		"Here's detour"
	);
	assert.equal(capturedOrFilters.length, 2);
	assert.match(capturedOrFilters[0], /title\.ilike\.%Here's%/);
	assert.match(capturedOrFilters[0], /body_markdown\.ilike\.%Here's%/);
	assert.match(capturedOrFilters[0], /title\.ilike\.%Here\u2019s%/);
	assert.equal(
		capturedOrFilters[1],
		'title.ilike.%detour%,summary.ilike.%detour%,slug.ilike.%detour%,body_markdown.ilike.%detour%'
	);

	/** @type {string[]} */
	const publicOrFilters = [];
	await listPublicGroupNewsSummaries(
		{
			from(table) {
				return {
					select() {
						return this;
					},
					eq() {
						return this;
					},
					not() {
						return this;
					},
					order() {
						return this;
					},
					range() {
						return this;
					},
					or(filter) {
						publicOrFilters.push(filter);
						return this;
					},
					maybeSingle() {
						return Promise.resolve({
							data: table === 'groups' ? { id: 'g1', is_published: true } : null,
							error: null
						});
					},
					then(resolve, reject) {
						return Promise.resolve({ data: [], count: 0, error: null }).then(resolve, reject);
					}
				};
			}
		},
		'g1',
		{ search: "Here's" }
	);
	assert.equal(publicOrFilters.length, 1);
	assert.match(publicOrFilters[0], /body_markdown\.ilike\.%Here's%/);

	// Microsite updates page passes showEmptySearchReset={true} and renders "No matching updates" + "Clear search"
	assert.ok(vite, 'expected Vite SSR server');
	const { render: ssrRender } = await vite.ssrLoadModule('svelte/server');
	const MicrositeUpdatesPage = (
		await vite.ssrLoadModule('/src/routes/[siteSlug]/updates/+page.svelte')
	).default;

	const emptySearchRender = ssrRender(MicrositeUpdatesPage, {
		props: {
			data: {
				site: {
					siteConfig: {
						site_title: 'Tempe Bicycle Action Group',
						site_variant: 'tbag'
					}
				},
				posts: [],
				openPost: null,
				initialOpenSlug: '',
				page: 1,
				pageSize: 24,
				totalCount: 0,
				search: "Here's nonexistent"
			}
		}
	});
	assert.match(emptySearchRender.body, /No matching updates/);
	assert.match(emptySearchRender.body, /Clear search/);
});
