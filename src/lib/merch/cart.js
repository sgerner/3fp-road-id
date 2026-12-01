import { writable } from 'svelte/store';

const STORAGE_KEY = '3fp_merch_cart_main';

/**
 * @typedef {{
 *   variantId: any,
 *   productName: string,
 *   productImageUrl: string,
 *   variantName: string,
 *   optionValues: Record<string, any>,
 *   partnerProvider: string,
 *   priceCents: number,
 *   quantity: number
 * }} MerchCartItem
 */

function createCartStore() {
	const { subscribe, set, update } = writable(/** @type {MerchCartItem[]} */ ([]));

	function load() {
		if (typeof window === 'undefined') return;
		try {
			const raw = window.localStorage.getItem(STORAGE_KEY);
			if (!raw) return;
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed)) set(parsed);
		} catch {
			// ignore malformed storage
		}
	}

	function persist(items) {
		if (typeof window === 'undefined') return;
		try {
			window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
		} catch {
			// ignore storage errors
		}
	}

	function add(item) {
		update((items) => {
			const existingIdx = items.findIndex((entry) => entry.variantId === item.variantId);
			if (existingIdx >= 0) {
				const next = [...items];
				next[existingIdx] = {
					...next[existingIdx],
					quantity: Math.min(
						20,
						Number(next[existingIdx].quantity || 0) + Number(item.quantity || 1)
					)
				};
				persist(next);
				return next;
			}
			const next = [
				...items,
				{
					variantId: item.variantId,
					productName: item.productName,
					productImageUrl: item.productImageUrl || '',
					variantName: item.variantName,
					optionValues: item.optionValues || {},
					partnerProvider: item.partnerProvider || 'manual',
					priceCents: Number(item.priceCents || 0),
					quantity: Math.max(1, Math.min(20, Number(item.quantity || 1)))
				}
			];
			persist(next);
			return next;
		});
	}

	function setQuantity(variantId, quantity) {
		update((items) => {
			const next = items
				.map((item) =>
					item.variantId === variantId
						? { ...item, quantity: Math.max(1, Math.min(20, Number(quantity || 1))) }
						: item
				)
				.filter((item) => item.quantity > 0);
			persist(next);
			return next;
		});
	}

	function remove(variantId) {
		update((items) => {
			const next = items.filter((item) => item.variantId !== variantId);
			persist(next);
			return next;
		});
	}

	function clear() {
		set([]);
		persist([]);
	}

	return { subscribe, load, add, setQuantity, remove, clear, set };
}

/**
 * Formats a USD currency value in cents for polite cart announcements.
 * @param {number} cents
 */
function formatUsdCents(cents) {
	const amount = Number(cents || 0) / 100;
	return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amount);
}

/**
 * Formats a polite status message describing a cart mutation and resulting cart totals.
 * @param {{
 *   action: 'add' | 'quantity' | 'remove',
 *   productName: string,
 *   variantName?: string,
 *   quantity?: number,
 *   items: MerchCartItem[]
 * }} details
 */
export function formatMerchCartStatus({
	action,
	productName,
	variantName = '',
	quantity = 1,
	items = []
}) {
	const cleanProduct = String(productName || 'Item').trim();
	let cleanVariant = String(variantName || '').trim();
	for (const sep of [' / ', ' - ']) {
		const prefix = `${cleanProduct}${sep}`;
		if (cleanVariant.toLowerCase().startsWith(prefix.toLowerCase())) {
			cleanVariant = cleanVariant.slice(prefix.length).trim();
			break;
		}
	}
	const itemTitle =
		cleanVariant && cleanVariant.toLowerCase() !== cleanProduct.toLowerCase()
			? `${cleanProduct} (${cleanVariant})`
			: cleanProduct;

	const safeItems = Array.isArray(items) ? items : [];
	const totalItems = safeItems.reduce((sum, line) => sum + Number(line?.quantity || 0), 0);
	const subtotalCents = safeItems.reduce(
		(sum, line) => sum + Number(line?.priceCents || 0) * Number(line?.quantity || 0),
		0
	);
	const subtotalLabel = formatUsdCents(subtotalCents);

	if (action === 'remove') {
		if (totalItems === 0) {
			return `Removed ${itemTitle} from cart. Your cart is empty, subtotal ${subtotalLabel}.`;
		}
		return `Removed ${itemTitle} from cart. ${totalItems} ${totalItems === 1 ? 'item' : 'items'} in cart, subtotal ${subtotalLabel}.`;
	}

	if (action === 'quantity') {
		return `Updated ${itemTitle} quantity to ${quantity}. ${totalItems} ${totalItems === 1 ? 'item' : 'items'} in cart, subtotal ${subtotalLabel}.`;
	}

	return `Added ${itemTitle} to cart (quantity ${quantity}). ${totalItems} ${totalItems === 1 ? 'item' : 'items'} in cart, subtotal ${subtotalLabel}.`;
}

export const merchCart = createCartStore();
