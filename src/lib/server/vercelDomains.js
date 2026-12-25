import { safeTrim as cleanText } from '#lib/server/text.js';
import { createHmac } from 'node:crypto';
import { resolveTxt as dnsResolveTxt } from 'node:dns/promises';
import * as env from '$app/env/private';
import { shouldAutoUpdateExistingDnsRecord } from '#lib/server/emailDomainRules';
import { timingSafeStringEqual } from '#lib/server/security';
// Import single functions: the root '@vercel/sdk' entry loads every API model and
// adds about 380 MB of heap to any process that touches this module.
import { VercelCore } from '@vercel/sdk/core.js';
import { dnsCreateRecord } from '@vercel/sdk/funcs/dnsCreateRecord.js';
import { dnsGetRecords } from '@vercel/sdk/funcs/dnsGetRecords.js';
import { dnsUpdateRecord } from '@vercel/sdk/funcs/dnsUpdateRecord.js';
import { domainsGetDomain } from '@vercel/sdk/funcs/domainsGetDomain.js';
import { domainsRegistrarBuySingleDomain } from '@vercel/sdk/funcs/domainsRegistrarBuySingleDomain.js';
import { domainsRegistrarGetBulkAvailability } from '@vercel/sdk/funcs/domainsRegistrarGetBulkAvailability.js';
import { domainsRegistrarGetDomainAvailability } from '@vercel/sdk/funcs/domainsRegistrarGetDomainAvailability.js';
import { domainsRegistrarGetDomainPrice } from '@vercel/sdk/funcs/domainsRegistrarGetDomainPrice.js';
import { domainsRegistrarGetOrder } from '@vercel/sdk/funcs/domainsRegistrarGetOrder.js';
import { domainsRegistrarRenewDomain } from '@vercel/sdk/funcs/domainsRegistrarRenewDomain.js';
import { domainsRegistrarUpdateDomainAutoRenew } from '@vercel/sdk/funcs/domainsRegistrarUpdateDomainAutoRenew.js';
import { unwrapAsync } from '@vercel/sdk/types/fp.js';

const DOMAIN_OWNERSHIP_TXT_LABEL = '_3fp-verify';

function toFloat(value, fallback = 0) {
	const numeric = Number(value);
	return Number.isFinite(numeric) ? numeric : fallback;
}

function toCents(value) {
	return Math.max(0, Math.round(toFloat(value, 0) * 100));
}

export function normalizeDomain(value) {
	return cleanText(value)
		.toLowerCase()
		.replace(/^https?:\/\//, '')
		.replace(/\/.*$/, '')
		.replace(/\.$/, '');
}

function assertDomain(domain) {
	const normalized = normalizeDomain(domain);
	if (!normalized || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(normalized)) {
		throw new Error('Please enter a valid domain name.');
	}
	return normalized;
}

function getVercelClient() {
	const token = cleanText(env.VERCEL_API_TOKEN || process.env.VERCEL_API_TOKEN);
	if (!token) {
		throw new Error('VERCEL_API_TOKEN is not configured.');
	}
	const serverURL = cleanText(process.env.VERCEL_API_BASE_URL);
	const core = new VercelCore({
		bearerToken: token,
		...(serverURL ? { serverURL } : {})
	});
	/**
	 * @template Request, Value
	 * @param {(client: VercelCore, request: Request) => import('@vercel/sdk/types/async.js').APIPromise<import('@vercel/sdk/types/fp.js').Result<Value, unknown>>} fn
	 */
	const bind = (fn) => (/** @type {Request} */ request) => unwrapAsync(fn(core, request));
	return {
		dns: {
			createRecord: bind(dnsCreateRecord),
			getRecords: bind(dnsGetRecords),
			updateRecord: bind(dnsUpdateRecord)
		},
		domains: { getDomain: bind(domainsGetDomain) },
		domainsRegistrar: {
			buySingleDomain: bind(domainsRegistrarBuySingleDomain),
			getBulkAvailability: bind(domainsRegistrarGetBulkAvailability),
			getDomainAvailability: bind(domainsRegistrarGetDomainAvailability),
			getDomainPrice: bind(domainsRegistrarGetDomainPrice),
			getOrder: bind(domainsRegistrarGetOrder),
			renewDomain: bind(domainsRegistrarRenewDomain),
			updateDomainAutoRenew: bind(domainsRegistrarUpdateDomainAutoRenew)
		}
	};
}

function getTeamContext() {
	const teamId = cleanText(env.VERCEL_TEAM_ID || process.env.VERCEL_TEAM_ID);
	const slug = cleanText(env.VERCEL_TEAM_SLUG || process.env.VERCEL_TEAM_SLUG);
	return {
		...(teamId ? { teamId } : {}),
		...(slug ? { slug } : {})
	};
}

function getDomainVerifySecret() {
	return (
		cleanText(env.DOMAIN_VERIFY_SECRET || process.env.DOMAIN_VERIFY_SECRET) ||
		cleanText(env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY) ||
		'3fp-domain-ownership-v1'
	);
}

function mapVerificationToDns(verification = []) {
	if (!Array.isArray(verification)) return [];
	return verification.map((item) => {
		const type = cleanText(item?.type).toUpperCase();
		if (type === 'TXT') {
			return {
				type: 'TXT',
				name: cleanText(item?.domain),
				value: cleanText(item?.value),
				reason: cleanText(item?.reason)
			};
		}
		return {
			type: type || 'UNKNOWN',
			name: cleanText(item?.domain),
			value: cleanText(item?.value),
			reason: cleanText(item?.reason)
		};
	});
}

function normalizeDnsName(value) {
	return cleanText(value).toLowerCase().replace(/\.$/, '');
}

function normalizeDnsValue(value) {
	return cleanText(value).replace(/\.$/, '');
}

function toVercelRecordName(domain, fqdnName) {
	const normalizedDomain = normalizeDnsName(domain);
	const normalizedName = normalizeDnsName(fqdnName || normalizedDomain);
	if (!normalizedName || normalizedName === normalizedDomain) return '@';
	const suffix = `.${normalizedDomain}`;
	if (normalizedName.endsWith(suffix)) {
		const label = normalizedName.slice(0, -suffix.length);
		return label || '@';
	}
	return normalizedName;
}

function parseMxValue(value) {
	const raw = cleanText(value);
	const match = raw.match(/^(\d+)\s+(.+)$/);
	if (match) {
		return {
			mxPriority: Number.parseInt(match[1], 10),
			value: normalizeDnsValue(match[2])
		};
	}
	return {
		mxPriority: 10,
		value: normalizeDnsValue(raw)
	};
}

function buildVercelDnsRequestBody(domain, record) {
	const type = cleanText(record?.type).toUpperCase();
	if (!['CNAME', 'TXT', 'MX'].includes(type)) return null;
	const name = toVercelRecordName(domain, record?.name || domain);
	if (type === 'MX') {
		const parsed = parseMxValue(record?.value);
		if (!parsed.value) return null;
		return {
			name,
			type,
			ttl: Number.isFinite(Number(record?.ttl)) ? Number(record.ttl) : 300,
			value: parsed.value,
			mxPriority: parsed.mxPriority
		};
	}
	const value = normalizeDnsValue(record?.value);
	if (!value) return null;
	return {
		name,
		type,
		ttl: Number.isFinite(Number(record?.ttl)) ? Number(record.ttl) : 300,
		value
	};
}

function sameDnsRecord(existing, next) {
	const existingType = cleanText(existing?.type).toUpperCase();
	const existingName = normalizeDnsName(existing?.name);
	const existingValue = normalizeDnsValue(existing?.value);
	const nextType = cleanText(next?.type).toUpperCase();
	const nextName = normalizeDnsName(next?.name);
	const nextValue = normalizeDnsValue(next?.value);
	if (existingType !== nextType) return false;
	if (existingName !== nextName) return false;
	if (existingValue !== nextValue) return false;
	if (nextType === 'MX') {
		const existingPriority = Number(existing?.mxPriority ?? 10);
		const nextPriority = Number(next?.mxPriority ?? 10);
		return existingPriority === nextPriority;
	}
	return true;
}

function sameDnsRecordKey(existing, next) {
	const existingType = cleanText(existing?.type).toUpperCase();
	const existingName = normalizeDnsName(existing?.name);
	const nextType = cleanText(next?.type).toUpperCase();
	const nextName = normalizeDnsName(next?.name);
	return existingType === nextType && existingName === nextName;
}

function isDnsLookupMissingOrTransientError(error) {
	const code = cleanText(error?.code).toUpperCase();
	return [
		'ENODATA',
		'ENOTFOUND',
		'ETIMEOUT',
		'ESERVFAIL',
		'EREFUSED',
		'EAI_AGAIN',
		'EBADRESP',
		'ECANCELLED'
	].includes(code);
}

/**
 * Builds the expected `_3fp-verify.<domain>` DNS `TXT` record for first-party
 * domain ownership verification, preserving an existing `_3fp-verify` token if
 * one was already persisted for the domain.
 *
 * @param {{
 *   domain: string,
 *   groupId?: string | null,
 *   existingVerification?: any[],
 *   token?: string | null
 * }} options
 */
function buildDomainOwnershipTxtRecord({
	domain,
	groupId = '',
	existingVerification = [],
	token = ''
}) {
	const normalized = assertDomain(domain);
	const recordDomain = `${DOMAIN_OWNERSHIP_TXT_LABEL}.${normalized}`;
	let expectedValue = cleanText(token);

	if (!expectedValue && Array.isArray(existingVerification)) {
		for (const item of existingVerification) {
			const itemType = cleanText(item?.type).toUpperCase();
			const itemDomain = normalizeDnsName(item?.domain || item?.name);
			const itemValue = cleanText(item?.value);
			if (
				itemType === 'TXT' &&
				itemValue &&
				(itemDomain === recordDomain || itemDomain === DOMAIN_OWNERSHIP_TXT_LABEL)
			) {
				expectedValue = itemValue;
				break;
			}
		}
	}

	if (!expectedValue) {
		const digest = createHmac('sha256', getDomainVerifySecret())
			.update(`${cleanText(groupId).toLowerCase()}:${normalized}`)
			.digest('hex')
			.slice(0, 32);
		expectedValue = `3fp-verify=${digest}`;
	}

	return {
		type: 'TXT',
		domain: recordDomain,
		value: expectedValue,
		reason: 'Verifies domain ownership for 3 Feet Please.'
	};
}

/**
 * Verifies domain ownership by querying DNS `TXT` records at `_3fp-verify.<domain>`.
 *
 * @param {string} domain
 * @param {{
 *   groupId?: string | null,
 *   verification?: any[],
 *   expectedValue?: string | null,
 *   resolveTxt?: (hostname: string) => Promise<Array<string[] | string>>
 * }} [options]
 */
async function verifyDomainOwnershipTxt(domain, options = {}) {
	const normalized = assertDomain(domain);
	const expectedRecord = buildDomainOwnershipTxtRecord({
		domain: normalized,
		groupId: options.groupId,
		existingVerification: options.verification,
		token: options.expectedValue
	});
	const resolveTxtFn =
		options.resolveTxt || /** @type {any} */ (globalThis).__domainTestResolveTxt || dnsResolveTxt;

	/** @type {Array<string[] | string>} */
	let txtAnswers = [];
	try {
		const resolved = await resolveTxtFn(expectedRecord.domain);
		txtAnswers = Array.isArray(resolved) ? resolved : [];
	} catch (error) {
		if (!isDnsLookupMissingOrTransientError(error)) {
			throw error;
		}
		txtAnswers = [];
	}

	const flattenedValues = txtAnswers
		.map((entry) =>
			Array.isArray(entry)
				? entry
						.map((chunk) => String(chunk ?? ''))
						.join('')
						.trim()
				: cleanText(entry)
		)
		.map((val) => val.replace(/^"(.*)"$/, '$1').trim())
		.filter(Boolean);

	const verified = flattenedValues.some((candidate) =>
		timingSafeStringEqual(candidate, expectedRecord.value)
	);
	const verification = verified ? [] : [expectedRecord];

	return {
		domain: normalized,
		projectId: null,
		verified,
		expectedRecord,
		verification,
		dnsRecords: mapVerificationToDns(verification)
	};
}

export async function addDomainToMicrositeProject(domain, options = {}) {
	return verifyDomainOwnershipTxt(domain, options);
}

export async function removeDomainFromMicrositeProject(domain) {
	const normalized = assertDomain(domain);
	return { domain: normalized };
}

export async function verifyMicrositeProjectDomain(domain, options = {}) {
	return verifyDomainOwnershipTxt(domain, options);
}

export async function getDomainConfigForProject(domain, options = {}) {
	const normalized = assertDomain(domain);
	const verified =
		typeof options?.verified === 'boolean'
			? options.verified
			: (await verifyDomainOwnershipTxt(normalized, options)).verified;
	return {
		domain: normalized,
		configuredBy: verified ? 'TXT' : null,
		acceptedChallenges: ['dns-01'],
		recommendedIPv4: [],
		recommendedCNAME: [],
		misconfigured: !verified
	};
}

export async function searchBulkDomainAvailability(domains = []) {
	const vercel = getVercelClient();
	const normalized = Array.from(new Set(domains.map((value) => assertDomain(value)))).slice(0, 50);
	if (!normalized.length) return [];
	const response = await vercel.domainsRegistrar.getBulkAvailability({
		...getTeamContext(),
		requestBody: {
			domains: normalized
		}
	});
	return Array.isArray(response?.results)
		? response.results.map((item) => ({
				domain: normalizeDomain(item?.domain),
				available: item?.available === true
			}))
		: [];
}

export async function getDomainPriceQuote(domain, years = 1) {
	const vercel = getVercelClient();
	const normalized = assertDomain(domain);
	const safeYears = Math.max(1, Math.min(10, Number.isFinite(Number(years)) ? Number(years) : 1));
	const response = await vercel.domainsRegistrar.getDomainPrice({
		domain: normalized,
		years: String(safeYears),
		...getTeamContext()
	});
	return {
		domain: normalized,
		years: Number(response?.years || safeYears),
		purchasePriceCents: toCents(response?.purchasePrice),
		renewalPriceCents: toCents(response?.renewalPrice),
		transferPriceCents: toCents(response?.transferPrice)
	};
}

export async function buyDomainWithVercel({
	domain,
	years = 1,
	autoRenew = false,
	expectedPriceCents,
	contactInformation
}) {
	const vercel = getVercelClient();
	const normalized = assertDomain(domain);
	const safeYears = Math.max(1, Math.min(10, Number.isFinite(Number(years)) ? Number(years) : 1));
	const expectedPrice = toFloat(expectedPriceCents, 0) / 100;
	if (!(expectedPrice > 0)) {
		throw new Error('Expected domain purchase price is required.');
	}

	const response = await vercel.domainsRegistrar.buySingleDomain({
		domain: normalized,
		...getTeamContext(),
		requestBody: {
			autoRenew: autoRenew === true,
			years: safeYears,
			expectedPrice,
			contactInformation
		}
	});

	return {
		domain: normalized,
		orderId: cleanText(response?.orderId),
		links: response?.links || {}
	};
}

export function isVercelNotFoundError(error) {
	const status = Number(error?.status || error?.statusCode || error?.data$?.status || 0);
	if (status === 404) return true;
	const code = cleanText(error?.code || error?.data$?.code).toLowerCase();
	if (['not_found', 'domain_not_found', 'order_not_found'].includes(code)) return true;
	const name = cleanText(error?.name);
	return name === 'DomainNotFound' || name === 'NotFound';
}

export async function getVercelDomain(domain) {
	const vercel = getVercelClient();
	const normalized = assertDomain(domain);
	try {
		const response = await vercel.domains.getDomain({
			domain: normalized,
			...getTeamContext()
		});
		const domainData = /** @type {any} */ (response)?.domain ?? response;
		if (!domainData || typeof domainData !== 'object') return null;
		const rawBoughtAt = domainData.boughtAt;
		const rawExpiresAt = domainData.expiresAt;
		return {
			id: cleanText(domainData.id),
			name: normalizeDomain(domainData.name || normalized),
			boughtAt:
				rawBoughtAt !== null && rawBoughtAt !== undefined && Number.isFinite(Number(rawBoughtAt))
					? Number(rawBoughtAt)
					: null,
			expiresAt:
				rawExpiresAt !== null && rawExpiresAt !== undefined && Number.isFinite(Number(rawExpiresAt))
					? Number(rawExpiresAt)
					: null,
			renew: typeof domainData.renew === 'boolean' ? domainData.renew : undefined,
			verified: domainData.verified === true,
			serviceType: cleanText(domainData.serviceType) || null,
			orderId: cleanText(domainData.orderId) || null
		};
	} catch (error) {
		if (isVercelNotFoundError(error)) return null;
		throw error;
	}
}

export async function getVercelDomainAvailability(domain) {
	const vercel = getVercelClient();
	const normalized = assertDomain(domain);
	const response = await vercel.domainsRegistrar.getDomainAvailability({
		domain: normalized,
		...getTeamContext()
	});
	return {
		domain: normalized,
		available: response?.available === true
	};
}

export async function getVercelDomainOrder(orderId) {
	const vercel = getVercelClient();
	const cleanedOrderId = cleanText(orderId);
	if (!cleanedOrderId) throw new Error('Vercel order id is required.');
	try {
		return await vercel.domainsRegistrar.getOrder({
			orderId: cleanedOrderId,
			...getTeamContext()
		});
	} catch (error) {
		if (isVercelNotFoundError(error)) return null;
		throw error;
	}
}

export async function renewDomainWithVercel({ domain, years = 1, expectedPriceCents }) {
	const vercel = getVercelClient();
	const normalized = assertDomain(domain);
	const safeYears = Math.max(1, Math.min(10, Number.isFinite(Number(years)) ? Number(years) : 1));
	const expectedPrice = toFloat(expectedPriceCents, 0) / 100;
	if (!(expectedPrice > 0)) {
		throw new Error('Expected renewal price is required.');
	}
	return vercel.domainsRegistrar.renewDomain({
		domain: normalized,
		...getTeamContext(),
		requestBody: {
			years: safeYears,
			expectedPrice
		}
	});
}

export async function updateVercelDomainAutoRenew({ domain, autoRenew }) {
	const vercel = getVercelClient();
	const normalized = assertDomain(domain);
	await vercel.domainsRegistrar.updateDomainAutoRenew({
		domain: normalized,
		...getTeamContext(),
		requestBody: {
			autoRenew: autoRenew === true
		}
	});
	return {
		domain: normalized,
		autoRenew: autoRenew === true
	};
}

/**
 * @param {{ domain: string, records?: any[] }} options
 */
export async function upsertDnsRecordsForVercelDomain({ domain, records = [] }) {
	const vercel = getVercelClient();
	const normalizedDomain = assertDomain(domain);
	const desired = records
		.map((record) => ({
			record,
			requestBody: buildVercelDnsRequestBody(normalizedDomain, record)
		}))
		.filter((entry) => entry.requestBody !== null);
	if (!desired.length) {
		return {
			ok: true,
			domain: normalizedDomain,
			created: 0,
			updated: 0,
			skipped: 0
		};
	}

	const existingResponse = await vercel.dns.getRecords({
		domain: normalizedDomain,
		limit: '100',
		...getTeamContext()
	});
	const recordsList = /** @type {any} */ (existingResponse)?.records;
	const existingRecords = Array.isArray(recordsList) ? recordsList : [];

	let created = 0;
	let updated = 0;
	let skipped = 0;

	for (const entry of desired) {
		const { record } = entry;
		const requestBody = /** @type {any} */ (entry.requestBody);
		const exactMatch = existingRecords.find((row) => sameDnsRecord(row, requestBody));
		if (exactMatch) {
			skipped += 1;
			continue;
		}

		const keyMatch = existingRecords.find((row) => sameDnsRecordKey(row, requestBody));
		if (keyMatch?.id) {
			if (!shouldAutoUpdateExistingDnsRecord(record, keyMatch)) {
				skipped += 1;
				continue;
			}
			await vercel.dns.updateRecord({
				recordId: keyMatch.id,
				...getTeamContext(),
				requestBody
			});
			updated += 1;
			continue;
		}

		await vercel.dns.createRecord({
			domain: normalizedDomain,
			...getTeamContext(),
			requestBody
		});
		created += 1;
	}

	return {
		ok: true,
		domain: normalizedDomain,
		created,
		updated,
		skipped
	};
}
