import crypto from 'node:crypto';
import dnsPromises from 'node:dns/promises';
import * as env from '$app/env/private';
import { PUBLIC_URL_BASE } from '$app/env/public';
import { wrapHtmlWithBranding, wrapTextWithBranding } from '#lib/email/branding';
import {
	buildDomainVerificationRecordName,
	buildDomainVerificationRecordValue,
	domainMatchesManagedZone,
	extractBareEmailAddress,
	formatRfc5322FromAddress,
	isReservedEmailSenderDomain,
	isValidEmailSenderDomain,
	matchesDomainVerificationTxtRecords,
	normalizeRfc5322OrBareFromAddress,
	resolveSenderSelection
} from '#lib/server/emailDomainRules';
import { buildListUnsubscribeHeaders } from '#lib/server/groupEmailUnsubscribe';
import { resolveVerifiedSession } from '#lib/server/session';
import { selectAwsSesCredentials } from '#lib/server/awsSesCredentials.js';
import {
	createRequestSupabaseClient,
	createServiceSupabaseClient
} from '#lib/server/supabaseClient';
import { upsertDnsRecordsForVercelDomain } from '#lib/server/vercelDomains';
import {
	CreateEmailIdentityCommand,
	GetEmailIdentityCommand,
	PutEmailIdentityMailFromAttributesCommand,
	SESv2Client,
	SendEmailCommand
} from '@aws-sdk/client-sesv2';

const MANAGER_ROLES = ['owner', 'admin'];
const AWS_CREDENTIALS = selectAwsSesCredentials(env);
const DNS_LOOKUP_TIMEOUT_MS = 5000;

let cachedSesV2Client = null;

function isUniqueDomainViolationError(error) {
	const code = cleanText(error?.code, 32);
	const message = cleanText(error?.message || error?.details, 400);
	return (
		code === '23505' &&
		/group_email_sending_domains_domain_lower_uidx|group_email_sending_domains.*domain/i.test(
			message
		)
	);
}

function isClientInputDbError(error) {
	const code = cleanText(error?.code, 32);
	return code === '22023' || code === '22P02';
}

function generateVerificationToken() {
	return crypto.randomBytes(16).toString('hex');
}

function cleanText(value, maxLength = 0) {
	if (value === null || value === undefined) return '';
	const trimmed = String(value).trim();
	return maxLength > 0 ? trimmed.slice(0, maxLength) : trimmed;
}

function cleanNullableText(value, maxLength = 0) {
	const cleaned = cleanText(value, maxLength);
	return cleaned || null;
}

function cleanLower(value, maxLength = 0) {
	return cleanText(value, maxLength).toLowerCase();
}

function normalizeDomain(value) {
	return cleanLower(value, 255)
		.replace(/^https?:\/\//, '')
		.replace(/\/.*$/, '')
		.replace(/\.+$/, '');
}

function normalizeSubdomain(value) {
	return cleanLower(value, 255).replace(/\.+$/, '');
}

function normalizeEmail(value) {
	const cleaned = cleanLower(value, 320);
	if (!cleaned) return '';
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned) ? cleaned : '';
}

function normalizeBoolean(value, fallback = false) {
	if (typeof value === 'boolean') return value;
	if (value === 'true' || value === '1' || value === 1) return true;
	if (value === 'false' || value === '0' || value === 0) return false;
	return fallback;
}

function nowIso() {
	return new Date().toISOString();
}

function resolveAwsRegion() {
	return env.AWS_SES_REGION || env.AWS_REGION || null;
}

function requireAwsCredentials() {
	const region = resolveAwsRegion();
	if (!region) {
		throw new Error('AWS_SES_REGION or AWS_REGION is not configured.');
	}
	if (!AWS_CREDENTIALS) {
		throw new Error('AWS credentials are not configured for SES automation.');
	}
	return {
		region,
		credentials: {
			accessKeyId: AWS_CREDENTIALS.accessKeyId,
			secretAccessKey: AWS_CREDENTIALS.secretAccessKey,
			sessionToken: AWS_CREDENTIALS.sessionToken || undefined
		}
	};
}

function ensureSesV2Client() {
	if (cachedSesV2Client) return cachedSesV2Client;
	const { region, credentials } = requireAwsCredentials();
	cachedSesV2Client = new SESv2Client({ region, credentials });
	return cachedSesV2Client;
}

/**
 * @returns {Promise<
 *   | { ok: false, status: number, error: string }
 *   | { ok: true, group: any, userId: string, supabase: any, serviceSupabase: any }
 * >}
 */
export async function requireGroupEmailManager(cookies, groupSlug) {
	const { accessToken, user } = await resolveVerifiedSession(cookies);
	if (!user?.id) {
		return { ok: false, status: 401, error: 'Authentication required.' };
	}

	const supabase = createRequestSupabaseClient(accessToken);
	const serviceSupabase = createServiceSupabaseClient();
	if (!serviceSupabase) {
		return { ok: false, status: 500, error: 'Service database client is not configured.' };
	}

	const { data: group, error: groupError } = await supabase
		.from('groups')
		.select('*')
		.eq('slug', groupSlug)
		.maybeSingle();
	if (groupError) return { ok: false, status: 400, error: groupError.message };
	if (!group) return { ok: false, status: 404, error: 'Group not found.' };

	const [{ data: profile }, { data: memberRows, error: memberError }] = await Promise.all([
		supabase.from('profiles').select('admin').eq('user_id', user.id).maybeSingle(),
		supabase
			.from('group_members')
			.select('role')
			.eq('group_id', group.id)
			.eq('user_id', user.id)
			.in('role', MANAGER_ROLES)
	]);
	if (memberError) return { ok: false, status: 400, error: memberError.message };

	const isAdmin = Boolean(profile?.admin);
	const isManager = Array.isArray(memberRows) && memberRows.length > 0;
	if (!isAdmin && !isManager) {
		return { ok: false, status: 403, error: 'You do not have permission to manage email.' };
	}

	return {
		ok: true,
		group,
		userId: user.id,
		supabase,
		serviceSupabase
	};
}

function buildFromAddress(domainRow) {
	const local = cleanText(domainRow?.from_local_part || 'hello', 64) || 'hello';
	return `${local}@${domainRow.domain}`;
}

function buildFormattedFromAddress(domainRow) {
	const bareEmail = buildFromAddress(domainRow);
	return formatRfc5322FromAddress(domainRow?.from_name, bareEmail) || bareEmail;
}

function decorateDomainRow(domainRow) {
	const bareEmail = buildFromAddress(domainRow);
	return {
		...domainRow,
		from_email_address: bareEmail,
		formatted_from_address: formatRfc5322FromAddress(domainRow?.from_name, bareEmail) || bareEmail
	};
}

/**
 * @param {string} domain
 * @param {string} verificationToken
 * @param {{ resolveTxt?: (hostname: string) => Promise<Array<string[] | string>> }} [options]
 */
export async function verifyDomainOwnershipTxt(
	domain,
	verificationToken,
	{ resolveTxt = dnsPromises.resolveTxt } = {}
) {
	const recordName = buildDomainVerificationRecordName(domain);
	const expectedValue = buildDomainVerificationRecordValue(verificationToken);
	if (!recordName || !expectedValue) {
		return {
			verified: false,
			recordName,
			expectedValue,
			error: 'Missing domain ownership verification token.'
		};
	}

	/** @type {ReturnType<typeof setTimeout> | null} */
	let timeoutId = null;
	try {
		const lookupPromise = Promise.resolve(resolveTxt(recordName));
		const timeoutPromise = new Promise((_, reject) => {
			timeoutId = setTimeout(() => {
				const err = /** @type {Error & { code?: string }} */ (
					new Error('DNS TXT lookup timed out.')
				);
				err.code = 'ETIMEOUT';
				reject(err);
			}, DNS_LOOKUP_TIMEOUT_MS);
		});
		const txtRecords = /** @type {Array<string[] | string>} */ (
			await Promise.race([lookupPromise, timeoutPromise])
		);
		const verified = matchesDomainVerificationTxtRecords(txtRecords, verificationToken);
		return {
			verified,
			recordName,
			expectedValue,
			error: verified ? null : `Publish the ${recordName} TXT record to prove domain ownership.`
		};
	} catch (error) {
		const code = cleanText(/** @type {any} */ (error)?.code, 32);
		const isMissingRecord =
			code === 'ENOTFOUND' || code === 'ENODATA' || code === 'ENOTIMP' || code === 'ESERVFAIL';
		return {
			verified: false,
			recordName,
			expectedValue,
			error: isMissingRecord
				? `Publish the ${recordName} TXT record to prove domain ownership.`
				: cleanText(/** @type {any} */ (error)?.message, 240) ||
					'Unable to verify domain ownership TXT record.'
		};
	} finally {
		if (timeoutId !== null) clearTimeout(timeoutId);
	}
}

function deriveDomainStatus(identity, { ownershipVerified = false } = {}) {
	if (!ownershipVerified) return 'pending_dns';
	const verified = identity?.VerifiedForSendingStatus === true;
	const dkimStatus = cleanLower(identity?.DkimAttributes?.Status || '', 32);
	const mailFromStatus = cleanLower(identity?.MailFromAttributes?.MailFromDomainStatus || '', 32);

	if (verified && (!mailFromStatus || mailFromStatus === 'success')) return 'verified';
	if (dkimStatus === 'failed' || mailFromStatus === 'failed') return 'failed';
	if (verified) return 'pending_verification';
	return 'pending_dns';
}

function buildIdentityDnsRecords({ domain, mailFromSubdomain, identity, verificationToken }) {
	const region = resolveAwsRegion();
	const records = [];
	const normalizedToken = cleanText(verificationToken, 128);
	if (normalizedToken) {
		records.push({
			id: `ownership-txt-${domain}`,
			type: 'TXT',
			name: buildDomainVerificationRecordName(domain),
			value: buildDomainVerificationRecordValue(normalizedToken),
			ttl: 300,
			required: true,
			purpose: '3 Feet Please domain ownership verification'
		});
	}

	const tokens = Array.isArray(identity?.DkimAttributes?.Tokens)
		? identity.DkimAttributes.Tokens
		: [];

	for (const token of tokens) {
		const cleaned = cleanText(token, 255);
		if (!cleaned) continue;
		records.push({
			id: `dkim-${cleaned}`,
			type: 'CNAME',
			name: `${cleaned}._domainkey.${domain}`,
			value: `${cleaned}.dkim.amazonses.com`,
			ttl: 300,
			required: true,
			purpose: 'Easy DKIM signing and SES domain verification'
		});
	}

	if (mailFromSubdomain && region) {
		records.push({
			id: `mailfrom-mx-${mailFromSubdomain}`,
			type: 'MX',
			name: mailFromSubdomain,
			value: `10 feedback-smtp.${region}.amazonses.com`,
			ttl: 300,
			required: true,
			purpose: 'Custom MAIL FROM bounce handling'
		});
		records.push({
			id: `mailfrom-txt-${mailFromSubdomain}`,
			type: 'TXT',
			name: mailFromSubdomain,
			value: 'v=spf1 include:amazonses.com -all',
			ttl: 300,
			required: true,
			purpose: 'SPF alignment for the custom MAIL FROM subdomain'
		});
	}

	records.push({
		id: `dmarc-${domain}`,
		type: 'TXT',
		name: `_dmarc.${domain}`,
		value: 'v=DMARC1; p=none; adkim=s; aspf=s; pct=100',
		ttl: 300,
		required: false,
		purpose: 'Recommended DMARC policy to improve deliverability'
	});

	return records;
}

/**
 * @param {{
 *   domain: string,
 *   mailFromSubdomain?: string | null,
 *   verificationToken: string,
 *   ownershipVerified: boolean,
 *   sesClient?: { send: (command: any) => Promise<any> } | null
 * }} options
 */
async function syncAwsSenderIdentity({
	domain,
	mailFromSubdomain,
	verificationToken,
	ownershipVerified,
	sesClient = null
}) {
	const ses = sesClient || ensureSesV2Client();
	const normalizedDomain = normalizeDomain(domain);
	const normalizedMailFrom = normalizeSubdomain(mailFromSubdomain || `mail.${normalizedDomain}`);

	let identityAlreadyExisted = false;
	try {
		await ses.send(new CreateEmailIdentityCommand({ EmailIdentity: normalizedDomain }));
	} catch (error) {
		const message = cleanText(
			/** @type {any} */ (error)?.name ||
				/** @type {any} */ (error)?.Code ||
				/** @type {any} */ (error)?.message,
			120
		);
		if (!/AlreadyExists/i.test(message)) throw error;
		identityAlreadyExisted = true;
	}

	if (ownershipVerified) {
		await ses.send(
			new PutEmailIdentityMailFromAttributesCommand({
				EmailIdentity: normalizedDomain,
				MailFromDomain: normalizedMailFrom,
				BehaviorOnMxFailure: 'USE_DEFAULT_VALUE'
			})
		);
	}

	const identity = await ses.send(
		new GetEmailIdentityCommand({
			EmailIdentity: normalizedDomain
		})
	);

	return {
		identity,
		identityAlreadyExisted,
		ownershipVerified: Boolean(ownershipVerified),
		dnsRecords: buildIdentityDnsRecords({
			domain: normalizedDomain,
			mailFromSubdomain: normalizedMailFrom,
			identity,
			verificationToken
		})
	};
}

function serializeIdentity(identity) {
	return {
		verifiedForSendingStatus: identity?.VerifiedForSendingStatus === true,
		dkimStatus: cleanNullableText(identity?.DkimAttributes?.Status, 60),
		dkimTokens: Array.isArray(identity?.DkimAttributes?.Tokens)
			? identity.DkimAttributes.Tokens
			: [],
		mailFromDomain: cleanNullableText(identity?.MailFromAttributes?.MailFromDomain, 255),
		mailFromStatus: cleanNullableText(identity?.MailFromAttributes?.MailFromDomainStatus, 60),
		identityType: cleanNullableText(identity?.IdentityType, 60),
		verifiedForSending: identity?.VerifiedForSendingStatus === true
	};
}

async function findRegisteredVercelManagedDomain(serviceSupabase, groupId, domain) {
	const normalizedDomain = normalizeDomain(domain);
	if (!normalizedDomain) return null;
	const { data, error } = await serviceSupabase
		.from('group_site_domains')
		.select('id,domain,source')
		.eq('group_id', groupId)
		.eq('source', 'registered');
	if (error) {
		console.warn('Unable to load group domain source for sender sync', error);
		return null;
	}
	const rows = Array.isArray(data) ? data : [];
	return (
		rows
			.filter((row) => domainMatchesManagedZone(normalizedDomain, row?.domain))
			.sort((left, right) => cleanText(right?.domain).length - cleanText(left?.domain).length)[0] ||
		null
	);
}

async function syncSesRecordsToVercelWhenManaged({ serviceSupabase, groupId, domain, dnsRecords }) {
	const managedDomain = await findRegisteredVercelManagedDomain(serviceSupabase, groupId, domain);
	if (!managedDomain?.domain) {
		return {
			status: 'manual_dns',
			registered_via_vercel: false,
			managed_domain: null,
			synced: false,
			created: 0,
			updated: 0,
			skipped: 0,
			error: null
		};
	}

	try {
		const result = await upsertDnsRecordsForVercelDomain({
			domain: managedDomain.domain,
			records: /** @type {any[]} */ (Array.isArray(dnsRecords) ? dnsRecords : [])
		});
		return {
			status: 'synced',
			registered_via_vercel: true,
			managed_domain: managedDomain.domain,
			synced: true,
			created: Number(result?.created || 0),
			updated: Number(result?.updated || 0),
			skipped: Number(result?.skipped || 0),
			error: null
		};
	} catch (error) {
		return {
			status: 'failed',
			registered_via_vercel: true,
			managed_domain: managedDomain.domain,
			synced: false,
			created: 0,
			updated: 0,
			skipped: 0,
			error: cleanText(
				/** @type {any} */ (error)?.message || 'Unable to sync SES records to Vercel DNS.',
				1000
			)
		};
	}
}

function buildDomainRowPayload({
	groupId,
	userId,
	existingRow,
	payload,
	verificationToken,
	ownershipCheck,
	syncResult,
	vercelDnsSync
}) {
	const ownershipVerified = Boolean(syncResult.ownershipVerified && ownershipCheck?.verified);
	const status = deriveDomainStatus(syncResult.identity, { ownershipVerified });
	const domain = normalizeDomain(payload?.domain || existingRow?.domain);
	const isDefault = normalizeBoolean(payload?.is_default, existingRow?.is_default ?? true);
	return {
		group_id: groupId,
		domain,
		verification_token: verificationToken,
		mail_from_subdomain: normalizeSubdomain(
			payload?.mail_from_subdomain ||
				existingRow?.mail_from_subdomain ||
				`mail.${payload?.domain || existingRow?.domain}`
		),
		from_name: cleanNullableText(payload?.from_name ?? existingRow?.from_name, 120),
		from_local_part:
			cleanText(payload?.from_local_part ?? (existingRow?.from_local_part || 'hello'), 64) ||
			'hello',
		reply_to_email:
			normalizeEmail(payload?.reply_to_email ?? existingRow?.reply_to_email ?? '') || null,
		is_default: isDefault,
		status,
		ses_identity_arn: cleanNullableText(existingRow?.ses_identity_arn, 255),
		ses_verified_for_sending:
			ownershipVerified && syncResult.identity?.VerifiedForSendingStatus === true,
		ses_dkim_status: cleanNullableText(syncResult.identity?.DkimAttributes?.Status, 60),
		ses_mail_from_status: ownershipVerified
			? cleanNullableText(syncResult.identity?.MailFromAttributes?.MailFromDomainStatus, 60)
			: 'pending_ownership',
		dns_records: syncResult.dnsRecords,
		verification_details: {
			ownership: {
				verified: ownershipVerified,
				record_name: ownershipCheck?.recordName || buildDomainVerificationRecordName(domain),
				checked_at: nowIso()
			},
			identity: serializeIdentity(syncResult.identity),
			vercel_dns: vercelDnsSync,
			last_checked_at: nowIso()
		},
		error_text: cleanNullableText(vercelDnsSync?.error || '', 1000),
		created_by: existingRow?.created_by || userId || null,
		updated_at: nowIso(),
		last_synced_at: nowIso(),
		last_verified_at: nowIso()
	};
}

/**
 * @param {any} serviceSupabase
 * @param {string} domain
 */
async function findDomainRowsAcrossGroups(serviceSupabase, domain) {
	const normalizedDomain = normalizeDomain(domain);
	if (!normalizedDomain) return { rows: [], error: null };
	const query = serviceSupabase.from('group_email_sending_domains').select('*');
	const { data, error } =
		typeof query.ilike === 'function'
			? await query.ilike('domain', normalizedDomain)
			: await query.eq('domain', normalizedDomain);
	if (error) return { rows: [], error };
	const rows = (Array.isArray(data) ? data : []).filter(
		(row) => normalizeDomain(row?.domain) === normalizedDomain
	);
	return { rows, error: null };
}

/**
 * @param {{
 *   serviceSupabase: any,
 *   payload: any,
 *   auth: any,
 *   existingRow?: Record<string, any> | null,
 *   sesClient?: { send: (command: any) => Promise<any> } | null,
 *   resolveTxt?: (hostname: string) => Promise<Array<string[] | string>>
 * }} options
 */
async function upsertSenderDomainRow({
	serviceSupabase,
	payload,
	auth,
	existingRow = null,
	sesClient = null,
	resolveTxt = dnsPromises.resolveTxt
}) {
	const domain = normalizeDomain(payload?.domain || existingRow?.domain);
	const mailFromSubdomain = payload.mail_from_subdomain || existingRow?.mail_from_subdomain;
	const verificationToken =
		cleanText(existingRow?.verification_token, 128) || generateVerificationToken();

	let ownershipCheck = await verifyDomainOwnershipTxt(domain, verificationToken, { resolveTxt });
	let syncResult = await syncAwsSenderIdentity({
		domain,
		mailFromSubdomain,
		verificationToken,
		ownershipVerified: ownershipCheck.verified,
		sesClient
	});
	const vercelDnsSync = await syncSesRecordsToVercelWhenManaged({
		serviceSupabase,
		groupId: auth.group.id,
		domain,
		dnsRecords: syncResult.dnsRecords
	});

	if (!ownershipCheck.verified && vercelDnsSync.synced) {
		ownershipCheck = await verifyDomainOwnershipTxt(domain, verificationToken, { resolveTxt });
		if (ownershipCheck.verified) {
			syncResult = await syncAwsSenderIdentity({
				domain,
				mailFromSubdomain,
				verificationToken,
				ownershipVerified: true,
				sesClient
			});
		}
	}

	const rowPayload = buildDomainRowPayload({
		groupId: auth.group.id,
		userId: auth.userId,
		existingRow,
		payload,
		verificationToken,
		ownershipCheck,
		syncResult,
		vercelDnsSync
	});

	const { data, error } = await serviceSupabase.rpc('upsert_group_email_sending_domain', {
		p_group_id: rowPayload.group_id,
		p_existing_id: existingRow?.id || null,
		p_domain: rowPayload.domain,
		p_verification_token: rowPayload.verification_token,
		p_mail_from_subdomain: rowPayload.mail_from_subdomain,
		p_from_name: rowPayload.from_name,
		p_from_local_part: rowPayload.from_local_part,
		p_reply_to_email: rowPayload.reply_to_email,
		p_is_default: rowPayload.is_default,
		p_status: rowPayload.status,
		p_ses_identity_arn: rowPayload.ses_identity_arn,
		p_ses_verified_for_sending: rowPayload.ses_verified_for_sending,
		p_ses_dkim_status: rowPayload.ses_dkim_status,
		p_ses_mail_from_status: rowPayload.ses_mail_from_status,
		p_dns_records: rowPayload.dns_records,
		p_verification_details: rowPayload.verification_details,
		p_error_text: rowPayload.error_text,
		p_created_by: rowPayload.created_by,
		p_updated_at: rowPayload.updated_at,
		p_last_synced_at: rowPayload.last_synced_at,
		p_last_verified_at: rowPayload.last_verified_at
	});

	if (error) {
		if (isUniqueDomainViolationError(error)) {
			const conflictError = /** @type {Error & { status?: number }} */ (
				new Error('This domain is already connected to another group.')
			);
			conflictError.status = 409;
			throw conflictError;
		}
		const dbError = /** @type {Error & { status?: number }} */ (
			new Error(error.message || 'Unable to save sender domain.')
		);
		if (isClientInputDbError(error)) dbError.status = 400;
		throw dbError;
	}
	if (data?.status === 'not_found') {
		const notFoundError = /** @type {Error & { status?: number }} */ (
			new Error('Sender domain not found.')
		);
		notFoundError.status = 404;
		throw notFoundError;
	}
	if (!data?.domain) {
		throw new Error('Unable to save sender domain.');
	}
	return decorateDomainRow(data.domain);
}

export async function listGroupEmailSendingDomains({ cookies, groupSlug }) {
	const auth = await requireGroupEmailManager(cookies, groupSlug);
	if (!auth.ok) return auth;

	const { data, error } = await auth.serviceSupabase
		.from('group_email_sending_domains')
		.select('*')
		.eq('group_id', auth.group.id)
		.order('is_default', { ascending: false })
		.order('updated_at', { ascending: false });
	if (error) return { ok: false, status: 400, error: error.message };

	return {
		ok: true,
		data: (data || []).map((row) => decorateDomainRow(row))
	};
}

/**
 * @param {{
 *   cookies?: any,
 *   groupSlug: string,
 *   payload: any,
 *   deps?: {
 *     requireManager?: typeof requireGroupEmailManager,
 *     sesClient?: { send: (command: any) => Promise<any> } | null,
 *     resolveTxt?: (hostname: string) => Promise<Array<string[] | string>>
 *   }
 * }} options
 */
export async function upsertGroupEmailSendingDomain({ cookies, groupSlug, payload, deps = {} }) {
	const requireManager = deps.requireManager || requireGroupEmailManager;
	const auth = await requireManager(cookies, groupSlug);
	if (!auth.ok) return auth;

	const domain = normalizeDomain(payload?.domain);
	if (!isValidEmailSenderDomain(domain)) {
		return { ok: false, status: 400, error: 'A valid sender domain is required.' };
	}
	if (isReservedEmailSenderDomain(domain)) {
		return {
			ok: false,
			status: 400,
			error: 'This domain is reserved and cannot be connected as a custom group sender.'
		};
	}

	const fromLocalPart = cleanText(payload?.from_local_part || 'hello', 64) || 'hello';
	if (!/^[a-z0-9._%+-]+$/i.test(fromLocalPart)) {
		return { ok: false, status: 400, error: 'From address local part is invalid.' };
	}

	const replyToEmail = cleanText(payload?.reply_to_email, 320);
	if (replyToEmail && !normalizeEmail(replyToEmail)) {
		return { ok: false, status: 400, error: 'Reply-to email is invalid.' };
	}

	const { rows: matchingRows, error: lookupError } = await findDomainRowsAcrossGroups(
		auth.serviceSupabase,
		domain
	);
	if (lookupError) return { ok: false, status: 400, error: lookupError.message };

	const crossGroupClaim = matchingRows.find((row) => row?.group_id !== auth.group.id);
	if (crossGroupClaim) {
		return {
			ok: false,
			status: 409,
			error: 'This domain is already connected to another group.'
		};
	}

	const existingRow = matchingRows.find((row) => row?.group_id === auth.group.id) || null;

	try {
		const data = await upsertSenderDomainRow({
			serviceSupabase: auth.serviceSupabase,
			auth,
			existingRow,
			sesClient: deps.sesClient || null,
			resolveTxt: deps.resolveTxt || dnsPromises.resolveTxt,
			payload: {
				...payload,
				domain,
				from_local_part: fromLocalPart,
				reply_to_email: normalizeEmail(replyToEmail) || null
			}
		});
		return { ok: true, data };
	} catch (error) {
		const status = Number(/** @type {any} */ (error)?.status) || 500;
		return {
			ok: false,
			status,
			error: /** @type {any} */ (error)?.message || 'Unable to sync sender domain.'
		};
	}
}

/**
 * @param {{
 *   cookies?: any,
 *   groupSlug: string,
 *   domainId: string,
 *   deps?: {
 *     requireManager?: typeof requireGroupEmailManager,
 *     sesClient?: { send: (command: any) => Promise<any> } | null,
 *     resolveTxt?: (hostname: string) => Promise<Array<string[] | string>>
 *   }
 * }} options
 */
export async function verifyGroupEmailSendingDomain({ cookies, groupSlug, domainId, deps = {} }) {
	const requireManager = deps.requireManager || requireGroupEmailManager;
	const auth = await requireManager(cookies, groupSlug);
	if (!auth.ok) return auth;

	const { data: existingRow, error } = await auth.serviceSupabase
		.from('group_email_sending_domains')
		.select('*')
		.eq('id', domainId)
		.eq('group_id', auth.group.id)
		.maybeSingle();
	if (error) return { ok: false, status: 400, error: error.message };
	if (!existingRow) return { ok: false, status: 404, error: 'Sender domain not found.' };

	if (isReservedEmailSenderDomain(existingRow.domain)) {
		return {
			ok: false,
			status: 400,
			error: 'This domain is reserved and cannot be verified as a custom group sender.'
		};
	}

	try {
		const data = await upsertSenderDomainRow({
			serviceSupabase: auth.serviceSupabase,
			auth,
			existingRow,
			sesClient: deps.sesClient || null,
			resolveTxt: deps.resolveTxt || dnsPromises.resolveTxt,
			payload: {
				...existingRow,
				domain: existingRow.domain,
				mail_from_subdomain: existingRow.mail_from_subdomain
			}
		});
		return { ok: true, data };
	} catch (verifyError) {
		const status = Number(/** @type {any} */ (verifyError)?.status) || 500;
		return {
			ok: false,
			status,
			error: /** @type {any} */ (verifyError)?.message || 'Unable to verify sender domain.'
		};
	}
}

/**
 * @param {{
 *   cookies?: any,
 *   groupSlug: string,
 *   domainId: string,
 *   payload: any,
 *   deps?: {
 *     requireManager?: typeof requireGroupEmailManager
 *   }
 * }} options
 */
export async function updateGroupEmailSendingDomain({
	cookies,
	groupSlug,
	domainId,
	payload,
	deps = {}
}) {
	const requireManager = deps.requireManager || requireGroupEmailManager;
	const auth = await requireManager(cookies, groupSlug);
	if (!auth.ok) return auth;

	const hasFromName = Boolean(payload && 'from_name' in payload);
	const fromName = hasFromName ? cleanNullableText(payload.from_name, 120) : null;

	const hasFromLocalPart = Boolean(payload && 'from_local_part' in payload);
	let fromLocalPart = null;
	if (hasFromLocalPart) {
		const nextLocalPart = cleanText(payload.from_local_part, 64);
		if (!nextLocalPart || !/^[a-z0-9._%+-]+$/i.test(nextLocalPart)) {
			return { ok: false, status: 400, error: 'From address local part is invalid.' };
		}
		fromLocalPart = nextLocalPart;
	}

	const hasReplyToEmail = Boolean(payload && 'reply_to_email' in payload);
	let replyToEmail = null;
	if (hasReplyToEmail) {
		const rawReplyTo = cleanText(payload.reply_to_email, 320);
		if (rawReplyTo && !normalizeEmail(rawReplyTo)) {
			return { ok: false, status: 400, error: 'Reply-to email is invalid.' };
		}
		replyToEmail = rawReplyTo ? normalizeEmail(rawReplyTo) : null;
	}

	const hasIsDefault = Boolean(
		payload &&
		'is_default' in payload &&
		payload.is_default !== undefined &&
		payload.is_default !== null
	);
	const isDefault = hasIsDefault ? normalizeBoolean(payload.is_default, false) : null;

	const { data, error } = await auth.serviceSupabase.rpc('update_group_email_sending_domain', {
		p_group_id: auth.group.id,
		p_domain_id: domainId,
		p_set_from_name: hasFromName,
		p_from_name: fromName,
		p_set_from_local_part: hasFromLocalPart,
		p_from_local_part: fromLocalPart,
		p_set_reply_to_email: hasReplyToEmail,
		p_reply_to_email: replyToEmail,
		p_set_is_default: hasIsDefault,
		p_is_default: isDefault,
		p_updated_at: nowIso()
	});

	if (error) {
		return {
			ok: false,
			status: isClientInputDbError(error) ? 400 : 500,
			error: error.message || 'Unable to update sender domain.'
		};
	}
	if (data?.status === 'not_found') {
		return { ok: false, status: 404, error: 'Sender domain not found.' };
	}
	if (!data?.domain) {
		return { ok: false, status: 500, error: 'Unable to update sender domain.' };
	}

	return { ok: true, data: decorateDomainRow(data.domain) };
}

/**
 * @param {{
 *   cookies?: any,
 *   groupSlug: string,
 *   domainId: string,
 *   deps?: {
 *     requireManager?: typeof requireGroupEmailManager
 *   }
 * }} options
 */
export async function deleteGroupEmailSendingDomain({ cookies, groupSlug, domainId, deps = {} }) {
	const requireManager = deps.requireManager || requireGroupEmailManager;
	const auth = await requireManager(cookies, groupSlug);
	if (!auth.ok) return auth;

	const { data, error } = await auth.serviceSupabase.rpc('delete_group_email_sending_domain', {
		p_group_id: auth.group.id,
		p_domain_id: domainId,
		p_updated_at: nowIso()
	});

	if (error) {
		return {
			ok: false,
			status: isClientInputDbError(error) ? 400 : 500,
			error: error.message || 'Unable to remove sender domain.'
		};
	}
	if (data?.status === 'not_found') {
		return { ok: false, status: 404, error: 'Sender domain not found.' };
	}
	if (data?.status === 'in_use') {
		return {
			ok: false,
			status: 409,
			error:
				'This sender cannot be removed while a scheduled or sending campaign uses it. Unschedule or wait for delivery to finish first.'
		};
	}
	if (data?.status !== 'deleted') {
		return { ok: false, status: 500, error: 'Unable to remove sender domain.' };
	}

	return {
		ok: true,
		data: {
			id: data.id || domainId,
			deleted: true,
			promoted_default_id: data.promoted_default_id || null
		}
	};
}

export async function autoProvisionEmailSenderForRegisteredDomain({
	serviceSupabase,
	groupId,
	domain,
	createdByUserId = null,
	fromName = '',
	deps = {}
}) {
	const normalizedDomain = normalizeDomain(domain);
	if (!serviceSupabase || !groupId || !isValidEmailSenderDomain(normalizedDomain)) {
		return { ok: false, error: 'Missing required sender provisioning inputs.' };
	}
	if (isReservedEmailSenderDomain(normalizedDomain)) {
		return {
			ok: false,
			error: 'This domain is reserved and cannot be provisioned as a group sender.'
		};
	}

	const [{ rows: matchingRows, error: existingError }, { count: totalRows, error: countError }] =
		await Promise.all([
			findDomainRowsAcrossGroups(serviceSupabase, normalizedDomain),
			serviceSupabase
				.from('group_email_sending_domains')
				.select('id', { count: 'exact', head: true })
				.eq('group_id', groupId)
		]);

	if (existingError) return { ok: false, error: existingError.message };
	if (countError) return { ok: false, error: countError.message };

	if (matchingRows.some((row) => row?.group_id !== groupId)) {
		return { ok: false, error: 'This domain is already connected to another group.' };
	}
	const existingRow = matchingRows.find((row) => row?.group_id === groupId) || null;

	try {
		const data = await upsertSenderDomainRow({
			serviceSupabase,
			auth: {
				group: { id: groupId },
				userId: createdByUserId || null
			},
			existingRow,
			sesClient: /** @type {any} */ (deps)?.sesClient || null,
			resolveTxt: /** @type {any} */ (deps)?.resolveTxt || dnsPromises.resolveTxt,
			payload: {
				domain: normalizedDomain,
				from_name: cleanNullableText(fromName || existingRow?.from_name, 120),
				from_local_part: cleanText(existingRow?.from_local_part || 'hello', 64) || 'hello',
				reply_to_email: normalizeEmail(existingRow?.reply_to_email || ''),
				is_default: existingRow ? existingRow.is_default === true : Number(totalRows || 0) === 0
			}
		});
		return { ok: true, data };
	} catch (error) {
		return {
			ok: false,
			error: /** @type {any} */ (error)?.message || 'Unable to provision sender domain.'
		};
	}
}

/**
 * @param {any} serviceSupabase
 * @param {any} groupId
 * @param {{ preferredDomainId?: string | null }} [options]
 */
export async function getGroupEmailSenderConfig(
	serviceSupabase,
	groupId,
	{ preferredDomainId = null } = {}
) {
	if (!serviceSupabase || !groupId) return null;

	const { data, error } = await serviceSupabase
		.from('group_email_sending_domains')
		.select('*')
		.eq('group_id', groupId)
		.eq('ses_verified_for_sending', true)
		.order('is_default', { ascending: false })
		.order('updated_at', { ascending: false });
	if (error) {
		console.warn('Unable to load group sender domain config', error);
		return null;
	}

	const rows = (Array.isArray(data) ? data : []).filter(
		(row) =>
			!isReservedEmailSenderDomain(row?.domain) &&
			row?.verification_details?.ownership?.verified !== false
	);
	const selection = resolveSenderSelection(rows, preferredDomainId);
	if (!selection.selected) {
		return {
			selectionStatus: selection.status,
			preferredDomainId: preferredDomainId || null,
			fromEmailAddress: null,
			bareFromEmailAddress: null,
			replyToEmail: null,
			preferred: selection.preferred || null
		};
	}
	const selected = selection.selected;
	const bareFromEmailAddress = buildFromAddress(selected);

	return {
		...selected,
		selectionStatus: selection.status,
		bareFromEmailAddress,
		fromEmailAddress: buildFormattedFromAddress(selected),
		replyToEmail: normalizeEmail(selected.reply_to_email) || bareFromEmailAddress
	};
}

/**
 * @param {{
 *   to: string | string[],
 *   subject: string,
 *   html?: string,
 *   text?: string,
 *   replyTo?: string | null,
 *   unsubscribeUrl?: string | null,
 *   fromAddress: string,
 *   fromName?: string | null,
 *   tags?: Array<{ Name: string, Value: string }>,
 *   branding?: Record<string, any>,
 *   originBaseUrl?: string | null,
 *   sesClient?: { send: (command: any) => Promise<any> } | null
 * }} options
 */
export async function sendGroupManagedEmail({
	to,
	subject,
	html,
	text,
	replyTo,
	unsubscribeUrl = null,
	fromAddress,
	fromName = null,
	tags = [],
	branding = {},
	originBaseUrl = null,
	sesClient = null
}) {
	if (!Array.isArray(to) && typeof to !== 'string') {
		throw new Error('Recipient email address is required.');
	}
	const recipients = (Array.isArray(to) ? to : [to])
		.map((value) => normalizeEmail(value))
		.filter(Boolean);
	if (!recipients.length) {
		throw new Error('Recipient email address is required.');
	}

	const normalizedSubject = cleanText(subject, 300);
	if (!normalizedSubject) {
		throw new Error('Subject is required.');
	}

	const normalizedFrom = normalizeRfc5322OrBareFromAddress(
		cleanText(fromAddress, 512),
		cleanText(fromName, 120)
	);
	if (!normalizedFrom) {
		throw new Error('From address is required.');
	}

	const normalizedReplyTo = replyTo ? extractBareEmailAddress(replyTo) : '';
	const client = sesClient || ensureSesV2Client();
	const brandingOrigin = cleanText(originBaseUrl || PUBLIC_URL_BASE, 2000) || undefined;
	const shouldWrapWithBranding = branding?.wrap !== false;
	const brandedHtml = html
		? shouldWrapWithBranding
			? wrapHtmlWithBranding(html, {
					origin: brandingOrigin,
					brand: branding?.brand,
					category: cleanNullableText(branding?.category, 80),
					subjectLine: normalizedSubject,
					recipientReason: cleanNullableText(branding?.recipientReason, 280),
					portalUrl: cleanNullableText(branding?.actionUrl, 2000),
					actionLabel: cleanNullableText(branding?.actionLabel, 80)
				})
			: String(html).trim()
		: '';
	const brandedText = text
		? shouldWrapWithBranding
			? wrapTextWithBranding(text, {
					origin: brandingOrigin,
					brand: branding?.brand,
					category: cleanNullableText(branding?.category, 80),
					subjectLine: normalizedSubject,
					recipientReason: cleanNullableText(branding?.recipientReason, 280),
					portalUrl: cleanNullableText(branding?.actionUrl, 2000),
					actionLabel: cleanNullableText(branding?.actionLabel, 80)
				})
			: String(text).trim()
		: '';
	const listUnsubscribeHeaders = buildListUnsubscribeHeaders(unsubscribeUrl);

	const response = await client.send(
		new SendEmailCommand({
			FromEmailAddress: normalizedFrom,
			Destination: {
				ToAddresses: recipients
			},
			ReplyToAddresses: normalizedReplyTo ? [normalizedReplyTo] : undefined,
			Content: {
				Simple: {
					Subject: {
						Data: normalizedSubject,
						Charset: 'UTF-8'
					},
					Body: {
						Text: brandedText
							? {
									Data: brandedText,
									Charset: 'UTF-8'
								}
							: undefined,
						Html: brandedHtml
							? {
									Data: brandedHtml,
									Charset: 'UTF-8'
								}
							: undefined
					},
					Headers: listUnsubscribeHeaders.length ? listUnsubscribeHeaders : undefined
				}
			},
			EmailTags: Array.isArray(tags) && tags.length ? tags : undefined
		})
	);

	return {
		message: 'Email accepted for delivery.',
		messageId: response?.MessageId || null
	};
}
