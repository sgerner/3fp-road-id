const RESERVED_SENDER_DOMAINS = Object.freeze([
	'3fp.org',
	'3fp.bike',
	'amazonses.com',
	'amazonaws.com',
	'awsapps.com',
	'supabase.co',
	'supabase.com',
	'supabase.in',
	'vercel.app',
	'vercel.com',
	'vercel-dns.com',
	'stripe.com',
	'localhost',
	'example.com',
	'example.org',
	'example.net',
	'invalid',
	'local',
	'internal',
	'test'
]);

function cleanText(value) {
	if (value === null || value === undefined) return '';
	return String(value).trim();
}

function normalizeDomainLike(value) {
	return cleanText(value)
		.toLowerCase()
		.replace(/^https?:\/\//, '')
		.replace(/\/.*$/, '')
		.replace(/\.+$/, '');
}

export function isValidEmailSenderDomain(domain) {
	const normalized = normalizeDomainLike(domain);
	if (!normalized || normalized.length > 253) return false;
	if (/^\d+(?:\.\d+){3}$/.test(normalized)) return false;
	const labels = normalized.split('.');
	if (labels.length < 2) return false;
	for (const label of labels) {
		if (!label || label.length > 63) return false;
		if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return false;
	}
	const tld = labels[labels.length - 1];
	if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(tld)) return false;
	return true;
}

export function isReservedEmailSenderDomain(domain) {
	const normalized = normalizeDomainLike(domain);
	if (!normalized) return false;
	return RESERVED_SENDER_DOMAINS.some((reserved) => domainMatchesManagedZone(normalized, reserved));
}

export function buildDomainVerificationRecordName(domain) {
	const normalized = normalizeDomainLike(domain);
	return normalized ? `_3fp-verify.${normalized}` : '';
}

export function buildDomainVerificationRecordValue(verificationToken) {
	const token = cleanText(verificationToken);
	return token ? `3fp-domain-verification=${token}` : '';
}

/**
 * @param {Array<string[] | string> | null | undefined} txtRecords
 * @param {string | null | undefined} verificationToken
 */
export function matchesDomainVerificationTxtRecords(txtRecords, verificationToken) {
	const token = cleanText(verificationToken);
	if (!token || token.length < 16 || !Array.isArray(txtRecords)) return false;
	const expectedPrefixed = buildDomainVerificationRecordValue(token);
	for (const entry of txtRecords) {
		const joined = (Array.isArray(entry) ? entry.join('') : String(entry ?? ''))
			.trim()
			.replace(/^"+|"+$/g, '')
			.trim();
		if (joined === expectedPrefixed || joined === token) {
			return true;
		}
	}
	return false;
}

function sanitizeDisplayName(value) {
	return cleanText(value)
		.replace(/\p{Cc}+/gu, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 120);
}

export function extractBareEmailAddress(value) {
	const raw = cleanText(value);
	if (!raw) return '';
	const angleMatch = raw.match(/<([^<>@\s]+@[^<>@\s]+\.[^<>@\s]+)>\s*$/);
	const candidate = (angleMatch ? angleMatch[1] : raw).trim().toLowerCase();
	return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(candidate) ? candidate : '';
}

export function formatRfc5322FromAddress(fromName, emailAddress) {
	const bareEmail = extractBareEmailAddress(emailAddress);
	if (!bareEmail) return '';
	const displayName = sanitizeDisplayName(fromName);
	if (!displayName) return bareEmail;
	if (/[^\x20-\x7e]/.test(displayName)) {
		const encoded = Buffer.from(displayName, 'utf8').toString('base64');
		return `=?UTF-8?B?${encoded}?= <${bareEmail}>`;
	}
	const escaped = displayName.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
	return `"${escaped}" <${bareEmail}>`;
}

export function normalizeRfc5322OrBareFromAddress(fromAddress, fallbackFromName = '') {
	const raw = cleanText(fromAddress);
	if (!raw) return '';
	const bareEmail = extractBareEmailAddress(raw);
	if (!bareEmail) return '';
	if (cleanText(fallbackFromName)) {
		return formatRfc5322FromAddress(fallbackFromName, bareEmail);
	}
	const angleIndex = raw.lastIndexOf('<');
	if (angleIndex > 0 && raw.endsWith('>')) {
		const prefix = raw
			.slice(0, angleIndex)
			.trim()
			.replace(/^"(.*)"$/, '$1')
			.replace(/\\(["\\])/g, '$1');
		if (/^=\?UTF-8\?[BQ]\?.*\?=$/i.test(prefix)) {
			return `${prefix} <${bareEmail}>`;
		}
		return formatRfc5322FromAddress(prefix, bareEmail);
	}
	return bareEmail;
}

export function domainMatchesManagedZone(domain, managedDomain) {
	const normalizedDomain = normalizeDomainLike(domain);
	const normalizedManagedDomain = normalizeDomainLike(managedDomain);
	if (!normalizedDomain || !normalizedManagedDomain) return false;
	return (
		normalizedDomain === normalizedManagedDomain ||
		normalizedDomain.endsWith(`.${normalizedManagedDomain}`)
	);
}

/**
 * @param {any[]} [rows]
 * @param {string | null} [preferredDomainId]
 */
export function resolveSenderSelection(rows = [], preferredDomainId = null) {
	const list = Array.isArray(rows) ? rows : [];
	const preferredId = cleanText(preferredDomainId);
	const verifiedRows = list.filter((row) => row?.ses_verified_for_sending === true);

	if (preferredId) {
		const preferred = list.find((row) => cleanText(row?.id) === preferredId) || null;
		if (!preferred) {
			return {
				status: 'missing',
				selected: null,
				preferred: null
			};
		}
		if (preferred.ses_verified_for_sending === true) {
			return {
				status: 'verified',
				selected: preferred,
				preferred
			};
		}
		return {
			status: 'unverified',
			selected: null,
			preferred
		};
	}

	const selected = verifiedRows.find((row) => row?.is_default) || verifiedRows[0] || null;
	return {
		status: selected ? 'verified' : 'none',
		selected,
		preferred: null
	};
}

export function shouldAutoUpdateExistingDnsRecord(record, existingRecord) {
	if (!existingRecord) return false;
	return record?.required !== false;
}
