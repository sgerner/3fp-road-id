export function normalizePhoneNumber(phone) {
	// Handle null/undefined or non-string inputs
	if (!phone || typeof phone !== 'string') {
		return '';
	}

	// Remove everything that's not a digit
	return phone.replace(/\D/g, '');
}

/**
 * Normalize a phone number to the E.164 format accepted by SMS providers.
 * The application currently collects North American numbers, while retaining
 * support for already-qualified international numbers.
 */
export function normalizeE164PhoneNumber(phone, defaultCountryCode = '+1') {
	const raw = phone === null || phone === undefined ? '' : String(phone).trim();
	if (!raw) return '';

	const digits = raw.replace(/\D/g, '');
	if (raw.startsWith('+')) {
		if (digits.length < 8 || digits.length > 15 || digits.startsWith('0')) return '';
		return `+${digits}`;
	}

	if (defaultCountryCode === '+1' && digits.length === 10) return `+1${digits}`;
	if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
	return '';
}

/**
 * Normalize a phone number for `tel:` links per IETF RFC 3966 Section 5.1.
 * Preserves a leading `+` for valid 8-to-15-digit global numbers with a
 * non-zero country code, and returns digits-only for unprefixed local numbers.
 *
 * @param {string | null | undefined} phone
 * @returns {string}
 */
export function normalizeDialablePhone(phone) {
	if (!phone || typeof phone !== 'string') {
		return '';
	}
	const trimmed = phone.trim();
	if (!trimmed) return '';

	const digits = normalizePhoneNumber(trimmed);
	if (!digits) return '';

	if (trimmed.startsWith('+')) {
		if (digits.length < 8 || digits.length > 15 || digits.startsWith('0')) {
			return '';
		}
		return `+${digits}`;
	}

	return digits;
}

/**
 * Format a `tel:` URI for anchor `href` attributes, or return `''` when the
 * input is blank, punctuation-only, or an invalid `+`-prefixed number.
 *
 * @param {string | null | undefined} phone
 * @returns {string}
 */
export function formatTelHref(phone) {
	const dialable = normalizeDialablePhone(phone);
	return dialable ? `tel:${dialable}` : '';
}

export function formatPhoneNumber(phone) {
	if (!phone || typeof phone !== 'string') {
		return '';
	}
	const trimmed = phone.trim();
	const digits = normalizePhoneNumber(trimmed);
	if (!digits) {
		return '';
	}

	if (digits.length === 11 && digits.startsWith('1')) {
		const usDigits = digits.slice(1);
		return `(${usDigits.slice(0, 3)}) ${usDigits.slice(3, 6)}-${usDigits.slice(6, 10)}`;
	}

	if (trimmed.startsWith('+')) {
		return `+${digits}`;
	}

	if (digits.length < 10) {
		return digits;
	}

	if (digits.length > 10) {
		return trimmed;
	}

	const areaCode = digits.slice(0, 3);
	const firstPart = digits.slice(3, 6);
	const secondPart = digits.slice(6, 10);

	return `(${areaCode}) ${firstPart}-${secondPart}`;
}
