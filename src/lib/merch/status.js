/**
 * @typedef {'success' | 'warning' | 'error' | 'neutral'} MerchStatusTone
 */

/**
 * @typedef {{
 *   code: string,
 *   label: string,
 *   tone: MerchStatusTone
 * }} MerchOrderStatusSummary
 */

/**
 * @param {unknown} value
 */
function normalizeToken(value) {
	return String(value ?? '')
		.trim()
		.toLowerCase();
}

/**
 * Collapses order, payment, and fulfillment states into a single readable
 * flat status tag for customer-facing confirmation and order history views.
 *
 * @param {{
 *   status?: unknown,
 *   payment_status?: unknown,
 *   paymentStatus?: unknown,
 *   fulfillment_status?: unknown,
 *   fulfillmentStatus?: unknown
 * } | null | undefined} order
 * @returns {MerchOrderStatusSummary}
 */
export function summarizeMerchOrderStatus(order) {
	const status = normalizeToken(order?.status);
	const paymentStatus = normalizeToken(order?.payment_status ?? order?.paymentStatus);
	const fulfillmentStatus = normalizeToken(order?.fulfillment_status ?? order?.fulfillmentStatus);

	if (status === 'refunded' || paymentStatus === 'refunded') {
		return { code: 'refunded', label: 'Refunded', tone: 'neutral' };
	}
	if (status === 'failed' || paymentStatus === 'failed') {
		return { code: 'payment_failed', label: 'Payment failed', tone: 'error' };
	}
	if (fulfillmentStatus === 'failed') {
		return { code: 'fulfillment_issue', label: 'Fulfillment delayed', tone: 'warning' };
	}
	if (
		status === 'fulfilled' ||
		fulfillmentStatus === 'fulfilled' ||
		fulfillmentStatus === 'delivered'
	) {
		return { code: 'fulfilled', label: 'Fulfilled', tone: 'success' };
	}
	if (fulfillmentStatus === 'shipped') {
		return { code: 'shipped', label: 'Shipped', tone: 'success' };
	}
	if (fulfillmentStatus === 'in_progress') {
		return { code: 'in_fulfillment', label: 'In fulfillment', tone: 'warning' };
	}
	if (fulfillmentStatus === 'queued' || status === 'processing') {
		return { code: 'processing', label: 'Processing', tone: 'success' };
	}
	if (paymentStatus === 'paid' || status === 'paid') {
		return { code: 'paid', label: 'Paid', tone: 'success' };
	}
	return { code: 'payment_processing', label: 'Payment processing', tone: 'warning' };
}

/**
 * Returns Lane Lines flat solid status classes (`surface-950` text on solid field).
 *
 * @param {MerchStatusTone | string | undefined} tone
 */
export function merchStatusClasses(tone) {
	if (tone === 'success') return 'bg-success-500 text-surface-950';
	if (tone === 'warning') return 'bg-warning-500 text-surface-950';
	if (tone === 'error') return 'bg-error-500 text-surface-950';
	return 'bg-primary-500 text-surface-950';
}
