/** @param {unknown} value */
export function safeTrim(value) {
	return String(value ?? '').trim();
}

/**
 * @param {unknown} value
 * @param {number} [maxLength]
 */
export function cleanText(value, maxLength = 0) {
	const trimmed = safeTrim(value);
	return maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

/** @param {unknown} value */
export function normalizePaymentEmail(value) {
	if (typeof value !== 'string') return '';
	const trimmed = value.trim().toLowerCase();
	return /^\S+@\S+\.\S+$/.test(trimmed) ? trimmed : '';
}
